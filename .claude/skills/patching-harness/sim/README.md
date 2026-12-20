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
| `scenarios/` | One for each test the simulation runs, from the core's catalogue: a factory campaign as the harness runs one (`campaign.ts`), judged by the core; batch D's three phases on one reset, 26 among them (`batch-d.ts`), read and watched by the core's `phases.ts` as `confirm.sh` reads and watches them; and `stale-issue.sh`'s case for 31 and 32 (`stale.ts`), judged by the core's `stale.ts`. |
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
simulation proves) about twelve, where the harness takes hours; batch D's three phases (`factory-D.test.ts`) about
thirteen, the most of it its two scans. `stale-issue.sh`'s case, which the harness runs in about an hour, takes about
twelve for 31 on the shared baseline (`factory-31.test.ts`) and twenty for 32 on its own (`factory-32.test.ts`), which
puts the merge back and scans twice more. `make sim` runs every scenario file side by side.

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

**The forgeries.** The harness's own forge (`bin/forge.ts`) makes them, unchanged, in a process fenced as a step is:
its reads through that `gh` as Martin's login, the registry through the world's crane, and its writes to the fake as
the scratch App, whose key the fake made for the run and a `security` of the scenario's own hands it. N8b and N8c
are the exception, and the one place the simulation proves more than the harness: on the real GitHub nobody can open a
pull request as Dependabot, so the harness's forgery of them is opened by the App and held as N8a is, for its opener.
Here the forge works out each change (`--dry-run`), Dependabot makes it and opens it (`scenarios/dependabot-forged.ts`,
an app run of the two, in about two minutes), and the gate must hold it for the commit the calls moved to.

**Dependabot's kept pull requests.** Test 22 stands on two pull requests a reset keeps on the factory copy
(`DEPENDABOT_KEEP_FACTORY`), which the simulation's Dependabot keeps from the start (`scenarios/dependabot-kept.ts`):
Postgres's image, one line of its StatefulSet, made on `main` to the newest release of the pin's line the world's
registry holds, as the copy's `dependabot.yml` asks; and Playwright's group, kept as it is on a base from before the
baseline, as the real one is: an older baseline of the copy's (the real commit under Dependabot's own merged change of
that group, its names put through `rename.pl`), with that change on it. Its two hundred files are lines `main` never
has every one of, and Dependabot answers nothing asked of it.

**A test's own baseline.** X2 stands on `STAGED_EXTRA=x2`, which `simBaseline({ staged, unstaged })` builds from the
harness's built baseline. Its world is the shared baseline's recording, which answers every npm request ejs's move
makes, but whose advisories hold none of ejs's, as that baseline has no ejs: the two the staged patch names are put
in, as Trivy's database has them (`scenarios/factory-X2.test.ts`).

**Young releases (35 to 38).** The harness stands these on a real release of the day, which `bin/young.ts` picks and
stages as a local patch. Here the pick is the same functions' over the world's npm at the clock (`young.ts`'s
`pickOn`), and its set-up, `99-young`, is written against the built baseline with the built one's own left out
(`simBaseline`'s `unstaged`), so a release is young by the world's word: a recorded one at its age at the clock, or one
a scenario publishes at a chosen time (`world/scenario.ts`'s `npmReleaseAged`). The checkout installs offline from the
Mac's pnpm store, so a pin is a release the store holds, and its lockfile entry is written from the world's record of
it, as pnpm writes one of a release with no dependency (`young.test.ts`). A test whose releases do not fit the
recording's own time starts its clock on an earlier day of the recording: 36, whose pin must be the newest release and
under seven days old, which none the store holds is at the recording's time, and 37, whose day a day earlier keeps
Playwright's young release out of its pull request. Kyverno's chart index is served as recorded on such a day, as it
dates every version at the day it was written again. Each line is young.ts's own verdict on what the simulation reads
where young.ts reads the copy, the cluster and npm (`scenarios/young.ts`). 35 stands beside test 15's campaign,
watched until the pin watch's pass has opened what it opens, and judges its own line alone, as the harness's `held`
does; 36 is 15's line and `locked`'s; 37 and 38 are the core's line and `moved`'s.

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
