# AGENTS.md

Software Factory: AI agents and deterministic gates that look after a live web app, built by Martin Rogan as a portfolio demo.

Read [`docs/INTENT.md`](docs/INTENT.md) first: why this exists and the bar everything is held to. [`docs/AGENTS.md`](docs/AGENTS.md) signposts the rest: read the page of the part you are changing before you change it.

Everything you write here is public and part of the demo. Write for a thoughtful reviewer.

## Commands

```sh
mise install && pnpm install      # the toolchain, dependencies and git hooks
pnpm exec vitest run <file>…      # the tests you need while you work, up to ten files: these run at once
make check                        # what CI requires: lint, types, tests, design tokens, manifests
make e2e                          # the browser tests, in the pinned image; UPDATE=1 takes the visual snapshots again, never on the host
pnpm dev                          # the console on :5173, with the samples
make                              # every other target, and what it does
```

On a Mac, whole sets of tests (`make check`, `sim`, `e2e`, `zap`) [take turns](CONTRIBUTING.md#one-set-of-tests-at-a-time) across every worktree, and a turn may be most of an hour away. Run them in the background, and never stop another session's.

## Where work happens

- **In a worktree of your own,** under `scratch/worktrees/`. The main checkout is shared: change nothing of its HEAD, index or tree, but for `git pull --ff-only` on a clean `main`. A hook refuses what would. Read another ref with `git show <ref>:<path>`.
- **Notes that must never be committed** go in the main checkout's `scratch/`, which git ignores. Never read `scratch/_archive/`.
- **Something found on the way** that the work does not need is one line in the main checkout's `scratch/INBOX.md` (the date, where, what, who saw it). Carry on: don't verify it, file it, or put it in the pull request or a comment.

## Code

- Node runs TypeScript directly: erasable syntax only, `.ts` extensions in imports, no build step but the console's.
- In the console, what runs every frame writes to the DOM through refs, and state changes only when the movement ends ([ADR 0007](docs/architecture/adr/0007-console-in-react-and-vite.md)).
- A comment says what the code it sits on cannot, in at most twelve lines ([comments](CONTRIBUTING.md#comments)).
- Nothing released less than seven days ago is installed, whatever it fixes. When pnpm refuses a package, find out why; an exception goes in `pnpm-workspace.yaml` with its reason ([waits](docs/COMPONENTS/SECURITY-SCANNING.md#waits)).

## Pull requests

- **Merging is Martin's.** Never merge a pull request or add one to the merge queue. What the factory may merge by itself is [approval routing](docs/COMPONENTS/APPROVAL-ROUTING.md).
- Commits and titles are Conventional Commits. Docs change in the same pull request as what they describe.
- **A file in `.github/CODEOWNERS`** that the work needs changed is changed in the same pull request, no further than the work needs, with a line saying what and why in a section of the description for such files.
- **A stack** is for work that builds on unmerged work, and is kept short. Carry a change up by merging each branch into the next, never by a rebase or a force-push.
- **Dependabot's** are never closed by hand, which tells it to skip the version: comment `@dependabot rebase` or `@dependabot recreate`.

## The cluster

- Argo CD deploys what is on `main`, so a change in `deploy/` is live only once merged. One that needs a new image waits for the pull request that pins that image.
- Unmerged images are tried on [the local cluster](docs/LOCAL-CLUSTER.md) with the `try-the-line` skill, which undoes it all after. Nothing built on the Mac ever runs in `website`, `scoreboard` or `flagd`.
- Before running a worker [on the host](docs/ON-THE-HOST.md), scale the cluster's copy to nothing, and back to one after. The GitHub worker runs there only with `GITHUB_DRY_RUN=true`.

## Patching

How pins move by themselves is [patching](docs/COMPONENTS/PATCHING.md) and [the daily scan](docs/COMPONENTS/SECURITY-SCANNING.md). Prove a change to either with the `patching-harness` skill, which says which proof it needs: `make check` and `make sim CHANGED=1` for any change, and the harness, which takes hours, once for a finished body of work. Moving the toolchain by hand is [`make upgrade-toolchain`](CONTRIBUTING.md#upgrading-the-toolchain).
