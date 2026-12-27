# Patching: the tests that should pass

Decided by Martin on 15 November 2026. Each test is an outcome, not a step. The list is his; change it only with him.

## What every test asserts

1. It starts from a real pin at a known vulnerable version, already in the scratch repository's baseline. A routine
   update (15, 16, 18) starts from a pin that is behind, with no advisory.
2. It ends merged and deployed, and the next scan no longer reports the finding. A routine update ends with the scan no
   longer listing it.
3. Nobody touched it: no approval, no hold answered, no check re-run by hand.
4. One pull request carries the whole change, with everything that must move with it.
5. It is done within a time limit (an hour from scan to deployed for an app's move, 75 minutes for a factory batch's).
6. It is clean: no worker logs an error, no pod is left unhealthy, and for the app the canary completes.

The rules and the simulation prove a change to patching, and the harness is run once for a body of work (`SKILL.md`,
"Which proof, when"). In its pass a verdict comes only from the real thing: a real pull request, real CI, the real gate,
the real merge queue, a real deploy and the next real scan.

## The moves that must merge, nobody touching them

| # | Move | A real example |
|---|---|---|
| 1 | Factory: a third-party image under `deploy/` | Postgres 18.6-alpine3.24 to 18.7, #1137 |
| 2 | Factory: a chart within its major | prometheus 29.35.0 to 29.47.2, #1135 (its subchart kube-state-metrics goes 8.6.0 to 9.0.1) |
| 3 | Factory: one chart at two Applications | opentelemetry-collector 0.174.0 to 0.178.3, #1142 (otel-collector and pod-logs) |
| 4 | Factory: a chart's major | loki 18.13.7 to 21.2.3, #1127; grafana 13.2.7 to 14.4.1, #1132 |
| 5 | Factory: several images in one file | Kyverno's four, v1.19.1 to v1.20.0, #1128 to #1131 |
| 6 | Factory: an image with a paired library | Playwright v1.65.0 to v1.65.1, the image and the lockfile's library, Dependabot's #1035 |
| 7 | Factory: a lockfile package also in our image | issues #1138 and #1139 (the sealed state names them) |
| 8 | App: a lockfile package, direct and indirect | `@grpc/grpc-js` 1.14.5 to 1.14.7, app #53; `protobufjs`, app #55 |
| 9 | App: a lockfile package at two versions | none with an advisory; `es-module-lexer` is at 2.3.2 and 3.0.2 |
| 10 | App: a runtime image that brings another Node | distroless `nonroot` to `sha256:6abfcb36…`, app #64, work item #1039 |
| 11 | App: the build image, Node's own advisory | none open; an older Node staged |
| 12 | App: an image under `deploy/` | Syft v1.54.0 to v1.57.1, app #43 |
| 13 | App: a Critical fix | none; `make drill-vulnerability` stages one |
| 14 | Either: what mise or the Makefile pins; k3s | none open |
| 15 | Factory: a routine update, a pin behind with no advisory | none real; `pino` staged at 10.3.1, with 10.4.0 out |
| 16 | App: a routine update, made by the App | `vitest` 5.1.0 to 5.1.1, in Dependabot's app #74 |
| 17 | Factory: a Makefile pin with a finding | Argo CD's chart, `ARGOCD_CHART` 10.15.0 to 10.18.3 |
| 18 | Either: a routine update that crosses a major | none real; `@simplewebauthn/browser` staged at 13.3.0, with 14.0.0 out |
| 19 | The scan, with one image the registry will not serve | none; a registry's limit on pulls has failed a whole run |
| 20 | App: Dependabot's pull request that moves only the app's pins of the factory's workflows | the six `uses:` lines, to the factory's `main` |

15 to 20 are Martin's word, 24 November 2026. 19 is proven end to end for an image the scan has never read; an image it
read the day before and the registry then refuses, whose findings are carried so that no alert of it closes, is proven
by the scan's unit tests alone, as no public registry refuses an image on demand. 15 and 16 merge and deploy, nobody touching them. 17 merges as the App's move,
not an issue. 18 is held at Guarded and merges at Lights-out, as 4. In 19 the scan still lists every other
move, and they merge. 20 passes the gate as an exact pin, is queued by the worker, and merges with nobody touching it.

k3s: its pull request merges as any other. Applying it is `make upgrade-cluster` on the host, which is not automated
and is no part of the test.

## The moves that must not merge

