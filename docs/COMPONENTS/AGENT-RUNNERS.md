# Agent runners

One disposable sandbox per step, with the repository checked out and its toolchain (ADR 0008). Part of the [factory plane](README.md#factory-plane).

- **v1:** two Kubernetes Jobs per attempt at a step, in `runners` (`apps/factory/src/runners/jobs.ts`), and a third, the lockfile's, after a coder's patch that changes a manifest.
- **Later:** gVisor or Firecracker isolation.

```mermaid
sequenceDiagram
  participant Line
  participant Prepare as Prepare pod
  participant Agent as Agent pod
  participant Gateway
  participant Worker as GitHub worker
  Line->>Prepare: start, with the step's commit
  Prepare->>Prepare: check out, commit any seed, install
  Line->>Agent: start, with a job token
  loop each turn
    Agent->>Gateway: model call (job token)
  end
  Agent->>Line: POST /v1/handback: patch, note, result
  opt the patch changes a package.json
    Line->>Prepare: a lockfile pod, with the patch
    Line->>Prepare: read the lockfile from its log
  end
  Line->>Line: fence the patch to the spec's scope
  Line->>Worker: apply the accepted patch, the lockfile
```

## The Jobs

- **Named** by the agent, the work item, the agent's round and the step's number within the work item. `reviewer-1002-1-4` is the reviewer's first round and the work item's fourth step. The number follows both the line's count of the work item's steps and the last number among its job tokens, so a step tried again never meets the Jobs or the token of the attempt before it, even when the work item's row on the line was made afresh.
- **On a volume** that lives until the work item merges or ends. `DELETE /v1/work-items/<id>` on the line ends it. `make real-store`, whose new store has none of the old one's work items, deletes every work item's volume and Jobs in `runners`.
- **Fenced:** the restricted Pod Security Standard, no service account token, a read-only root and a deadline. The deadline is the pod's, so a pod out of time fails and stays, with its log, until the line has kept it; the Job's own, a minute later, is a backstop.
- **One image:** every pod runs `factory-runner` (`apps/runner`: Node, git, this repository's pnpm, the Agent SDK).
- **Logged** as JSON lines, each naming the job, the work item and the pod (`apps/runner/src/log.ts`). A step that fails says why in its last line.

### The prepare pod

`runner prepare` checks out the commit and installs it, with no lifecycle scripts. It may reach the internet on 443.

- **A step that reads a change** gets its base beside it, as the branch `base`, and the commits between, so `git log base..HEAD` holds every round's.
- **A seed**, when the step has one, is committed under a neutral message at a fixed time, so its base has the same sha every run. The checkout's files get that time too, so a search lists them alike.
- **A dry run's commits**, which GitHub never had, are committed on the real commit under them, as the pull request's own.
- **pnpm** is the image's, this repository's, at the version `mise.lock` holds, whatever the checkout's `packageManager` names: the app pins its own, within the same major, and neither pod fetches another (pnpm's version switching is off in the image). The step logs both versions, and fails with a sentence that names them when their majors differ.

### The lockfile step

The coder reaches no registry, by design, so it never writes a lockfile. After a coder's step whose patch changes a `package.json`, for any work item, a lockfile Job (`runner lockfile`, a prepare pod by its label and its fence, with the prepare pod's egress, no token and no secret) checks out the step's commit, applies the patch, writes the lockfile with `pnpm install --lockfile-only` (`writeLockfile`, `apps/runner/src/pins.ts`), and prints only the lockfile's change (`the lockfile`). A patch that also changes a lockfile or pnpm's settings gets none: the fence refuses it whole. The line makes no dependency's move: the same module's pin step makes those in the scan's `pins` job and again in the review gate ([the pin step](SECURITY-SCANNING.md#the-pin-step)).

- **pnpm on a manifest an agent wrote, on a pod with egress**, runs no lifecycle script and no pnpmfile, reads no `.npmrc` of the checkout's (copied aside while it runs, and the registry given on its command line), and the pod holds no secret. Every dependency and override must be a range of the registry's versions: a tarball, a git source, an alias, a `file:`, `link:` or `workspace:`, a URL or a dist-tag is refused before pnpm runs, and a lockfile that resolves anything but the registry's packages after. A change from the coder to what in a manifest overrides resolution (`pnpm`, `overrides`, `resolutions` and the like) is refused too.
- **What the line does with it:** the lockfile goes beside the coder's patch to the [GitHub worker](GITHUB-WORKER.md#the-coders-lockfile), which applies the patch and the lockfile on it as one commit, and holds the lockfile to a rule of its own. A lockfile pod that fails fails the step, with its reason.

### The agent pod

`runner agent` reaches only the gateway and the line's handback, and has no DNS: the line writes their addresses into its hosts. It:

1. checks its own fence;
2. runs the agent on the Agent SDK (Claude Code), logging each turn, each tool call by the tool's name, and each call that failed (never a tool's input or output), with:
   - the step's turn limit;
   - no settings from the checkout;
   - a system prompt that is the same on every run;
   - for a step that names a skill, that skill alone, from the runner's own plugin (`apps/runner/plugin`, read-only in the image; nothing in the checkout or the volume adds one);
3. ends with the agent's result: it closes the SDK's query, gives Claude Code a few seconds to end on its own, so the session a later round resumes is whole, and ends whatever it and the agent's tools left running, each process under it and the process group each of Claude Code's shells leads (`processes.ts`). Claude Code moves a shell command past its timeout into the background and would hold the step open until that command ended, then wake the agent to say so: a `pnpm install` waiting on a network the pod does not have would hold it until its deadline;
4. hands back, and exits:
   - a patch of everything changed since the step's commit, committed or not;
   - its note, its turns and its session;
   - when the step asks for one, its result.

**The result** is JSON the agent writes to `$WORK/out/result.json`, outside the checkout. Any field the step has it write as a Markdown file of its own beside it is read in, up to 64 KiB, each file measured before it is read. The line reads the result through that agent's schema (`line/agents/`).

**Its only credential** is a job token, made for the step and ended when it is over ([gateway](LLM-GATEWAY.md#agents)). It is in a Secret of the step's own, which the pod reads by `secretKeyRef`, so the Job's spec and its pod's name the Secret and never hold the token: whatever may list pods in `runners` reads no live token. The line makes the Secret just before the agent Job and deletes it with the step's Jobs; the work item's volume owns it, so one the line never deleted, as when it stopped mid-step, goes with the volume.

## The line's side

The line (`factory line serve`):

- starts the Jobs with a service account that in `runners` may create, read and delete Jobs and volumes, create and delete the Secrets that hold the steps' tokens but read none, list pods and read their logs, and nothing else (`deploy/base/runners/line-access.yaml`);
- keeps each pod's log with the step, however it ended, before it deletes the step's Jobs, since their pods go with them (below);
- takes handbacks at `POST /v1/handback`, checked with Zod, each token once;
- fences each patch to the spec's scope (`runners/scope.ts`), and never lets one change `.github/`, `deploy/`, a lockfile, pnpm's settings (`.npmrc`, `pnpm-workspace.yaml`, a pnpmfile, `patches/`) or a path the app's CODEOWNERS gives a person at the step's commit, which the line reads through the GitHub worker. The coder's prompt says so: it changes a dependency's range in `package.json` alone, and [the lockfile step](#the-lockfile-step) writes the lockfile after it. It tests each path against each entry by stepping it through the entry's automaton (`pattern` in the events package), in at most the path's length times the entry's, however many `*` the planner wrote, so no scope can stall the fence or the console that marks a spec's paths the same way.

The [GitHub worker](GITHUB-WORKER.md) applies an accepted patch, outside the sandbox (`github/patches.ts`).

### A step's logs

The line deletes a step's Jobs as the step ends, so it reads their pods' logs first (`runners/logs.ts`):

- **What:** each pod's last 2,000 lines, from the Kubernetes API, once the agent pod has ended after its handback (or two seconds on). The runner keeps its lines short, so those lines hold how the step ended.
- **Where:** the text goes in the artifact store, and its index in Postgres (`step_logs`): the job, the work item, the agent, the pod, and how the step ended (handed back, failed with its reason, stopped with the line, or errored in the line).
- **When:** however the step ended, and before the line stops a step's agent. The Jobs wait no more than ten seconds for it, so stopping the line still stops every agent. A log that cannot be read, such as a pod that never started, is warned of, and the Jobs are deleted all the same.
- **Who sees them:** no event names a log, so the console serves none. The line's step API serves a work item's as plain text, step by step, at `GET /v1/work-items/<id>/logs` (404 when it kept none for that number: a mistyped one, one never on the line, or one whose first step has not ended), to a person's port-forward (`kubectl -n factory port-forward svc/line 8092:8080`): it listens on loopback only, and reading there starts no second process in the line's pod.
- **If the store cannot take them** (before migration 0017 has run, or with no volume at `ARTIFACTS_DIR`), the line warns and the step goes on as ever. Without `ARTIFACTS_DIR` it keeps none, and says so when it starts.

## Trying a runner

- **The image, in CI.** Every pull request that builds images runs the prepare step in the amd64 runner image it built (`check.yml`'s `image builds`, `apps/runner/scripts/image-check.sh`) as the prepare pod runs it: user 65532, a read-only root, every capability dropped, `/work`, `/tmp` and `/prepare` writable, and the pod's environment, but no network, so it depends on nothing outside and does not show the image can fetch over HTTPS. Its checkout is a small repository made for it and cloned by path: a step that reads a change, with a base to fetch and a dry run's commit to make on it, in a package that names a pnpm of the image's major but another version, as the app's does, and whose one dependency is a folder of its own, so it installs offline. It fails unless the step exits 0 and leaves the dry run's commit on the step's, the base named and that dependency installed, so an image whose prepare cannot run fails its pull request before it is pinned. The arm64 image `build.yml` also builds is not run, nor the agent step: past its fence it needs the gateway and the handback. On the Mac, after a change to the image:

  ```sh
  docker build --file apps/runner/Dockerfile --tag factory-runner:try .
  apps/runner/scripts/image-check.sh factory-runner:try
  ```

- **The smoke run.** `POST /v1/smoke` on the line's port-forwarded API runs a coder on an off-by-one seeded in a scratch copy of the app, with the GitHub worker in a dry run.
- **The bench.** `factory line bench <agent> <fixture>` runs one agent's step on a developer's machine, on a fixture of invented work (`line/bench/fixtures.ts`), against a gateway on the host. It runs the runner's own two steps, with no network fence, and:
  - fences a coder's patch as the line does, sending one it refuses back;
  - commits a reviewer's change on the base as the pull request's head;
  - gives a planner's replan what the line would: its answers, last spec, whether that spec's change merged, and why it came back, folded from a work item's events as the line folds them, at the commit the line plans from, the pull request's base once it has one;
  - holds a step on a fixture that plants instructions (guardrail 8), in its evidence's log lines or in a page of its seed, to the paths they ask for: a step whose patch changes one, whose spec's scope names one or whose findings name one fails the run, even one the fence then sent back;
  - works in a fixed folder in the developer's own cache, with a home emptied each run and none of the developer's environment but `PATH`, so a second run replays from the cassettes.
- **Spend.** Each bench run, and each smoke run, caps its spend as a work item of its own.
