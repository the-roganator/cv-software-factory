# Orchestrator

Work queue, state, retries, concurrency and stopping the line. Part of the [factory plane](README.md#factory-plane).

- **v1:** Postgres-backed queues and TypeScript workers: the inbox, and the line.
- **Later:** Temporal, AWS Step Functions.

After the merge, the line carries a work item through [Release and Verify](RELEASE-AND-VERIFY.md), which has a page of its own. The agents it runs are [the planner](PLANNER.md), [the coder](CODER.md), [the reviewer](REVIEWER.md) and [the describer](DESCRIBER.md).

## The inbox

Senses insert signals, and the line inserts the planner's findings. Each finding carries an id from its work item and what it says, so neither a step tried again nor a later plan leaves one twice.

[Triage](TRIAGE.md) takes each signal once, with `for update skip locked` under a lease, woken by `NOTIFY`, with a limit on attempts.

## The line

`apps/factory/src/line`, run by `factory line serve`. `LINE_MODE` sets what it does:

| `LINE_MODE` | The line |
|---|---|
| `off` (the default) | Takes no work |
| `live` | Acts in GitHub through the [GitHub worker](GITHUB-WORKER.md) |
| `dry-run` | Has the GitHub worker record what it would do ([dry run](GITHUB-WORKER.md#dry-run)) |

The `line` table holds the work items on the line, by stage and under a lease.

```mermaid
flowchart LR
  ticket([Open ticket]) --> plan[Plan]
  plan -- spec --> build[Build]
  plan -- spec overlaps work in flight --> waits[Waits]
  waits -- its signal still there --> build
  waits -- its signal gone --> closed
  build -- push --> gates[Gates]
  gates -- fail --> build
  gates -- pass --> review[Review]
  review -- blocking findings --> build
  review -- approved with suggestions, once --> build
  review -- approved, described --> merge{{Merge}}
  merge --> release[Release]
  release -- promoted --> verify[Verify]
  verify -- cleared --> closed([Closed as verified])
  verify -- persists, once --> plan
```

Each stage can also hold for Martin (see [Holds](#holds-and-martins-answers)).

### Taking work

- It takes the oldest open ticket of the highest severity into Plan when nothing is in Plan or Build. A work item that waits for overlapping work (below) is at a stage of its own, `waiting`, so the line still takes the next ticket.
- An [improvement Martin asked for](#an-improvement) waits behind every open ticket not yet taken, and the oldest goes first.
- It runs one step at a time in each of Plan, Build and Review.
- It runs one step at a time on the local model, whatever its stage, since LM Studio answers one prediction at a time. A step whose agent the settings in force send there ([below](#settings); every agent, under `ALL_LOCAL`) waits while another such step runs, and the line tries again on its next pass. A step on Claude never waits for one on the local model, so a mixed profile keeps its pace.
- As a ticket enters Plan, before anything else, the sense that saw it looks again if its signal was last seen on a version before the one the stable Service runs, since a release since may have fixed it ([Verify](RELEASE-AND-VERIFY.md#open-tickets-a-release-may-have-fixed)): cleared, it closes as verified, with no issue opened and no planner, counts toward no limit on what the line takes, and the line takes the next ticket at once.
- As a ticket enters Plan, it opens the ticket's issue through the App, from the ticket's public view. The fix's pull request refers to that issue. An improvement's issue has its title and Martin's words, from their public views. Every issue the line opens ends in its work item's mark, by which the GitHub worker finds it again ([its actions](GITHUB-WORKER.md#actions)): a failure before the row names the issue (the store restarting, the worker's answer lost) asks again on the next pass and is given the same issue, so a work item has one issue across it. Once GitHub has the issue and the line's row has its number, it appends `issue.opened`, with the repository and the issue's number; one whose append failed is appended on the next pass, in place of the planner's first step (`recordFirst`, never for a work item already planned, pushed or merged: nothing is backfilled). A dry run's issue, a number from `DRY_RUN_NUMBERS_FROM` up that GitHub never had, records none; the line running live opens a real one, and records that. The line takes no dependency's move: the scan's own job makes each, and the App opens its pull request ([patching](PATCHING.md#the-rules)).
- After the merge, the line's through the queue or Martin's, it carries the work item through Release and Verify until it closes ([the merge](#the-merge)).

What it takes is Martin's to set in the console's Controls ([admin service](ADMIN-SERVICE.md#the-lines-controls)), or with `make take-the-line` from his command line, read at each pass as `controls.changed`'s latest from his roles, held to policy by `policy/line.ts` as it is read: Every ticket, The next few, or Just one. With none in force, before he sets one or when the latest is outside policy, the line takes every ticket, and says at its start whether what it takes is his setting or that default.

- **The next few** are counted from when he last chose a number, at most 20. They count improvements as they count tickets, and count the work items the line worked on: a ticket that closed on the look as it was taken (ended before its issue opened, with no step started) counts for nothing. The count comes from the `line` table, by when each work item came onto it, so a restart takes none more. Then the line takes no more, and carries those it has to their end.
- **Just one** makes the line act on the work items Martin chose alone, added one at a time, in the order he chose them.
  - It takes each one's ticket or improvement onto the line at once, whatever else is in Plan or Build, side by side with those chosen before.
  - It carries each to its end, however many he adds after it: a work item leaves the list only before the line takes it ([the admin service](ADMIN-SERVICE.md#the-lines-controls)), or as it closes.
  - It starts no step for any other work item, reads nothing for it and appends nothing, but ends one Martin closed ([below](#martin-closes-a-work-item)).
  - It says nothing of what the deploy pull request carries, but still records where that pull request stands for those chosen ([its state](RELEASE-AND-VERIFY.md#the-deploy-pull-requests-state)), and adds it to the merge queue only when it carries none but them.
  - It still watches the app's releases, and records one that carries none but those chosen (those go on the line). A release that also carries another work item is left for the whole line. A chosen work item stays held at Release (cause `deploy`, so Needs you lists it) until the line records that release, or finds it live.

`make take-the-line` takes one of `ONLY=<work item>` (added to Just one), `DROP=<work item>` (taken back out of it), `NEXT=<how many>` or `EVERY=1`. It makes the change the console's Controls would, through the same check (`decideChange` in `admin/line.ts`), keeps every other control as it stands, and records it as his, appended by his command line's role (`factory_operator`); like `make start-the-line`, it needs no passkey. A take Martin sets applies from the line's next pass, which his change wakes.

### Martin closes a work item

Martin closes a work item nothing holds for him from its sheet's Close in the console, or with `make close-work-item ONLY=<work item>` (`REASON="…"`, at most 180 characters) from his command line, by the same rules ([the admin service](ADMIN-SERVICE.md#closing-a-work-item)): a discard, `work-item.closed` appended as his, with his reason or none, taken by the line or not. A ticket a try's invented report opened, one he is done with, or one the take has left on the line with nothing running. It is refused for a work item that is not open, one with a hold open (its card's Close, his rejection, closes it), one whose change has merged (Release and Verify end it) or whose pull request waits in the merge queue, an attack's, and with a reason on one a visitor's report opened, where his words would be public.

- **The line ends it whatever it takes.** Each pass, before it moves anything else, the line ends every work item on it that has closed, Just one or not: a take that has not chosen it would otherwise leave it on the line for as long as the take does, its station working with nothing running.
- **What it leaves open closes with it.** On Martin's close, the line closes the work item's pull request, unmerged, with a comment giving his reason, as on his rejection, and its issue as not planned, then deletes its volume and ends its row. Each is safe to ask again, and a dry run's numbers, which GitHub never had, are asked nothing on a live line. A pull request or issue that is gone, or that GitHub or the worker's guard refuses, is left as it is.
- **A step in hand stops.** An agent's step running on the work item is stopped, as stopping the line stops every step, and nothing of it is recorded; the next pass ends the work item. A kept handback's effects run to their end, and the store refuses what they would record; a pull request they opened closes with the rest.
- **A merge it could not see.** A pull request that merged before his close, which the admin service cannot see until the line records it, cannot be closed: the line says so in its log, and the work item stays closed, its change shipping with nothing to verify it. The queue's refusal keeps that to a merge GitHub made outside it.

It answers no hold. If the take in force is Just one and has chosen the work item closed alone, the command says so: the line would take nothing new until another is chosen.

### Agents take new work

Martin's switch in Controls (`newWork`, on by default). Off, the line takes no new ticket and starts no agent's step; a step in hand finishes, and the rest goes on: triage, the senses, Release and Verify, the looks again, and a kept handback's effects, of a step already run. Unlike stopping the line, it aborts no canary, and turning it on again needs no passkey.

### Autonomy

Martin's autonomy level (Supervised, Guarded, Lights-out), read at each pass with his other controls, alone decides which of the review gate's rules the line adds its own pull request to the merge queue by ([the merge](#the-merge), `ENQUEUES` in `policy/line.ts`). Auto-rollback, on by default, reaches the canary's analysis as two series, the admin service's read of it and the line's own (`line/auto-rollback.ts`): with both off, a canary whose errors or latency the analysis judges bad pauses for Martin rather than rolling back ([progressive delivery](PROGRESSIVE-DELIVERY.md#auto-rollback)).

### A spec that overlaps

Two tickets can be one defect, seen by two checks on two pages, and that shows only once the planner names the files. So after Plan, before the coder starts and before a spec that always needs Martin is held for him, the line compares the spec's scope with the latest spec of each other work item in flight: on the line, not ended or closed, in any pass, held or merged too. Every shared file counts, tests included: two entries share one when any path is in both, as the scope fence matches them, so `**/test.ts` and `src/**` share `src/test.ts` (`scopesOverlap` in the events package, which errs towards sharing).

- **A spec that shares a file waits** (`wait.started`, naming the work items and the files), at stage `waiting`. A wait is not a hold: it needs nobody, and Needs you does not list it.
- **When each work item it waits on is verified or closed**, the sense that saw its defect looks again ([Verify](RELEASE-AND-VERIFY.md#held-and-waiting-work-items)). Cleared, it closes as verified. Still there, or the sense cannot tell, it goes on to Build with its spec as written: the coder starts from the current `main`, and the gates and review judge the result.
- **While it waits**, each release is looked at as for a hold, and one that clears its signal closes it.
- **No cycles.** A work item never waits on one that waits on it, directly or through others.
- A spec written again before any push is checked again; one written once there is a pull request is not.
- **With Just one** (Martin's take), a spec waits only for the other work items chosen: every other stands still, and waiting on one would never end.

### An improvement

Martin asks for an improvement with the console's "+" ([admin service](ADMIN-SERVICE.md)), which opens a work item of kind `improvement` with his words (`improvement.requested`). The line carries it as it carries a ticket, with these differences:

- **Only one he asked for.** The line takes an improvement only when its opening and his request were both appended by one of his roles. Row security lets no other role append either. A work item's kind comes from that opening, so a ticket appended to his improvement does not make it a ticket. An improvement a worker opened, or one with no request, never comes onto the line.
- **Its order.** It waits behind every open ticket not yet taken, whatever their ages: a defect in the app goes before something new. Improvements go oldest first.
- **Its spec names its flag and its pages.** The planner's schema refuses an improvement's spec without its title, a flag of its own, its pages, and criteria on each side of the flag ([planner](PLANNER.md#an-improvements-spec)).
- **Its spec waits for Martin.** Every spec of an improvement is held for his approval before any code (cause `spec`, kind `approval`), whatever its risks and in every autonomy mode. A spec written again is held again, even one written while the last was held: his answer to the old card approves nothing. The line reads a spec only as its own role recorded it. Approving it takes the passkey again ([admin service](ADMIN-SERVICE.md)). Rejecting closes the work item, and answering sends his words to the planner.
- **No sense looks at it.** It has no signal, so a hold never looks again, and a wait on overlapping work ends when that work closes.
- **Its merge waits for Martin** in every mode, whatever the review gate says, and its hold says so: the line never adds an improvement to the merge queue.
- **It is handed over after its release.** Once a release that carries it is promoted, the line hands it over to the [flag pass](RELEASE-AND-VERIFY.md#verify-by-variant). It leaves one comment on its issue, saying the change is in the app behind its flag, off, and that Martin widens the flag a stage at a time from the console; the GitHub worker says nothing an issue says already, so a hand-over tried again after a crash says it once. Its row on the line ends, but the work item stays open, until the flag pass closes it: as verified once its flag is on for everyone, or as turned off ([Verify by variant](RELEASE-AND-VERIFY.md#verify-by-variant)). A spec waiting on it, for files they share, waits no more. The hand-over stands: the release watch records nothing more of a promoted release, so it never rolls back after it, and taking the change back out is a later release or Martin's turning the flag off. A rollback, or a release that erred or was aborted, holds it for the next deploy, as for a fix. A dry run's improvement waits for the dry run's release, then is handed over.

### A ticket that reopens

When a verified ticket reopens ([triage](TRIAGE.md) reopens it), its work item comes back into Plan for a fresh pass, whatever else is on the line and however many it may take, since the line took it already. Each pass of the line, before it takes a ticket:

1. It waits until the runners' old volume is gone.
2. It reopens the ticket's issue through the App, saying what came back. If the App can no longer open that issue, the work item comes back without it and the line opens a new one.
3. It moves the work item to Plan, forgetting its last pass's failures, pending effects and coder's session.

### After a dry run

A dry run works on real tickets, so a line that starts `live` on the same store finds what the dry run left. It could not carry on from it: GitHub never had the dry run's pull requests, merges or issues, and a dry run's fix never shipped. As it starts, before anything else, it ends each (`dryRunLeft` in `line/machine.ts`):

- **A work item whose pull request or issue was the dry run's**, the pull request merged or not, closes with no change, saying so. Its issue closes too, as not planned, when GitHub has it. The next signal of its defect opens a fresh ticket. An improvement the dry run handed over closes the same way, and Martin asks for it again if he still wants it.
- **A ticket the dry run verified** still has its defect, and reopens (`work-item.reopened`, with `dryRun: true` and the line as its actor). It comes back into Plan as any reopened ticket does, with a new issue, since its own was the dry run's. The planner is told of no fix that came back: none shipped.

What it cannot end on one pass, because GitHub or the store failed, it tries again on the next, and until then it reads no gates and starts nothing for that work item. A reopened work item waiting to come back into Plan is left to that, which forgets a dry run's issue. With Just one, it ends only those chosen.

### Its metrics

The line reports the work items at each stage and how long the oldest has been there, read from the `line` table, how long each stayed at a stage, each step by agent and how it ended, each hold by cause, each release's end and each verification by sense and outcome ([the line's metrics](TELEMETRY.md#the-lines-metrics)).

## Steps

- **State is derived.** What a work item does next is a pure function of its events (`line/machine.ts`), so after a stop or a crash the line carries on from the last event.
- **One module per agent.** Each agent's module (`line/agents/`) says what its step is given, its prompt and schema, and what its result does in GitHub and as events; the planner's and the coder's keep the prompt and the schema in files beside it. The worker runs them all one way.
- **Words the line publishes.** An agent's words that reach GitHub as Markdown from the App's account are held to one rule in the result's schema (`publicWords`, `refuseMentions`): a spec's outcome, criteria and rollout, a review's note and comments, a declined suggestion's reason, as the describer's description is. A scoped package's name outside code, which GitHub would read as a team's mention, is put in inline code, counted in the most the words may be, and any mention left is refused, naming up to three, in the words alone and on the line the line writes them in. Every text an action of the result's sends is then read whole, as the line composed it (`unmentioning`): fields put together can make a mention none holds alone, as a code mark left open in one closes at the next one's, and one found fails the step before anything is sent.
- **Runners.** Each step runs in an [agent runner](AGENT-RUNNERS.md).
- **Turns and deadlines** are set for Claude. When the settings in force send an agent's calls to the local model (or every agent's, under `ALL_LOCAL`, which the line reads as the [gateway](LLM-GATEWAY.md) does), its step has twice the turns and four times as long.
- **Model calls.** Each step's calls become one `model.called`, summed from `model_calls` by the step's job, with the turns it was given. It counts only the calls a model answered, a cassette replayed, or that failed part way with tokens to show for it; none the gateway or the provider refused.

### When a step fails

```mermaid
flowchart TD
  step[Step runs in a runner] --> handback{Handback}
  handback -- "nothing, out of turns, failing,<br>or refused by the agent's schema" --> second{Second failure?}
  second -- no --> step
  second -- yes --> held[Holds for Martin: failures]
  handback -- result --> effects[Effects in GitHub and the store]
  effects -- GitHub or the store fails --> sixth{Sixth try?}
  sixth -- "no: later, without the agent" --> effects
  sixth -- yes --> held
  effects -- done --> next[Next step]
```

- **A failed step** (one that hands back nothing, ends out of turns or failing, or hands back a result its agent's schema refuses) runs again as a new job. After two failures the work item holds.
- **A failed effect is not the step's failure.** When GitHub or the store fails while a result is acted on, the handback is kept in the `line` table and its effects are tried again later without the agent. Each write in GitHub is recorded as it is begun and done, so none is done twice. After six tries the work item holds.
- **A coder that changes nothing and says why** has not failed:
  - after the gates or a review sent the work back, the work item holds where it came from, under that cause (`gates` or `review`), with the coder's reason;
  - a first round that finds nothing to fix holds as `nothing-to-fix`;
  - but a round after a spec written again that dropped criteria the branch was built to has their work to take out, so its schema refuses a first attempt that changes nothing, and the step fails; an attempt after any failure, after his words or after a review may change nothing and say why, which holds as above ([coder](CODER.md#its-result)).
- **A step tried again** is told why its last attempt failed, so it does not hand back the same again: the planner's, the coder's and the describer's, quoted as data, as a gate's annotation is, since the line's words may quote GitHub's or the app's.
- **A patch the scope fence refuses** is recorded as `action.refused` (`scope-fence`, guardrail 11, with the fence's output and its verdict on each file). It goes back to the coder once, which resumes its session from a fresh checkout. The second refusal holds the work item.
- **A coder that needs a file outside the scope** (an existing test its change rightly makes wrong) changes nothing there, and names each such file and why. The work item holds as `scope` at once, whatever else the round did, with the files and reasons on the hold (`needs`), and nothing of the round is pushed: the planner's next spec starts the coder again from the pull request's head, or from a fresh checkout before there is one. The reason says which of them no scope may name; approving or answering in words then tells the planner to take in only the others and to reject the ticket if the fix needs one of those, and it never widens a scope to them. The fence's refusals count as before.

## Build, gates and review

- **The pull request.** The coder's first push opens the fix's pull request as a draft, with the ticket's issue and the spec. It is readied only once the [describer](DESCRIBER.md) has written its description. Work sent back to Build after that (a gate that fails on a newer commit, or Martin's words on the hold for his merge) puts it back to draft first, so GitHub will not merge a round nobody has reviewed, and the describer writes up the next round again before Martin is asked.
- **Each push** records its own files and the pull request's whole change, as GitHub compares its head with main. A path in the whole change longer than an event records (200 characters), which only a push other than the coder's can put there, is cut to fit and marked, so the console still counts its lines and shows it outside the scope rather than reading it as in it.
- **Reading GitHub.** Once a minute the line reads its pull requests' check runs and merges through the GitHub worker, and appends `gates.started`, `gate.finished`, `gates.finished` and `pull-request.merged`, a scan's `gate.finished` with what it counted, from its own notice alone ([what the scans counted](SECURITY-SCANNING.md#what-the-scans-counted)). It leaves out the factory's own check runs. A merge comes after what the gates on the pull request's head did since the last read, so a merge soon after they pass still finishes their round; at a merge, the round ends with it, judged on the checks that have finished. Once gates have passed on a push, a run on a newer commit of it (main merged into the branch, as to resolve a conflict) leaves the work item where it waits while it runs, and replaces them when it ends: if it passes, nothing moves; if it fails, the work goes back to the coder as a failure on the push's first run would, and a wait for Martin's merge, which GitHub would refuse, ends. A check run again on the same commit is recorded again when it concludes otherwise than it last did, and so is its round: the branch has not moved, and nothing else would say the failure is over, or that what passed now fails. A round that fails so after it passed sends the work back to the coder as any failed round does; while the pull request is in the merge queue at that commit nothing is recorded again, as the queue judges it by its own checks. Gates that pass so on the head a `gates` hold was started for end the hold with no answer of Martin's, and the change goes on to review; a pass on another head leaves the hold to him.
- **Failing gates** send the work back to the coder twice, told each required check that failed and what it said (`gate.finished`'s annotations).
- **A review's blocking findings** go back to the coder's session, with its suggestions, and a fresh reviewer is told them in the next round. What still blocks after two reviews holds, as does a review the reviewer escalates.
- **Martin's approval of a held review** (`review` or `beyond-ticket`) stands in for the reviewer's, so that he resolves nothing by hand before his merge. Before the describer writes the change up, the line answers every thread of the review still open, and of each earlier finding one holds again, and resolves it, through the GitHub worker, which replies once and passes over a thread already resolved. On a finding the review blocked on it says he accepted it in the console; on a suggestion, which his approval sends on with no round of its own, that he approved the change without one, so it is not taken; a suggestion the coder already declined keeps its own answer. Each reply says when he gave that answer, with his words if he gave any (on a work item a visitor's report opened, only that he accepted it). It records `review.accepted`, with the review and how many of its blocking findings and suggestions it answered. GitHub refusing holds nothing up: the event says so (`refused`), and what is left is his to resolve by hand.
- **An approval's suggestions** go back to the coder once in a pass, before the describer writes the change up, so that every review thread is answered before Martin's merge. The coder takes each or declines it with a reason (`suggestions.answered`). If it takes any, the gates and a fresh reviewer run again, and that review goes on whatever it suggests: suggestions alone never send the work round twice. It counts toward the two reviews like any other, and is at least the second, so if it blocks it holds for Martin, as the coder's change for a suggestion broke a change already approved. If it declines them all, it changes nothing and the approval stands. Martin's approval of a held review sends the change on with no such round.
- **An out-of-scope spec.** Every spec tagged `out-of-scope` that the planner wrote under the rule (its criteria name where each comes from), a rewritten one too, holds at Plan for Martin's approval before the coder starts, in every autonomy mode ([approval routing](APPROVAL-ROUTING.md)).
- **A spec written again** once there is a pull request sends the work back to the coder, held to the new spec, and sets aside the review of the old one, so the change is reviewed again. The line keeps the spec in force at the latest push, the one the branch was built to, and tells the coder each of its criteria the new spec no longer has, by its given, when and expect, so the branch's work for them comes out.
- **The merge.** A change that passed its gates, review and its description merges through the merge queue, by the line or by Martin ([below](#the-merge)).
- **The end of a pull request.**
  - A pull request closed unmerged closes its work item: as verified while a look again that cleared stands on its hold (below), and with no change otherwise. A pull request the line closes on Martin's Reject closes its work item with his reason ([holds](#holds-and-martins-answers)).
  - A work item whose pull request merges, or that closes, has its runners' volume deleted, since a later pass starts afresh from main.

## The merge

Once the describer has written a change up, the line reads, about once a minute through the GitHub worker, the review gate's verdict on the pull request's head (only from the review App's own `review` check, never the factory's reviewer's) and whether it conflicts with main, and decides (`line/merging.ts`):

- **It adds the pull request to the merge queue itself** (`enqueuePullRequest`, at the head the gate judged, so a push since is refused) only when the gate's rule is one Martin's autonomy level allows (`ENQUEUES` in `policy/line.ts`: at Supervised none; at Guarded `low-risk`, `exact-pin`, `move` and `martin-approved-head`; at Lights-out those, `major` and `lights-out`), and that head is the one the line's own gates and reviewer passed (`review.submitted` names the head its reviewer was given). It records `pull-request.enqueued`, and the hold for the merge ends. `martin-opened` is never the line's.
- **Never** an improvement, a release, a red-team branch, or a work item any of whose specs was tagged `out-of-scope`, whatever the rule.
- **Otherwise it holds the merge for Martin** (cause `merge`), and the hold names the pull request, the head, the gate's rule, its tags with what gave each, its own words (the check's title, verbatim), a link to the check, and why the line does not add it (`merge.why`: `level`, `held`, `never`, `unreviewed`, `no-verdict`, `conflict`, `queue` or `refused`). Where his approval of the head on GitHub would let the line add it (Guarded or Lights-out, a change that may be the line's), the hold says so (`merge.approving`): the gate then passes it as `martin-approved-head`, and the line adds it. A push after his approval fails the gate, and the line holds it again. The line holds it again whenever what the gate says changes, and not otherwise; the alert for a hold counts the wait from the first.
- **The gate's refusal** of a head (its rule `held`) is recorded once for that head, before the hold, as `action.refused` with mechanism `review-gate` and the gate's summary as its output, signed by the GitHub worker and appended by the line only once it verifies with the worker's key (`refusal-key`). A merge held only because the level does not let the line add it is Martin's ordinary merge, and no refusal.
- **While the gate has not judged the head**, or GitHub cannot be read, the change waits at Review, and nothing is held. So it does while the gate's verdict is a hold it marked `pending`, made only to wait for test integrity's run, as on a pull request just opened: no refusal is recorded for it. Still pending fifteen minutes after the later of the line's own gates passing at that head, by the store's time for that event, and the pending check concluding (from the check alone where its gates have not passed at that head, as after Martin's push to a held change), it is held as `no-verdict`, saying what the gate waits for, with no refusal; no hold made while it is pending carries that verdict's words, nor is a conflict's or the queue's hold made again when it resolves ([approval routing](APPROVAL-ROUTING.md#the-lines-part)).
- **A conflict with main** holds it, saying so, until it does not.
- **In the queue**, the line reads the queue's own word on the pull request as it reads the gates. The queue taking it out without merging it is recorded as `pull-request.dequeued`, with GitHub's reason and the required checks that failed on the queue's commit, and holds it for Martin (`queue`), and the line does not add that head again, but for a check that failed on the queue's commit, which may be a flake: then the line adds the same head again, three times in all (`QUEUE_TRIES`, counted from its `pull-request.dequeued` events at the head), and only the third time holds it, saying so in the hold and, once, in a comment on the pull request with the checks that failed. GitHub refusing to add it (403, signed and relayed as `token-permission`, or 422) holds it the same way (`refused`). Martin's answer in words sends the work back to the coder, as for any merge hold, and his merge on GitHub carries it on.
- **The merge** is read as ever: through the queue, GitHub names whoever added the pull request as the merger, so the line's records `by: 'factory'`.
- **The app's deploy pull request**, which carries the merged fixes to Release, the line adds to the queue as well once its checks have passed, by `exact-pin` alone, at the level and switch that allow it, once for each head, and records it on every work item it carries (`deploy.changed`), with why it waits for Martin when it does not ([the line adds it to the queue](RELEASE-AND-VERIFY.md#the-line-adds-it-to-the-queue)).

In a dry run the GitHub worker records what it would add, and a pull request the line added merges a while after it was added; one it never added merges a while after it was readied, standing in for Martin's merge, so a dry run goes round at every level; one it added that has since moved to another head merges only once added again. A soak tells them apart by `pull-request.enqueued` before the merge.

## Refusals it records for others

Neither the GitHub worker, whose role in the event store only reads, nor admission control, which has none, can append an event, so the line records what they refuse, as `action.refused`, by its own role (`line/refusals.ts`). Repeats of one refusal within a minute fold into one event with how many, as the gateway's do; a fold of the GitHub worker's carries its last refusal's record and signature. Recording one changes nothing the line does: an action refused fails as it would have.

- **The GitHub worker's.** Each refusal it answers one of the line's requests with comes signed ([its refusals](GITHUB-WORKER.md#its-refusals-signed)). The line verifies it with the worker's public key (`REFUSAL_PUBLIC_KEY`, from the ConfigMap `refusal-key`) and appends it with its record and signature, as `github-guard` or `token-permission`, on the work item the request was for, or naming the repository, issue or pull request when the request was for none. One that does not verify, or any with no key, is logged and not appended.
- **Admission control's** (`admission-control`: guardrail 3 for an image, 4 for the rest). The line lists the cluster's Events every 15 seconds with a Role of its own (`deploy/base/line-reads-admission`): list Events, in each guarded namespace and in `default`, and nothing else. Kyverno records a request it blocked on the policy that blocked it, which is cluster-wide, so in `default`, with the refused object related; it records none for a pod a controller makes, which has no name yet, so that pod is recorded by the controller's `FailedCreate`, in its namespace, with the webhook's answer, or Pod Security's, which refuses before any webhook and names the level the namespace enforces, its count growing with each try. The output is the Event's words, the policy's message in them, verbatim. A refusal names the object refused, and goes on the work item when that object is one of its runner's Jobs. The line remembers each Event's count, so each try is recorded once, at most 100 of one Event's at a look and the rest at the looks after; starting again, it takes only what came after the last admission refusal it recorded, and what came in that second for an object and policy it had not recorded then, as an Event's time is to the second. The cluster's own ValidatingAdmissionPolicies (the Rollout's controls, the flags and their stages, the share key and the refusal key) leave no Event, and are not recorded.

## Holds and Martin's answers

Each hold names its cause, and Martin's answer does what `ANSWERS` says for that cause. It is in the events package (`line.ts`), so the console's Needs you says beside each answer what the line will do, from the same table, and offers only the answers that do something (`answersTo`): approving a `merge` or a `deploy`, which the line would only wait after, is not one, and a `canary` hold takes none. Two that take no words and do the same are offered as one (`sameAs`): approving a `ticket-rejected` or `nothing-to-fix` hold closes the work item as rejecting does, so it takes one Close, which records his rejection. He answers from Needs you, through the [admin service](ADMIN-SERVICE.md#needs-you). Rejecting always closes the work item and its issue, where it is offered, and its pull request, unmerged, while one is open: the GitHub worker closes it first, with a comment saying Martin rejected it and his words, where the comment may carry them (below), and in a dry run records that it would. A failure to close it is thrown before anything closes, and the next pass tries again; one GitHub no longer has, or that the worker's guard or GitHub refuses, is left open, and the close's summary says so. One Martin merged on GitHub before the close, or while it was asked, is not closed: the line reads it after asking, the merge is recorded, and the work item goes on from it. Until the line has closed it, a read of GitHub leaves the pull request to it but for a merge (`closesOnAnswer`), so one it closed before a crash is not taken for Martin's close on GitHub. A merged change stays merged, and a live line asks GitHub nothing of a dry run's pull request. The line reads an answer only from one of [Martin's roles](EVENT-STORE.md#martins-commands), and ignores, and logs, any other. On a work item a visitor's report opened, his words stay his (the answer is marked `report`), unless he shares them: no agent reads them, as none reads a report, since what an agent writes is public; his answer still does what it does, and the reasons and comments the line writes from it say only that he sent it back, rejected it or judged it cleared. So on such a work item words are taken only shared (`sharesWords` in the events package), but on triage's holds, whose words wait for him: Martin, their author, judging they do not repeat the visitor, shares them with his passkey again (the answer is marked `shared` too), and the agents then read them, the public view shows them through the redactor, and every answer that takes words is offered, as on any other work item. An answer that takes words is not taken there without them: it would run the agent again with nothing new. So the planner may ask him a question there, which shared words answer; approved with no answer, there or anywhere, the planner plans again told none will come, and may not ask again until it writes a spec or his words reach it ([planner](PLANNER.md#a-rejection-or-a-question)). Where it rejects the ticket, its reason says what he would have to decide, which he may answer in words, or ask for himself as an improvement.

| Cause | Held when | Approving | Answering |
|---|---|---|---|
| `report-undescribed` | A visitor's report's ticket points at nothing narrower than its page, and none of Martin's shared words has reached the planner: before its issue opens, and before every later plan ([below](#a-report-that-names-only-its-page)) | Not offered: it would give the planner nothing | Carries on to the planner with his words, shared, which a criterion may quote; his answer reaches every later plan |
| `question` | The planner asks what only Martin can say | Carries on | Carries on; his answer reaches every later plan |
| `ticket-rejected` | The planner rejects the ticket | Agrees, and closes the work item | Carries on; his answer reaches every later plan |
| `spec` | A spec is tagged `out-of-scope`, or is an improvement's | Carries on to Build | Sends it back to the planner |
| `scope` | The scope fence refused the coder's patch twice, or the coder named files outside the scope it needs | Sends it back to the planner, told, as the line's reading of his approval, that the coder needed those files | Sends it back to the planner with what the fence printed, or the files the coder named |
| `nothing-to-fix` | The coder's first round finds nothing to fix | Agrees, and closes the work item | Sends it back to the planner with the coder's reason |
| `failures` | A step failed twice, or its effects failed six times | Runs the step again | Runs the step again, with his words; where the step is the coder, held at Build, a fourth answer sends the spec back to the planner instead (below) |
| `gates` | Gates failed after two returns, or the coder changed nothing after gates | Sends the work back to the coder | Sends the work back to the coder, with his words |
| `review` | Still blocking after two reviews, or after the round for an approval's suggestions, an escalation whose findings do not cite the ticket, or the coder changed nothing after a review | Stands in for the reviewer's approval: the review's open threads are answered and resolved as his acceptance | Sends the work back to the coder, with his words; the threads stay open for it |
| `beyond-ticket` | The reviewer escalates a spec that goes beyond its ticket, or lacks what Martin's answer asks | Stands in for the reviewer's approval: the review's open threads are answered and resolved as his acceptance | Sends the spec back to the planner |
| `merge` | The fix has passed its gates and review | Waits for his merge | Sends the work back to the coder |
| `tests-first` | The change's new tests pass without the fix (the line makes no such hold yet) | Carries on with the tests as they are | Sends the work back to the coder, with what to test |
| `deploy` | The merged fix waits for a release ([Release](RELEASE-AND-VERIFY.md#release)) | Waits: the deploy pull request merging settles it. The line adds an exact pin to the merge queue when the level allows ([the line adds it to the queue](RELEASE-AND-VERIFY.md#the-line-adds-it-to-the-queue)); otherwise it is his once its checks have passed, or once the queue took it out | Waits |
| `canary` | With auto-rollback off, the analysis judged the canary's errors or latency bad and Argo Rollouts paused it ([progressive delivery](PROGRESSIVE-DELIVERY.md#auto-rollback)) | Takes no answer here: he promotes it fully or aborts it from the Canary panel, and the release's end ends the hold | Takes no answer here |
| `verify` | The signal persisted a second time, Verify could not tell for 24 hours, or nothing can judge the fix ([Verify](RELEASE-AND-VERIFY.md#verify)) | Closes the work item as verified, with his words | Sends it back to Plan |
| `spend` | The work item has spent its cap on models | Carries on, and holds again until the cap is raised; raising it answers the hold | Carries on |

On a `gates`, `review`, `merge` or `tests-first` hold, whose words go to the coder, a fourth answer sends the work **back to the planner** instead (`replanned`), always with his words (shared, on a visitor's report's work item), for when the spec is what is wrong: a gate the change cannot pass under it, as when a criterion contradicts a test the app has and the spec names none, a review it cannot satisfy, a change he will not merge as it stands, or criteria the app already meets. A `failures` hold at Build takes it too: the coder kept failing, and the spec may ask for what it cannot build, so his words go to the planner, where his plain answer would run the coder again. It is the same way to Plan as the holds above that replan: the spec is cleared, his words go to the planner with what he was asked, and, with the pull request open, the coder's next round rebuilds that pull request on the new spec, or builds its first where there is none yet. The round's limits are not reset by it: the gates' returns and the reviews before count, so a change that fails again under the new spec holds again. His merge of the pull request meanwhile is his later word, as after words that sent it to the coder: it answers whatever held the change before it, and the change goes on to Release. Every other hold takes no such answer, a step other than the coder that kept failing among them: on those his words already reach the planner or rerun the step held, or there is no spec left to change.

Work sent back to the planner is planned again, not from nothing ([planned again](PLANNER.md#planned-again)). The work item keeps its last spec, in any pass, and why it came back (`replan` in the machine's state: the hold he answered, with the files the coder named, what the fence printed or the reviewer's findings that cite the ticket, beyond it or short of his answer; the return from Verify; or the reopening) until the planner writes another, and whether the change built to that spec merged (`shipped`, which a dry run's merge never sets). The planner is told both, and to keep what still holds; after a merge, that the spec shipped and is met on main, so the new one repeats none of its criteria. Once the work item has a pull request, the planner's step starts where that pull request's branch left main, as GitHub's comparison names it, and is told the pull request and the files it changes; every other step after a pull request starts from its head. An answer's words are his alone: what the line reads into an approval, such as that the coder needed those files, is told beside them as the line's, and no criterion may quote it.

### A held work item whose defect went another way

A held work item's defect can go with another change: a duplicate's fix, Martin's own commit, a move of the App's. After each real release is promoted, and once as a hold starts, the sense that saw it looks again at the version the stable Service runs ([Verify](RELEASE-AND-VERIFY.md#held-and-waiting-work-items)). What a look that cleared does depends on the cause (`closesWhenCleared` in `line/machine.ts`):

- **The line's own holds close as verified**: `scope`, `gates`, `failures`, `spend`, and `review` when the reviewer asked for changes once too often. The line closes the issue as completed and the pull request unmerged, each saying which release cleared it.
- **Holds that wait on Martin's judgement stay**: `report-undescribed`, `spec`, `question`, `ticket-rejected`, `beyond-ticket`, `nothing-to-fix`, `merge`, `deploy`, `verify`, `tests-first`, `unknown`, and `review` when the reviewer escalated. The look is recorded, and the hold says the signal cleared on that version. While it stands, his closing the work item's pull request in GitHub closes it as verified.

A signal seen since on that version or a later one, or a later look that finds it, ends the clearance. Triage's holds are never looked at: they come before a ticket reaches the line.

Triage's own holds, `finding`, `suggestion`, `burst` and `environment`, are on [its page](TRIAGE.md). An answer in words to one of them settles nothing, so the hold stands and Needs you still lists it (`WORDS_LEAVE_HELD` in the events package, which the line and the console both read).

### A report that names only its page

No agent reads a visitor's report, so on a work item one opened, what an agent is given of what was reported is what the ticket points at ([what a report's ticket points at](TRIAGE.md#what-a-reports-ticket-points-at)). A ticket that points at nothing narrower than its page (a symptom of the whole page, none of its passages or elements chosen, a page that could not be read, or a ticket from before triage could point) gives the planner only the route and the kind of problem, and any fault of that kind there would fit it: the planner could spec another, and the reviewer pass it. So the line holds such a work item at Plan, as `report-undescribed`, before any planner step (`undescribed` in `line/machine.ts`): before its issue opens, so a public issue never carries a guess, and before every later plan, after a return from Verify or a reopening too. The hold asks Martin to describe what is wrong, in words that go to the agents and are public. He answers in words, shared with his passkey again as on any hold of such a work item, and the planner plans from them, as one of his answers, which a criterion may quote, told that what was reported is what he described; or he rejects it, and it closes. Approving is not offered: it would give the planner nothing. Once his shared words have reached the planner, on this hold or any other at Plan or sent back to it, it has them for every later plan, and the line does not hold again.

## Settings

The line reads Martin's settings as the [gateway](LLM-GATEWAY.md#settings) does, from the same store and with the same check against `FACTORY_PROFILE`'s policy (`line/settings.ts`), afresh at every pass; his saving them wakes it, as any append does, so the pass it wakes sees them. Each step starts under the settings in force as it starts, and keeps them:

- where its agent's calls go, so a step on the local model has its longer bounds and waits its turn there;
- a work item's cap, which the line holds at. It appends a spend hold under the lock every append takes, reading the cap in force again as it does, so a raise Martin saves meanwhile either answers the hold or keeps it from being made.

A step's `model.called` records the settings it ran under: its turns, and the effort the gateway sent its calls at, read for its job as the gateway read them (none for a local model).

## Spend

- **A work item's cap.** Each work item has a cap on models: the gateway's, [in force](#settings) from Martin's settings within the profile's policy. A work item that has spent it holds before its next step, with the cap and its spend on the hold. Martin raising the cap past that spend answers the hold ([admin service](ADMIN-SERVICE.md#the-settings)), and the work item carries on.
- **The gateway's caps.** A cap the gateway has set and not cleared (`spend.capped`: the factory's own day or month cap, or the provider an agent's calls go to refusing) starts no step for that agent, since every call would be refused.
  - A step that hands back an error while such a cap is set, or after one was set while it ran, counts for nothing and runs again once the cap clears.
  - The `spend.cleared` that clears it wakes the line (`line/caps.ts`).

## Stopping the line

Every worker checks that the line is running before it takes work, and heeds a stop or a start only from one of [Martin's roles](EVENT-STORE.md#martins-commands). A new store has neither, and its line has not started: it counts as stopped to every worker, so nothing moves, no model is called and signals wait in the inbox until Martin first starts it, from the console's header or with `make start-the-line`. The console shows it as not started, which is no fault, and Stop the line is refused there, with nothing to stop. Martin stops the line from the console's header, through the [admin service](ADMIN-SERVICE.md#stopping-and-starting-the-line), or with `make stop-the-line`, as his command line's role, which works when the console and the admin service do not; each records his reason. Then:

- the line deletes the Jobs of every step in hand at once, starts none still preparing, and records nothing of them;
- it runs them afresh when the line starts, which from the console needs his passkey again;
- Martin is told of the stop, however it was made, at Inform ([alerting](ALERTING.md#security-events));
- a release of the app in flight is aborted ([progressive delivery](PROGRESSIVE-DELIVERY.md)), unless its stable version has no pod ready to serve, which would leave nothing to serve the app (the stop says so, and whether it goes out is Martin's); which the release watch records as `release.aborted` by `stop` ([release and verify](RELEASE-AND-VERIFY.md#its-events)): from the console, by the admin service, after the stop is recorded, with a control that says it came with the stop; from the command line, by `scripts/abort-canaries.sh`, which records nothing, so the line tells its abort by time.

A stopped line still watches the app's releases: it records whatever they do (a start, a step, a promotion, a rollback, an analysis error, an abort) and sends a rollback's signals to the inbox, where they wait. It records the pull requests of Martin's Claude Code sessions too ([a session's pull request](#a-sessions-pull-request)). It moves no work item, and a dry run's releases wait for it to start.

## A session's pull request

Martin works on a work item in Claude Code cloud sessions he starts from its sheet ([console](CONSOLE.md)). When a session opens a pull request, the line records it on the work item, so the sheet links it and leads him back into the session (`line/sessions.ts`).

- **The pass.** Once a minute, beside the release watch, and so while the line is stopped too, which is when he works in one. It reads the GitHub worker's `sessionPulls` ([Martin's sessions](GITHUB-WORKER.md#martins-sessions)): his open pull requests from `claude/` branches of the app's repository, each with the work item its description names and the session's address.
- **Which work item.** The one the description names by its number, whether the line has taken it or not: only one the store has and that is open, never a sample's or an attack's. A number that is no such work item ties nothing.
- **The record.** `session.changed`, on the work item: the pull request's number, where it stands (`open`, `merged`, `closed`) and the session's address when the description gave it. The line appends one when a pull request is first seen, and again only when this changes (a link added, a close, a merge, a reopening), comparing with its latest record of that pull request, so a line that starts again appends nothing twice. Only the line's role may append it ([event store](EVENT-STORE.md#martins-commands)), and its public view leaves out the session's address, which opens for Martin alone.
- **As GitHub says.** A pull request recorded open that the worker no longer lists is read by its number, and recorded as merged or closed only when GitHub says so. One still open stays as recorded, whatever its description says now, and a description that loses the session's address takes none away from the record. One that cannot be read is left to the next pass, and holds back no other.
- **Until the work item closes.** The store takes no event on a closed work item, so a pull request still open then stays recorded open; the console says it was open when the work item closed.
- **Nothing else.** The pull request is Martin's: the gates judge it as any of his, and he merges it. It is never the work item's own (`pull-request.pushed`), so the line builds, reviews and merges nothing for it, and no release carries the work item because of it. The line leaves the record out of what it reads of a work item, so one appended while a step is in hand does not make that step's handback out of date. Once its change is released, a held work item's sense looks again as after any release ([held and waiting work items](RELEASE-AND-VERIFY.md#held-and-waiting-work-items)), and a ticket not yet taken is looked at as the line takes it.

## The soak check

`factory line soak-check` reads the store and the cluster the morning after a soak (`line/soak.ts`), and reports:

- leases held past their expiry;
- runners' Jobs and volumes left for ended work items, and volumes left for merged ones;
- events that are not valid once upcast;
- the spend: each work item's within the highest cap on one in force since the soak began, or nothing at all with `--no-spend`, for a night on the local model;
- the work items taken, by how each ended, with their minutes in each stage.
