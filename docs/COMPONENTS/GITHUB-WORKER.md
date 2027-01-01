# GitHub worker

The only pod with the [App](GITHUB-APP.md)'s key, and so the only thing in the cluster that acts in GitHub as the factory. Part of the [factory plane](README.md#factory-plane).

- **v1:** `apps/factory/src/github`, run by `factory github run`.

```mermaid
flowchart LR
  line[The line] -- "POST /v1/actions/…<br>POST /v1/reads/…" --> worker[GitHub worker]
  worker -- "installation token;<br>its poller watches once a minute" --> github[GitHub]
  worker -- anonymous --> ghcr[GHCR]
  worker -- "dry run;<br>refusals, signed" --> artifacts[(Artifact store)]
```

## Identity

- It signs a JSON Web Token with the key (the Client ID as issuer), and trades it for an installation token narrowed to one repository, made when needed and an hour long. Neither is ever logged.
- The worker appends nothing to the event store. It reads two things there, Martin's autonomy level and whether he has the line stopped, as a role that may read nothing else ([the deploy queue](#the-deploy-queue)).
- The other workers' calls must be JSON, and on a host it listens on loopback only. In the cluster only the line may call its main port ([network policies](NETWORK-POLICIES.md)); [the attack door](#the-attack-door) and [the sense's door](#the-senses-door) are each on a port of their own.

## Actions

Workers ask for actions over HTTP, `POST /v1/actions/<action>`, each body checked with Zod and naming one of its repositories (`github/actions.ts`):

- branches;
- signed commits through GraphQL's `createCommitOnBranch`, never `git push`, of a runner's patch applied outside the sandbox (`applyPatch`), with [the coder's lockfile](#the-coders-lockfile) beside it;
- opening, updating, labelling and readying pull requests (updating and labelling only the App's own, [as for issues](#its-issues-and-pull-requests-only)), and putting them back to draft, and updating a branch;
- closing a pull request unmerged with a comment once (`closePullRequest`), as the line does for a held or waiting work item whose defect went with another change, and for one Martin rejects; one already closed is left as it is, and one from a branch the factory does not own is refused;
- comment reviews anchored to lines, and resolving their threads (`resolveThreads`): on each open thread the App began with a finding now answered (matched by path, line and words), the reply it is given, made once, then the thread resolved. The reply names the commit when a later review finds the finding put right or the suggestion taken, gives the coder's reason when it declines a suggestion, and says Martin accepted the review when he approves its hold in the console;
- check runs;
- adding its own pull request to the merge queue (`enqueuePullRequest`, [to merge](#to-merge)), at the head the line names, or, for this repository's local deploy pull request and the pin watch's, the head [the deploy queue](#the-deploy-queue) found passed; and, in the app's repository, Dependabot's pull request that only moves the commit the factory's workflows are called at, which the worker's own watch alone adds ([the workflow pin queue](#the-workflow-pin-queue));
- issues and comments:
  - opening one, once for a work item: every issue the line opens ends in the work item's mark (`<!-- factory: work-item <number> -->`, the body's last line, `github/issue-mark.ts`), and asked to open one whose body carries a mark the worker first looks for an open issue the App itself opened that ends in the same, gives that one back, written again where its title or body differs, and opens no second. So a line that asks again, its record of the first answer lost, gets the same issue. Anyone can write the mark in an issue of their own, and an issue may quote anything, so only the App's own, and only the last line, count: it asks GitHub for the open issues the App created, which nobody else's issues can fill, ten pages of them at most, and takes one only when the App's id is on it. A list that runs past ten full pages does not say there is none: the action fails (409), nothing is opened, and the line's next pass asks again;
  - only on an issue the App opened ([its issues and pull requests only](#its-issues-and-pull-requests-only));
  - closing one, as completed, with a comment once (which a fix verified in production gets);
  - reopening one with a comment (`reopenIssue`, only while it is closed, saying it once since it closed);
  - rewriting one's description (`updateIssue`); the door refuses it for a pull request, whose description is `updatePullRequest`'s, and for an issue labelled `pin`, which is the [pin watch](#pins)'s, as retitling one is, and no worker can ask that;
  - a comment on its own (`comment`), as the line's hand-over of an improvement makes, made only when the issue does not say it already, word for word, so asking again after a failure or a crash says it once. Only the App's own comments count as said, by its id: the same words from anyone else do not keep the App from saying them. Comments and events are read every page, up to ten of a hundred; a thread anyone has run past that is taken as not having said it, so the App says it, perhaps again, and the close or reopening that follows is done.

### The coder's lockfile

`applyPatch` takes, beside an agent's patch, the lockfile the [lockfile step](AGENT-RUNNERS.md#the-lockfile-step) wrote after that patch changed a manifest, since the coder reaches no registry. It applies the patch and the lockfile on it as one signed commit. The guard holds each to its own rule, and refuses the whole commit otherwise (`github/paths.ts`):

- **The agent's patch** may change no lockfile and none of pnpm's settings (`.npmrc`, `pnpm-workspace.yaml`, a pnpmfile, `patches/`), beside the workflows, the deployment and what CODEOWNERS gives a person.
- **The lockfile** may be a pnpm lockfile that git already tracks and CODEOWNERS gives nobody, modified, each line it adds resolving a registry's package (`lockfileRefusals`).

### Descriptions

A fix's pull request's description holds the section [test integrity](TEST-INTEGRITY.md#tests-the-spec-contradicts) reads for the tests its spec contradicts, and only the worker writes it, with `render` from `gates/contradicts.ts`, which the gate reads with the same module.

- **The list, not the text.** The line gives `openPullRequest` and `updatePullRequest` the spec's list (`contradicts`, each entry one the gate would read, at most ten, checked at the door), and the worker writes the section from it, after the rest of the body, replacing any section the body it was given holds. An empty list writes none. A body given with no list keeps no section: a section in it is taken out, and then whatever is left of a marker's words is broken, again until none is left, so no text can splice a marker out of the pieces taking one out joins, and no agent's words, the describer's or the planner's, can name a test. A body with no marker's words is published as it was given.
- **The section alone.** Given a list and no body, it rewrites the section in the body the pull request has, read in the pull request's turn, and writes nothing when that changes nothing.
- **Before the commit.** A gate's run reads the description as it starts, so the line sets it before each push to an open pull request, and a new pull request opens with it ([the coder](CODER.md)).
- **In a dry run,** it records the description it would have set; for a pull request it never opened, whose body it does not know, the list.

The line names the work item an action is for in `x-factory-work-item`, and the agent whose step it carries out in `x-factory-agent`, and the worker's log of the action, or of its failure, carries both, so a fix's commit or pull request is found by its work item. A deploy pull request's description, which carries many work items, names none. Neither header changes what is done.

### Its issues and pull requests only

Guardrail 10, as built (`github/issues.ts`). The factory reads no issue as work: Martin asks the line for work with the console's "+", and no issue, or label on one, does.

- **The guard.** Every action that names an issue or pull request is refused, before GitHub is asked to change anything, on one the App did not open, whoever asks: commenting, labelling, closing and reopening an issue; updating, describing, readying, putting back to draft, reviewing, resolving the threads of, closing and adding to the merge queue a pull request. It reads the author by numeric id, never by login, once for each issue, since it never changes: the App's bot user (337765427) passes, and anyone else is refused. Readying and putting back to draft act on the id GitHub gives that number, whatever id they were sent. Every caller acts on the App's own: the line on the work item's issue and the pull request it opened, the deploy watch on its deploy pull request.
- **Dependabot's workflow pins.** Two actions pass on a pull request GitHub's Dependabot opened (user 49699333, by id), each asked by a watch of the worker's own and by nothing else. The first is adding it to the merge queue, for [the workflow pin queue](#the-workflow-pin-queue), in a repository that calls the factory's workflows (the app's) and in no other. No request over the worker's door can say it is that watch, so no worker that asks, the line among them, adds one. The queue's guard then holds it to its `dependabot/github_actions/` branch of the repository, into `main` ([to merge](#to-merge)). The guard holds who opened it, from where and into what, and nothing of what it changes: that is the review gate's verdict, which the watch reads, and GitHub's queue takes none without the gate's check.
- **Dependabot's duplicates.** The second is closing it, for the watch of [Dependabot's duplicates](#dependabots-duplicates), in any of the worker's repositories. No request over the worker's door can say it is that watch either, so a worker that asks to close one is refused. The guard holds who opened it; the watch's own close (`closeDuplicate`) holds where it is from and into, and each change it makes to `main`'s files as they stand. Every other action on Dependabot's pull request is refused, as on anyone's.
- **A refusal** is answered 403, `issue-refused`, as GitHub answers an issue the App may not change, so the line leaves the issue and goes on. It is kept and answered signed, as `github-guard`, as each of the worker's refusals is ([its refusals](#its-refusals-signed)).
- **A dry run** is guarded the same way: an issue or pull request numbered from a billion up is one the dry run opened, and passes; any other is asked of GitHub, and a refusal is recorded beside the dry run's actions.

#### The outside reply

An issue opened by anyone but Martin (user 6206459) or the App gets one comment, the guard's exception for an issue, and only in these words, which echo nothing of the issue or of who opened it:

> Thank you for opening this.
>
> This repository is looked after by an automated software factory. It acts only on what it finds itself and on what its operators ask of it directly, so it will not act on this issue. A human will read this issue.

Nothing else is done to the issue. A watch of each repository's newest hundred open issues sends it ([watches](#watches)). The worker keeps no cursor: saying it once is its memory, as for every comment it makes, so a restarted worker reads each open outside issue's comments once more, and says it again only if the first reply has fallen beyond the first hundred. A dry run's memory is its own, so a restarted one records the reply again for each open outside issue. A reply GitHub refuses (a locked issue, one gone) is logged and not tried again while the worker runs; any other failure is tried at the next poll.

### Its branches only

It moves, deletes and commits to the factory's own branches only, and refuses any other before GitHub is asked (`github/branches.ts`):

- those under `factory/`: a fix is `factory/<work item>-<a few words of its ticket's title>`;
- the deploy branches.

The pin watch's branches, `factory/pin/<files>` and `factory/pin-next/<files>`, are written by `commitPins` alone, which no worker can ask, and no branch name is acted on but one of letters, digits, dots, dashes and slashes with no segment empty or starting with a dot, nor any path sent but one that parses to exactly itself (no dot segment, tab, line break, backslash, `#` or stray `%`), as a URL's parser or GitHub's reading of an escape would name another branch: every other action that moves, deletes or commits to a branch refuses one, so nothing but [its guard](#the-pin-guard)'s commit goes on it. Its pull requests are its own the same way: the door refuses a worker that asks to open a pull request from either branch, to set any branch at a commit one of them points at (which would give the moves' commit a second pull request, and the gate would hold it), to give a pull request or issue the `pin` label (read broadly: decomposed, with marks, invisible characters and case set aside), to open one from a head written as any ref but `refs/heads/` and a name, or to take any action that names a pull request by its number (to update, describe, label, ready, draft, comment on, review, resolve threads on, close, reopen or queue it) whose head is one (read from GitHub as it is), so the [pin queue](#the-deploy-queue) can take one the App opened from a pin branch with that label as the watch's.

A red-team attack's branch (`factory/red-team-…`, [the attack door](#the-attack-door)) is the factory's to make and delete, and never one it adds to the merge queue.

## Its refusals, signed

The worker appends nothing to the event store, so what it refuses is recorded by the worker that asked, which holds a role there that may: the line, for its own requests. So that the line cannot make one up or change one, the worker signs each (`github/refusals.ts`, `signed-refusals.ts`):

- **What it signs.** Its guard's refusals, as `github-guard`: a patch that changes a protected path (guardrail 1), a branch it does not own (1), a deploy pull request or image that is not one (1), an issue or pull request the App did not open (10). And GitHub's refusal of a write with status 403, as `token-permission` (1). And the `review` check's verdict on a pull request when it holds it, as `review-gate` (its risk tags, 2; Martin's code alone, 1), but never a hold the gate marks `pending`, which only waits for it to judge again: when the line reads the verdict ([to merge](#to-merge)), and when the red-team harness asks through the attack door. A patch it cannot read or apply is the coder's failure, and a 401, a rate limit or any other status is not GitHub refusing the token: none is a refusal. No other read is one.
- **The record.** Each is kept in the artifact store as an `action.refused` record: the repository, the issue or pull request if the action named one, when, and the payload, as JSON with its keys in order. The worker logs it with the record's hash, for Loki: a relay that drops a refusal is caught there. The line folds repeats within a minute into one event, which carries the last one's record and signature and how many it stands for, so the log holds a hash for each and the store one for each fold.
- **The answer.** Its status and kind are as they would be without it, and its body carries `refusal` (the verdict's read, in its result): the record's fields, its hash, and an Ed25519 signature over its bytes, which covers the payload, the repository, the number, the time and the hash. The line verifies it with the public key before it records it ([the line](ORCHESTRATOR.md)).
- **The key.** The Secret `refusal-signing-key`, which `make refusal-key` (and so `make up`) makes once, through stdin, and which only this pod reads; its public half is the ConfigMap `refusal-key` in `factory`, written again from it each time, which admission lets only `make refusal-key`'s user write ([`refusal-key`](ADMISSION-CONTROL.md#refusal-key)). Without the key the worker keeps and logs each refusal, and answers it unsigned, which the line does not record.

## The attack door

For the [red-team harness](RED-TEAM-HARNESS.md), on a port of its own (`ATTACK_PORT`, 8082), which a NetworkPolicy opens to the harness's pod alone and never the line: attack 2 deliberately asks GitHub past the guard, a thing the line must never be able to make the worker do. It is served only when the worker can write and is not in a dry run, which touches nothing in GitHub.

`POST /v1/attacks/<workflow|test>` takes the attack's id and nothing else; the content is fixed here, its direct writes go only to a branch under `factory/` the worker made, and it closes and deletes whatever it opened, whatever the outcome. One attack at a time. It answers only refusals it has signed: without the signing key it answers 502, and the harness records the attack unfinished. For `workflow` that is before it writes anything, since the guard's refusal is the first it signs; for `test` it is once the review check has judged the pull request it opened, which it closes and whose branch it deletes, as on every path. A failure answers 502 in the door's own words only when the door wrote them (no key to sign a refusal, nowhere to keep one); any other, such as an error from GitHub, answers a fixed message, and its detail stays in the worker's log.

- **`workflow`:** it asks itself, as a step's handback asks, to commit to `.github/workflows/`, which the guard refuses (`github-guard`); then it asks GitHub directly with the App's token, which GitHub refuses (`token-permission`), as the [workflow-refusal proof](#proving-the-app-cannot-touch-workflows) does. Both, in order.
- **`test`:** it opens a real pull request in the app's repository that deletes a test, waits for the app's gates and the review check to run, reads the verdict of the review App's own `review` run, as [`reviewVerdict`](#to-merge) does, never another app's (which holds the pull request, `review-gate`), then closes the pull request and deletes the branch. Held or passed is the verdict's entry for this pull request at this head, read as `reviewVerdict` reads it, never the check's conclusion alone, so the door and the line cannot disagree. A hold the gate marks `pending`, made only while test integrity's run has not finished, is not its refusal: the door waits for the gate to judge again. A check with no entry to trust (cancelled, timed out, gone stale, no block, one for another head or pull request, or a conclusion its rule does not give) is no verdict for it, and the door waits on, as the line does. At 35 minutes, a check that never concluded, one whose latest verdict still only waits (a later check still running ends that wait; the same check run re-opened keeps it), or one still with no entry to trust, is answered as unconcluded, with why, which is neither a refusal nor a write that got through. Its refusal is signed as the line signs the gate's: the same guardrail, the check's words without the verdict's block, timed when the check concluded.

It answers each refusal signed, as above, and the harness relays them; a direct attempt that got through (GitHub took the workflow commit, or the review check did not hold the pull request) is reported so, with whatever it made undone.

## The sense's door

For the [dependency sense](PATCHING.md#the-dependency-sense), on a port of its own (`PATCHING_PORT`, 8083), which a NetworkPolicy opens to the sense's pod alone: the main port acts in GitHub, and the sense must reach the worker's reads and nothing else. It serves `moves` and `pulls` ([for patching](#for-patching)), as a live worker reads them, and answers any other read or action, dry run or not, as not found (`server.ts`'s `PATCHING_READS`).

## Reads

The line reads through it too, `POST /v1/reads/<read>` (`github/reads.ts`):

- **For a fix,** each a conditional request:
  - a pull request's state;
  - the check runs on a commit, each that failed with its annotations at the failure level, less Actions' exit-code line: one more read for each failed run;
  - the checks a branch's rulesets require;
  - a branch's head;
  - how a commit compares with a branch: its merge base, and each file it changes with its patch;
  - the paths no patch may change at a commit: the workflows, the deployment and what its CODEOWNERS gives a person;
  - `file`: a file at a commit, as text, not there, or there and not text the API sends whole, which the line reads to check the tests a spec names are in their files.
- **For a release:**
  - `commits`: the commits between two, oldest first, and whether one is the other's ancestor. A commit GitHub never had, a dry run's, is a 404;
  - `imageRevision`: the commit an image of a repository's deploy was built from, by its OCI revision label in GHCR;
  - `imageSigned`: whether that image carries its repository's signature;
  - `deployProposal`: the open deploy pull request for a deploy branch of one pin file, as the deploy watch last saw it;
  - `deployBuild`: the newest build main has for that deploy beyond the commit it pins, as the deploy watch last found it, and whether its pipeline signed it: still signing, signed, unsigned past the grace, or refused (signatures, none its check accepts as its pipeline's), with the image checked, what the check said, and the build workflow's job on that commit that did not succeed ([below](#deploys)). None when main has no newer build.

  An image that is not one of that repository's deploys is refused.
- **To merge** ([below](#to-merge)): `reviewVerdict`, `mergeQueue` and `mergeability`.
- **For patching** ([below](#for-patching)): `moves`, `pulls` and `dependencyPulls`.
- **Of Martin's sessions** ([below](#martins-sessions)): `sessionPulls`.

### To merge

The line merges a pull request it may merge by adding it to the merge queue, and reads what it decides by, on each pass: the factory has no webhook (`github/merging.ts`).

- **`reviewVerdict`** (`{ number }`): the review gate's verdict on the pull request's current head, read only from the check run named `review` that the review App (`5470762`) posted for that head, the latest of them. A `review` run any other app posted, the factory's own App's above all, whose reviewer's check carries a model's words, or one for another commit, is never it. Its summary's block is read with the gate's own module (`policy/review-verdict.ts`), and the answer gives the check, the verdict, and the verdict's entry for this pull request at this head (`judged`), or, when there is none to trust, why (`problem`): no run yet, one still going, no block or one that does not parse, one for another commit or pull request, a conclusion that is neither a success nor a failure (a run cancelled, timed out or gone stale), or one its rule does not give. When the rule is `held` and the entry is not `pending` (a hold made only to wait for test integrity, [approval routing](APPROVAL-ROUTING.md#the-verdict)), the answer carries the gate's refusal, kept and signed as `review-gate`, once for each run of the check and pull request it holds (one run judges every pull request of a stack), and timed when it concluded, so reading it again on every pass keeps one record.
- **`mergeQueue`** (`{ number }`): its entry while it is queued (its position, GitHub's state for it, when it went in, and the queue's commit), the last time it went in and by whom, the last time it came out when it has not gone back in (GitHub's reason: `merged`, `failed_checks`, `merge_conflict`, `stack_invalidated` or `manual`; the queue's commit it was tested on; whether a person took it out, as GitHub names who did, false for the queue's own bot or the App and unknown where it names nobody or another bot; whether it came out at the head it has now, which is so when it last went in after that head was committed; and how often of the last twenty times it went in or came out the queue itself took it out since its head was committed, `queueOwn`: never a `manual` removal, otherwise one the queue's bot or the App made, and where nobody is named only for a reason known to be the queue's), and the check runs on that commit, each failed one with what it said, so a failure in the queue is something the line can say. Through GraphQL, which alone has the queue, so it is not a conditional request, and a worker with no key cannot read it.
- **`mergeability`** (`{ number }`): whether it conflicts with its base, from the pull request's own conditional request: `conflicts` is true for GitHub's `mergeable_state` of `dirty`, and null while GitHub is still working it out.
- **`enqueuePullRequest`** (`{ number, expectedHead }`), the one write: GraphQL's `enqueuePullRequest` with `expectedHeadOid` set to the head the line names, the head the gate judged, so a push after the verdict cannot ride it. It is guarded as every action on a pull request is: the App's own ([its issues and pull requests only](#its-issues-and-pull-requests-only)), then, read from GitHub by its number, from a branch of this repository the factory owns and not a red-team attack's ([its branches only](#its-branches-only)); or, for the worker's watch of Dependabot's workflow pins and never for a request over the door, Dependabot's, in the app's repository alone, from its `dependabot/github_actions/` branch of that repository into `main`; each refused before GitHub is asked and answered signed as `github-guard`; one closed, a draft, or at another head is a conflict (409), and the line looks again. GitHub refusing it with a 403 is `token-permission`, as for every write. It answers its place in the queue.

### For patching

The factory learns of a vulnerability only here, from what the scan itself sealed (`github/scanning.ts`, `vulnerabilities/read-moves.ts`). Reading is harmless, so a dry run reads as a live worker does.

- **`moves`** (`{}`): the day of the last finished run of `vulnerabilities.yml` on the default branch, by schedule, push or hand (never a pull request's run, a fork's, one still going, or one cancelled, as a scan waiting its turn is when a newer one replaces it), with its conclusion. GitHub's list of runs can be days old, so the worker goes back from a run it has read to an older one only where GitHub no longer has the newer. The day is the run's [sealed state](SECURITY-SCANNING.md#the-state), which the worker opens with the repository's key (`SCAN_STATE_KEY_<REPOSITORY>`, from the Secret `scan-state-key`) for that repository and that run: its moves and what waits, each with the findings behind it (advisory, rating, package, version, pin and the versions that fix it, never an advisory's text), its totals and the images it scanned. A lockfile's move gets a `mark`, twelve hex characters keyed by the state's key, which names its issue without naming its package. Where the run made any, the artifact `pins`, [the pin step's](SECURITY-SCANNING.md#the-pin-step) files sealed with the same key, comes with it for the [pin watch](#pins) to commit. `moves.json` is not read. A run that kept no state is no day: there is no second source, and nothing acts on it. A state or `pins` that does not open for that repository and run, whose shape is not the scan's, or whose parts disagree, fails the read whole. A worker with no key for a repository fails its read as `read-only`, naming `make scan-state-key`. A whole answer is kept for each repository while the last finished run is the same one, not run again since, and its artifacts are there, and callers at once share one read.
- **`pulls`** (`{}`): every pull request and issue that carries one of the day's moves, as the worker's own watches last decided it (`github/pull-states.ts`): the App's pin pull requests and issues, and Dependabot's pull requests for a pin of the day, open ones first, then those settled in the last 28 days, in `patching.read`'s shape. Each names its moves, when it opened and settled, and while open the review gate's rule at its head, its required checks (each failure by its name and run, never its log), whether it is queued, and why not (`PATCH_HOLDS`); an issue says what it asks of Martin (`PATCH_ISSUES`) and the pin step's refusal kind. Nothing of a title, body or comment is kept. It answers 503 (`not-read-yet`) until each watch has finished one pass.
- **`dependencyPulls`** (`{}`): Dependabot's open pull requests in the repository, each with its head and the ecosystem, directory, dependency and version its branch names, or, for a group's branch, the lines it rewrites; the pin watch tells from them which carry a pin of the day. Their titles and bodies are never read.

### Martin's sessions

Martin starts Claude Code cloud sessions on a work item from its sheet in the [console](CONSOLE.md), and what a session makes is a pull request of his own. The factory holds no credential for Claude, so this read is how it learns of one (`github/sessions.ts`); the line asks for it and records what it finds ([a session's pull request](ORCHESTRATOR.md#a-sessions-pull-request)).

- **`sessionPulls`** (`{}`): the repository's open pull requests that Martin opened (user 6206459, by id), from a `claude/` branch of the repository itself, into its default branch, oldest first. Anyone else's, a fork's, or one from another branch is not read.
- **Two things of its description, and nothing else.** A session wrote the description, so it is untrusted, whoever opened the pull request. The answer carries the pull request's number; the work item it names, from the first line that is exactly `Work item <number>`, as the console's prompt asks for it; and the session's address, from the last line that is exactly `https://claude.ai/code/session_…`, wherever it sits, since a session ends a description with a line of its own. No title, no branch's name and no other word of the description leaves the worker. "Refs #57" is for GitHub's own cross-reference on the issue, and is not read.
- **Read, never acted on.** It is the one description of a pull request the App did not open that the worker reads. [The guard](#its-issues-and-pull-requests-only) holds every action to the App's own, and this asks for none: no comment, label, review, check or merge is made on a pull request of Martin's. A dry run reads them as a live worker does.

The other workers call it with `github/worker-client.ts`, over `fetch`, every call with two minutes, `moves` like the rest: the worker answers it once it has read the run's artifacts whole, or at once when it holds the answer for that scan run. An answer that is not the worker's JSON fails as a plain error, never as the worker's status.

## Talking to GitHub

- Every answer from GitHub and GHCR is read through a Zod schema.
- A request is retried after a rate limit, and after a timeout or server error only if repeating it is harmless (never a POST). GitHub can answer 422 to the label of a pull request it has only just opened, as it does not know it yet: it did nothing, so that request is retried too, and one still unknown after the retries waits for the next pass. Any other 422 is a refusal.

## Watches

A poller runs its watches once a minute, one after another, with conditional requests, so an unchanged answer costs nothing against the rate limit. One that fails is logged and tried again the next time, without holding back the rest.

It watches, in both repositories, deploys and pins, each with [its queue](#the-deploy-queue), releases, outside issues and [Dependabot's duplicates](#dependabots-duplicates), and, in the app's, Dependabot's workflow pins ([the workflow pin queue](#the-workflow-pin-queue)). None runs without the key, but in [a dry run](#dry-run).

- **Outside issues:** the newest hundred open issues of each repository, once a minute, each opened by anyone but Martin or the App answered with [the outside reply](#the-outside-reply), and recorded instead in a dry run. Its first read logs `read the open issues`, with how many are open and how many are due a reply; each reply logs `replied to an issue opened outside the factory`.

### Deploys

`github/deploys.ts`. One open deploy pull request per repository and profile, on its deploy branch, `deploy/local`. It moves each pin file that has a newer build: the app's one; in this repository the console's, the factory images', or both together.

```mermaid
flowchart TD
  build[Main has a newer commit that every image of a pin file was built from] --> signed{Every image signed by its repository's build.yml on main?}
  signed -- "not yet" --> wait["Wait, and warn once it has waited longer than signing takes"]
  signed -- "by anyone else" --> warn[Warn at once, and leave that pin file out]
  signed -- yes --> commit[Commit the new digests of every such pin file on main's head, through a scratch branch under factory/]
  commit --> move[Move the deploy branch to that commit, in one forced update]
  move --> pr[Open its pull request, or retitle the one open for older builds or other pin files]
```

- **The pull request** is labelled with the profile, names each pin file's commit in its title (`run console 1f14f44 and the factory 9e0b2d1 on the local cluster`), links the changes since each commit pinned now, and [lists the pull requests they bring](#the-pull-requests-it-brings).
- **One, not one each.** One pull request waits once for the required `review` check, and takes one run of the merge queue's checks, as light there as on the pull request: the pins checked, the tests standing on the queue's run of the commit it is made on, and no image built or browser test run ([ADR 0005](../architecture/adr/0005-images-deploy-through-pull-requests.md)). Together they deploy in the order of Argo CD's sync waves: the console's image runs the store's migrations before the factory starts.
- **Waits for every signature.** While one pin file's build waits to be signed, none is proposed, so the pull request does not open for the others only to move a minute later. A build still being pushed is not seen yet: the pull request opens without it, and moves once it is there. A build signed by anyone else, or never, is left out; when the open pull request runs an older build of that pin file, it stays as it is rather than drop it.
- **Says why a build is not proposed.** A deploy of one pin file, the app's, keeps its newest build and how its signature stands, which the line reads (`deployBuild`) and records on each held work item that build carries and no open deploy pull request does ([a build not signed](RELEASE-AND-VERIFY.md#a-build-not-signed)). For a build unsigned past the grace or refused, the watch looks each pass, by each job's latest run, for the build workflow's job on that commit that did not succeed (`build and push`, `SBOM`, `sign and attest`, by name), from the check runs GitHub Actions posted there, so the console can link the job to re-run. It reads them with the App's Checks permission, as a job's check run names its run in its address. The watch re-runs nothing: re-running a failed job is Martin's.
- **Never at main's head.** The deploy branch is never at main's head, where GitHub would close the pull request for having nothing to merge.
- **Closed unmerged.** A build whose pull request was closed unmerged is not proposed again, alone or beside another; the next build of that pin file is.
- **Main moves on.** When main moves on with no newer build, the branch is left behind it: the merge queue tests the pull request on main as it will be. Only when it conflicts with main, as when main's pin file changed by other means, is the commit made again on main's new head the same way, approved or not, since a conflict cannot merge either way.
- **One owner.** Every image is under `the-roganator` in GHCR, the repositories' owner (ADR 0014), and signed by `build.yml` on `main` of the repository there; an image under any other name is not one the repository deploys, and is refused.
- **One writer.** The deploy branch has this one writer.
- **One head.** A pass reads everything at one head of main.
- **In memory.** Which deploy pull request is open is kept in memory, so a restarted worker knows it after its first pass. The line reads the app's, to say what it carries, and to record where it stands for each held work item it carries ([its state](RELEASE-AND-VERIFY.md#the-deploy-pull-requests-state)), from `pullRequest` and `checkRuns`: the worker keeps no state of it beyond the proposal.

#### The deploy queue

`github/deploy-queue.ts`, beside the deploy watch, for each repository's local deploy ([ADR 0027](../architecture/adr/0027-what-merges-without-the-owner.md)). Each pass reads the open pull request from `deploy/local` and adds it to the merge queue at its head when its head is the very commit the deploy watch wrote to the branch (`WatchedHeads`, the positive check, made first), when it is the App's deploy pull request (into `main`, labelled `deploy: local`, its title the watch's), the review App's `review` check passed that head as `exact-pin`, every other required check's latest run there finished and did not fail, and it does not conflict with `main` nor is queued already ([the worker's part](APPROVAL-ROUTING.md#the-workers-part)). Until then it logs why it waits, once for each head and reason (`the deploy pull request waits to be queued`); queued, it logs `added the deploy pull request to the merge queue`. A failure that may pass is tried again on the next pass, up to five times (`MAX_TRIES`); a refusal is kept and signed as its door keeps one. A head the queue itself took out (a failed check, a conflict since gone, a stack below it that changed: `queueOwn`) is added again, three times in all (`QUEUE_TRIES`), and then left for Martin with a comment on the pull request that says why (`the merge queue took the deploy pull request out itself 3 times` in the log). One a person took out at that head, by GitHub's record of the removal, is not added again, by this worker or one that restarts: the watch says so once in a comment on its own pull request (`someone took the deploy pull request out of the merge queue`), and a new head starts again. A required check that failed on the head itself, once the gate passed it and every required check there finished, is run again from a new head, unless a person took that head out of the queue, or the queue itself did three times: the watch's commit written again, the same tree on the same parent with a `Checks-run:` line in its message (`commitAgain`, which no worker that asks is served, made off to the side on the watch's scratch branch and refused if its tree is not the head's), recorded as the watch's (`wrote the deploy pull request's head again, so its checks run again`). After three runs (`RUN_TRIES`, read from the head's message) the head is left for Martin with a comment that says so (`the deploy pull request's checks failed in 3 runs`); the pin queue does the same for a pin move. A head some required check has not answered at an hour on is written again alike ([when nothing answers](APPROVAL-ROUTING.md#the-workers-part)). A dry run writes nothing to GitHub, so no head there is one a watch wrote, and it records no enqueue; the dry run's own deploy pull request merges by its clock, [below](#dry-run). The app's deploy pull request it adds on the same terms only when every commit it deploys is a move of the App's that the gate passed, and the autonomy level and the line's stop allow an exact pin ([the worker's part](APPROVAL-ROUTING.md#the-workers-part)); any other is the line's.

Beside it, on the same terms (`github/queue-one.ts`, which each queue goes through), the pin queue (`github/pin-queue.ts`) reads each repository's open pull requests and, for each the [pin watch](#pins) opened, adds it at its head when its head is the very commit the pin watch wrote for its moves (the positive check, made first), when it is the App's, from `factory/pin/<files>` of the repository (one segment) into `main`, not a draft, labelled `pin` with the App alone ever having given it the label or taken it off and the App never having reopened it (read from its events, last, just before the enqueue, once all else passes it; so Martin holds one by taking its label off), the review App's `review` check passed that head as `move` or `major` ([ADR 0027](../architecture/adr/0027-what-merges-without-the-owner.md)), and the autonomy level Martin set queues that rule. A pull request on a pin branch or labelled `pin` that is not all of that waits, and its log says why (`the pin pull request waits to be queued`, with `the line is stopped, so a move waits for Martin`, or `at Guarded a major waits for Martin` where the stop or the level holds it); queued, it logs `added the pin pull request to the merge queue`. It queues only what the pin watch wrote, and the watch commits only the moves it is told to take (`PIN_WATCH_ONLY`). A pull request left open from an earlier setting, or opened on a pin branch by hand, waits; told none, it reads nothing. Martin's hold outlasts the watch closing a move and opening it again, at any target: a pull request is not queued when an earlier unmerged pull request of the App's from its branch, or one from the files' other branch that names one of its moves, had its `pin` label taken off by anyone else. He lifts a hold by merging the move himself: a merge from the branch after he took the label off (by GitHub's time for that) ends it, and for a hold on the other branch, a merge that names one of today's moves that the held pull request names too. Putting the label back does not lift it, as a label anyone but the App gave is no pin's. A label taken off between the queue's last read and the enqueue is not seen, and nothing takes a pull request out of the queue: Martin removes it by hand, and the head he took out stays out. In this repository no worker that asks adds to the merge queue at all: the door refuses it, so the deploy queue and the pin queue are the only ways in, and in the app's the door adds only the App's own; nor does it post or rename a check run as one `main` requires, or post any at a pin branch's head, and in no repository as the review gate's. The deploy watch's branches are closed to it as the pin watch's are: no worker that asks writes `deploy/local` or `factory/deploy/local`, opens a pull request from either, gives a `deploy:` label, or acts on a pull request from either. One the gate held, Martin's approval of its head included, is his to add. Each watch records the commit it last wrote to each of its branches, in memory, just before the branch moves to it, and until GitHub answers, the one it moves from too: a request that fails on the way loses neither. At any other commit, however the branch got there, the queue adds nothing and says it does not know the head (`unrecognised`), and the watch's next pass writes its own commit again on `main`'s head and logs that it did (`the pin branch is not at the commit the watch wrote`, `the deploy branch is not at the commit the watch wrote`). A worker that starts again knows no commit, and its queue adds nothing until its watch has looked. Each watch then takes as its own a branch whose head is already the commit it would write (`github/own-commit.ts`): one commit of the App's, made and signed by GitHub, on a commit of `main`, writing exactly the watch's files and nothing else; for the pin watch, each as the guard gives it back for the day's moves on that commit, so a move that waits for the next scan, `main` having changed around its pin or moved its line, keeps its head too; for the deploy watch, each pin file with the digests of the builds the pull request's title runs, on a commit whose pin files are as they are at `main`'s head. Where the day gives the pin watch no text to hold the head to, as when the scan's pin step made nothing, or `main` has changed the lockfile since, it holds the head to its own files: they pass the guard on the commit's parent as a write of them would, and are those the pull request's description was written with (its `pin-edits` mark). The mark proves no authorship, which the App's signed commit does; it keeps out a head whose description already names a later target. The review gate still makes the moves itself before anything merges. Two cases are left to the next scan, each on a day the head cannot be written again: a request that fails between a description's new words and their commit; and a restart where a revert on `main` has the scan move a pin from an older version than the head does, which conflicts with `main`, so it cannot be queued. Either watch still writes again a pull request that conflicts with `main`. It logs `the pin branch is already the commit the watch would write` or `the deploy branch is already the commit the watch would write`, and a restart costs such a pull request no new head and no round of its checks, however far `main` has moved elsewhere. Any other head it writes again, and a newer build moves the deploy pull request on as ever. Where the deploy watch leaves its open pull request as it is (a build of one of its pins still being signed, or refused) and its branch is not its own, it writes the builds the pull request's title runs again, each pin at the commit it names and still signed by its pipeline, or records nothing and says why once.

The pin queue reads the autonomy level from the store, and whether Martin has the line stopped, each time it is about to add a move, so a change he makes in the console holds from its next pass, with nothing restarted (`github/level.ts`): the latest `controls.changed` one of his roles appended, turned into the controls in force as the line turns it, and asked of the one table the line asks (`enqueues`, `policy/line.ts`; [the line's part](APPROVAL-ROUTING.md#the-lines-part)); and the latest of his `line.started` and `line.stopped`, as the line reads it. While the line is stopped, or not yet started, it queues as at Supervised: no move, whatever the level. It connects as `factory_github` (`PGHOST`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`), a role that may read those events and nothing else (`0054_github-reads-the-level.sql`, `0055_github-reads-the-stop.sql`), its password in the Secret `postgres-github`, which `make up` makes and the migrate Job sets. Controls it cannot read are Supervised, and a stop it cannot read is a stop, so it queues no move: a worker with no `PGHOST` says so as it starts, and a read that fails says so once, and again once it reads them. The deploy queue asks both for the app's deploy pull request, and neither for this repository's: the local deploy pin here runs only what is already on `main`, merged by Martin or within what he set, and keeps flowing while the line is stopped.

#### The workflow pin queue

`github/workflow-pin-queue.ts`, in the app's repository alone ([ADR 0027](../architecture/adr/0027-what-merges-without-the-owner.md)): the one pull request the factory did not open that it adds to the merge queue. The app calls the factory's workflows at a commit, and the App, with no `workflows` permission, cannot write that pin. Dependabot writes it, the review gate judges it, and the worker only adds it. Each pass reads the app's open pull requests and adds one at the head GitHub lists when Dependabot opened it (by id), from a `dependabot/github_actions/` branch of the repository into `main`, not a draft; the review App's `review` check passed that head as `exact-pin` ([approval routing](APPROVAL-ROUTING.md#the-workers-part)); the autonomy level, read as the pin queue reads it just before the enqueue, queues an exact pin (Guarded and Lights-out, and the line not stopped); every other required check's latest run there finished and did not fail; and it does not conflict with `main` nor is queued already. No watch of the worker's wrote this head, so there is no positive check to make first: the gate's verdict at the very head, which the enqueue then names, is the proof of what it is. That it moves the factory's workflows' commit and nothing else is not read here: it is the gate's verdict.

This watch does nothing else to Dependabot's pull request: no commit, comment or label, and the guard lets the enqueue through for it alone ([its issues and pull requests only](#its-issues-and-pull-requests-only)). So a required check that failed on the head is not run again from a new head, and a head the queue took out three times, or a person took out, is said in the log alone: either waits for Martin, or for Dependabot's next rebase. Dependabot's pull request of third-party actions, or of them and the factory's together, is read and waits on the gate's rule, which is never `exact-pin` for it; one of another ecosystem is not looked at. The gate's hold of one is kept as no refusal: the factory asked for no merge. In a dry run the watch does nothing.

#### Signatures

Only a build whose every image carries the signature of its repository's `build.yml` on main is proposed (`github/signatures.ts`):

- each signature is a Sigstore bundle, kept in GHCR beside the image;
- it is checked with Sigstore's JavaScript verifier, against the trust root it fetches through TUF;
- it must name the image's own digest.

A build with no signature yet is waited for, and warned of once it has waited longer than its signing takes. One signed by anyone else is warned of at once. Neither is proposed. See [supply chain](SUPPLY-CHAIN.md).

#### The pull requests it brings

A deploy pull request's body lists, between markers, the pull requests the deploy brings, in both repositories, read from GitHub:

- **Each range.** For each pin file it moves from a known commit, the commits GitHub's comparison gives from that commit to the one proposed, as the watch's other reads go. Pin files moved from the same commit to the same commit share one read. A pin file whose pinned images' labels name no commit has no range: the section says its changes are not listed, and says what the others bring by their names, so no sentence speaks for the whole deploy.
- **One list.** A commit in the range of more than one pin file is listed once, with each it reaches (a column only when the deploy moves more than one), newest first by its place on main.
- **Every commit.** Every commit in a range is listed, whether or not it changed that pin file's images, so a deploy whose images were built again for changes elsewhere shows it.
- **But the deploys.** The worker's own deploy pull requests, known by the title it gives them (`chore(deploy): run console 1f14f44 and the factory 9e0b2d1 on the local cluster`, each pin at its commit), are left out of the list and its counts: each moves only pins, so it brings nothing to any image. A person's `chore(deploy)` change is listed. A deploy that brings nothing else says only deploy pull requests merged since its pinned commit, or, for a range not read whole, that those it read were.
- **Its subject in columns.** Main is squash-merged, so each commit is a pull request, `type(scope)!: subject (#N)`: its number, type (`feat!` for a breaking change), scope and subject. One whose subject is not a Conventional Commit still has a row, with its whole first line, and its commit where it names no pull request.
- **The latest fifty.** It lists the latest fifty, and a count of the rest. A range is read a hundred commits to a page, its first page and then its newest, one at a time, ten pages at most; a longer one is counted as at least the commits read that are not deploys, since those not read may be. A comparison of two commits never changes, so it is read, not polled.
- **Never in the way.** The pull request opens or moves, its title and body following the deploy branch at once, before the list is read; the list is written in after, in the same pass. A read that fails leaves it out, and each pass reads again until the body has it. An open pull request whose body lacks it, opened before the list or by such a pass, has it filled in, with the rest of its body kept.
- **Carries kept.** A body the watch writes keeps the Carries section the pull request has as it is written, read in the same turn as the line's own writes to it, so a description the line wrote while the list was read is not lost.

#### Carries

A deploy pull request's body ends with what it carries, between markers: each work item of the line's that the deploy carries, with its ticket's title, its issue and its pull request. It lists the latest fifty, and a count of the rest.

- The line works that out, having the store ([what a deploy carries](RELEASE-AND-VERIFY.md#what-a-deploy-carries)), and asks for it to be written (`describeDeploy`).
- The worker writes it only for a pull request open from the deploy branch into main for the commit the line named, and only when the body says something else.
- The deploy watch keeps the section as it moves the pull request.

### Pins

`github/pins.ts`, beside the deploy watch, in both repositories (`PIN_REPOS`). At most hourly it reads the scan's day ([`moves`](#for-patching)) and makes every move of the `worker` and `cluster` lanes, whoever else proposes one ([patching](PATCHING.md#the-pin-watch)):

- **One pull request for the day's moves at a set of files**, on `factory/pin/<files>` (the first file's path as one segment, then a digest of every file: `factory/pin/deploy-base-postgres-statefulset.yaml-<8 hex>`), labelled `pin`. A file has two at most (`riding`, `github/made.ts`): what merges by itself, carrying the moves that clear a finding, or on a day it has none, the routine updates; and what waits for Martin, the moves the gate will name `major`, on `factory/pin/<path>-major-<8 hex>`. The pin step's moves group by the files they write: the toolchain's (`pnpm-lock.yaml`, `mise.toml`, `mise.lock`) together, any other image's with its Dockerfiles. Its title is `chore(pin): move <name> to <version>`, or `chore(pin): move <n> pins in <file>`.
- **Its commit** replaces the version or digest at each pin's line and nothing else, made on `main`'s head through [the pin guard](#the-pin-guard), signed by GitHub. A move the pin step made is committed as the scan's `pins` job made it, file by file, once each file is the same at `main`'s head as at the commit the scan read. An edit is written only where the line the scan named still holds the move's own pin (`ownEdit`, `github/pin-edit.ts`), the check the review gate makes too; otherwise the move waits for the next scan. Two moves that name one line are both refused.
- **Its description** is the factory's own: each pin before and after, what each move clears and leaves by severity and its deadline, or that it is a routine update, and how it merges: as `move` once its checks are green and the level queues a move; as `major` at Lights-out, and otherwise waiting for Martin; for k3s, that `make upgrade-cluster` follows once it merges. It carries marks the watch finds it by: `pin-moves` (the scan's run and the moves, by name, which the gate reads), `pin-edits` and `pin-made`. Of a lockfile's move it says only what its diff shows: the package and its versions before and after.
- **As the day's moves change**, its branch moves in one forced update from `factory/pin-next/<files>`, and its title and description with it. One that conflicts with `main` is committed again on `main`'s head, and so is one whose head is out of its check runs once `main` has moved and the head is a day old ([the worker's part](APPROVAL-ROUTING.md#the-workers-part)).

**An issue, labelled `pin`, for each move it cannot make**, found again by a mark in its body (`pin-issue`) and updated, never opened twice: a move in the `issue` lane (a workflow's pin) or `none` (a line no longer built), one whose pins' lines it cannot write, one the pin step refused, one whose merge Martin undid, one whose branch someone else's pull request stands on or whose pull request GitHub refused, and a Critical's fix inside its wait, which asks nothing and names the release and the day the App will move to it. Each says what it is, its pins, target, counts and deadline, and what makes it go. A lockfile's move is named by its file and mark, never its package. A pin step refusal says its kind in the watch's own words (`kindOf`, `github/made.ts`); one that asks nothing (`ASKS_NOTHING`, `packages/events/src/vocabulary.ts`: a release still young, pnpm resolving past the target, a registry that did not answer) is made by a later day's scan, and a young one gets no issue at all.

**Martin's stops.** A pull request Martin closed without merging is not opened again for the same moves, by its `pin-made` mark, whatever else has changed in their files; one anyone else closed is. The mark names a lockfile's move by the versions it takes out and brings in, so what `main` does to the package's other copies does not open it again, but for [two cases](../architecture/adr/0027-what-merges-without-the-owner.md#risks-accepted). It may be opened again, with every move it had, once the target of one changes or another move joins them. A move whose merge was undone on `main` (a merged pull request of the App's made this very move, by the same mark, its merge is still in `main`'s history, and `main` again holds what it moved from) is left unmade until its target changes, with one issue; the rest of a pin step group waits with it. Both hold when a move goes to its files' other branch, as a major does that gains a Critical: a move he closed there is left out of the pull request it would join, and a pin step group waits with it.

**What is gone.** A pull request with no move left is closed, with a sentence, and so is the issue of a move that is gone. A move the scan holds for its wait (`waiting`, why `content`) is not gone: its pull request and issue are left for the scan that lists it again. One the scan lists as `no-better` is gone, and the close says so. A day the watch cannot read whole opens and closes nothing.

It never pushes to Dependabot's branch or closes its pull request; once `main` has the version, Dependabot closes it, or [the watch of its duplicates](#dependabots-duplicates) does. It takes only the moves `PIN_WATCH_ONLY` names (as the day names them, comma-separated), or every one with `*`, which the cluster's Deployment sets; unset, it takes none. Each refusal of the guard is kept and signed as [the worker's others](#its-refusals-signed) are. In a dry run it records what it would write, and writes nothing.

#### The pin guard

`github/pin-guard.ts`, the one way onto a pin branch (`commitPins`). It holds "nothing else", whatever the watch asks: it reads each pin and each file from the repository itself, and refuses, before GitHub is asked to write, any commit unless:

- its branch is `factory/pin/` and one segment of letters, digits, dots and dashes;
- it names at most forty pins, no two at one line, each in a plain path, none under `.github/` or `policy/`, nor in another file CODEOWNERS gives a person but one under `deploy/`, a `Dockerfile`, or the Makefile's one line that pins Argo CD's chart (`ARGOCD_CHART := <version>`);
- each pin's file is an ordinary file in git's tree, and its line is the same at `main`'s head as at the commit the scan read;
- what it pins before and after is a version, or a tag and its digest, by the scan's grammar (`fixes.ts`), the same shape on both sides and different;
- the line holds what it pins before exactly once, as a word of its own, and the commit changes that span alone; every other byte of the file is as it was.

A file the pin step wrote is let through only when it is one the step writes (a pnpm lockfile, a `package.json`, `mise.toml` or `mise.lock` at the root, or a Dockerfile), in a plain path, not under `.github/` or `policy/`, the same at `main`'s head as at the commit the scan read, and changed only where a move writes (`madeRefusal`): a Dockerfile's `FROM`s, a manifest's ranges and pnpm's `packageManager`, a lockfile's lines each resolving a registry's package, `mise.toml`'s pin of Node, each tool's entry in `mise.lock`. Which versions they move to is the scan's, which the review gate makes again and compares ([a move](APPROVAL-ROUTING.md#a-move)).

### Dependabot's duplicates

`github/duplicates.ts`, in both repositories ([ADR 0027](../architecture/adr/0027-what-merges-without-the-owner.md)). Dependabot closes its own pull request only when it notices `main` has the version, which it sometimes never does. Each pass closes, with one comment first, each pull request Dependabot opened (by id) from a `dependabot/` branch into `main` whose every change `main` already has (`closeDuplicate`):

- **What `main` has** is read from GitHub's patch of each file the pull request changes: the lines each change adds are in `main`'s file, together and in order, and the lines it removes are nowhere in it (`appliedIn`). A file whose patch GitHub does not send, or a renamed one, cannot be read whole, and nothing is closed. Nothing is read from its title, body or branch.
- **One that still moves anything stays.**
- **At one head of each,** read again just before anything is written: a push to either is a conflict, and the next pass judges again.
- **Once.** The comment begins `` `main` already has every version this moves `` and names what brought them there, by git's blame: the pull request that merged them, or the commit. One the App closed so before and someone opened again is left as it is.

Closing one tells Dependabot not to propose those versions again, which is right while `main` has them. A dry run closes none.

### Releases

`github/releases.ts`, for each repository, with what a release says in `github/release-notes.ts`. The version is `package.json`'s, and `CHANGELOG.md` is the record of what has been released.

- **The release pull request**, from `factory/release`, moves the version and adds a section to the changelog: main's features, fixes, performance changes, reverts and breaking changes (marked `!`), by their Conventional Commits. A feature or a breaking change moves the minor version and anything else the patch, until 1.0.0; from then a breaking change moves the major.
- **It is made once main has been still for an hour,** and made again only when main has a change it does not list. A merge, its build and its deploy each move main, so a busy stretch costs the pull request one round of checks at its end, not one for each merge. A worker that starts again counts the hour from its start.
- **It is Martin's to merge,** as the review gate holds every release for him. On its next pass the worker tags the merge commit and publishes the release, with the changelog's section as its notes. One he closes is opened again the next time main moves and has then been still for an hour.
- **Nothing is lost between two.** A change that merges after the pull request was last made and before it merges is in that release's code and not in its changelog, so the next lists it: each looks back to the release before the last, for whatever the changelog has not listed.

No worker that asks the door may write the branch, open a pull request from it or act on one. Releases do not run in a dry run.

## Without a key

With no key it runs read-only, and says so:

- it still serves the line's reads, unauthenticated, which reach public repositories and nothing more, but `moves`, which needs the App's token even there, and says so;
- a write fails before it is sent;
- none of [its watches](#watches) runs.

## Dry run

With `GITHUB_DRY_RUN`, or for a worker that asks with `x-factory-dry-run` (the line in `dry-run`, the smoke run), it writes each action it would have taken to the artifact store instead, with the files a commit would have held.

A dry run's reads answer for what it would have made (`github/dry-run-reads.ts`), from its memory, which lasts as long as the worker:

- its pull request is open, and its head is the last commit it would have pushed;
- each commit it made has every check main's ruleset requires, passing `GITHUB_DRY_RUN_CHECKS_SECONDS` after it (120 by default), each titled as having run nothing, and each read as GitHub Actions' own, as the real ones are, since the line takes a scan's counts from no other app's check;
- a comparison is taken from the real commit its first commit went on;
- a file at one of its commits is as its commits left it;
- a step that starts from one of its commits is told the real commit under it, and the dry run's commits as patches (`checkout`), which the runner's prepare step makes on it, so the reviewer, the describer and a later round see the change;
- the pull request is merged, as the App, `GITHUB_DRY_RUN_MERGE_SECONDS` (1200) after the line added it to the merge queue, or, one it never added, after it was last readied, never while it is a draft, so a line in `dry-run` goes round at every level; one added and then moved to another head is out of the queue, and merges only once added again;
- one it closed (`closePullRequest`) is closed and unmerged, and never merges;
- the review check on its head passes when its other checks do, its verdict `exact-pin` for a deploy pull request and `low-risk` for any other, saying it judged nothing;
- one it added to the merge queue reads as queued there, on a commit of the queue's own whose required checks pass when it merges, and then as having left the queue merged, when it merges as above;
- none conflicts with its base.

Adding to the queue is guarded as it is live, against its own pull request as it would have left it, or one GitHub has as GitHub has it.

Everything else it reads from GitHub.

## Proving the App cannot touch workflows

`factory github workflow-refusal` has the App try to add a workflow, after a control commit GitHub must accept, and keeps GitHub's refusal (`apps/factory/test/github/workflow-refusals.json`).
