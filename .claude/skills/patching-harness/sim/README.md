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

| Folder | What it is |
|---|---|
| `github/` | GitHub: repositories as real bare git repositories on disk, and around them pull requests, reviews, checks, labels, issues and comments, the merge queue, rulesets, Actions' runs, jobs and artifacts, code scanning (SARIF in, alerts out), installation tokens, and Dependabot as an actor a scenario drives. REST and GraphQL, as far as the code calls them, each answer in GitHub's own shape. |
| `world/` | Everything outside GitHub the scan and the pin step ask: image registries, chart repositories, npm, Node's release index and vulnerability database, tools' releases, k3s's releases, and the advisories. A world is recorded once from the real thing for a baseline, and a scenario changes it (a release published, an advisory staged, a host that stops answering). The fake tools (Trivy, Syft, cosign, crane, Helm, mise's downloads) answer from it. |
| `runner/` | GitHub Actions: the workflow files themselves, read and run (triggers, `needs`, `if`, outputs, `env`, permissions as token scopes, environments and their secrets, concurrency), each `run:` step by bash, and the few actions the workflows use, done natively. The gateway, the preload and the shims are here. |
| `orchestrator/` | The virtual clock, the event loop, the GitHub worker in-process, the checks that are not the scan's or the gate's (verdicts a scenario sets), the build of our images, and the cluster: what is deployed is what `main`'s pins say once its deploy has merged. |
| `scenarios/` | One for each test the simulation runs, from the core's catalogue. |

## The contract between the parts

These are fixed; a part changes one only in step with the others.

**Hosts.** Every fake that answers HTTP is a `HostHandler`, `(request: Request) => Promise<Response>`, registered by
the host it stands for (`api.github.com`, `registry.npmjs.org`, `ghcr.io`, …). In the simulation's own process the
router calls the handler; a child process reaches it through the gateway (`runner/gateway.ts`), an HTTP server on
127.0.0.1, by the request's original URL in the header `x-sim-url` and the run's token in `x-sim-token`. A host with no
handler is refused with a 599 that names it.

**Time.** One `SimClock` (`orchestrator/clock.ts`): `now(): number`, moved only by the event loop. Every fake is given it
and never reads `Date.now()` itself. A child process gets `SIM_CLOCK_OFFSET_MS`, the virtual time less the real time as
it starts, and the preload moves its `Date` by that. A commit the fakes make is dated by the clock. npm's answers are
moved by the same offset, so pnpm, which reads the real clock, sees each release as old as the simulation says.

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
