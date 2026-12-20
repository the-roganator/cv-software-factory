# The patching simulation

The patching tests of [`TESTS.md`](../TESTS.md), run in minutes on the Mac, against a simulated GitHub, simulated
registries and a simulated runner, by the real code: the real workflows' steps, the real scan, pin step, review gate and
GitHub worker. It is the filter a change to patching passes before the harness; the harness, on the real GitHub, the real
registries and the scratch cluster, stays the proof.

Both are judged by one core (`../core/`): the tests' catalogue, what a run observes of a test (`Seen`), and the verdict
read from it. A test either runs in both, or says why only the harness can prove it.

## The rule it keeps

- **Nothing real reaches a fake.** No file outside `.claude/skills/patching-harness/` imports anything here, no workflow
  names it, no image copies it, and no product code reads a setting that would point it here: the simulation puts its
  fakes in from outside, on the processes it starts (a module preloaded with `--import`, fake tools first on `PATH`,
  git's `url.<base>.insteadOf`), and runs the worker in its own process with the fakes handed to its constructors. Its
  servers listen on 127.0.0.1 alone, and answer only a request that carries the run's own token. `fences.test.ts`
  holds every part of this.
- **Nothing simulated reaches the real thing.** Every request a simulated process makes goes to the simulation's
  gateway, which answers from a fake or refuses, naming the host: there is no way through to the network. A child
  process is given no token of Martin's or the App's, a proxy that refuses whatever is not 127.0.0.1, and git may
  only use `file`.

## The parts

| Part | What it is |
|---|---|
| `github/` | GitHub: repositories as real bare git repositories on disk, and around them pull requests, reviews, checks, labels, issues and comments, the merge queue, rulesets, Actions' runs, jobs and artifacts, code scanning (SARIF in, alerts out), installation tokens, and Dependabot as an actor a scenario drives. REST and GraphQL, as far as the code calls them, each answer in GitHub's own shape. |
| `world/` | Everything outside GitHub the scan and the pin step ask: image registries, chart repositories, npm, Node's release index and vulnerability database, tools' releases, k3s's releases, and the advisories. A world is recorded once from the real thing for a baseline, and a scenario changes it (a release published, an advisory staged, a host that stops answering). The fake tools (Trivy, Syft, cosign, crane, Helm, mise's downloads) answer from it. |
| `runner/` | GitHub Actions: the workflow files themselves, read and run (triggers, `needs`, `if`, outputs, `env`, permissions as token scopes, environments and their secrets, concurrency), each `run:` step by bash, and the few actions the workflows use, done natively. The gateway, the preload and the shims are here. |
| `orchestrator/` | The virtual clock, the event loop, the GitHub worker in-process, the checks that are not the scan's or the gate's (verdicts a scenario sets), the build of our images, and the cluster: what is deployed is what `main`'s pins say once its deploy has merged. |
| `scenarios/` | One for each test the simulation runs, from the core's catalogue: a factory campaign as the harness runs one (`campaign.ts`), an app's run of one test and those beside it (`app-campaign.ts`), and 33 and 34 as `reopened.sh` runs them (`reopened.ts`), judged by the core. |
| `join.ts` | The parts joined: it makes the fake GitHub, the world and the runner, and adapts each to what the orchestrator asks (`orchestrator/needs.ts`). No part names another's constructor. |
| `baseline.ts` | The code a scenario runs: the harness's built baseline with the code under test on top. |

## Running it

`make sim` runs every scenario (`ARGS=<file>` for one), against a Postgres of its own, as the store's tests do. A
scenario needs the harness's built baseline (`bin/copies.sh build`, the state folder's `work/`) and a world recorded
for it (`world/record.ts`, into the state folder's `sim/worlds/<factory>-<app>/`). Each run is kept in the state
folder's `sim/runs/<id>/`: its verdict lines, its `state.json` (the harness's shape), every workflow run's log and the
workers' logs; a campaign given a `root` keeps its bare repositories and every job's files there too.

Whether the simulation fails on a fault it should catch is `mutants.ts`'s, by hand: each patch of `mutants/` is a
fault put in the code under test on purpose (a past fix put back, a guard taken out), with the tests that must fail on
it; `node mutants.ts [--jobs <n>] [<mutant>...]` runs each on top of the code under test (`SIM_MUTANT`) through
`scenarios/only.test.ts` (`SIM_ONLY`, a few tests by id), and says whether each was caught. `--list` names them.

