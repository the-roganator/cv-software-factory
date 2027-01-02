# Contributing

Thank you for looking. This repository is unusual: most of its work is meant to be done by the factory itself. Agents write the code, deterministic gates decide what ships, and I (Martin Rogan) own the rules and review what matters. It is also my portfolio, so I keep its scope deliberately narrow.

## Issues

Bug reports, questions and ideas are welcome. Use the issue templates.

The factory acts only on issues it opened itself or that I have labelled for it, so opening an issue never sets an agent to work on its own. Until the factory is running, I read and triage every issue myself.

## Pull requests

Small fixes (typos, broken links, clearer docs) are welcome as pull requests. For anything larger, please open an issue first, because I may decline a good change that doesn't fit the project.

Because the repository is public, outside pull requests are treated as untrusted:

- Workflows from anyone outside the repository wait for my approval before they run, however many of their pull requests have merged.
- Pull requests run with read-only permissions and no secrets (`pull_request`, never `pull_request_target`).
- Nothing from outside is merged automatically. The one pull request the factory merges that it did not open is Dependabot's, in the app's repository, when it only moves the commit the factory's own workflows are called at to a later commit of this repository's `main` ([approval routing](docs/COMPONENTS/APPROVAL-ROUTING.md#an-exact-pin-of-the-factorys-workflows)).

## Working on it

The toolchain is in `mise.toml`, each tool with the releases it may move within, and `mise.lock` holds the exact version of each, with its checksum for a Mac, CI's runners and the dev container, so one command installs the same toolchain everywhere:

```sh
mise install
pnpm install
make check    # lint, type-check, tests, design tokens, manifests
pnpm dev      # the console on http://localhost:5173, with the samples
make e2e      # every browser test CI runs: the console's (live ones against a throwaway Postgres), and the probes'
```

The toolchain moves as any pin does: the daily scan lists a move of each tool within its range in `mise.toml`, and of Node with the images that run it, once the release is seven days old, and the App's pull request writes `mise.toml` and `mise.lock` as the pin step makes the move ([the pin step](docs/COMPONENTS/SECURITY-SCANNING.md#the-pin-step)). `make upgrade-toolchain` moves mise and every tool by hand, to the newest release in each range at least seven days old (`minimum_release_age`), and writes `mise.lock`; what it moved goes in a `chore(toolchain)` pull request, through the same checks as any other change, and `mise upgrade --bump` goes past a range. A tool held to a server's version (`kubectl`, `argocd`, `argo-rollouts`, `promtool`) moves past its minor release only with that server, Node only with the images (`scripts/image-pins.test.ts`), and pnpm with `packageManager` in `package.json` (`scripts/toolchain.test.ts` holds them together). That pnpm is the runners' too: the runner image installs the release `mise.lock` holds, so each move reaches the runners with the next image. mise itself is one release everywhere it is installed (every workflow's `jdx/mise-action` and the dev container, `scripts/toolchain.test.ts` holds them together), and moves in all of them in one pull request. The jobs that hold a key install their tools without mise's action ([the tools' sandbox](docs/COMPONENTS/SECURITY-SCANNING.md#the-tools-sandbox)), from `mise.lock` and, for mise itself, the dev container's pin. The app pins its own pnpm, within the same major; a new major is a deliberate `--bump` in both repositories. The lock holds each tool's download and its checksum for every platform, so CI installs with `--locked`, asks GitHub's API nothing, and every workflow gives mise's action no token (`github_token: ""`, which `scripts/workflows.test.ts` holds them to).

Patching's files have budgets, each file's lines, its longest and most complex function and its longest comment, in `policy/budgets.ts`; `node scripts/budgets.ts` prints the numbers, and `make check` fails when one rises or a budget is looser than the code, so a budget only comes down ([budgets](docs/COMPONENTS/PATCHING.md#budgets)).

### Comments

A comment says what the code beneath it cannot: a reason, a constraint, or what a name means to its caller. `make check` holds every block of comment to twelve lines (`policy/comments.ts`), and `node scripts/comments.ts` names a file that is over it.

- **It is about the code it sits on.** What another file does is said in that file, and how the parts work together in [`docs/COMPONENTS`](docs/COMPONENTS), which a comment links and never retells.
- **A file's header** says what the file is for, how to run it if it is run, and links its component's doc. A reason stays beside the line it explains, not gathered in the header.
- **Nothing another file owns.** A list kept elsewhere (routes, workers, tests, rights) or a value set elsewhere (a duration, a version) is named by its constant or its file, never copied.
- **As it stands.** No history, and nothing a name or a type already says.
- **Plain.** One point to a sentence, and each thing named: a reader new to the file follows it at first reading.
- **A comment that will not fit** is a sign that the code wants a better name, a function of its own, or the file splitting. Change the code before lengthening the comment.

### Upgrading the toolchain

From a clean worktree of `main`, `make upgrade-toolchain` (`DRY=1` says what would move, and writes nothing):

1. **mise** moves to its newest release as old as `minimum_release_age`, everywhere it is pinned: every workflow's `jdx/mise-action` `version`, the dev container's version and its two checksums, which `scripts/locked-tools.sh` reads too, and `min_version` in `mise.toml`, which an older mise refuses to run under. Each checksum is read from the release's `SHASUMS256.txt` and checked with cosign against the release's packslip, the digests of its downloads signed by jdx/mise's release workflow on that release's tag. Then `mise self-update` moves this machine's mise to the same release, so `mise.lock` is written by the mise CI runs: install mise with its own installer, as Homebrew's refuses `self-update`.
2. **A tool held to a server** moves to that server's minor release: `kubectl` to k3s's in `deploy/k3d/cluster.yaml` (which `scripts/toolchain.test.ts` also checks), `argo-rollouts` to the controller's image in `deploy/base/rollouts/values.yaml`, and `argocd` and `promtool` to the `appVersion` of the charts that run them. The scan moves those charts and that image on its own, so nothing in CI holds the tools to them: this step brings them back.
3. **Every tool within its range**, by `mise upgrade`, which writes `mise.lock`.
4. **What mise leaves.** Every checksum in `mise.lock` is a SHA-256, which the runner image and `scripts/toolchain.test.ts` both expect, but mise can write a `sha512:` one for the platform it runs on: the step downloads that file, checks its SHA-512 is the one mise wrote, and puts its SHA-256 in its place. If pnpm moved, `packageManager` in `package.json` moves with it, as `pnpm@<version>+sha512.<hex>`, the hex being the release's integrity on npm, and `pnpm install` records the new pnpm in `pnpm-lock.yaml`.
5. **The checks:** `mise install`, then `make check`, and `make e2e` if Node or pnpm moved, each through mise: a shell where mise is not activated runs the previous pnpm, and `apps/runner/test/prepare.test.ts` fails on it.
6. **The report:** each tool from one version to the next, for the pull request's description, and what lies past each range. A move past one is by hand, a tool at a time, with `mise upgrade --bump --interactive`: Node only with the images that run it, and pnpm's major with the app's repository.

It commits nothing. A `chore(toolchain)` pull request takes what moved. Once it merges, the main checkout takes it with `git pull --ff-only`, and `pnpm install` if pnpm moved: this machine already has the tools and the mise it names.

A snapshot that fails only on CI usually comes down to timing, and CI's runner is slower than a laptop. It often reproduces in the pinned image given less CPU: `make e2e CPUS=1.5 ARGS='-g "<test name>" --repeat-each=15'`, which runs only the console's tests, not the live ones, the speed test or the probes.

Or open the repository in its dev container.

- Commits and pull request titles follow [Conventional Commits](https://www.conventionalcommits.org): `fix(console): …`, `docs: …`. A commit hook checks them.
- Pull requests are squash-merged; `main` accepts nothing else.
- Keep the docs current in the same pull request as the change. Start with [`AGENTS.md`](AGENTS.md): its rules apply to people as well as agents, and it points to [running the factory on the host](docs/ON-THE-HOST.md) and [the local cluster](docs/LOCAL-CLUSTER.md).

## Tests

Every change that adds or changes behaviour comes with tests that prove it, in the same pull request:

- **New functionality** is tested where it is used: at its public interface, never its internals ([`docs/REVIEWERS.md`](docs/REVIEWERS.md), rule 5).
- **A bug fix** comes with a test that fails without the fix.
- **A test is not weakened to make a change pass.** One that no longer holds is changed or removed on purpose, and the pull request says why.

Unit and database tests are Vitest's (`*.test.ts`, mostly in each package's `test/` folder), and `make check` runs them. The browser tests run in the pinned Playwright image with `make e2e`: the console's are Playwright's, in `apps/console/e2e`, and the probes' and crawler's are Vitest's browser project, in `apps/factory/test/browser`. CI runs them all on pull requests and again in the merge queue, except where a pull request cannot change what they test: release, deploy and manifests-only pull requests skip some, as the README's [How changes land](README.md#how-changes-land) says. The pull request template asks which tests prove the change.

### One set of tests at a time

A set of tests takes most of a Mac, and two side by side time each other out. So on a Mac each takes its turn, whichever worktree it starts in, in the order they asked, and says on stderr which run it waits for (`scripts/test-lock.ts`):

- **What waits:** `make check`, `make sim`, `make e2e`, `make zap`, the simulation's mutants, and any other `vitest` run. Each keeps its turn until it ends, and a run it starts itself shares it. One that is killed gives its turn up once nothing it started still runs.
- **What goes ahead:** up to ten unit or database test files run by name, `pnpm exec vitest run <file>…`, on two workers. Not the simulation's scenarios, the tests that start Chromium, or the patching rules with `HISTORIES` set.
- **What takes no turn:** `make check-static` by itself, vitest's watch mode, and anything in CI or a container.

The app's repository and the patching harness take no turn either, but for the `make check` the harness runs in its copy of this repository.

By contributing, you agree that your contribution is licensed under the [MIT licence](LICENSE).
