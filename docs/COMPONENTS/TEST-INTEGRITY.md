# Test integrity

Stops agents weakening tests to get green. Part of the [GitHub plane](README.md#github-plane).

- **v1:** two gates on the app's pull requests ([shared gates](SHARED-GATES.md)).
- **Later:** mutation score on changed code (Stryker); acceptance criteria without a tagged test.

## Test integrity

It reads each test file of the base and the change (`gates/tests.ts`: Vitest's and Jest's `describe`, `it` and `test`, with their modifiers), and fails:

- a deleted test file or test;
- a test newly skipped, left to do, made to run only on a condition, or narrowed with `.only`;
- a test that loses any `expect` or `assert` call it made. Each call is kept as text, the whole chain (`expect(res.status).not.toBe(500)`), with spacing, line breaks and comments between code and a trailing comma taken out, and every plain string in single quotes, so a test reformatted still asserts what it did. A call changed is one lost: keeping a test's name and turning its expectation around (`toBe('no-store')` to `toMatch(/max-age/)`) fails, as it is the weakening the gate exists to stop, and leaves a test named for what it no longer checks. Assertions added pass, and a call made twice must still be made twice.

A test that moved under its name to a file the base did not have has moved, not been deleted. Two tests of one name in a file are each matched with their own: first with one left exactly as it was, wherever it now is, then in order. So reordering them changes nothing, and deleting one of them fails as a deletion.

Each failure is an annotation on its file, such as `"a product page > says when it was last dusted" was deleted` or `"files > keeps nothing of the other files" no longer asserts expect(headers('/site.css').get('cache-control')).toBe('no-store')`. When the gate sends a change back, the line gives the [coder](CODER.md#its-prompt) these words, and the coder is told the rule before its first round.

### Tests the spec contradicts

A change's spec can contradict an existing test: a criterion that every asset may be cached contradicts a test that the stylesheet is never kept. That test has to change, and the gate allows exactly the tests the pull request's description names, in a section of its own:

```markdown
## Tests the spec contradicts

The spec's criteria contradict these existing tests, so this change may delete, rename or rewrite them, and no other.
Test integrity names each one in its summary.

<!-- factory:contradicts -->
- `test/app.test.ts`: files > keeps nothing of the other files
<!-- /factory:contradicts -->
```

- **Only what lies between the markers is read.** Each line is a test file's path from the repository's root in backticks, `: `, and the test's full name, its `describe` names and its own joined with ` > `. A line in any other form, more than one pair of markers, or more than 10 tests fails the gate, with an annotation saying why. A marker ended with `--!>`, which also ends a comment in HTML, is a marker too. An entry may not have `<!--`, `-->` or `--!>` in it, and a test's name may not have a `#` before a digit, or an `@` before a word that is no scoped package's name, which GitHub would turn into a link or a mention: such a test cannot be named, so a change to it fails the gate and the round holds for Martin. A name that holds a scoped package's (`@grpc/proto-loader`) is written whole as inline code, where it is only text, and read back as the name inside; so is a name that is itself one span of code. `gates/contradicts.ts` reads it and writes it, and the GitHub worker writes it with the same code.
- **A named test may be deleted, renamed or rewritten.** A rename shows as the old test deleted and a new one added, and the summary lists both. Skipping a named test, `.only`, or rewriting it to assert nothing still fails: a contradicted test is put right or removed, not left dead. An entry names a test, not a file: a file deleted whole excuses only the tests named in it. An entry naming no test the base has excuses nothing, and the summary says so.
- **Every excused test is seen.** The summary has a section for them, and each gets a warning annotation on its file, `"<test>" was deleted, as the spec it was changed for contradicts it` (or rewritten), so it shows in the pull request's files. Only failures go back to the coder, so a warning never reads to it as one. On `pull_request` the run also writes a notice of what it judged, `Test integrity judged #<n> into <base>` (the base from `PR_BASE_REF`), since its excuses come from that pull request's description alone: the [review gate](APPROVAL-ROUTING.md#the-gate) reads a run only when that notice names the pull request it judges, into the base it has now. In the merge queue it writes none.
- **The gate reads the description through the API each time it runs**, never from the event, which holds it as it was when the run began: by the pull request's number on `pull_request`, and in the merge queue by the number in the queue's branch (`gh-readonly-queue/<base>/pr-<n>-<sha>`), which the workflow passes the step in its environment (`PR_NUMBER`, `MERGE_GROUP_HEAD_REF`). Anything else fails closed. That needs `pull-requests: read`, which the test integrity job alone holds, and the app's caller grants. It asks only when the change would fail without the description, so a change that weakens no test never depends on GitHub answering; then a description it cannot read fails the gate. Editing the description runs nothing again: the gate judges it at the next push, or in the queue.
- **The factory writes the section** from the spec in force, which the planner wrote. The line gives the GitHub worker the spec's tests on every push, and the worker writes the section from them and takes out any the describer's text has ([descriptions](GITHUB-WORKER.md#descriptions)), so neither the coder nor the describer can name a test. **A person can write it too**: Martin, for a test his own change contradicts, or an outside contributor. When the gate fails a change for weakening a test, its summary links to this section, and never shows the section's text or markers itself. The review gate holds every pull request Martin did not open, and the summary names every test excused, so an excuse is never silent.

## Tests first

Not required: the line records it and the console shows it, and nothing is held on it. The change's new and changed tests, with what changed in its test folders, run against the base's source. The check fails unless at least one fails there. A change that adds or changes no test, a move of pins among them, has nothing to run there, and the check is skipped: the job before it, `tests changed`, makes the same read of the two trees, and tests first runs whenever that read did not succeed. The console says nothing of a skipped tests first: no round says its tests pass or fail on the base, and the sheet's signals leave it out.