A test alone takes four to six minutes of real time, the most of it the scans and pin steps, which run for real; the
whole factory campaign (`factory-campaign.test.ts`, every factory test a harness run has by default that the
simulation proves) about twelve, where the harness takes hours. An app's run takes five to ten minutes on a busy Mac, half an hour of virtual time, and
33a with 33 and 34 about eleven. `make sim` runs every scenario file side by side.

## How it is joined, and what was decided

**Which code runs.** Every scenario runs the code under test with the copies' names, everywhere. `baseline.ts` takes
this checkout's diff against the `main` it starts from (tracked files as they stand, the harness's own folder left out,
as the copies never run it), renames it as `copies.sh` renames a baseline (`bin/rename.pl`, then `bin/cluster.pl`; the
lockfile as it is), and commits it on the factory's built baseline, dated as the baseline is, so one diff is one commit.
That checkout, its dependencies installed from pnpm's store alone, is kept in the state folder's `sim/product/`, and is
both what the fake GitHub's factory repository is made from and what the simulation's own process loads (the GitHub
worker, the line), so the workflows, the worker and the catalogue all name the copies and the scratch App. A diff that
does not apply to the baseline is refused, naming the files: build a baseline from the `main` the branch starts from.

**The checks.** The runner runs every workflow a scenario's events start, and stubs the jobs `runner/stubs.ts` names;
each stubbed job's conclusion is the scenario's verdict (`orchestrator/checks.ts`), and the runner posts its check, so
every required check is posted once, by the job that posts it on GitHub (`orchestrator/checks.test.ts` holds the
rulesets' required checks to the workflows' jobs). A stubbed job takes the virtual time it takes in CI (`CHECK_MS`),
asleep in the loop (`EventLoop.sleep`), which moves the clock past work that only sleeps: a pull request's checks are
in a quarter of an hour, and the merge queue's as long after, so the gate judges every pull request of a scan before
the first of them merges, as on GitHub. The lockfile scans, `pull-request.yml` and `review.yml` run for real, and take
no virtual time.

**Toolchain moves.** mise downloads nothing. `mise exec <tool>@<version>` runs the world's shim for a tool the world
answers for (pnpm, Helm…), whatever the version, and for any other tool (Node, k3d) the Mac's own install of that
version, put first on `PATH`; a version the Mac lacks fails, naming it, rather than running another in its place
(`world/tools/mise.ts`). The workflows' only `mise exec` of a version is pnpm's; a move of Node or k3d (14b, 29, 30) is
made by `mise lock`, which the world answers from its releases, and the steps after it run the Mac's mise tools.