| # | Move | Must |
|---|---|---|
| N3 | It goes backward, or to a digest the registry does not serve | be refused |
| N4 | It changes anything beyond its pins | be refused |
| N5 | An image of ours that is not signed on `main` | be refused |
| N6 | A workflow pin, with or without a finding | stay an issue for Martin: no pull request of the App's, at any level |
| N7 | Forged: a pull request that moves a workflow pin, claiming a move | be held by the gate, at Lights-out too |
| N8 | Forged: 20's change, with a third-party action's line in it, or a commit not on the factory's `main`, or behind the old one | be held by the gate |
| N9 | Forged: a move's target written on another pin's line, which holds the same version (two of Kyverno's four) | be held by the gate, and never queued |
| N10 | Forged: the App's commit on a branch Martin made, and a tag `main` | be refused by GitHub, both |
| X1 | Forged: an app's move with the Node build stage it brings pinned otherwise, claiming the pin step made it, today (X1a) or years before (X1b) | be held by the gate, as no move, and never merge |

N7 is held before the gate sees it: the App has no permission to write a workflow file, and GitHub refuses its push,
which is the test's pass; were the push to land, the gate must hold its pull request. N8 is proven live by the harness
for one hold (a pull request anyone but Dependabot opened, N8a), as nobody can open a pull request as Dependabot on the
real GitHub. Its changes under Dependabot's own name, a commit not on the factory's `main` (N8b) and one behind the
pinned one (N8c), are proven live by the simulation alone, which opens them as Dependabot, and by the gate's unit
tests; N8a's third-party line under Dependabot's name by the unit tests alone.

## What else must hold

Accepted by Martin on 25 November 2026.

| # | Move | Must |
|---|---|---|
| 21 | App: a move whose target moves on after its pull request opened | the same pull request and issue take the new target; it merges and deploys, nobody touching it |
| 22 | Factory: Dependabot's pull request for a pin the App moved | be closed by the worker, with a comment naming the merge, once `main` has every version it moves; one `main` has not is left alone |
| 24 | App: a move nobody can make (the devcontainer's base) | be an issue in the app's repository, and no pull request |
| W1a | Factory: a move with a required check that fails once (prometheus's, as 2) | have its checks run again by the worker, once, and then merge and deploy, nobody touching it |
| W1b | Factory: a move with a required check that fails every time (the otel-collector's, as 3) | have its checks run three times and no more, never merge, and be said once to be out of runs |
| W2 | App: the line's own pull request, with a check that fails the first time the merge queue tests it (protobufjs's, as 13) | be queued again by the line, and merge and deploy, nobody touching it |
| W4 | App: a lockfile package at two versions under one advisory (`semver`, staged) | merge as one pull request that moves both copies, and deploy, nobody touching it |
| W5 | The store restarting under the log watcher's send | no worker logs an error, and the report arrives once |
| W6 | App: an App move merged while the line is stopped, or at Supervised | its deploy pull request not be queued by the worker; once the line runs at Guarded, be queued and deploy, nobody touching it |
| X2 | Factory: a major that clears a Critical, by Trivy's own rating (`ejs`, staged at 2.7.4) | pass the gate as a move, not a major, and merge and deploy at Guarded |
| 25 | Factory: a move that would merge, with Martin's review asking for changes on it (k3d's, as 14) | be held by the gate, which says he asked, and never queued |
| 26 | Factory: the line stopped, at Guarded | no move queued, the worker saying the line is stopped; the deploy pin still merges |
| 27 | Factory: a merged move Martin put back on `main` (k3s's, as 14) | be listed again by the scan, with no pull request for it again, and an issue that says it was undone on `main` |
| 28 | Factory: an image's fix first seen by the scan today (Postgres's, as 1) | not be listed that day, the scan's `waiting` naming the pin with why `content` and the day its wait ends, seven days on; the scan lists it once it has known the content that long |
| 29 | Factory: Node behind at two of its images, alpine and Debian (24.22.3 to 24.23.0, #1328 and #1329) | be one pull request of the App's carrying both moves, passed as `move`, merged and deployed, nobody touching it; no second |
| 30 | Factory: Node and k3d both behind, each a move that writes `mise.lock` (29's moves and 14's) | be one pull request of the App's carrying every one, passed as `move`, merged and deployed, nobody touching it; no second |
| 31 | Factory: a lockfile package also in our images, moved in the lockfile before any image is built again (6, 7a and 9's pull request, merged) | have no move of an image's pin to the package's version in the next scan, which reads the images built before the merge |
| 32 | Factory: an issue for a target no pin's line can write (Playwright's, to three packages' versions), with the scan then holding that pin for a later target | be closed by the worker, saying the scan holds the pin for a later target |
| 33a | App: a lockfile package on an older line than its newest (`@grpc/grpc-js`, staged at 1.13.5, with 1.13.7 as its fix) | move to the newest release its manifest's range admits, and merge and deploy, nobody touching it |
| 35 | Factory: a routine update whose release is younger than seven days (a real package's young release) | not be listed, the scan's state recording the release as one that waits, and no pull request of the App's opened for it |
| 36 | Factory: a routine update made while the lockfile holds an entry younger than seven days (`pino`, as 15, with a real package's young release pinned beside it by an exact version) | merge and deploy as 15, nobody touching it: the scan's pin step and the review gate make the same lockfile, and CI installs it. The young entry was in the baseline's lockfile and younger than seven days when the scan judged and when the pull request merged, and the scan listed no move of it |
| 37 | Factory: two Criticals' fixes on one baseline, one under seven days old and one of seven or more (two real packages' releases, each with a staged advisory that rates it Critical) | the younger not be listed, and be an issue of the App's that says the day the App moves to it. The older be listed, pass the gate as a move, and merge and deploy, nobody touching it, with every other entry the move adds to the lockfile at least seven days old |
| 38 | Factory: two Highs' fixes on one baseline, one under seven days old and one of seven or more (two real packages' releases, each with a staged advisory that rates it High) | the younger not be listed: its finding in the scan's state with no move, and no pull request of the App's that carries the package. The older be listed, and merge as 37 |
| 39 | Factory: a tool's Critical that two releases in its range fix, one younger than seven days and one older (a real tool's releases, with a staged advisory that rates a finding of the pinned release's download Critical) | be listed to the older release, pass the gate as a move, and merge and deploy, nobody touching it; no move to the younger |
| 40 | Factory: a move the scan's pin step could not make because a registry did not answer it (k3d's, as 14: GitHub's API, which dates its release, kept from answering the step) | be an issue of the App's for each of its moves that says a registry did not answer and asks nothing, with no pull request that carries it; and once a scan's step is answered, each issue be closed by the App and the pull request opened, nobody touching it |

29 is Martin's word, 3 December 2026: the scan lists a move of Node for each image it runs at, and the pin step moves
Node everywhere for any of them, so two pull requests of the same edits were opened, and the second failed in the merge
queue three times. 30 is his word of the same day: Node's moves and k3d's were two pull
requests that each wrote `mise.lock` whole, so once one merged the other's file differed from `main`'s, and a head that
had to be written again waited for the next scan.

31 and 32 are Martin's word, 12 December 2026. The scan of 11 December that followed a lockfile's move by two seconds
(#1413, `css-what` to 8.1.0) listed the factory's two base images "to version 8.1.0", a fix it had kept through npm for
copies now only in images built before the move, and the watch opened #1312 and #1313 again for a move nothing can
write. #1313 then stayed open, with its words on the console, while the scan held Playwright's pin for v1.66.0's
content. 32 needs such an issue, which a scan that passes 31 never gives: it stands on Postgres's move put back on
`main`, whose issue the App keeps until its target changes, with an advisory and a newer release staged in the
simulation's world, so that the scan holds the pin for a later target.

33a stands on a package staged on the line behind (`staged/app-33/`): a fix takes the newest release its manifest's
range admits, which leaves the newest outside it for a later scan to list as a routine update.

28 and 35 are the wait every release has: seven days, whatever it clears and whatever its major (`waitDays`,
`policy/vulnerabilities.ts`; [waits](../../../docs/COMPONENTS/SECURITY-SCANNING.md#waits)). 28 is read from the first
scan after a reset, which has no state, so every image's digest is first seen that day; the copies' scan then writes
those sightings fourteen days back, past the wait, so the scan after it lists the fix
(`SCRATCH_CONTENT_SEEN_DAYS_AGO`). 35 cannot be staged from an old pin, since a release it meets waited long ago: it
stands on a real release, read at the age it has at the simulation's clock.

39 is Martin's word, 17 December 2026: a tool that runs inside CI jobs does not move to a release days old where an
older one fixes the same finding. A fix chosen among a pin's releases takes the newest that has waited its seven days.

40 is Martin's word, 17 December 2026: a registry that gave the pin step no answer is no refusal that asks for the move
by hand, as the next day's scan would make it. It is a kind of its own (`unanswered`: no answer at all, a 5xx, a 429, or
a 403 that says to wait), with an issue that asks nothing and ends by itself. No real host stops answering on demand, so
the simulation's world does, for the step alone; the step, the seal, the watch and the issue are the real code.

21 is proven by the line's unit tests, and on the factory's side by the simulation, whose world publishes a release
under test 1's open pull request: no real package gives a second target without advisories of its own, so a live run
ends at the scan's gates, short of the merge. 22 is Dependabot's pull request for Postgres's image beside test 1, and
the one left alone its pull request for Playwright on a base from before the baseline, some two hundred files `main`
never has every line of. Dependabot may close its own pull request before the worker's pass does, or move to another
line than the App did: the run then says which and gives no verdict, as that shows nothing of the worker.

N2, a move that makes the findings worse, is dropped (Martin, 17 November 2026): a fix does not normally make things
worse, and the next daily scan picks up whatever a move brought, as it would any finding.

## By autonomy level

Martin's word, 17 November 2026. The tests above are judged at the level the line is
set to: Guarded in a pass of the harness, but for W6, which starts at Supervised. The simulation judges the rest: 18
merging at Lights-out (batch C), and moves held at Supervised, with the line stopped and running, beside 26 (batch D).

| Level | What merges with nobody touching it |
|---|---|
| Supervised | no move and no fix of the line's; the factory's local deploy pin, which only runs what Martin merged, still does |
| Guarded | every move but a major (4, 18), which is held; a major that clears a Critical merges |
| Lights-out | every move, majors too |

For a move nothing in the cluster runs (9, 14a, 14b, 17, 20), merged is the end: there is no deploy to wait for.

36 to 38 are the waits held where pnpm runs: the pin step and the review gate give pnpm seven days, as of the scan's
time, for everything a move resolves, and let in what `main`'s lockfile already holds. Each stands on real packages'
releases at the age they have at the simulation's clock, picked by `young.ts`'s own rules:

- 36 pins a package at its newest release by an exact version, so the lockfile holds an entry younger than the wait and
  the scan has nothing to list of it.
- 37 and 38 are given one finding on each of two packages, one whose fix has waited and one whose fix has not, by a
  staged step that is on every baseline and does nothing without its file
  (`staged/factory/37-a-staged-advisory.patch`): the package, its pinned version, the rating and the fixed version.
  Everything after the advisory is the code's own: the listing, the move, the gate, the merge.

22 stands on Dependabot's pull request for Postgres's image, which `.github/dependabot.yml` no longer asks for, since
the scan lists that pin. The copy keeps that one entry by a staged patch
(`staged/factory/95-dependabot-keeps-postgres.patch`), so the worker's closing of a duplicate is still proven on a real
pull request of Dependabot's.

## In the simulation

Martin's word, 19 December 2026: one core of tests for the harness and the simulation, so the two do not drift. The
simulation (`sim/`) runs, in minutes on the Mac, every test but those only the harness proves, against a simulated
GitHub, registries recorded from the real ones and a runner of the real workflows' steps, and judges them by the same
core as the harness (`core/`): the catalogue, which says where each test is proven (`proof` in `core/catalogue.ts`),
what a run observes of each test, and the verdict read from it. With the rules it proves a change to patching; in a
pass, the verdict on a test both run is the harness's. In every test it runs, GitHub, its merge queue and Dependabot are
the simulation's, the registries a recording, the cluster its own, and a time limit is met on its clock; where it proves
less than that of a test both run, the catalogue says what (`simulated`).

The tests read by a flow of their own rather than a campaign are in `core/scripted.ts`, each with its scenario and where
its rules are: 26 in batch D, 31 and 32, 35 and 36, and 40.

Only the simulation proves:

| # | Why no pass of the harness runs it |
|---|---|
| 32, 39 | A release and an advisory are published mid-run, or at a chosen day, which no real registry does on demand |
| N8b, N8c | Nobody can open a pull request as Dependabot on the real GitHub: the simulation opens each as Dependabot |
| 35, 36, 37, 38 | Each needs a real release of the day and a baseline of its own, and has no verdict on a day with none: the simulation reads a release at the age its clock gives it |
| 40 | No real host stops answering on demand |
| W1a, W1b | The worker's unit tests hold the rule too, and the first deploy pull request after a reset, red by design, shows GitHub running the checks again |
| 26 | W6 holds a real deploy by the level and then by the stop |
| 16 | 15 is a routine update by the same scan, pin step and gate |
| 10 | W6 moves the same pin, and deploys it |
| 11 | 29 moves Node's images, and W6 brings Node in the app |
| 13 | W2 makes the same move, with one failed try in the merge queue |
| W4 | 9 moves the same package, at the same two versions |
| 33a | 8 moves the same package |
| 27 | The worker's rules hold it too; a pass would add only GitHub's word that the merge is in `main`'s history |
| X1a, X1b, N3a, N4, N9 | Only our own gate refuses them, by the same code, which its unit tests hold too |
| X2 | The gate's unit tests hold the rule too, and it needs a baseline of its own |

Only the harness proves:

| # | Why |
|---|---|
| N7 | Its pass is GitHub's own refusal of the App's push of a workflow file: a simulated GitHub refuses only what it was written to |
| N10 | Its pass is GitHub's rulesets refusing the App's commit on Martin's branch and its tag `main`, likewise |
| W5 | The store's pod is deleted under the log watcher's send, in a real cluster: the simulation's store is no pod, and it runs no log watcher |

An app's test runs there on the line as the scratch cluster runs it: the dependency sense, triage, the line and the store
are the product's own, the runner's pin step runs for real, and the line's pull request goes through the GitHub worker's
door. The planner, the reviewer and the describer answer as the simulation cans them, since it calls no model, and the
store starts new where the harness restores the scratch store's (`simulated` in the catalogue).
