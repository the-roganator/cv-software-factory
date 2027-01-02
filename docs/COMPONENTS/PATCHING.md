# Patching

How the factory keeps what both repositories run and pin patched and up to date. Part of the [factory plane](README.md#factory-plane); [the patching diagram](../architecture/patching.html) follows one move from advisory to cluster.

A **move** is one pin (a package, an image, Node, a tool, a chart, k3s) going from what it pins to a target, in one repository, with every place that pins it. A finding is evidence; a move is the unit of work. A **routine update** is a move that clears no finding ([terms](../TERMS.md)). The checks decide what merges, not a pin's name, its kind or the reason it moves ([ADR 0026](../architecture/adr/0026-the-daily-scan-decides-every-move.md), [ADR 0027](../architecture/adr/0027-what-merges-without-the-owner.md)).

## The rules

1. **One list.** Each kind of pin answers one question: the releases it could move to, newest first, each with a date its publisher did not write. A package's is npm's publish time; k3s's, GitHub's publication; a tool's, the later of that and its newest download's upload; Node's, its release index's; an image's digest and a chart's version, the scan's first sight of it ([deadlines](SECURITY-SCANNING.md#deadlines)).
2. **One wait.** A release can be moved to once it is seven days old, whatever it clears and whatever its major (`waitDays`, `policy/vulnerabilities.ts`). pnpm's `minimumReleaseAge` and mise's `minimum_release_age` say the same in both repositories, so one wait holds the App, CI, the coder and Martin. A younger release gets in only by a line in `pnpm-workspace.yaml` that names it and says why ([waits](SECURITY-SCANNING.md#waits)).
3. **One target.** A pin moves to the newest release that has waited on the major it is on, and to the next major only once its own has nothing newer. The scan names the target exactly. A package only a parent brings in is the exception pnpm forces: pnpm picks its version, and the pin step refuses the move unless every copy reaches its own line's fix.
4. **A finding changes the urgency, never the target or the wait.** It gives the move a deadline and puts it first. The day a Critical's fix is released, an issue tells Martin the release and the day the App will move to it.
5. **Never to a worse release.** Where a pin has findings, the scan tries its one target. One that clears none of them is still moved to, as a routine update, where it is no worse than the pin; where it is worse, the pin is listed as waiting until a newer release has waited.
6. **Everything listed moves.** No pin is left alone by name. Two pairs are held by a check, not a list: `check.yml` fails unless flagd's FeatureFlag definition is the API version flagd's `go.mod` names at its pinned tag, and `@types/node` follows the Node major `mise.toml` pins.
7. **One way to make a move, in both repositories.** The scan's own run makes it, the App opens the pull request, which names the scan's run and the moves it carries, and the review gate makes exactly those on `main` and compares bytes. Only the App's pull request passes as a move. In the app, the deploy that runs only the App's moves is the worker's to queue, as the level and the line's stop allow; any other deploy is the line's. What the App cannot write (a workflow's pin) and a line no longer built are issues.
8. **Two pull requests for a file at most.** One for what merges by itself: the moves that clear a finding, or on a day with none the App can make, the routine updates; a fix the pin step refused does not hold them back. One for what waits for Martin. A file's routine updates share one pull request, so one whose checks fail holds up the rest of them, and no fix.
9. **A major waits for Martin at Guarded,** unless it clears a Critical, and merges by itself at Lights-out. A major is where state may not survive the move, which no check on a pull request sees; a Critical left open costs more than that risk.
10. **Dependabot is a second look.** It proposes what the scan does not list: the actions and the dev container. A security pull request of its that stays open, with no move or wait of the scan's to explain it, means the scan missed something, and the review gate's hold says so.
11. **One sealed file decides.** The day's moves are in the scan's sealed [state](SECURITY-SCANNING.md#the-state). `moves.json` is their public view, and nothing acts on it.

## The moves

The daily [vulnerability scan](SECURITY-SCANNING.md) works out each day's moves (`apps/factory/src/vulnerabilities/moves.ts`), a pure function of its findings and of the pins that are merely behind. Each move has its pins, from and to, what it clears and leaves by severity, its earliest deadline, and its **lane**, which says who makes it: `worker` (the App's pull request), `cluster` (k3s: the App's pull request, then `make upgrade-cluster`), `issue` (a workflow's pin, which the App may not write) or `none` (a line no longer built). A pin with no move that has a fix it is waiting for is listed as **waiting**, with why: its target has not waited, or is no better than the pin ([moves](SECURITY-SCANNING.md#moves)).

## The pin watch

The GitHub worker's [pin watch](GITHUB-WORKER.md#pins) makes the moves of both repositories, from the day the scan sealed:

- **What a pin's line writes** (an image's tag and digest, a chart's version, k3s's release), the watch writes itself, through [the pin guard](GITHUB-WORKER.md#the-pin-guard), which lets the commit change that span of that line and nothing else.
- **What it does not** (a lockfile's package, Node, a tool mise pins, an image that brings Node or Playwright's library), the scan's own `pins` job makes with [the pin step](SECURITY-SCANNING.md#the-pin-step), in a job that holds none of the App's keys, and the watch commits those files whole.

Each pull request is the day's moves at a set of files, on `factory/pin/<files>`, and its description names the scan's run and those moves. The review gate makes them again on `main` and compares every byte ([a move](APPROVAL-ROUTING.md#a-move)), and passes the pull request as `move`, or as `major` where one crosses a major and clears no Critical. The worker adds it to the merge queue when Martin's autonomy level queues that rule and the line is not stopped ([the worker's part](APPROVAL-ROUTING.md#the-workers-part)).

Martin stops a move in five ways, and each holds ([ADR 0027](../architecture/adr/0027-what-merges-without-the-owner.md)): changes he asks for hold it at the gate, at every head; a stopped line queues no move; a head he takes out of the queue stays out; a pull request he closes is not opened again until the target of one of its moves changes or another move joins them; and a move he reverts on `main` is not made again until its target changes, with one issue saying so.

## The dependency sense

`factory patching` (`apps/factory/src/patching`), a worker of its own in `factory`, connecting to the store as its own role, `factory_patching`. It sends nothing and acts on nothing: it records what is, for the console and the alerts. As it starts, and an hour after each pass ends, it:

- asks the GitHub worker, through [its door](GITHUB-WORKER.md#the-senses-door), for both repositories' moves and for the pull requests and issues that carry them (`pulls`);
- lists the images every pod runs, its init and ephemeral containers too, by the reference its spec names and the digest its runtime resolved, in every namespace but two ([below](#the-namespaces-it-reads));
- compares the two, and appends the day as one event, `patching.read`, when it differs from the last, or when the last is 12 hours old though nothing changed (`KEEP_DAY_HOURS`), so a quiet day reads apart from a sense that has stopped ([`PatchingSenseStale`](ALERTING.md#moves)).

A read that fails appends nothing, logs which read failed, and is tried an hour later. One refused at the worker's door, or by the store (`ECONNREFUSED`, as while a deploy restarts the worker beside it), or that the worker cannot answer yet (`not-read-yet`), is tried again fifteen seconds later, up to some five minutes, then counts as a failure. `--once` exits 0 for a day read, 1 for a read that failed, and 75 for a pass refused or one that waits for a row to settle.

### The day

`patching.read` (`packages/events/src/schemas.ts`) holds, for each repository: the scan's run it was read from, when the scan judged its moves, why the run failed by its own totals, its totals and moves as the scan's public view gives them, a lockfile move's package, with the mark its pull request's description names it by (both of which the public view withholds; a day stored before the mark was kept has none), what waits (a lockfile's pin marked, which the public view leaves out, as `moves.json` does), and `pulls`: every pull request and issue that carries one of its moves, open or settled in the last 28 days, with the review gate's rule at its head, its required checks (each failure by its name and run, never its log), whether it is queued and why not (`PATCH_HOLDS`, `PATCH_ISSUES` and the pin step's refusal kinds in `packages/events/src/vocabulary.ts`). Nothing of a pull request's title, body or comments is copied. The public view of a day leaves out a lockfile's package, and keeps of a pull request or issue that carries one only what it is and where it stands.

Only the sense's role appends it, by a restrictive policy every role's insert must meet (`0050_patching.sql`), so no worker that untrusted input had turned can write a day in which nothing waits.

### What the cluster runs that the list does not say

Each is a row of the day, with no target, since each means the list or the cluster is wrong (`apps/factory/src/patching/compare.ts`):

- **`unscanned-digest`**: a container runs a reference the list has, at a digest the scan never read: a tag pushed again since the scan, or since the pod pulled it.
- **`unlisted-image`**: a container runs an image no item of either repository names, or one they name at another reference while every reference they list of it runs.
- **`not-running`**: a pin `main` holds that the cluster does not run yet, while it runs another reference of the same image: Argo CD after a merge, or a k3s move not yet applied.

A rollout or a scan in flight makes `not-running` and `unlisted-image` rows for a while, so a new row of either is reported only once it has stood half an hour (`SETTLED_MS`), but for an `unlisted-image` whose repository no item names, which is no rollout's; until then the pass appends nothing and reads again in five minutes. A reference is compared by its repository, normalised as Docker does, then by its digest, or else its tag. With a repository's list missing, the cluster is not compared (`compared: false`).

### The namespaces it reads

Every namespace but two, which `PATCHING_NAMESPACES` lists and the RoleBindings bind; a test holds the two together, and fails for a namespace `deploy/` renders until it is in one or named as left out.

- **`red-team`**: only the red-team harness's two attack pods, each held by admission to one of two images.
- **`scoreboard`**: the answer key's namespace, where no role of ours is bound but the line's list of its Events.

Admission control admits only images `build.yml` signed, and third-party images by digest, in both ([ADR 0010](../architecture/adr/0010-admission-control.md)), so an image the list does not have cannot run there.

### Its fences

- **The GitHub worker's reads, and no action.** The sense asks the worker's door on a port of its own (8083), which serves `moves` and `pulls` and nothing else; a NetworkPolicy opens it to the sense's pod alone.
- **Pods, listed, and nothing else.** Its one right is the ClusterRole `patching-lists-pods`, bound by a RoleBinding in each namespace it reads (`deploy/base/patching-reads-pods`).
- **Its own role.** `factory_patching` appends `patching.read` and nothing else, and reads only its own events. Its password is in `postgres-patching`.
- **Its NetworkPolicy** gives it the store, the collector, the API server and the worker's door, and takes nothing in.

[On the host](../ON-THE-HOST.md#the-dependency-sense) has the commands for one pass.

## What Martin sees

What Martin sees of patching comes from the sense's last day alone, which says when it was read ([the console](CONSOLE.md)):

- **Patching's sheet** draws each move from its pull request or issue. What waits on him is grouped by what he does: Yours to approve (a major the level holds), Held by you (changes he asked for, a head he took out of the queue, a move he reverted), Tried and stopped (no release better than the pin, checks failed on every try, a refusal of the pin step's that asks something of him, a branch someone else holds) and Yours to do by hand (a workflow's pin, k3s, an image no scan read, a line no longer built). Then what moves by itself, a refusal that a later day's scan makes good among it (`ASKS_NOTHING`), then what was done in the last 28 days. An opened row says why it waits, one way forward on GitHub, and what happens if it is left.
- **Needs you** has one Patching card at most, which counts the groups and gives the first deadline. A routine update that waits is a row, not a card.
- **His phone** hears of a move, never of a finding: a new fix of a High or a Critical, a deadline within a day or past, a move tried and stopped, and a sense or a scan that has stopped ([moves](ALERTING.md#moves)).
- **A visitor** reads the same sheet but never a vulnerable lockfile package: its row reads as a package in that repository's lockfile, with its deadline and no number.

## Trying a move before a push

- **`apps/factory/test/patching/path.test.ts`** carries each kind of move the scan can make of the app through the real code of every step: the scan's judgement and moves, the sealed state, the worker's read, the pin step, the guard and the review gate.
- **`node scripts/rehearse-pin-moves.ts --moves <moves.json>`** runs the pin watch itself on a day's public view, in a repository of its own, and gives a row for each pull request it would open, with the files it changes and the tests that fail on it that pass on the base. It makes only what a pin's line writes: the pin step's moves are rows it does not make. `--branches` rehearses the pin branches origin has.
- **The rules** hold the scan (`apps/factory/test/vulnerabilities/history.test.ts`) and the GitHub worker (`apps/factory/test/github/pin-history.test.ts`) over any history, in `make check`. `HISTORIES=20000` tries that many of each, on another seed. They ask what a history leaves: nothing merged that should not be, each of Martin's stops kept, no finding shown as fixed that is open, and every pull request queued or saying why not, at a head the worker knows once the next daily scan is read. What that scan mends by itself is no fault, and a restarted worker may wait, run checks again or word a wait otherwise than one that never restarted.
- **The simulation** (`make sim`) runs the patching tests in minutes against a simulated GitHub, registries and cluster. It and the rules prove a change to patching.
- **The patching harness** runs those tests on scratch copies of both repositories and a cluster of their own, once for a body of work, before its pull request opens (the `patching-harness` skill).

## Budgets

Patching's files have budgets: each file's lines, its longest and its most complex function, as Biome measures them, and its longest block of comment (`policy/budgets.ts`, code-owned; `node scripts/budgets.ts` prints them). `scripts/budgets.test.ts` fails `make check` when a number rises above its budget, and when a budget is looser than the code, so a budget only comes down.