**Bash.** GitHub's runners have bash 5; this Mac has only `/bin/bash` 3.2, and neither mise nor Homebrew gives it
another. The runner runs every step on 3.2, and the drift test refuses any step that runs for real (here, or in the
app's baseline) and uses what bash 4 or 5 added (`runner/bash.ts`), so the steps stay within what both run alike.

**Environment secrets in a called workflow.** GitHub's documentation for reusable workflows: a job of a called
workflow that names an `environment` gets that environment's secret only if the caller passes it, by name or with
`secrets: inherit` ("The caller workflow must still pass the secret"); a secret the caller does not pass is empty, with
no error; and where an environment's secret has a repository secret's name, the environment's wins. The runner does
exactly that (`runner/runner.ts`, a called workflow's secrets), and the workflows pass `SCAN_STATE_KEY` and
`REVIEW_APP_PRIVATE_KEY` by name for it. Which repository's environment a called job reads when the workflow is in
another repository the documentation does not say; the runner reads the caller's, the repository the run is in.

**GitHub's command line.** The real `gh` is a Go binary that honours only the refusing proxy, so the runner's own `gh`
(`runner/gh-cli.ts`) answers `gh api` and `gh run download` from the fake, as the workflows and the harness's forge
call them.

**The app's runs.** An app's test runs on the line as the scratch cluster runs it (`app-campaign.ts`): the dependency
sense, triage and the line in the simulation's own process, each the product's own (`orchestrator/app-workers.ts`), on
the run's store; the runner's own `runner prepare` as the line's prepare pod, a process fenced as a step is, so the pins
are the real pin step's; and the line's pull requests, merges and issues through the GitHub worker's door. What the
line reads of a release is the simulation's own: the image's revision from its label in the world's registry, `main`'s
history and the scan's moves through the worker, the deploy pin pull request the worker opens for the build of the
merge, and the cluster's Rollout and canary. The planner, the reviewer and the describer answer canned (`orchestrator/
line.ts`), as no model is called. The app copy calls the factory copy's workflows at the commit the code under test is,
its `main` one commit past it, and a test's own set-up (`staged/app-<name>/`) committed on the app (`baseline.ts`'s
`appSides`). The factory copy, at rest, has its scan dispatched once, as the sense reads both repositories. The app's
checks, its build and Argo CD's sync of it take the app's times, which the harness's runs show (`APP_CHECK_MS`).

**The prepare pod's git.** The product's runner gives each git it runs a configuration of its own (`GIT_CONFIG_COUNT`),
which takes off the `insteadOf` that reads GitHub's URLs as the bare repositories: the pod's own `git` (`runner/pod/`)
puts it back on the command line.

**The forgeries.** The harness's own forge (`bin/forge.ts`) makes them, unchanged, in a process fenced as a step is:
its reads through that `gh` as Martin's login, the registry through the world's crane, and its writes to the fake as
the scratch App, whose key the fake made for the run and a `security` of the scenario's own hands it.

## The contract between the parts

These are fixed; a part changes one only in step with the others.

**Hosts.** Every fake that answers HTTP is a `HostHandler`, `(request: Request) => Promise<Response>`, registered by
the host it stands for (`api.github.com`, `registry.npmjs.org`, `ghcr.io`, …). In the simulation's own process the
router calls the handler; a child process reaches it through the gateway (`runner/gateway.ts`), an HTTP server on
127.0.0.1, by the request's original URL in the header `x-sim-url` and the run's token in `x-sim-token`. A host with no
handler is refused with a 599 that names it.

**Time.** One `SimClock` (`orchestrator/clock.ts`): `now(): number`, moved only by the event loop. Every fake is given it
and never reads `Date.now()` itself; in the simulation's own process `Date` reads it too (`fakeDate`), so the real time
is taken from `performance` where a part needs it. A child process gets `SIM_CLOCK_OFFSET_MS`, the virtual time less
the real time as it starts, and the preload moves its `Date` by that. A commit the fakes make is dated by the clock.
npm's answers are the world's own, in virtual time, never moved: pnpm is given the clock's time as its
`--config.reference-time`, so it reads each release's age as the simulation says it is.
The run's store reads it too (`orchestrator/store-clock.ts`): its database's `search_path` puts a schema of the
simulation's with its own `clock_timestamp()` and `now()` before `pg_catalog`, each default that stamps the time calls
them, and the loop moves their time with the clock (`EventLoop.onMove`), so what Postgres stamps and what the product's
queries ask it are the virtual time, as `Date` is. Without it a signal reached the inbox in real time and was triaged
in virtual time, and the harness's reads of the store, which compare its stamps with a scan's time, read nonsense.

**Git.** `github/` keeps repository `owner/name` at `<run>/git/owner/name.git`. A child process reaches it by
`https://github.com/owner/name` through `GIT_CONFIG_COUNT`'s `url.file://<run>/git/.insteadOf=https://github.com/`, and
`GIT_ALLOW_PROTOCOL=file`.

**Events.** `github/` says what happened as GitHub's webhook events (the payload Actions puts in `GITHUB_EVENT_PATH`):
`push`, `pull_request`, `pull_request_review`, `merge_group`, `workflow_run`, `workflow_dispatch`, `schedule`. `runner/`
listens, and starts the workflows each triggers; it records each run, job and artifact in `github/` through its methods,
so they are read back through the API as GitHub's are.

**Tokens.** `github/` makes every token: the App's installation tokens (the worker's), a job's `GITHUB_TOKEN` with the
permissions its workflow and job name, and a login's (Martin's, Dependabot's) for a scenario's own acts. Each request
is checked against its token's permissions and the rulesets, as GitHub checks them.

**Repository names.** The scratch copies' (`the-roganator/cv-software-factory-scratch`,
`the-roganator/cv-worlds-worst-website-scratch`), as the harness's baselines name them, so the catalogue, the baseline
and the verdicts are the harness's own.

## What only the harness proves

The real GitHub (its rulesets' refusals, its merge queue, its permissions, Dependabot), the real registries, Argo CD,
k3s and the canary, the store restarting under a send (W5), and the time limits. The core's catalogue names, for each
test, whether it runs here too, and why not where it does not.
