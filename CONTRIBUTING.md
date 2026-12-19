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

The toolchain moves only when someone upgrades it, or for a move the vulnerability scan lists, which the App's pull request makes in `mise.toml` and `mise.lock` as the pin step writes it: a tool within its range, Node with the images that run it, and neither before it has waited the days of its move ([waits](docs/COMPONENTS/SECURITY-SCANNING.md#waits)). `make upgrade-toolchain` takes the newest release of mise, and of each tool in its range, that is at least seven days old, `mise.toml`'s `minimum_release_age`, as a routine update waits (`mise upgrade --bump` goes past a range, and rewrites it), and writes `mise.lock`; what it moved goes in a `chore(toolchain)` pull request, through the same checks as any other change. Dependabot does not read mise, so nothing else proposes it. A tool held to a server's version (`kubectl`, `argocd`, `argo-rollouts`, `promtool`) moves past its minor release only with that server, Node only with the images (`scripts/image-pins.test.ts`), and pnpm with `packageManager` in `package.json` (`scripts/toolchain.test.ts` holds them together). That pnpm is the runners' too: the runner image installs the release `mise.lock` holds, checked against its checksum there, so each upgrade reaches the runners with the next image. mise itself is one release everywhere it is installed: the one every workflow's `jdx/mise-action` names, and the dev container's, which `.devcontainer/Dockerfile` downloads from its GitHub release with the checksum for each platform from that release's signed `SHASUMS256.txt`; it moves in all of them in one pull request, and `scripts/toolchain.test.ts` holds them together. The app pins its own pnpm and moves it on its own, within the same major; the runners install the app's dependencies with this repository's, and a new major is a deliberate `--bump` in both repositories. Without the lock, every install would take that day's release in each range, and CI would undo the days each release waited; with it, CI installs with `--locked`, and fails on a request the lock does not hold. The lock holds each tool's download and its checksum for the runners, so a locked install asks GitHub's API nothing, and every workflow gives mise's action no token (`github_token: ""`, which `scripts/workflows.test.ts` holds them to).

### Upgrading the toolchain

From a clean worktree of `main`, `make upgrade-toolchain` (`DRY=1` says what would move, and writes nothing):

1. **mise** moves to its newest release as old as `minimum_release_age`, everywhere it is pinned: every workflow's `jdx/mise-action` `version`, the dev container's version and its two checksums, and `min_version` in `mise.toml`, which an older mise refuses to run under. Each checksum is read from the release's `SHASUMS256.txt` and checked with cosign against the release's packslip, the digests of its downloads signed by jdx/mise's release workflow on that release's tag. Then `mise self-update` moves this machine's mise to the same release, so `mise.lock` is written by the mise CI runs: install mise with its own installer, as Homebrew's refuses `self-update`.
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

By contributing, you agree that your contribution is licensed under the [MIT licence](LICENSE).
