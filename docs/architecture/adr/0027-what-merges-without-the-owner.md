# 0027: What merges without the owner

## Decision

A change of the factory's own merges with nobody's hand on it only when three questions each have a yes:

1. **Is it exactly a change the factory may make alone, and nothing else?** The review gate answers this.
2. **Did every required check pass?** The head must pass them, and the merge queue passes them on its own commit, running again every one the head's run on the same files does not stand for ([ADR 0014](0014-merge-queue-and-review-gate.md)).
3. **Does the owner's autonomy level allow it?** One table answers this for everyone who queues.

Every other change waits for the owner. The mechanics are in [Approval routing](../../COMPONENTS/APPROVAL-ROUTING.md), [the GitHub worker](../../COMPONENTS/GITHUB-WORKER.md) and [Repositories and rulesets](../../COMPONENTS/REPOSITORIES-AND-RULESETS.md).

### The gate passes exactly the scan's moves

The gate does not judge whether an update is safe: the daily scan has decided what each pin moves to ([ADR 0026](0026-the-daily-scan-decides-every-move.md)). The App's pull request names the scan's run and the moves it carries. The gate makes those moves itself on `main`, as the scan made them, from the day the scan sealed, and compares the result with what the pull request would merge, byte for byte. Anything extra, missing or different holds it, with a reason that says where.

- **Only the App's pull request is a move.** Anyone else's change that touches a pin is judged by the other rules, and waits for the owner.
- **What a move is comes from the scan alone.** The description picks which of the day's moves the pull request carries; where each pin is, what it moves to and what it clears are the sealed day's.
- **It runs nothing the pull request carries.** The work is done in a job of its own, with read-only permissions and only the scan's state key. The pull request's commits are fetched as data. The job that holds the review App's key reads no head.
- **It names what it found, and reads no level.** It passes a move as `move`, or as `major` when the move crosses a major and clears no Critical. An image the factory builds passes only as an exact pin.

### One table of levels

The line and the GitHub worker both ask one table (`ENQUEUES` in `policy/line.ts`), and the autonomy level alone decides:

| | Supervised | Guarded | Lights-out |
|---|---|---|---|
| `move` | waits | queued | queued |
| `major` | waits | waits | queued |
| `exact-pin` of the app's deploy | waits | queued | queued |

A major waits at Guarded because a major is where state may not survive the move, which no check on a pull request sees. One that clears a Critical is a `move`: a Critical left open costs more than that risk. Controls the worker cannot read count as Supervised.

### The worker queues only its own watches' work

The GitHub worker holds the one key that can add a pull request to the merge queue. Of its own accord it adds four kinds, each found by a watch of its own, at the head the gate judged; the line's own pull request it adds only when the line asks:

- **This repository's local deploy pin,** at every level. It points the local cluster at an image `build.yml` already built and signed from `main`, so merging it decides nothing new.
- **The scan's moves,** in both repositories, as the level allows: only the pin watch's own pull request, at the commit the watch itself wrote.
- **The app's local deploy of those moves,** as the level allows. The gate must pass it as an exact pin, and every commit it deploys must be a move of the App's that the gate passed. A deploy that carries anything else is the line's, with the work items it carries.
- **Dependabot's bump of the factory's workflows in the app.** The app calls the factory's gates at a commit of the factory's `main`. When Dependabot moves that commit forward, and every called workflow still declares the same inputs, secrets and outputs, the gate passes it as an exact pin and the worker queues it at Guarded and Lights-out.

It also closes one kind of pull request: Dependabot's, once `main` already has every line it adds, with one comment naming what brought them in. One someone opened again is left alone. Dependabot proposes only what the scan does not list, so a security pull request of its that the scan's moves and waits do not explain is held for the owner as a sign the scan missed something.

Nothing else is queued this way: not a pull request the gate held, even once the owner approved it, nor a release, an improvement or another deploy profile's pin. A queue failure or a failed check that may be a flake is retried, three times in all, and then the pull request is left to the owner with a comment.

### The factory cannot change what judges it

The factory's App has no permission to write workflows. No workflow opens, approves or queues a pull request. Every other workflow pin, and every third-party action, is the owner's to move.

### The owner's stops hold, and fail closed

Each stop is read from a record GitHub or the event store keeps, never from the worker's memory, so a restart forgets none. A stop that cannot be read counts as a stop.

| The owner's stop | What it does | Held by |
|---|---|---|
| Asks for changes on a pull request | No rule passes it without the owner, at any head, until the owner approves it or dismisses the review | the gate |
| Stops the line | The worker queues no move, no deploy of the app and no workflow bump, as at Supervised. This repository's local deploy pin still flows | the worker |
| Takes a head out of the merge queue | That head stays out. A new head starts again | the worker |
| Closes a pin pull request | It is not opened again until one of its targets changes or another move joins it | the worker |
| Reverts a move on `main` | The move is not made again until its target changes, and one issue says so | the worker |

