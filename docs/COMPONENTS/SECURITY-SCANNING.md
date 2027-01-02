# Security scanning

Code, dependencies, images and secrets. Part of the [GitHub plane](README.md#github-plane).

- **v1:** CodeQL, Dependabot, its malware alerts, GitHub secret scanning, the dependency graph of every package each lockfile resolves, the daily scan of everything either repository runs or pins, the lockfile gate on both repositories' pull requests, and two more gates on the app's.
- **Later:** Semgrep, licence checks, a gate on known malware.

## CodeQL

`codeql.yml` analyses the TypeScript and the workflows, with the `security-and-quality` queries, on every pull request, `main` and once a week, in both public repositories: the app's calls it. Each repository's `main` ruleset holds a pull request while its own analysis finds a new security alert of medium severity or higher, or a new error ([repositories and rulesets](REPOSITORIES-AND-RULESETS.md#the-rulesets)). A false positive is dismissed in code scanning, with a written reason. CodeQL does not run in the merge queue, which does not wait for it.

## The lockfile gate

`lockfile scan` (`apps/factory/src/gates/lockfile-scan.ts`) runs on every pull request and in the merge queue, in both repositories: `check.yml` here, and `app-gates.yml` in the app's gates. It fails on any vulnerability, at any severity, that the change's lockfiles have and the base's do not.

- **What it reads:** every `pnpm-lock.yaml` and branch lockfile (`pnpm-lock.<name>.yaml`, which pnpm reads or merges) git tracks, at any depth and fixtures included, of the base and of the change: whatever points pnpm at a lockfile (`lockfileDir`, a flag, a variable), the one a frozen install reads is tracked, so it is read. Each YAML document in it is scanned alone by Trivy from a directory holding only it, since pnpm reads a lockfile's later document where Trivy reads only its first; pnpm's env lockfile, the document that pins pnpm itself and its config dependencies, has those named as dependencies so Trivy reads them as production's. Each is development dependencies included, both against one advisory database pulled once from GHCR, as the daily scan's is. A lockfile the same on both sides is scanned once; one only the change has is compared with none.
- **What is new:** a vulnerability is known by its lockfile, its advisory, its package, and whether a production dependency reaches it (Trivy's `Dev`). A package moved to another version with the same advisory brings nothing new; one a production dependency newly reaches does; one the base reaches from production and the change only from development is less reached, not new.
- **It fails on what it cannot read:** a lockfile, or a document of one, Trivy reads no packages from, on either side, unless it holds nothing but its `lockfileVersion`; a document where Trivy did not read every package it lists under `packages:`, which pnpm installs whatever other sections say, or that is not written plainly enough to list them (flow style, quoted or merged keys at the top level); one whose report is empty or cannot be parsed; and a `pnpm-lock.yaml` git tracks as a symbolic link or a submodule, which pnpm would follow. So does any other symbolic link git tracks: pnpm follows a link to a directory, so `lockfileDir` pointed through one installs from a lockfile outside the checkout, which nothing reads, and git cannot say where a link leads.
- **Judged by code the change cannot alter:** the script, Trivy's pin and the base's lockfiles come from the base (`pull_request.base.sha`, or the merge group's base) here, and from this repository at the pinned commit in the app's gates; only the change's lockfiles come from the change, as data, and nothing in either checkout runs. Here, a base with no gate and a change that brings it in, the gate's own first landing, judges nothing and says so in a notice; a base with no gate otherwise fails. The job is read-only. In the app's gates it refuses any event but `pull_request` and `merge_group`, and is skipped with the rest for the App's deploy and release pull requests.
- **Exceptions:** an entry in force in `policy/vulnerabilities.ts` on this repository's `main`, for the repository, the lockfile, the package and the advisory, excepts that finding, which the summary names and which fails nothing, so a fix whose release also brings in an excepted finding is not held by it ([exceptions](#exceptions)). The workflow puts `main`'s file in place of the one beside the script before it runs; nothing is read from the change that could except anything. In the app's gates the image scan and dependency review take their exceptions from the same file ([on the app's pull requests](#on-the-apps-pull-requests)).

The summary names each finding the change brings in, its package, version, advisory, severity and whether production reaches it: the change is public and has not merged.

## What the scans counted

The lockfile gate and the app's image scan each end with a notice on their check run of what each side has in all, by severity, each finding once, excepted ones too: `Lockfile scan counted, before: critical 0, high 1, medium 2, low 0, unknown 0; after: …` (`Image scan` for the other). Counts alone, never a package or an advisory, on either repository. A finding Trivy cannot rate counts as `unknown`. A scan writes none unless it read every side it compares: a lockfile it could not judge, or an image's report that is not Trivy's own (`SchemaVersion` 2 with a list of results, each vulnerability in it rated in words), leaves the run without one.

`apps/factory/src/gates/counts.ts` writes and parses the notice by one fixed grammar, and is the only source of the counts the line records on `gate.finished` (`findings`) and the work item's card draws: never a number a pull request or an agent states of itself. The GitHub worker reads the notices only from GitHub Actions' latest run of a scan for the head it reads (a run another app posts under the scan's name is never read, and the line does not record it as the scan, so it hides nothing), whatever the run concluded, and the line takes a run's counts only from its own scan's notice, all alike: a notice in the scan's words that does not parse, or two that disagree, gives no counts, never zero.

## On the app's pull requests

Besides the lockfile gate:

- **Dependency review** (GitHub's) fails a dependency with a known vulnerability the change brings in, but an advisory it is told to allow.
- **Trivy** (pinned by digest) scans the base's image and the change's, and fails on a high or critical vulnerability only the change's has. Its notice counts what each image has ([what the scans counted](#what-the-scans-counted)).

The three gates that judge a dependency take their exceptions from `policy/vulnerabilities.ts` on this repository's `main`, and read them through one module (`apps/factory/src/gates/exceptions.ts`): the entries in force, on the day it runs, for the repository the gate judges (`GITHUB_REPOSITORY`, the caller's). The lockfile gate and the image scan ask it which of their findings an entry excepts (`except`), and dependency review asks it for the entries for the repository's lockfiles, whose advisories it then allows (`lockfileEntries`):

- **The lockfile gate** excepts each entry's finding in that entry's lockfile.
- **The image scan** excepts each entry's finding in the app's own image, the item its list names (`ghcr.io/<owner/name>`, from the repository, never from the change); the summary names each, and it fails nothing.
- **Dependency review** is given, as the advisories it allows (`allow-ghsas`), the GHSA id of each entry for one of the app's lockfiles (`dependency-allow.ts`). An entry names its advisory as Trivy does, often by its CVE id, and dependency review knows a GHSA id alone, so each is looked up in GitHub's advisory database, for the entry's package in npm, with the job's read-only token: an advisory that does not affect that package allows nothing, and one the database does not hold is named in a warning. Dependency review allows an id across the change's lockfiles; the lockfile gate beside it holds each entry to its own.

An expired entry, or one for another repository, excepts nothing in any of the three, so no gate has a bypass of its own. The app's gates read it so from the commit of `app-gates.yml` the app's `gates.yml` calls.

## The dependency graph

GitHub's dependency graph, and so Dependabot's alerts, read a repository's manifests, which name its direct dependencies alone. `vulnerabilities.yml`'s `graph` job submits the rest: on each push to `main`, a snapshot of every package each lockfile on the repository's list resolves, indirect ones included, to the dependency submission API, and the app calls it (`workflow_call`) at a pinned commit, on a push alone, for its own.

- **Nothing of the repository runs.** Its checkout keeps no credentials, and each lockfile alone is copied into an empty directory, which Syft's image reads, by digest, from its one pin (`deploy/images/syft/Dockerfile`, which `build.yml` attests SBOMs with too), read-only and with no network, for its `github-json` snapshot. Nothing is installed. The script (`graph.ts`) comes from this repository at the workflow's own commit.
- **Direct and indirect, runtime and development, and what each depends on,** are the lockfile's: Syft marks every package direct and at runtime, and gives as a package's dependencies the packages that depend on it, so the script sets a package direct when an importer names it, at runtime when an importer's dependencies or optional dependencies reach it, and depending on what its entry in the lockfile names. pnpm itself, which the lockfile also resolves, is a direct development dependency.
- **One snapshot replaces the last:** each names the commit, the ref and the graph's correlator, `dependency-graph.yml` (a new one would leave the last snapshot under that one in the graph for good), from a job whose token has `contents: write` alone and which refuses any event but a push to the default branch.
- **A change to it proves itself** on its own pull request, as the scan does: the same snapshot of the base's checkout, in a job with `contents: read` alone, that submits nothing, installs each lockfile as the scan's coverage does, and fails if the snapshot lacks a package `pnpm list --depth Infinity` names, calls one direct or indirect where pnpm lists it the other way, or names no indirect package. Its log gives both counts.
- **Dependency review** compares a pull request's manifests with the base's graph, so it sees a submitted indirect package on the base's side alone: it can find one removed, never added. What a change adds to a lockfile is the lockfile scan's to judge.

## Known malware

A release found to be malicious is reported by Dependabot's malware alerts, switched on in both repositories. GitHub's Advisory Database takes in the OpenSSF malicious-packages feed (OSV's `MAL-` records) and alerts on each advisory GitHub has reviewed; since `main` submits every package its lockfile resolves ([the dependency graph](#the-dependency-graph)), an alert covers an indirect dependency as much as a direct one.

- **Trivy reads no malware advisory.** So neither the lockfile gate nor the daily scan sees a malicious release, and the alerts are what does.
- **They tell; they hold nothing.** An alert is raised against the default branch, after a merge, and goes to Martin from GitHub. No pull request fails on one, and nothing in the factory reads them.
- **What keeps one out before that** is the [waits](#waits), since most malicious releases are pulled within hours and a pulled release does not install; pnpm's refusal of a provenance downgrade and of a dependency's install scripts; and `--frozen-lockfile` on every install in CI.
- **What is left** is a pull request that adds a package long known to be malicious, which is found on `main`, not before. A gate on the feed in the lockfile gate and the daily scan would close that: a verdict of its own, since such a record has no severity for a deadline and usually no fixed version to move to, with a second source of advisories and exceptions of its own.
- **The setting is made by hand,** in each repository's Settings, under Advanced Security, Dependabot: GitHub's API has no field for it, so `scripts/github-settings.ts` neither sets it nor sees it drift. Of GitHub's auto-triage presets there, "Dismiss package malware alerts" stays off: it would dismiss the alert for a package malicious at every version, which is what a mistyped name installs.

## The daily scan

`vulnerabilities.yml` scans everything a repository runs or pins, every day (04:17 UTC), on each push to `main` and by hand, and the app calls it (`workflow_call`) at a pinned commit to scan its own. Each finding is an alert in the code scanning of the repository that owns it, at the line that pins it, in one of the categories `vulnerabilities/01` to `vulnerabilities/20`.

- **What is scanned** is the repository's list (`apps/factory/src/vulnerabilities/inventory.ts`): each lockfile git tracks, read as the lockfile gate reads them; each image of ours, from the SPDX SBOM of each platform `build.yml` attested, verified with `cosign verify-attestation` against its signer; every other image by pulling it, from CI's copy by digest where there is one; each chart's images, from what `helm template` renders with the values it is installed with; and the images k3s's release lists. A pin the list does not read (`inventory.ts --unlisted`) fails `make check`.
- **The operating system's packages in an image of ours** are read from its SBOM as from the image. Trivy reads them from Syft's SPDX only once it is told the system and each package's source package, by which the distributions name their advisories, and Syft gives both in the package's purl alone; so the scan says them Trivy's way first (`sbom.ts`). Told only the system, Trivy misses most findings and fails nothing.
- **Node itself:** Trivy reads no Node runtime, so the scan reads each image's Node version (from its SBOM, its `NODE_VERSION`, or an operating system's `nodejs` package) and matches it against Node's own core vulnerability database (`node.ts`), fetched each run and refused when it cannot be read.
- **With what:** Trivy, as the binary in the image its one pin names by digest (`deploy/images/trivy/Dockerfile`), whose bump passes `check.yml` only when Aqua's release workflow signed the image for that version; an advisory database pulled from GHCR each run and refused when more than a day old. The scripts, and the tools they run, come from this repository at the workflow's own commit; the scanned checkout is data. All of it runs in [the tools' sandbox](#the-tools-sandbox). A pull is tried again on a fault (a dropped connection, a timeout, a 429 or a 5xx), never on an answer.
- **Coverage first.** The `coverage` job installs each lockfile with the pnpm the scanned repository pins, with no scripts, pnpmfile or `.npmrc` of its own, and fails when `pnpm list` names a package Trivy did not read.
- **Where results go:** one SARIF file in 20 runs, each a category of its own, since code scanning keeps only 5,000 results a run; all 20 are uploaded every time, so no category keeps stale results open. A result's fingerprint is its item, its package and its advisory, so moving a pin that keeps a finding keeps its alert, and moving it past the fix closes it.
- **A run that cannot read an item fails and uploads nothing:** a lockfile Trivy reads no packages from, an SBOM with no verified attestation, or whose operating system's packages Trivy did not read every one of, each by its source, an image of ours that cannot be pulled, a chart that does not render. No alert closes because its item went unread.
- **One third-party image it cannot read costs that image alone.** Its findings are carried from the last [state](#the-state) as that run judged them (`carried`, `deadlines.ts`), so none of its alerts closes, and the run ends failed, naming it. Where carrying would not be exact, the run fails before it uploads anything.
- **It proves it can see.** Each run also scans an image of ours from before Node 24.22.1 (`proof.ts`), uploads nothing for it, and fails unless it finds CVE-2026-111497 in its Node.
- **It uploads again when GitHub fails.** Code scanning can record an error on one category (`Unknown Error`) and process none after it. The scan then uploads the same results again, at most twice, and only on an error GitHub recorded (`upload-again.ts`).
- **It checks what code scanning kept.** Code scanning can drop part of an upload and call its processing complete, so after its last upload the run fails unless each of the 20 categories has an analysis of that upload with no error (`alerts.ts`), asking again for five minutes while GitHub works. An earlier scan of the same commit does not count.
- **Exceptions hold the alerts.** Then the scan dismisses the alert of each result an [exception](#exceptions) in force excepts, and reopens every alert of its categories dismissed with no exception in force, by anyone (`alerts.ts`), so a finding is closed only by its fix or excepted only by an entry on `main`.
- **A change to the scan proves itself** on its own pull request: the same scan of the base's checkout, in the same sandbox, in a job that can write nothing and holds no key, reading each finding's days from the alerts, failing as the real run would, and uploading nothing but its public view of the moves. It is not run for a change that leaves everything it runs the same: the workflow's comments alone, or the pins of tools it does not install (`scripts/check-kind.sh scan`); a change it cannot read runs it. A newer push cancels the older push's proof. It refuses a pull request from a fork, whose token could read the repository's alerts. Every job that writes refuses any event but a push to the default branch, the schedule or a run by hand there.

## Deadlines

Before the upload, the scan finds what fixes each finding and gives each open finding a deadline (`deadlines.ts`), worked out every run from what it read, the registries, and the days the last run kept in its [state](#the-state).

| Severity | Days from the clock's start |
| --- | --- |
| Critical | 2 |
| High | 7 |
| Medium | 30 |
| Low | 90 |

- **Severity** is the higher of Trivy's and the advisory source's own (GitHub's advisory for an npm package, the distribution's for an operating system's, Node's for Node's). A finding neither rates takes Low's days.
- **What fixes a finding** is its kind's to say (`apps/factory/src/vulnerabilities/kinds/`): each kind answers its releases newer than the pin, newest first, each with a day its publisher did not write, and `kinds/wait.ts` judges every kind alike. The fix is the pin's [one target](#moves) where that clears the finding; else the oldest younger release on the pin's line that clears it, which comes due first; and only where its own line has none, another major's. A fix gives way to a newer release on the pin's line once that one has waited: the move goes to the newer, and where that clears the finding too, the finding keeps its deadline. For an image, a chart, k3s and a tool, at most the three oldest younger releases are scanned or rendered for it.
- **What fixes what, in an image.** In an image of ours, a finding in its runtime stage's base comes with a newer base, an npm package a lockfile of ours resolves comes through npm, and a package a tool brings (the runner's pnpm) comes with a release of that tool; anything else its Dockerfile adds has no fix to count from. In a third-party image, a newer tag on its line, or the same tag at a newer digest. k3s's node image, and the images only its release brings, are fixed by a k3s release on its Kubernetes minor. A chart's image is fixed by a chart version that renders with our values; an image a values file pins by digest is an image of its own.
- **Never to a worse release.** An image's, a chart's or k3s's target is a fix only where it has fewer findings than the pin, worst severity first (`kinds/worth.ts`), the excepted left out of both. One that clears none of the pin's findings is still moved to, as a [routine update](#routine-updates), where it is no worse than the pin; where it is worse, there is no move that day, and the pin waits as `no-better`.
- **A fix is installable once its release has waited** [seven days](#waits). Until then there is no deadline: a wait costs none, since the clock counts from the day the wait ends. The day a fix is installable never moves forward: it is the earlier of this run's and the last run's, so a tag pushed again each week does not keep a finding from coming due.
- **A line no longer built:** a tag that is not a version, whose image was made more than 180 days ago and still has the finding (`UNBUILT_DAYS`). It is a move with no target, in the lane `none`, with no deadline.
- **The clock starts** on the later of the day the fix is installable and the day the finding was first seen: the day the state gives, or, with no state, its alert's creation. A finding that was fixed and came back starts afresh. A rename keeps its clock: a finding new to a renamed item takes the day it had in the item it was. An exception does not restart the clock, since its alert is dismissed, not closed. An excepted finding has no deadline.
- **The run fails** on a new High or Critical with a fix installable, on a finding due within a day, and on one past its deadline, after the upload, so a new finding's alert exists. New is first seen today, or for one first seen inside its fix's wait, the first run that finds the fix installable. A new one with no fix yet fails nothing, so a failed run always means a move not yet made.
- **A source that does not answer** (npm, Node's index, a registry, a chart's index, a tool's or k3s's releases) costs only the findings that asked it, each keeping the fix the last run gave it. The run is judged, uploaded and kept, then fails naming the source (`Source not read: …`). Where a registry refuses an image the cluster runs, the scan reads it, and the digests `moves.json` lists for it, from CI's copy. What a tag serves today, which decides a move, is asked of its registry alone: a copy can be a day old.
- **Counts alone.** The log and the step summary count results by severity and by overdue, due within a day, within a week, later and no fix, and never name a package or an advisory, which code scanning holds.

The day's lookups of registries and releases are asked once a day (UTC) and kept for that day's other runs (`deadlines.ts --memo`); the scheduled scan and a run by hand ask everything afresh. Trivy's analysis of each layer is kept in an Actions cache keyed by Trivy's pin and the day. Only the default branch's runs save either.

## The state

What the scan keeps between runs (`apps/factory/src/vulnerabilities/state.ts`, [ADR 0026](../architecture/adr/0026-the-daily-scan-decides-every-move.md)), in one sealed file, `state.sealed`, the artifact `state` of its run:

- each finding as the run judged it, with the day it was first seen, its fix, the day that became installable, and what makes the same result again on a run that cannot read its image;
- the day's moves and what waits, whole, a lockfile's package among them (`SealedDay`, `read-moves.ts`);
- the day the scan first saw each image digest a tag served (`<repository>:<tag>@<digest>`) and each chart version (`chart <name> <version>`), which only the scan can date. A tag pushed again keeps each digest it served, each dated by its own first sight, so an image moves to the newest digest of its tag that has waited, even once the tag points at a newer one. A tag pointed back at an earlier digest has withdrawn those first seen since: none is moved to, and one the tag serves again waits from that day. The scan forgets a digest no pin holds once a later one has waited, so a tag pointed back at it after that serves a digest new to the scan, and withdraws nothing; nor does one pointed back only on a day some source did not answer, when every sighting is kept. The digest a pin holds is dated at least a second before the one its tag serves, where they differ, as it came out first: so a scan that first sees both at once never takes the older for the newer.

Everyone who acts on a move reads it from here alone: the GitHub worker ([`moves`](GITHUB-WORKER.md#for-patching)), the scan's `pins` job ([the pin step](#the-pin-step)) and the review gate's `move` job ([a move](APPROVAL-ROUTING.md#a-move)). `moves.json`, uploaded beside it, is its public view, and nothing acts on it.

- **Sealed, because the repository is public** and so are its runs' artifacts: AES-256-GCM over the gzipped JSON, with the repository's own key, `SCAN_STATE_KEY`. The seal binds the repository and the run, so a file moved from another run does not open.
- **The key is in the environment `scan-state`**, which only `main` may use ([repositories and rulesets](REPOSITORIES-AND-RULESETS.md#the-workflows)). Three jobs hold it, in steps that run this repository's code on Node alone: the scan, in one step that opens the last state before any tool runs and one that seals the next after them (`keep-state.ts`); the `pins` job (`scripts/pins.ts`); and `review.yml`'s `move` job (`scripts/moves.ts`). None of them imports a package (`scripts/imports.test.ts`), and every tool runs in [a sandbox](#the-tools-sandbox) that cannot reach the key. Between the scan's two steps the states are plain files on the runner, never uploaded, which the sealing step holds to their shape, the repository and the run. `make scan-state-key` makes each repository's key once, keeps it as the Secret `scan-state-key` in `factory`, which only the GitHub worker reads, and gives each repository's environment the same.
- **Found by where it is,** never by what it says: the newest earlier run of `vulnerabilities.yml` on the default branch, by schedule, push or hand, that has the artifact. A pull request's runs are never among those looked through.
- **Losing it resets no deadline.** A scan with no state it can open says so and reads the alerts, which hold each finding's first-seen day and fix. What they do not hold is an image's findings whole, and the day the scan first saw a digest or a chart version: those waits start again from that run. A state of a shape the reader does not know is no state.

### The state's threat model

What the state protects is the list of what is known to be vulnerable and not yet fixed in each repository, with its deadlines. What is at stake if a state is wrong is what the App moves, and when the scan fails a run.

| Who | What they can do | What stops it, or bounds it |
| --- | --- | --- |
| Anyone | Download every run's artifacts. | The seal: without the key `state` and `pins` show their size and nothing else. `moves.json` names no package of a lockfile's. |
| Anyone | Open a pull request from a fork, with their own copy of the workflow. | A fork's run is given no secret and waits for Martin's approval, and no reader looks through a pull request's runs. |
| A branch of the repository (the App's, Dependabot's) | Change the workflow to name the secret or the environment. | GitHub gives the environment's secret only to a run on `main` (`scripts/github-settings.ts`, read weekly by the drift check). The App cannot write a workflow, and the workflow, the scripts that hold the key and the sandbox are code-owned. |
| A pull request's run of the scan | Upload an artifact named `state` or `pins`. | Readers take one only from a run on the default branch, and it would not open. |
| Whoever can write an alert | Put any text in a Trivy alert. | The worker reads no alert. The scan reads them only with no state to open, taking only days and fixes, by one grammar: at worst a run fails, or a clock starts late. |
| Whoever can delete artifacts or runs | Delete the state. | The next scan reads the alerts. No deadline moves. |
| A tool in the scan's jobs or the gate's `move` job (Trivy, crane, cosign, Helm, kustomize, yq, pnpm, mise), compromised | Look for the key, read what it is given, or lie in its answer. | [The sandbox](#the-tools-sandbox) keeps the key from it. In the scan it can still read the day's state and use the job's token, which may write code scanning's alerts; in `pins` and `move`, the moves and a token that only reads. Its answer is held to a shape, not to the truth. pnpm and mise run with no script and no pnpmfile, and nothing of the scanned repository or the pull request runs. |
| A dependency `main` locks | Run inside a script that reads the key. | None of them imports one (`scripts/imports.test.ts`). |
| Someone with the key | Open every state sealed with it until it is changed. | They learn what anyone scanning the public repository would, plus the deadlines. They cannot make a state a reader takes: that needs a run on the default branch. `make scan-state-key` makes a new key once the Secret's entry is deleted. |
| The GitHub worker, compromised | Open the states. | As someone with the key. It cannot write one. |

What this does not protect: a scan run by hand on the default branch writes a state as any run does, and the tools' own answers are trusted, as everywhere in the scan.

## The tools' sandbox

Five jobs run their tools in a sandbox (`scripts/sandbox.sh`): the scan's `scan` and `pins` and `review.yml`'s `move`, which hold the state's key; `review`, the gate, which holds the review App's; and `scan proof`, which holds neither and proves the scan as it runs. On GitHub's runner a job's own user has `sudo` and Docker, so any program it starts can read the environment Node was started with, and its memory, even once Node has deleted a variable. So none of the tools here is ever that user.

**What runs inside**, as a second user:

| Job | Inside | Outside, on Node alone |
| --- | --- | --- |
| `scan`, `scan proof` | `scan.ts` and `deadlines.ts` whole, with Trivy, crane, cosign, Helm, kustomize, yq and git | `keep-state.ts`, in `scan` alone, before and after them: it opens the last state, then checks the next and seals it |
| `pins`, `move` | reading the two sides of a merge (`sides.ts`, in `move` alone) and making the moves (`derive-in-sandbox.ts`), with git, pnpm and mise | `pins.ts` and `moves.ts`, which open the state, check what comes back and, in `pins`, seal what was made |
| `review` | cosign | `review-gate.ts` |

**What it can reach:** the system, read-only; the tools; a `/tmp` of its own, gone when it ends; of the runner's home, only the files and folders the job names for it; the variables the job names; and the network. **What it cannot:** the key, the environment or memory of any process of the runner's, `sudo`, Docker, and the files GitHub reads a step's outputs and summary from. Whatever it leaves running is killed when it ends.

**What comes back** is text on its output, or files in a folder the job lent it, from which every link is removed first. Of what the scan prints to its step's log, GitHub is given an annotation as one, and any other workflow command as plain text (`--log`). `pins.ts`, `moves.ts` and the sealing step hold it to a shape and never quote it in an error. The sides and the moves are made in two runs, so pnpm and mise cannot touch what their files are compared with. In a job nothing turns the sandbox off. By hand, as `moves.ts --print` on the Mac, there is none, and the tools run as whoever started them.

**The tools are installed without being run** (`scripts/locked-tools.sh`): each is downloaded from where `mise.lock` says and kept only with the checksum it records. mise itself is the release and checksum the dev container pins, and Trivy the binary copied out of its pinned image. mise's action would run mise as the runner's user. Node alone then runs as that user, on this repository's code.

**What it does not protect:**

- **A tool's answer.** A compromised tool can still lie: hide a finding, or give a fix, a day or a move that is not so, in the right shape. The checks hold the shape, the repository and the run, not the truth.
- **What the scan's tools are shown.** In `scan` they can read the plain state of the day, and the job's token, which reads the repository, its packages and its runs' artifacts and has `security-events: write`: a compromised one could dismiss alerts, or upload results of its own. In `pins` and `move` the sandbox is given the moves to make, a lockfile's packages among them, and a token that can only read; `sides.ts` and cosign are given no token.
- **Where a tool connects.** Nothing limits it, so what a tool can read it can send anywhere.
- **What is trusted outside it:** Node, GitHub's own actions, and the runner image's own programs. Among them are those that fetch and unpack the tools, and git: GitHub's checkout runs it as the runner's user, and its reading of a merge is what the gate compares. It runs in the sandbox too, where it reads a pull request's commits, so that what they hold reaches nothing.

## What fixes it

Each result's message ends with what fixes it and the day that was first seen installable, in one grammar (`apps/factory/src/vulnerabilities/fixes.ts`): `Fixed by <target>, first seen <day>.` A finding with no fix installable has no ending. A result in a move then names the move's place in that run's moves and the run: `Move 3 of run 19234567890.` The scan reads the day back from the alert only on a run with no [state](#the-state) to open; the GitHub worker reads no alert.

| Target | As the message writes it |
| --- | --- |
| A version, or one for each copy of a package | `version 1.0.1`, `versions 1.0.1 and 2.0.3` |
| An image's tag and index digest | `image 2.14.3@sha256:<64 hex>` |
| A chart, or another major of it | `chart grafana 13.7.0`, `chart grafana 14.3.1 (a major)` |
| A k3s release | `k3s v1.37.2+k3s1` |
| A tool's release | `tool pnpm 12.17.0` |
| A line no longer built | `another line (this one last built 2025-10-16T08:00:00Z)` |

## Moves

`apps/factory/src/vulnerabilities/moves.ts` groups the day's results into moves, a pure function of them and of the pins that are merely behind. Every result with a fix on the same pin (its name and what it pins now) is one move, wherever it is pinned: one image in three Dockerfiles is one move of three pins, and a package locked at two versions is one move with a target for each.

- **One target.** A pin moves to the newest release that has waited on its own major (below 1.0, its minor; a tool, within `mise.toml`'s range; k3s, its Kubernetes minor), and to the next major only once its own has nothing newer (`targetOf`, `kinds/wait.ts`). Where a pin's findings are cleared only on the next major and its own has a newer release, it moves within its own first: that move counts them as left for the major (`forMajor`) and carries their earliest deadline, and the major is listed once the pin has moved.
- **What it says:** its pins, from and to, whether it is a major, what it clears and leaves by severity, its earliest deadline, how many of its results are new today, and its lane. The most urgent come first; routine updates follow, a lockfile's last, in an order that says nothing of a package's name.
- **Routine updates.** A pin that is merely behind gets a [routine update](#routine-updates) to the same target, in the same lane, carried the same way.
- **What waits.** A pin with a fix and no move today is listed in `waiting`, with why: `content`, its target has not waited (with the target and the day it comes due), or `no-better`, the target is worse than the pin. A result whose pin waits as `no-better` has no fix and so no deadline, even one the next major clears while the target on its own major is worse. A reader takes a pin no move lists as moved only where `waiting` does not name it. A Critical's fix inside its wait is an issue of the App's the day it is found, naming the release and the day the App will move to it ([its pin watch](GITHUB-WORKER.md#pins)).

The lane says who makes a move, worked out in this order:

| Lane | Who makes it | What |
| --- | --- | --- |
| `none` | nobody: an issue says so | a line no longer built |
| `cluster` | the App's pull request, then `make upgrade-cluster` | k3s, and what its release brings |
| `issue` | Martin, from the App's issue | a workflow's pin, which the App may not write |
| `worker` | the App's pull request | every other pin, in either repository |

A major is in the lane it would be in without its major: the review gate names it `major`, and the autonomy level decides whether it is queued ([approval routing](APPROVAL-ROUTING.md#the-workers-part)). In the app, the deploy that runs only the App's moves is queued by the worker as an exact pin, as the level and the line's stop allow; any other deploy of the app is the line's.

**The public view.** The log, the step summary and the artifact `moves`, `moves.json` (`MovesFile`, `MOVES_VERSION`), give the day's moves, what waits but a lockfile's, the totals the Patching panel shows, and `scanned`, every image the scan read with its digests, which the dependency sense compares with what the cluster runs. A lockfile's move there is "a package in `pnpm-lock.yaml`", with no package, version or line, which a public lockfile would turn into its name; the state and `pins` hold the rest, sealed. Nothing acts on this file: the day's moves are the state's.

### The pin step

A move no pin's line writes (a lockfile's package, Node, a tool mise pins, an image that brings Node or Playwright's library) is made in the scan's own run, so pnpm and mise never run where the App's key is. The `pins` job (`scripts/pins.ts`) runs after the scan has kept its state, on a push to the default branch, the schedule or a run by hand there, never on a pull request. It reads the day's moves from the state and makes each that rides in a pull request ([the pin watch](PATCHING.md#the-pin-watch)) with the pin step (`apps/runner/src/pins.ts`, through `scripts/derive.ts`), on a checkout of the commit the scan read, as data, as of the scan's time, with the pnpm and mise this repository pins and no script, pnpmfile or `.npmrc` of the checkout's. git, pnpm and mise run in [the tools' sandbox](#the-tools-sandbox), and the script checks each file they wrote against the scan's own checkout before it seals them. The review gate runs the same step on `main` with the same time and digests, and compares.

- **A package** a manifest names moves to exactly its target, its ranges moved to admit it. One only a parent brings in moves by `pnpm update <package>`, and every copy must then reach its own line's fix, or where its line has none the next line's, which the step is given from the advisories; a copy short of it needs an override in `pnpm-workspace.yaml`, Martin's file, and the whole move is refused as `override`, its deadline unchanged.
- **pnpm** resolves under the checkout's own `minimumReleaseAge`, which must be seven days or more (a checkout set lower is refused), at the scan's time, with each entry the lockfile already holds let in by name and version, since an entry merged after the scan can be younger than seven days at the scan's time. pnpm's own move writes `packageManager` too.
- **Node** writes `mise.toml`, `mise.lock`'s entry with each platform's checksum from Node's `SHASUMS256.txt`, and each `FROM` of a Node image. **A tool** writes its version in `mise.lock` and drops its old checksums, then `mise lock <tool>` writes each platform's download. Neither before the release is seven days old.
- **An image** writes each `FROM` of it at the target's tag and digest, once the registry serves that digest under the image's repository; the tag need not serve it that day. An image that runs another Node than `mise.toml` pins moves Node with it, and Playwright's image moves its library in the lockfile.

Moves that write the same files are one group, made in order, each on what the one before wrote: the toolchain's (`pnpm-lock.yaml`, `mise.toml` and `mise.lock`) in one, any other image's with its Dockerfiles, and a major apart. A move the step refuses is undone and the rest of its group go on. A fix it refused does not hold its file's turn: the file's routine updates go on in what merges by itself, as on a day with no fix ([the pin watch](PATCHING.md#the-pin-watch)). A refusal has one line of reason (the tool's own last cause where pnpm or mise refused, never its command line) and a kind, the step's own word for it (`REFUSAL_KINDS`, `registry.ts`): `young`, `provenance`, `script`, `override`, `resolved` (pnpm took a newer release than the target), `unanswered` (a registry gave no answer), and others. What it made, each file whole, and each refusal are sealed with the state's key and uploaded as the artifact `pins` (`github/made.ts`). The GitHub worker commits those files ([its pin watch](GITHUB-WORKER.md#pins)).

## Routine updates

A pin that is merely behind, with no finding a newer release would clear, is a move too, so nothing stays on an old version for want of an advisory (rule 6, [patching](PATCHING.md#the-rules)). It clears nothing, has no deadline and raises no alert; it is worked out (`isRoutine`: a move with a target that clears nothing and leaves nothing for a major), never a field. Every pin the scan lists is behind when its kind answers a newer release that has waited, and moves to [its one target](#moves), as a fix does:

- **A package** a manifest names directly; one only a parent brings moves with its parent or for a finding. `@types/node` is offered only releases of the Node major `mise.toml` pins. Playwright's library packages move with Playwright's image where a repository pins it.
- **An image** under `deploy/`, a Dockerfile's stage, the runtime stage of an image of ours, a value's pin, or an image a workflow names: a newer tag on its line, or the same tag at a newer digest. Its Node and library must have waited too.
- **A chart**, whose target must render with our values, or the pin waits.
- **k3s**, on its Kubernetes minor, and **every tool `mise.toml` gives a range**, within that range. Node moves with the Node image both repositories pin.

Not listed: an image of ours, whose digest the deploy pull requests pin; a pin with no tag; a line no longer built. A pin a finding's move has gets no routine update that day. A pin whose target clears none of its findings moves there as a routine update, where the target is no worse than the pin ([deadlines](#deadlines)). A lookup that fails costs that pin's routine update for the day, with one warning for its source, and changes no finding's fix, deadline or move.

## Waits

Nothing lands the day it is released. Every release is as likely to be malicious as any other, and nearly every one published from a stolen account was pulled within hours, a few days at worst: seven days covers those. So every release waits seven days before a move lists it, whatever it clears and whatever its major (`waitDays`, `policy/vulnerabilities.ts`). A finding changes how urgent a move is, never its wait.

| Pin | Its seven days count from |
| --- | --- |
| A package | npm's publish time |
| Node | Node's release index |
| k3s | the release's publication on GitHub |
| A tool mise pins | the later of the release's publication on GitHub and its newest download's upload (`releasedAt`, `registry.ts`) |
| An image's digest, a chart's version | the scan's first sight of it, less two hours' slack for a daily scan GitHub starts early |
| An image that brings a Node or Playwright's library | that Node's or that release's own day, as well as its own |

Each is a date the publisher cannot write: an image's build time and a chart index's `created` field are the publisher's, so a backdated release would skip the wait. For an image, a chart and k3s the move then pins exact content the scan itself saw and dated, which nothing resolves again.

The same seven days hold everywhere else a release comes in:

- **pnpm**, in both repositories: `minimumReleaseAge: 10080` in `pnpm-workspace.yaml`, strict, so where a range admits no release old enough pnpm fails rather than take a younger one. It holds CI's frozen install, a session, the lockfile the coder's change to a manifest needs, and [the pin step](#the-pin-step), which refuses a checkout set lower. A younger release comes in only by a line under `minimumReleaseAgeExclude` that names it and says why. Beside it, `blockExoticSubdeps` refuses a dependency of a dependency from a git repository or a tarball's URL, `trustPolicy: no-downgrade` a release with weaker provenance than the one before it, and no dependency's install script runs unless `allowBuilds` allows it.
- **mise:** `minimum_release_age = "7d"` in each repository's `mise.toml`, which `make upgrade-toolchain` reads.
- **Dependabot**, which proposes only what the scan does not list (`scripts/workflows.test.ts` holds its file to that): the actions and the dev container, with a cooldown of seven days. The app's bump of the factory's own workflows waits none: each is a commit of the factory's `main`. Its security updates read no cooldown; one is held at the gate for Martin, saying the scan missed something unless its moves or waits name it.

A Critical's fix inside its seven days is an issue the day it is found, which names the release and the day the App will move to it ([moves](#moves)). A wait is not a verdict: a release that has waited and is still bad passes it ([ADR 0027](../architecture/adr/0027-what-merges-without-the-owner.md), its risks).

## Exceptions

A finding that cannot reach us in the item it is found in is excepted by an entry in `policy/vulnerabilities.ts`, and nowhere else: the repository, the item (a lockfile's path, an image's reference, a chart's Application), the advisory (a CVE or GHSA id), the package, why it cannot reach us there, and the last day it is in force.

- **One item each.** The same package and advisory in another lockfile or image is still a finding. An image is named without its digest, so a refresh of the same tag keeps the exception, and a new tag is judged again.
- **At most 90 days.** An entry past its expiry, or with one more than 90 days off, excepts nothing, and the scan's log names it to be removed.
- **Read from `main` alone.** The scan, the lockfile gate, and the app's image scan and dependency review take the file from this repository's `main`, whatever commit their caller pins, so an exception holds only once Martin has merged it. A pull request cannot except its own finding.
- **Its test** (`apps/factory/test/vulnerabilities/exceptions.test.ts`) fails `make check` on an entry with no reason, an expiry not a day or more than 90 days away, a repository not the factory's, an advisory that is not a CVE or GHSA id, or an item not on that repository's list.
- **Scorecard's view.** `node scripts/osv-scanner.ts <owner/name>` prints the `osv-scanner.toml` the policy gives a repository, which OSV-Scanner reads for Scorecard; OSV-Scanner ignores an advisory across the repository, so the file is Scorecard's view alone. A pull request that adds an exception writes it again.
- **The drill.** `make drill-vulnerability PACKAGE=… VERSION=… ADVISORY=… RATING=critical|lower` prints the pull requests a vulnerability drill needs, in order: the two entries here, for the app's lockfile and its image, then the app's announced `chore(drill)` pull request that brings the pin in. Only a parent may bring it, at the parent's latest release and in a range that admits both the vulnerable version and its fix: while its finding is excepted a pin is merely behind, and a package a manifest names would get a [routine update](#routine-updates) before the finding returned. It refuses an expiry that is not the next day (UTC), so the finding returns with its deadline the day after. It opens nothing.
