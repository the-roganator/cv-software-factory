# The patching simulation

The patching tests of [`TESTS.md`](../TESTS.md), run in minutes on the Mac, against a simulated GitHub, simulated
registries and a simulated runner, by the real code: the real workflows' steps, the real scan, pin step, review gate and
GitHub worker. With the rules (`history.test.ts`, `pin-history.test.ts`) it proves a change to patching; the harness, on
the real GitHub, the real registries and the scratch cluster, is run once for a body of work (`../SKILL.md`, "Which
proof, when").

Both are judged by one core (`../core/`): the tests' catalogue, what a run observes of a test (`Seen`), and the verdict
read from it. Each test says where it is proven (`proof`): in both; by the harness alone, and why the simulation cannot;
or by the simulation alone, and why no pass of the harness runs it.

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
| `world/` | Everything outside GitHub the scan and the pin step ask: image registries, chart repositories, npm, Node's release index and vulnerability database, tools' releases, k3s's releases, and the advisories. A world is recorded once from the real thing for a baseline, and a scenario changes it (a release published, an advisory staged, a host that stops answering). The fake tools (Trivy, Syft, cosign, crane, Helm, mise's downloads, a job's locked tools) answer from it. |
| `runner/` | GitHub Actions: the workflow files themselves, read and run (triggers, `needs`, `if`, outputs, `env`, permissions as token scopes, environments and their secrets, concurrency), each `run:` step by bash, and the few actions the workflows use, done natively. The gateway, the preload and the shims are here. |
| `orchestrator/` | The virtual clock, the event loop, the GitHub worker in-process, the checks that are not the scan's or the gate's (verdicts a scenario sets), the build of our images, and the cluster: what is deployed is what `main`'s pins say once its deploy has merged. |
| `scenarios/` | One for each test the simulation runs, from the core's catalogue: a factory campaign as the harness runs one (`campaign.ts`), and an app's run of one test and those beside it (`app-campaign.ts`), each judged by the core; the tests read by a flow of their own, each by rules the core holds (`../core/scripted.ts` names them): batch D's three phases on one reset, 26 among them (`batch-d.ts`, by `phases.ts`), `stale-issue.sh`'s case for 31 (`stale.ts`, by `stale.ts`), 35, 37 and 38, by `../bin/young.ts`'s verdicts (`young.ts`), and 40, a registry that does not answer the pin step (`unanswered.ts`, by `unanswered.ts`); the cases the harness cannot stage, each in a world that changes on demand: 32, an issue a later held target ends (`held-issue.ts`, by `held.ts`), 39, a tool's fix that has waited beside a younger one (`factory-39.test.ts`), and 21's factory side, a target that moves on under its pull request (`moved.ts`, by `moved.ts`); and a factory campaign's opening kept for the next (`opening.ts`). |
| `join.ts` | The parts joined: it makes the fake GitHub, the world and the runner, and adapts each to what the orchestrator asks (`orchestrator/needs.ts`). No part names another's constructor. |
| `baseline.ts` | The code a scenario runs: the harness's built baseline with the code under test on top. |
| `run.ts` | A pick of tests (`make sim TESTS="1 7a"`), each with the tests the harness runs beside it, side by side. |
| `changed.ts` | The one map from the files a change touches to the tests that judge it (`make sim CHANGED=1`). |
| `inputs.ts`, `live.ts` | What a run reads, held still or the run is void; and which processes are reading the state folder now, so nothing takes it from under them. |
| `profile.ts` | Where a run's real time goes, with `SIM_PROFILE=1`: every run, job, step, gateway request, tool call and git command. |

## Running it

`make sim` runs every scenario (`ARGS=<file>` for one), against a Postgres of its own, as the store's tests do;
`make sim TESTS="1 7a"` runs the tests named (`run.ts`), each with the tests the harness runs beside it: those that
share a pull request (6, 7a and 9; 14b, 29 and 30; 15 and 18), test 4 as both its pins, a test that stands on another's
merge or move with that test, and one the harness runs only by name (it turns a check red, asks for changes, or needs
a baseline of its own) apart. Each group is a campaign of its own, in a process of its own, side by side; `--together`
(`node .claude/skills/patching-harness/sim/run.ts --together 1 7a`) runs them as one campaign, as `harness.ts factory
--only` does. A test with a scenario of its own (`run.ts`'s `OWN`: a flow of its own, or a world, baseline or opener a
campaign as it is does not give, or an app's test, with the tests its file runs beside it) runs as that file, beside the groups. A scenario needs the harness's built baseline (`bin/copies.sh build`, the state folder's `work/`) and a
world recorded for it (`world/record.ts`, into the state folder's `sim/worlds/<factory>-<app>/`). Each run is kept in
the state folder's `sim/runs/<id>/`: its verdict lines, its `state.json` (the harness's shape), every workflow run's
log and the workers' logs; a campaign given a `root` keeps its bare repositories and every job's files there too.

`make sim CHANGED=1` picks the tests from the files this branch changes since it left `origin/main`, uncommitted and new
ones too (`changed.ts`): it prints each row that matched and its tests, and names every other file changed but
prose and unit tests, for which it picks nothing. `run.ts` runs one group or file for each two cores and each 4 GB of the Mac's at once, or
`JOBS=<n>`; the rest wait, and a group's limit counts from its own start. `make sim` alone is limited by vitest.

On a Mac one run waits for another, and for any other set of tests (CONTRIBUTING.md, "One set of tests at a time"), as
together they time each other out; the groups of one run go side by side. Nothing else keeps runs apart: each has its
own checkouts, database and folders, and shares at most an opening. What a run must have is that its files stand still, so it
takes what it reads as it starts and again as it ends, and is void, whatever its tests said, where a file differs, each
named (`inputs.ts`): the harness's code, settings and scenarios, the mutant it is of, the files and the diff the code
under test is made from (the app's too, with `SIM_APP_CHECKOUT`), and the commits `work/` is at. A file written during
the run counts though it is back as it was. It cannot see a file put back with its old time (`cp -p`, or moved away and
back), one made and taken away within the run, or a change to the recorded world, `node_modules/`, the Mac's tools or
a file of the product's that git does not track, which no run reads.
`copies.sh build` and `pin-images` refuse while a simulation reads `work/`, naming it (`live.ts`); a run that was killed
holds nothing.

The state folder keeps the newest few checkouts (`sim/product/`) and openings: making one takes away the older, and
the checkouts of any other built baseline, but none a running process reads, and no checkout used in the last day.
`sim/runs/` and `sim/worlds/` are never pruned.

Every factory campaign that stands on the scan dispatched after the baseline's opens alike: the reset's push, the scan
with no state, the scan after it. The first to run that opening keeps it (`scenarios/opening.ts`, in the state folder's
`sim/openings/<key>/`), and every later campaign on the same ground starts from a copy of the simulation as it stood
once the second scan was in, at the same virtual times; campaigns that start together run one opening between them,
the rest waiting for it. So a factory test alone takes about two minutes once its opening is kept (the watch, then the
scan that confirms the merge), and the first after a change to the code under test or the simulation about three more.
An app's run takes three to six minutes on a busy Mac, half an hour of virtual time. The tests with a flow of their own each run an opening of their own and scan more: batch D about thirteen minutes, 31 about three and 32 five, 40 about ten, and 35 and 37 to 39 five to seventeen on a busy Mac. `make sim` runs every scenario
file side by side, the factory's sharing one opening: about twelve minutes in all. `SIM_PROFILE=1` writes where a run's real time went
(`profile.ts`) beside its verdicts, as `profile.json`.

Whether the simulation fails on a fault it should catch is `mutants.ts`'s, by hand: each patch of `mutants/` is a
fault put in the code under test on purpose (a past fix put back, a guard taken out), with the tests that must fail on
it; `node mutants.ts [--jobs <n>] [<mutant>...]` runs each on top of the code under test (`SIM_MUTANT`) through
`scenarios/only.test.ts` (`SIM_ONLY`, a few tests by id), or for the app's tests the scenario file they share
(`run.ts`'s `OWN`, `SIM_APP_CHECKOUT` as for any app run), and says whether each was caught. One whose header has a
`Missed` line, which says why no test of the simulation catches it, must be missed. The command exits 0 only when each
ended as its header says. `--list` names them.

## How it is joined, and why

**Which code runs.** Every scenario runs the code under test with the copies' names, everywhere. `baseline.ts` takes
this checkout's diff against the `main` it starts from (tracked files as they stand, the harness's own folder left out,
as the copies never run it), renames it as `copies.sh` renames a baseline (`bin/rename.pl`, then `bin/cluster.pl`; the
lockfile as it is), and commits it on the factory's built baseline, dated as the baseline is, so one diff is one commit.
A baseline built with the change as its local patch, as a pass's is, has that patch taken out first (`localSetUps`), so
the code judged is the checkout's as it stands, whatever the baseline was built with.
That checkout, its dependencies installed from pnpm's store alone, is kept in the state folder's `sim/product/`, and is
both what the fake GitHub's factory repository is made from and what the simulation's own process loads (the GitHub
worker, the line), so the workflows, the worker and the catalogue all name the copies and the scratch App. A diff that
does not apply to the baseline is refused, naming the files: build a baseline from the `main` the branch starts from.

**The checks.** The runner runs every workflow a scenario's events start, and stubs the jobs `runner/stubs.ts` names;
each stubbed job's conclusion is the scenario's verdict (`orchestrator/checks.ts`), and the runner posts its check, so
every required check is posted once, by the job that posts it on GitHub (`orchestrator/checks.test.ts` holds the
rulesets' required checks to the workflows' jobs). A stubbed job takes the virtual time it takes on GitHub's runners
(`CHECK_MS`, read from the GitHub worker's logs of the harness's runs), asleep in the loop (`EventLoop.sleep`), which
moves the clock past work that only sleeps; `check.yml`'s `kind` and `platform.yml`'s `which` run for real, so a deploy
or a manifests change skips what it skips there. A factory pin pull request's checks are in five or six minutes, a
deploy's in two, and the merge queue's as long after, and a build of our images takes five (`BUILD_MS`): a deploy comes
some quarter of an hour after its move merges, as the harness records it, and the gate judges every pull request of a
scan before the first of them merges. Each event's runs are one piece of work to the loop, and the runner says which of
its work runs side by side (each run, job and matrix combination, and each wait on them or on a concurrency group's
turn): the piece is asleep only once every strand of it sleeps, waits or has ended, so a run doing real work (the
gate's), or a real job beside a stubbed one asleep (`kind` before the checks that need it, the lockfile scan beside
them), holds the clock however many jobs sleep, no virtual time passes inside it, and a link it is given good for a
minute is good when it follows it. The lockfile scans, `pull-request.yml` and `review.yml` run for real, and take no
virtual time, and a run of the same code follows the same timeline however slow the Mac is. One stubbed check is more
than a verdict: a release's or a deploy's `lint, types, tests` stands on its base's run in the merge queue, as its
script does (`standsOnBase`), so the first deploy pull request after a reset, on the baseline force-pushed, is red
until the worker runs its checks again on a `main` the queue made, as on GitHub.

**The opening kept.** A kept opening is the simulation as it stood once the second scan was in, everything the opening
changed, each part giving its own as plain data (`snapshot`) and taking it up again (`restore`): the fake GitHub's
records, its bare repositories, its tokens and the Apps' keys; the runner's runs and Actions' caches; the world; the
images built, and the builds and Argo CD's syncs still under way; the stubbed checks' counts; the workers' logs; and
when each of the loop's entries was to run next. A campaign taking it up starts at the opening's own start, so what
the start writes (the level and the line in the store, the cluster deploying `main`) is written at the same virtual
time, takes the rest up, and moves the clock to where the opening ended: from there it runs as the first did. It is
kept only where no workflow run is under way, no stubbed check asleep, the store holds nothing the opening wrote, and
no app workers run. Its key is everything the outcome could depend on: the product's commit (the code under test on
the baseline), the app's baseline, the world's bytes, every file of the harness's own code, the Mac's Node, git and
mise tools, and the campaign's settings that reach the opening. `github/snapshot.test.ts` holds the fake GitHub to
giving back what it was given, and every field a part of it keeps to its snapshot, or to why it is not kept.

**What the fakes keep.** A fake answers from what it worked out only where nothing it was worked out from can have
changed. Git's answers about commits named by their sha are kept (a commit never changes), and a listing's commits are
read in one `cat-file --batch`; a ref is read from the bare repository's files as git reads them, and asked of git
where a file does not say it plainly (`github/git.test.ts` holds each answer to git's). npm's document of a package is
kept until the package changes in the world or the clock reaches its next release. The world's advisories are indexed
by package, the index made again whenever the world puts a new list of them in place. Every Node process the
simulation starts shares Node's compile cache, which checks each entry against the file's own bytes.

**A job's sandbox.** A job that holds a secret (`scan`, `pins`, `move`, `review`), and `prove`, installs its tools with
`scripts/locked-tools.sh` and runs each in `scripts/sandbox.sh`. Both scripts run here by their own code, from the
job's checkout, and only what they call of GitHub's machine is stood in for. The runner's `bash` (`runner/shims/bash`)
puts a folder of the job's in place of `/opt/factory-tools`, which the Mac's user cannot make, and the shims of
`runner/shims/machine/` before every other, for these two scripts alone: so `uname` says `x86_64` to the script that
picks a download, and the Mac's own to every other tool.

- A download (`world/tools/locked.ts`) is an archive of the real one's shape, which holds a stand-in where the tool
  would be: a script that runs the world's fake (mise, pnpm, Helm, cosign, crane, Trivy) or the Mac's own install of
  that version (Node, kustomize, yq), or the job's own version where the Mac lacks it. The checksum locked is held to
  the one the world has of the real download. The world has none of Helm's and mise's, nor of a release it has not
  recorded, and takes the locked one as right.
- `systemd-run` (`runner/systemd-run.ts`) starts the command with the variables `--setenv` gives, after a `sudo` that
  drops what `--preserve-env` does not name, and with the simulation's own: its clock, gateway, preload, proxy and git
  repositories. So a variable a step forgot is missing as it is on GitHub. The command starts in an empty folder that
  stands for its private `/tmp`. What it leaves running is killed, at its limit too, which is real time.
- It refuses, before the command starts, a path of the job's on its command line or in a variable that no `--read` or
  `--write` names, a tool `locked-tools.sh` did not install, a user nothing made, and a property it does not know.

What this cannot show, and only a run on GitHub can: that the sandbox holds. There is no second user, no namespace and
no systemd, so a command that looks for a file, a process or a socket it was not given finds it; `--read` keeps nothing
from being written, and a file's owner never changes. Nor does it show that systemd takes each property, that a real
download unpacks to a tool that runs on Linux, or that a tool is content with what the sandbox leaves it.

**Toolchain moves.** mise downloads nothing. A job runs the Mac's installs of the versions the baseline pins, and after
`jdx/mise-action` (or `locked-tools.sh`, above) those its checkout pins, where the Mac has them (`macTools`,
`runner/environment.ts`); a run stops at its start when the Mac lacks the baseline's Node or pnpm. `mise exec
<tool>@<version>` runs the world's shim for a tool the world answers for (pnpm, Helm…), whatever the version, and for
any other tool (Node, k3d) the Mac's own install of that version, put first on `PATH`; a version the Mac lacks fails,
naming it, rather than running another in its place (`world/tools/mise.ts`). The workflows' only `mise exec` of a
version is pnpm's; a move of Node or k3d (14b, 29, 30) is made by `mise lock`, which the world answers from its
releases, and the steps after it run the tools the job has. In a sandbox mise is run for `mise lock` alone, and pnpm is
the one `locked-tools.sh` installed. pnpm's move runs `pnpm self-update`, which fetches the release's tarball from npm
whatever the store holds: the world's npm serves pnpm's tarballs alone, which the recording keeps, each release of the
major a checkout's `packageManager` names from it on (`world/record/tarballs.ts`, which adds them to a world already
recorded too).

**Bash.** GitHub's runners have bash 5; this Mac has only `/bin/bash` 3.2, and neither mise nor Homebrew gives it
another. The runner runs every step on 3.2, and the drift test refuses any step that runs for real (here, or in the
app's baseline), and either script of a job's sandbox, that uses what bash 4 or 5 added (`runner/bash.ts`), so the steps
stay within what both run alike.

**Environment secrets in a called workflow.** GitHub's documentation for reusable workflows: a job of a called
workflow that names an `environment` gets that environment's secret only if the caller passes it, by name or with
`secrets: inherit` ("The caller workflow must still pass the secret"); a secret the caller does not pass is empty, with
no error; and where an environment's secret has a repository secret's name, the environment's wins. The runner does
exactly that (`runner/runner.ts`, a called workflow's secrets), and the workflows pass `SCAN_STATE_KEY` and
`REVIEW_APP_PRIVATE_KEY` by name for it. Which repository's environment a called job reads when the workflow is in
another repository the documentation does not say; the runner reads the caller's, the repository the run is in.

**GitHub's command line.** The real `gh` is a Go binary that honours only the refusing proxy, so the runner's own `gh`
(`runner/gh-cli.ts`) answers `gh api` and `gh run download` from the fake, and `gh auth token` from its environment, as
the workflows and the harness's forge call them.

**The app's runs.** An app's move is the App's, as the factory's is (`app-campaign.ts`): the app's scan's pins job makes
it, and the GitHub worker's pin watch opens it and its pin queue queues it, each taking the run's tests' moves by name
(`PIN_WATCH_ONLY`, an app move named `<app copy owner/repo>:<name>`, `watchName` in `../core/state.ts`). The worker then
opens the app's deploy pull request for the build of the merge, and queues it, as every commit it deploys is a merged
App move or the deploy watch's own deploy: the baseline's pin commit (`orchestrator/pin.ts`) is one, recorded on the
fake GitHub as the App's deploy pull request the gate passed as an exact pin (`recordDeploy`), as `copies.sh
pin-images` makes it on the real copy (`../bin/deploy-pin.ts`). W6 starts at Supervised with the line never started, and
takes its staging's acts as the harness does, the move added to the merge queue as Martin and the line's controls as
his (`../core/deploy-held.ts`), so its deploy's holds are the store's, the level reader's and the worker's queue's own. The dependency sense, triage and the line run in the simulation's own process, each the product's own
(`orchestrator/app-workers.ts`), on the run's store: the sense reads both repositories and appends its day; triage and
the line take no signal of a move; the line runs with new work off, and any step it started would need a model and
fails, saying so (`orchestrator/line.ts`). What the cluster deploys is the simulation's own: the image's revision from
its label in the world's registry, and the cluster's Rollout and canary. The app copy calls the factory copy's
workflows at the commit the code under test is, its `main` one commit past it, the app's own code under test
(`SIM_APP_CHECKOUT`: that checkout's diff against baseline.env's `APP_FROM`, renamed and its tests left out, as the
factory's) and a test's own set-up (`staged/app-<name>/`) committed on the app (`baseline.ts`'s `appSides`). The
factory copy, at rest, has its scan dispatched once, as the sense reads both repositories. The app's checks, its build
and Argo CD's sync of it take the app's times, which the harness's runs show (`APP_CHECK_MS`).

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

**A test's own baseline.** X2 stands on `staged/factory-x2/`, which `simBaseline({ staged })` builds from the
harness's built baseline. Its world is the shared baseline's recording, which answers every npm request ejs's move
makes, but whose advisories hold none of ejs's, as that baseline has no ejs: the two the staged patch names are put
in, as Trivy's database has them (`scenarios/factory-X2.test.ts`).

**Young releases (35, 37 and 38).** Each stands on the world recorded for the baseline in use, from the time it was
recorded, with real packages pinned at real releases and the releases after each pin the simulation's own: the recorded
ones are taken out, and one is published three days old (35's, and the fix of 37 and 38 that waits) or eight (the fix
that has waited) (`young.ts`'s `stageReleases`). The checkout installs offline from the Mac's pnpm store, so a pin is a
release the store holds (`PINNED`; `pnpm store add <package>@<version>` puts back one it lacks), and its lockfile entry
is written from the world's record of it, as pnpm writes one of a release with no dependency (`young.test.ts`). A
published release is only resolved, by the pin step's and the gate's pnpm, which write the lockfile alone, so its
manifest is all they need. The pick is `../bin/young.ts`'s over the world's npm at the clock (`pickOn`), and its set-up,
`99-young`, is written against the built baseline. Each line is `../bin/young.ts`'s verdict on what the simulation
reads (`scenarios/young.ts`). 35 stands beside test 15's campaign, watched until the pin watch's pass has opened what it
opens, and judges its own line alone (`heldVerdict`); 37 and 38 are the core's line and `movedVerdict`'s.

**A run's start.** A factory campaign starts when its world was recorded, unless a test names a later time (21). An
earlier one is no start: npm would not have what the baseline pins by then, so the run refuses it, naming each such
entry of the lockfiles (`refuseUnpublished`, `world/hosts/npm.ts`), and a chart repository that writes its index again
whole, dating every version then (Kyverno's), would serve no version at all.

## The contract between the parts

These are fixed; a part changes one only in step with the others.

**Hosts.** Every fake that answers HTTP is a `HostHandler`, `(request: Request) => Promise<Response>`, registered by
the host it stands for (`api.github.com`, `registry.npmjs.org`, `ghcr.io`, …). In the simulation's own process the
router calls the handler; a child process reaches it through the gateway (`runner/gateway.ts`), an HTTP server on
127.0.0.1, by the request's original URL in the header `x-sim-url` and the run's token in `x-sim-token`. A host with no
handler is refused with a 599 that names it. A handler for a host that gives no answer at all throws `NoAnswer`
(`ports.ts`'s `NO_ANSWER`), which nothing between it and the client answers for: the gateway drops the connection, and
the in-process router fails as `fetch` does on a dropped one. The fake GitHub drops a request a scenario names
(`dropWhere`, by the request and its caller) the same way: 8a's run drops the first each of the app's move jobs makes.

**Time.** One `SimClock` (`orchestrator/clock.ts`): `now(): number`, moved only by the event loop. Every fake is given it
and never reads `Date.now()` itself; in the simulation's own process `Date` reads it too (`fakeDate`), so the real time
is taken from `performance` where a part needs it. A child process gets `SIM_CLOCK_OFFSET_MS`, the virtual time less
the real time as it starts, and the preload moves its `Date` by that. A request through the gateway is never given up
on a timeout its caller set in real time (`AbortSignal.timeout`), as the fakes answer at the virtual time it was asked:
a slow Mac is never taken for a slow host. A commit the fakes make is dated by the clock.
npm's answers are the world's own, in virtual time, never moved: pnpm is given the clock's time as its
`--config.reference-time`, so it reads each release's age as the simulation says it is.
The run's store reads it too (`orchestrator/store-clock.ts`): its database's `search_path` puts a schema of the
simulation's with its own `clock_timestamp()` and `now()` before `pg_catalog`, each default that stamps the time calls
them, and the loop moves their time with the clock (`EventLoop.onMove`), so what Postgres stamps and what the product's
queries ask it are the virtual time, as `Date` is: the harness's reads of the store compare its stamps with a scan's
time, which a store on the Mac's clock would make nonsense.

**Git.** `github/` keeps repository `owner/name` at `<run>/git/owner/name.git`. A child process reaches it by
`https://github.com/owner/name` through `GIT_CONFIG_COUNT`'s `url.file://<run>/git/.insteadOf=https://github.com/`, and
`GIT_ALLOW_PROTOCOL=file`. A command in a sandbox has the same rewrite from the file `GIT_CONFIG_GLOBAL` names, as
`sandbox.sh` gives it a `GIT_CONFIG_COUNT` of its own.

**Events.** `github/` says what happened as GitHub's webhook events (the payload Actions puts in `GITHUB_EVENT_PATH`):
`push`, `pull_request`, `pull_request_review`, `merge_group`, `workflow_run`, `workflow_dispatch`, `schedule`. `runner/`
listens, and starts the workflows each triggers; it records each run, job and artifact in `github/` through its methods,
so they are read back through the API as GitHub's are. `github/` also says each job as it starts and ends (`onJob`),
which no webhook here does, for a scenario that changes the world for one job alone (40's silence, the pins job's;
8a's dropped request, the move job's).

**Tokens.** `github/` makes every token: the App's installation tokens (the worker's), a job's `GITHUB_TOKEN` with the
permissions its workflow and job name, and a login's (Martin's, Dependabot's) for a scenario's own acts. Each request
is checked against its token's permissions and the rulesets, as GitHub checks them.

**Repository names.** The scratch copies' (`the-roganator/cv-software-factory-scratch`,
`the-roganator/cv-worlds-worst-website-scratch`), as the harness's baselines name them, so the catalogue, the baseline
and the verdicts are the harness's own.

## What each proves alone

TESTS.md, "In the simulation", names each test that the simulation or the harness proves alone, and why. The core's
`proof` holds the same for each test.