Two rulesets beside `main`'s back these up in each repository. By `branches`, only the owner and Dependabot may create, update or delete a branch outside the automation's own (`main`, `factory/…`, `deploy/local`, release and queue branches), and the gate passes nothing as the owner's own change from an automation branch: where the App's key can write, a pull request is judged as the App's. `tag main` forbids a tag named `main`, since the scan's runs are found by the name of the ref they ran on.

## Why

- **An approval adds nothing to a move the scan proves is needed.** The owner would approve every one, and cannot judge a digest or a lockfile by eye, while each day of waiting is a day exposed.
- **"Exactly the scan's move" is a question a gate can answer.** Whether an update is good is not. Making the move and comparing bytes is; a pull request shaped to look like a move is not those bytes.
- **The checks prove what is theirs to prove.** Whether a move breaks something is what the required checks test. Whether it brings a new finding is the next scan's to find, and that scan moves it too.
- **One table, so a level means one thing.** A second setting for moves would be a second place the owner must keep in step.
- **The worker, not the line.** Moves carry no work item; the worker already opens them, holds the only key that queues, and works while the line is stopped.
- **The app's deploy of moves by the same level.** Each commit it runs is a move the gate passed, so it decides nothing the moves did not. It is held as they are, by the level and the line's stop, since it is what puts them in front of the app's visitors.
- **Not GitHub's auto-merge,** which queues whichever head next meets the rules. Queuing a judged head names the head.
- **No workflow permission for the App.** The workflows hold the gates and the only secrets in Actions; an App that could write them could rewrite what judges it.
- **Closing a duplicate is right exactly when `main` has its lines.** Reading `main`'s files, rather than versions in a title, needs no rules for each ecosystem.
- **A stop a restart forgets is no stop.** So each is read from its record and fails closed.

## Risks accepted

1. **A real upstream release that is itself bad can merge.** A chart that widens permissions, an image whose publisher was compromised, or a package that fixes the finding and ships something else passes if it is exactly the scan's move and its checks pass. An approval would not have caught it either. What bounds it: the seven-day wait, pnpm's guards, the required checks on the head and in the queue, a fix having to be better than the pin, and in the app the canary's analysis and rollback.
2. **The gate's check is green for a major at every level.** The hold at Guarded is the worker's alone, so the App's key alone could queue an exact major. What bounds it: the change is still exactly the scan's move, and the level lives in one place.
3. **The owner's dequeue, close and revert are the worker's to honour.** Whoever held the App's key could open the same move from another `factory/` branch and queue it. What bounds it: what merges is still only the scan's move, made by the gate and compared byte for byte.
4. **The workflow-pin door is transitive.** What reaches the factory's `main` unattended then judges the app once Dependabot's bump is queued. What bounds it: each such change passed the factory's own gate and checks, and the bump must leave every workflow asking its caller for the same.
5. **Cluster-wide controllers move by themselves.** Kyverno, Argo CD and Argo Rollouts hold rights across the whole cluster, and admission control admits whatever digest the pin names. What bounds it: the wait, and the required checks, including the cluster made from the change.
6. **The worker's own packages are held only by the wait.** Neither of the gate's jobs imports a package (`scripts/imports.test.ts`); the worker, which holds the App's key, has the wait and pnpm's guards and nothing more.
7. **The factory has no canary and no automatic rollback.** A move that passes its checks is live. What bounds it: the required checks, and the owner's revert, which the worker honours.
8. **A dequeue holds one head.** When the pin watch next writes the pull request, the new head is queued. Asking for changes, or closing, is the lasting stop, and the worker's comment on the dequeue says so.
9. **A close or a revert can miss a package the lockfile holds at several versions.** The worker knows the move by the versions it takes out and brings in, so it makes one again when another copy has come to the version it moves to, or when it moved two copies and one has since gone or moved by itself. What bounds it: few packages have several versions, and what merges is still only the scan's move, made by the gate, with its checks passed.

## Consequences

- An image built on `main` reaches the local cluster without the owner.
- A move the scan found reaches `main` without the owner, in either repository, at the level the owner set, and in the app the deploy that runs it too. One the gate or the level holds waits, with its reason in the pull request.
- Dependabot's pull request for a pin it should not have proposed is closed once `main` has its lines, by Dependabot or by the worker.
- An agent session run with the owner's own GitHub credentials pushes as the owner, so the branch ruleset does not hold it.
- The settings drift check fails on any ruleset it does not know, and on any bypass but the owner's and Dependabot's.
- Guardrail 10 (the factory acts only on what it opened) has two stated exceptions: the queue of Dependabot's workflow bump, and the close of Dependabot's duplicates.
