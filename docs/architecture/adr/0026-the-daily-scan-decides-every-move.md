# 0026: The daily scan decides every move

## Decision

Every pin either repository runs is scanned every day (ADR 0013). The scan's answer is a list of **moves**: one pin going from one release to another, with what it clears, its deadline, and who makes it. The scan decides each move once; the pull request, the review gate and the merge only carry it out and check that it was carried out exactly ([ADR 0027](0027-what-merges-without-the-owner.md)). The mechanics, and the rules each part follows, are in [Patching](../../COMPONENTS/PATCHING.md#the-rules) and [Security scanning](../../COMPONENTS/SECURITY-SCANNING.md#moves).

- **One list, one wait, one target.** Each kind of pin answers the releases it could move to, each dated by something its publisher cannot write. A release can be moved to once it is seven days old, whatever it clears and whatever its major. A pin moves to the newest release that has waited on its own major, and to the next major once its own has nothing newer.
- **A finding changes the urgency, never the target or the wait.** It gives the move a deadline and puts it first. A routine update is a move that clears nothing. A Critical's fix inside its seven days is an issue for the owner on the day it is found.
- **Never to a worse release.** Where a pin has findings, its target is a fix where it leaves fewer than the pin, worst severity first. One that clears none is moved to as a routine update where it is no worse than the pin; a worse one is not, and the pin is listed as waiting.
- **Everything listed moves.** No pin is left alone by name. What must move together is held by a check, not a list.
- **One way to make a move.** The scan's own run makes it, in a job that holds none of the App's keys; the App opens the pull request in either repository. What the App may not write (a workflow's pin) and a line no longer built are issues.
- **One sealed file decides.** The scan keeps what it must remember (each finding's first-seen day, the day it first saw each image digest and chart version, and the day's moves) in one file, encrypted with a key each repository has of its own, uploaded as an artifact of its run on `main`. `moves.json` is its public view, and nothing acts on it.
- **A scan is a judgement for a day and a half.** One judged more than 36 hours ago passes nothing, and the owner is told the scan has stopped.

## Why

- **A patch that waits is unsafe too.** Each day a move waits, the factory runs something it knows is vulnerable. The scan can decide every day; a person cannot.
- **One rule is easier to keep right than a table.** Waits and targets that differ by severity, major or kind of pin each need their own exceptions, and each exception is a place where the scan and whoever makes the move can disagree.
- **Seven days is what a cooldown buys.** Nearly every release published from a stolen account was pulled within hours, a few days at worst. A shorter wait for a Critical's fix would trade that guard for a few days of exposure that a deadline already bounds; the owner hears of the fix on day one and can move it by hand.
- **Publisher dates are not trusted.** An image's build time and a chart index's `created` field are written by whoever publishes them, so a backdated release would skip the wait. The scan's first sight is a date nobody else writes.
- **Better than the pin, because a move costs something.** Trading one finding for another as bad buys nothing for a round of checks and a merge.
- **Within the major first, because the smaller move merges sooner.** A move within the major can merge at Guarded while a major waits for the owner.
- **Sealed, because the runs are public.** The file names what is known to be vulnerable and not yet fixed. It is trusted by where it is, a run of the scan on `main`, not by what it says. Code scanning stays the record of every finding, so losing the file moves no deadline.
- **One file decides, so the readers cannot disagree.** A public file joined with a sealed one would be two things to hold in step.

## Risks accepted

1. **The issue discloses the vulnerability.** A move's package and advisory are public from when its issue opens, before its fix merges. Dependabot's own pull request would make them public the same way.
2. **One reverted package holds its group.** The pin step makes a group of moves that write the same files whole, so the group waits until the reverted package's target changes. Each of its other moves says so in an issue, and any can be made by hand.
3. **A Critical's fix waits seven days.** The issue on day one tells the owner, who can move it by hand.

## Consequences

- A run with no state starts the seven days again for every image and chart.
- Where the next major clears more, the pin moves twice: the major is listed after the first move has merged.
- A scan that stops holds every move in both repositories within 36 hours, and nothing else.
- Each repository needs its own `scan-state` environment and key, open to `main` alone; the settings check reports one missing or open wider.
- The state's threat model, actor by actor, is in [Security scanning](../../COMPONENTS/SECURITY-SCANNING.md#the-states-threat-model).
