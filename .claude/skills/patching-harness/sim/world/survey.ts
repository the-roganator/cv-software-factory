/**
 * What the real steps reach, written down: every host the scan, its deadlines, the pin step, its derivation, the moves
 * and the review gate ask by HTTP, by themselves or in a sandbox (scripts/sandbox.sh), every process they and the
 * workflow steps that run them start, and every action those workflows use, each with who answers it in the simulation.
 *
 * survey.test.ts holds it to the sources, so a change to the scan or the gate that reaches something new is caught in a
 * second, before a scenario meets a refusal it cannot explain.
 *
 * Paths are from the repository's root. "Called" lists are the arguments as the sources give them, for whoever writes
 * or checks a fake: `<…>` is a value the caller fills in, `[…]` a part it gives only sometimes.
 */

/** Who answers a host: the world's handlers, the fake GitHub, or nobody (the gateway refuses it). */
export type HostAnswerer = 'world' | 'github' | 'refused';

/**
 * How the sources come to a host: by a literal URL of their own (`source`), by a reference or a URL a checkout gives
 * (`checkout`), or only by following a redirect a real host answers with (`redirect`).
 */
export type HostNamed = 'source' | 'checkout' | 'redirect';

export interface HostEntry {
  /** The host, or for one a checkout or an answer names, a pattern in angle brackets. */
  host: string;
  named: HostNamed;
  /** Which of the host's paths the entry is about, where two parts answer one host. */
  paths?: string;
  /** Each module and function that sends the request, and what it asks. */
  reachedBy: readonly string[];
  answeredBy: HostAnswerer;
  /** Where another part hands the request on: the fake GitHub, for releases of repositories the world holds. */
  through?: 'github';
  /** Why it is answered so, and what the part that answers it must know. */
  why: string;
}

/**
 * Every host, read by survey.test.ts (each `https://<host>` a source names must be a `source` entry here, and every
 * `source` entry must still be named) and by whoever builds a part that answers one: the world's host modules take
 * theirs from the `world` entries, the fake GitHub its from the `github` ones.
 */
export const HOSTS: readonly HostEntry[] = [
  {
    host: 'api.github.com',
    named: 'source',
    paths: 'everything but the releases of the repositories the world holds',
    reachedBy: [
      'apps/factory/src/vulnerabilities/alerts.ts realApi: code scanning alerts, GET by page (as many as `Link: rel="last"` names, eight at once) and PATCH',
      'apps/factory/src/vulnerabilities/deadlines.ts realSources.alerts: realApi, open, dismissed and fixed alerts',
      "apps/factory/src/vulnerabilities/state.ts realStateApi, for keep-state.ts `last` and the gate: the scan's runs and their artifacts, and an artifact's `zip` (GitHub redirects that one to its storage)",
      'scripts/review-gate.ts api (apiUrl): the pull request, its files and reviews, compare, checks, runs and artifacts, labels, and the check it posts',
      'scripts/moves.ts mergeOf and the rest, through review-gate.ts: compare, the scan day of each repository',
      "scripts/derive.ts githubGet: puts the job's token on this host's requests alone",
    ],
    answeredBy: 'github',
    why: "The fake GitHub, in GitHub's own shapes. `GITHUB_API_URL` would move alerts.ts, state.ts and review-gate.ts elsewhere, but derive.ts gives the token only to `https://api.github.com`, so the simulation leaves it unset and answers GitHub's own host. An artifact's `zip` is answered with the bytes themselves: a redirect to another host would be refused, and fetch drops the token on one.",
  },
  {
    host: 'api.github.com',
    named: 'source',
    paths:
      '/repos/<owner>/<repo>/releases and /repos/<owner>/<repo>/releases/tags/<tag>, for the tools mise pins and k3s',
    reachedBy: [
      "apps/factory/src/vulnerabilities/deadlines.ts realSources.k3s: /repos/k3s-io/k3s/releases/tags/<tag>, a release's published_at, draft and prerelease",
      "apps/factory/src/vulnerabilities/deadlines.ts realSources.toolReleases: /repos/<mise.lock's aqua repository>/releases?per_page=100",
      "apps/runner/src/pins.ts moveTool: /repos/<mise.lock's aqua repository>/releases?per_page=100, through scripts/derive.ts's get",
    ],
    answeredBy: 'world',
    through: 'github',
    why: "Third parties' releases are the world's data (`World.publishRelease`, hosts/releases.ts's `releasesApi`). A child process's request for api.github.com goes to the fake GitHub, which hands these paths on to the world; the fake tools reach them in-process through tools/fetch.ts.",
  },
  {
    host: 'github.com',
    named: 'source',
    paths: '/<owner>/<repo>/releases/download/<tag>/<asset>',
    reachedBy: [
      'apps/factory/src/vulnerabilities/deadlines.ts realSources.k3s: /k3s-io/k3s/releases/download/<tag>/k3s-images.txt (a 404 is a release not out yet)',
      "apps/factory/src/vulnerabilities/deadlines.ts realSources.tool: mise.lock's own download of a tool's version, `…/releases/download/….tar.gz`, unpacked for Trivy",
      "apps/factory/src/vulnerabilities/scan.ts realTools.fetch: the k3s item's image list, as inventory.ts names it",
    ],
    answeredBy: 'world',
    why: "Releases' downloads are the world's (hosts/downloads.ts). The real host redirects each to release-assets.githubusercontent.com; the world serves the bytes at github.com itself. The source also names github.com in strings that are never requested: the signer identities cosign is given (inventory.ts, proof.ts, review-gate.ts), SARIF's informationUri (sarif.ts), and the pnpm release apps/runner/scripts/install-pnpm.ts downloads when the runner image is built, which no workflow here runs.",
  },
  {
    host: 'github.com',
    named: 'source',
    paths: '/<owner>/<repo>.git, by git',
    reachedBy: [
      "scripts/sides.ts readSides, for moves.ts: `git fetch --quiet --depth=<1|2> --no-tags https://github.com/<repo>.git <shas…>`, through scripts/derive.ts's gitIn",
      'scripts/derive-in-sandbox.ts checkedOut, for moves.ts and pins.ts: `git fetch --quiet --depth=1 --no-tags https://github.com/<repo>.git <commit>`',
      'actions/checkout in every job, done by the runner',
    ],
    answeredBy: 'github',
    why: "The fake GitHub's bare repositories, reached by `url.file://<run>/git/.insteadOf=https://github.com/` in `GIT_CONFIG_COUNT`, or in a sandbox in the file `GIT_CONFIG_GLOBAL` names, with `GIT_ALLOW_PROTOCOL=file`: git's request goes around fetch and the gateway, so the rewrite is what keeps it off the network.",
  },
  {
    host: 'nodejs.org',
    named: 'source',
    reachedBy: [
      'apps/factory/src/vulnerabilities/deadlines.ts realSources.releases: NODE_INDEX, /dist/index.json',
      "apps/runner/src/pins.ts moveNode: /dist/index.json, and /dist/v<version>/SHASUMS256.txt for mise.lock's checksums",
    ],
    answeredBy: 'world',
    why: "Node's release index and checksums are the world's (hosts/node.ts). registry.ts names /download/release/ only in a pattern it reads a binary with.",
  },
  {
    host: 'raw.githubusercontent.com',
    named: 'source',
    paths: '/nodejs/security-wg/main/vuln/core/index.json',
    reachedBy: ['apps/factory/src/vulnerabilities/node.ts NODE_DATABASE, read by scan.ts through realTools.fetch'],
    answeredBy: 'world',
    why: "Node's own vulnerability database is the world's (hosts/node.ts, `World.stageNodeAdvisory`).",
  },
  {
    host: 'registry.npmjs.org',
    named: 'source',
    reachedBy: [
      "apps/factory/src/vulnerabilities/deadlines.ts realSources (npmUrl): a package's whole document, for its publish times and releases",
      "pnpm, through its shim, which runs the real pnpm with `--config.registry` in the gateway's path form",
    ],
    answeredBy: 'world',
    why: "npm is the world's (hosts/npm.ts). apps/runner/src/pins.ts gives pnpm `--config.registry=https://registry.npmjs.org/` on its command line, which the pnpm shim must replace, not add to: the command line is pnpm's last word.",
  },
  {
    host: 'ghcr.io',
    named: 'source',
    reachedBy: [
      "scripts/review-gate.ts revisionOf (GHCR): /token?scope=repository:<name>:pull, then /v2/<name>/manifests/<digest> and /v2/<name>/blobs/<config>, for an image's revision label",
      'apps/factory/src/vulnerabilities/registry.ts digestOf and nodeInImage, for an image of GHCR (registryOf)',
    ],
    answeredBy: 'world',
    why: "An image registry of the world's (hosts/registry.ts), with its anonymous token. The scan also names ghcr.io/aquasecurity/trivy-db:2 and trivy-java-db:1 (scan.ts, gates/lockfile-scan.ts) to Trivy, whose fake reads them in-process.",
  },
  {
    host: 'registry-1.docker.io',
    named: 'source',
    reachedBy: [
      "apps/factory/src/vulnerabilities/registry.ts registryOf: Docker Hub's API host, for an image with no registry or docker.io's names; digestOf (HEAD manifests/<tag>) and nodeInImage (manifests, configuration and layers by digest), from apps/runner/src/pins.ts and deadlines.ts realSources.node",
    ],
    answeredBy: 'world',
    why: "Docker Hub is the world's (hosts/registry.ts, `HUB_HOST`). registryOf builds the URL from the host it reads, so the test finds no literal of it; the entry is kept by hand.",
  },
  {
    host: 'auth.docker.io',
    named: 'checkout',
    paths: '/token',
    reachedBy: [
      "apps/factory/src/vulnerabilities/registry.ts fromRegistry: the realm of Docker Hub's `www-authenticate` challenge, asked for an anonymous pull token",
    ],
    answeredBy: 'world',
    why: "The world's Docker Hub names this realm, as the real one does, so the world must answer it. registry.ts asks whatever realm a challenge names (https only), so the realm every registry of the world names must be a host the world answers.",
  },
  {
    host: '<the registry of an image a checkout pins>',
    named: 'checkout',
    reachedBy: [
      "apps/factory/src/vulnerabilities/registry.ts digestOf and nodeInImage (from apps/runner/src/pins.ts and deadlines.ts realSources.node), and the realm each one's challenge names",
      "crane, Trivy and cosign, through their shims, in the simulation's own process",
    ],
    answeredBy: 'world',
    why: "Each registry the world's data holds (`WorldData.registries`): the two checkouts name quay.io, mcr.microsoft.com and gcr.io beside GHCR and Docker Hub, and k3s's image list names more. A registry the world holds no data for is refused, which the scan reads as a registry that did not answer.",
  },
  {
    host: '<a chart repository a checkout names>',
    named: 'checkout',
    paths: '/index.yaml and the charts it lists',
    reachedBy: [
      'apps/factory/src/vulnerabilities/deadlines.ts realSources.chartVersions: <repo>/index.yaml',
      "Helm, through its shim, which runs the real Helm with `--repo` in the gateway's path form, and follows the chart URL the index gives",
    ],
    answeredBy: 'world',
    why: "Each chart repository the world's data holds (`WorldData.charts`, hosts/charts.ts): GitHub Pages' hosts in the two checkouts (argoproj.github.io, grafana-community.github.io, kyverno.github.io, open-telemetry.github.io, prometheus-community.github.io). An index's chart URLs are given in the gateway's path form, so Helm follows them there.",
  },
  {
    host: "<the host of a locked tool's download>",
    named: 'checkout',
    paths: "the linux-x64 download mise.lock names of each tool, and mise's own by .devcontainer/Dockerfile's version",
    reachedBy: ['scripts/locked-tools.sh fetch, by curl: github.com, nodejs.org and get.helm.sh'],
    answeredBy: 'world',
    why: "The world's curl (tools/locked.ts) answers each with an archive of the real one's shape that holds a stand-in, and the real download's checksum where the world has it. A URL it does not know is refused.",
  },
  {
    host: 'token.actions.githubusercontent.com',
    named: 'source',
    reachedBy: [
      'apps/factory/src/vulnerabilities/scan.ts OIDC_ISSUER and scripts/review-gate.ts cosignVerify: the `--certificate-oidc-issuer` cosign is given',
    ],
    answeredBy: 'refused',
    why: "An issuer's name, matched against a certificate, never requested: cosign's fake reads the world's signatures in-process.",
  },
  {
    host: 'json.schemastore.org',
    named: 'source',
    reachedBy: ["apps/factory/src/vulnerabilities/sarif.ts: SARIF's `$schema`"],
    answeredBy: 'refused',
    why: 'A name in the document the scan writes, never requested.',
  },
  {
    host: 'release-assets.githubusercontent.com',
    named: 'redirect',
    reachedBy: ["github.com's release downloads, by redirect, on the real host"],
    answeredBy: 'refused',
    why: 'The world answers a download at github.com with its bytes, never a redirect: a recorded answer that kept one would be refused here.',
  },
  {
    host: 'pkg-containers.githubusercontent.com',
    named: 'redirect',
    reachedBy: ["ghcr.io's blobs, by redirect, on the real host"],
    answeredBy: 'refused',
    why: 'The world serves a blob at its registry itself.',
  },
  {
    host: 'production.cloudflare.docker.com',
    named: 'redirect',
    reachedBy: ["Docker Hub's blobs, by redirect, on the real host"],
    answeredBy: 'refused',
    why: 'The world serves a blob at its registry itself.',
  },
  {
    host: '<GitHub Actions artifact storage>',
    named: 'redirect',
    reachedBy: [
      "apps/factory/src/vulnerabilities/state.ts realStateApi bytes: an artifact's zip, which GitHub redirects to its storage (productionresultssa<n>.blob.core.windows.net)",
    ],
    answeredBy: 'refused',
    why: "The fake GitHub answers an artifact's `zip` with its bytes.",
  },
];

/**
 * The hosts the world answers whatever its data, as keys of `World.handlers()`: what the sources name of the world's
 * and the realm Docker Hub's challenge names. survey.test.ts holds `World.empty(clock).handlers()` to them. A
 * registry or chart repository only a checkout names is the world's where its data holds it, and is not one of these.
 */
export const WORLD_HOSTS: readonly string[] = [
  'registry.npmjs.org',
  'nodejs.org',
  'raw.githubusercontent.com',
  'github.com',
  'ghcr.io',
  'registry-1.docker.io',
  'auth.docker.io',
];

/** Who answers a tool: the world's fake (a shim in `shims/`), the tool itself (it reaches nothing), or the runner. */
export type ToolAnswerer = 'shim' | 'real' | 'runner';

export interface ToolCaller {
  /** The module that starts it. */
  file: string;
  /** The function, and what it is for. */
  where: string;
  /** Each argument list it is started with, as the source gives it. */
  called: readonly string[];
  /** What its environment holds, where the caller gives it one of its own in place of the process's. */
  env?: string;
}

export interface ToolEntry {
  answeredBy: ToolAnswerer;
  /** Each module that starts it by name. */
  spawnedBy: readonly ToolCaller[];
  /** Each workflow step that runs it: `<workflow> <job> "<step>": <command>`. */
  steps?: readonly string[];
  /**
   * A shim's subcommands, as the sources and the steps start it: survey.test.ts holds every literal first argument to
   * this list, so a fake meets no subcommand it was not written for.
   */
  subcommands?: readonly string[];
  /**
   * The modules that start it by a path they work out rather than its name: each by the source text of that first
   * argument, which survey.test.ts holds every spawn whose executable is not a literal to.
   */
  dynamic?: readonly { file: string; argument: string; why: string }[];
  why: string;
}

/**
 * Every executable the sources and the steps start. survey.test.ts holds each spawn the sources make, and each command
 * a `run:` step starts, to an entry here; a `shim` tool's callers by file and subcommand; and a `shim` tool to an
 * executable of that name in the world's `shims/`. The tools agent's fakes take their arguments from `called`.
 */
export const TOOLS: Readonly<Record<string, ToolEntry>> = {
  docker: {
    answeredBy: 'shim',
    spawnedBy: [
      {
        file: 'apps/factory/src/vulnerabilities/run-trivy.ts',
        where:
          "trivyRun given no binary, as only a run by hand gives none: scan.ts's realTools.trivy and databases, as `trivy` below has them",
        called: [
          'run --rm -e DOCKER_CONFIG=/docker -v <$DOCKER_CONFIG or ~/.docker>:/docker:ro -v <cache>:/cache [-v <out>:/out] [-v <src>:/src:ro] <trivy image> <the arguments>',
        ],
      },
      {
        file: 'apps/factory/src/vulnerabilities/coverage.ts',
        where: "main: Trivy's CycloneDX SBOM of each lockfile, compared with pnpm's list",
        called: [
          'run --rm -v <lockfile alone>:/src:ro -v <work>:/out <trivy image> fs --quiet --format cyclonedx --include-dev-deps --output /out/lockfile-<n>.cdx.json /src',
        ],
      },
      {
        file: 'apps/factory/src/vulnerabilities/graph.ts',
        where: "main: Syft's snapshot of the lockfiles, on stdout",
        called: [
          'run --rm --read-only --tmpfs /tmp --network none --cap-drop ALL --security-opt no-new-privileges --user <uid>:<gid> -e SYFT_CHECK_FOR_APP_UPDATE=false -v <lockfiles>:/src:ro <syft image> scan --quiet dir:/src --output github-json',
        ],
      },
      {
        file: 'apps/factory/src/gates/lockfile-scan.ts',
        where:
          "trivy(): the lockfile gate's own Trivy, in the closure for the helpers scan.ts imports; no step of these workflows runs it",
        called: [
          'run --rm [--user <uid>:<gid>] -e HOME=/tmp -v <cache>:/cache <trivy image> image --cache-dir /cache --quiet --download-db-only --db-repository ghcr.io/aquasecurity/trivy-db:2',
          'run --rm [--user <uid>:<gid>] -e HOME=/tmp -v <cache>:/cache -v <dir>/src:/src:ro -v <dir>/out:/out <trivy image> fs --cache-dir /cache --skip-db-update --skip-java-db-update --quiet --scanners vuln --include-dev-deps --list-all-pkgs --format json --output /out/report.json /src',
        ],
      },
    ],
    steps: [
      'scripts/locked-tools.sh trivy (scan, prove): pull --quiet <trivy image>; create --pull never <trivy image>; cp --quiet <container>:/usr/local/bin/trivy <file>; rm <container>',
    ],
    subcommands: ['run', 'pull', 'create', 'cp', 'rm'],
    why: "Docker here runs Trivy and Syft alone, which the world fakes in-process (tools/docker.ts, trivy.ts, syft.ts) by the image and arguments, and gives Trivy's binary out of its image, a stand-in (tools/locked.ts). No sandbox has a Docker.",
  },
  trivy: {
    answeredBy: 'shim',
    spawnedBy: [],
    dynamic: [
      {
        file: 'apps/factory/src/vulnerabilities/run-trivy.ts',
        argument: 'trivy.binary',
        why: 'trivyRun, given the binary locked-tools.sh installed (`--trivy`), as scan and prove give it, in the sandbox: PATH, HOME and DOCKER_CONFIG alone in its environment, and every path the real one',
      },
    ],
    steps: [
      'scan.ts realTools.trivy: <image|fs|sbom|rootfs> --cache-dir <cache> --skip-db-update --skip-java-db-update --quiet --timeout 20m --format json --output <out>/report-<n>.json <the rest>',
      'the rest, for an image (analysed): --scanners vuln --list-all-pkgs --image-src remote [--platform linux/amd64] -- <reference>',
      'the rest, for a lockfile: --scanners vuln --include-dev-deps --list-all-pkgs <src>',
      'the rest, for an SBOM: --scanners vuln --list-all-pkgs <src>/sbom.spdx.json',
      'the rest, for deadlines.ts realSources.image: --scanners vuln --image-src remote -- <reference> (no --list-all-pkgs)',
      "the rest, for deadlines.ts realSources.tool, a tool's unpacked download: rootfs … --scanners vuln <src>",
      'scan.ts databases: image --cache-dir <cache> --quiet --download-db-only --db-repository ghcr.io/aquasecurity/trivy-db:2, and the same for --download-java-db-only, before db/metadata.json is read for its age',
    ],
    subcommands: ['image', 'fs', 'sbom', 'rootfs'],
    why: "The same fake as the image's (tools/trivy.ts), its paths the machine's own.",
  },
  curl: {
    answeredBy: 'shim',
    spawnedBy: [],
    steps: [
      "scripts/locked-tools.sh fetch: --fail --silent --show-error --location --proto =https --proto-redir =https --retry 5 --retry-all-errors --connect-timeout 20 --max-time 240 --output <file> <mise.lock's download>",
    ],
    why: "A locked tool's download, answered with its stand-in (tools/locked.ts), and any other URL refused.",
  },
  cosign: {
    answeredBy: 'shim',
    spawnedBy: [
      {
        file: 'apps/factory/src/vulnerabilities/scan.ts',
        where:
          "realTools.attestations: an image of ours's SPDX SBOMs, a DSSE envelope a line on stdout, each payload an in-toto statement whose predicate is the SBOM",
        called: [
          'verify-attestation --type spdxjson --certificate-identity <signer> --certificate-oidc-issuer https://token.actions.githubusercontent.com <image>',
        ],
      },
    ],
    dynamic: [
      {
        file: 'scripts/sandbox.ts',
        argument: 'file',
        why: "runSandboxed, for review-gate.ts's cosignVerify (an exact pin's image signed by build.yml on main at a commit): in a job, bash scripts/sandbox.sh … -- <cosign> verify --certificate-identity https://github.com/<repo>/.github/workflows/build.yml@refs/heads/main --certificate-oidc-issuer https://token.actions.githubusercontent.com --certificate-github-workflow-repository <repo> --certificate-github-workflow-ref refs/heads/main --certificate-github-workflow-sha <sha> <reference>; by hand, cosign itself with PATH and HOME alone. And for its programs, sides.ts and derive.ts, node in the same way",
      },
    ],
    subcommands: ['verify-attestation', 'verify'],
    why: "The world's signatures and attestations (`WorldData.signed`) are what it verifies against: no Sigstore, no Rekor.",
  },
  crane: {
    answeredBy: 'shim',
    spawnedBy: [
      {
        file: 'apps/factory/src/vulnerabilities/deadlines.ts',
        where: 'realSources.served, .tags, .digest, .manifests',
        called: [
          'digest <registryName(reference)>, anonymous (DOCKER_CONFIG an empty config): a HEAD, a GET where the HEAD gives no digest',
          "ls <registryName(repository)>, with the job's Docker config: every tag, a line each, every page",
          'manifest <registryName(reference)>, anonymous: the raw bytes on stdout, hashed by the caller',
          "manifest <registryName(repository@digest)>, with the job's Docker config: the raw index",
        ],
        env: "the process's, with DOCKER_CONFIG moved to an empty config for the anonymous reads",
      },
    ],
    subcommands: ['digest', 'ls', 'manifest'],
    why: "registryName names Docker Hub's images as docker.io/[library/]<name>. Errors are read by their last line (scan.ts isAnswer, isRefusal): go-containerregistry's own wording (tools/oci-client.ts).",
  },
  helm: {
    answeredBy: 'shim',
    spawnedBy: [
      {
        file: 'apps/factory/src/vulnerabilities/scan.ts',
        where:
          'realTools.render (helmTemplateArgs): a chart rendered for its images, from deadlines.ts realSources.render too',
        called: [
          'template <release> <chart> --repo <repo URL> --version <version> [--namespace <ns>] [--kube-version <k3s version>] [--values <checkout file>]… [--api-versions <group/version>]… [--include-crds]',
        ],
        env: 'PATH, HOME, HELM_CACHE_HOME, HELM_CONFIG_HOME and HELM_DATA_HOME alone: no SIM_GATEWAY or SIM_TOKEN reaches the shim through its environment',
      },
      {
        file: 'apps/factory/src/vulnerabilities/deadlines.ts',
        where: 'main: the Helm that renders, in the key of each rendering the memo keeps, when a memo is kept',
        called: ['version --short'],
      },
    ],
    subcommands: ['template', 'version'],
    why: "The shim runs the real Helm with `--repo` in the gateway's path form, so it renders the world's charts as Helm does.",
  },
  mise: {
    answeredBy: 'shim',
    spawnedBy: [
      {
        file: 'scripts/derive.ts',
        where:
          "miseIn, for apps/runner/src/pins.ts moveTool: each platform's download and checksum of a tool's new version written to mise.lock",
        called: ['lock <tool> (cwd: the checkout the moves are made on)'],
        env: 'PATH (the pnpm folder first), HOME, MISE_TRUSTED_CONFIG_PATHS, MISE_YES and CI alone: no SIM_GATEWAY or SIM_TOKEN reaches the shim through its environment',
      },
    ],
    steps: [
      'vulnerabilities.yml coverage "Compare pnpm\'s list with Trivy\'s SBOM": mise exec "pnpm@$version" -- node …/coverage.ts …',
      'vulnerabilities.yml graph-proof "Make the snapshot and compare it with pnpm\'s list": mise exec "pnpm@$version" -- node …/graph.ts … --prove',
    ],
    subcommands: ['lock', 'exec'],
    why: "`exec` runs the command after `--` with the pnpm shim on PATH. A sandbox's mise is locked-tools.sh's, a stand-in that runs this shim. jdx/mise-action, which installs the real tools, is the runner's.",
  },
  pnpm: {
    answeredBy: 'shim',
    spawnedBy: [
      {
        file: 'apps/factory/src/vulnerabilities/coverage.ts',
        where: "pnpmIn: each lockfile's project installed and listed, from coverage.ts and graph.ts --prove",
        called: [
          'install --frozen-lockfile --ignore-scripts --ignore-pnpmfile',
          'list --recursive --depth Infinity --json --ignore-pnpmfile',
        ],
        env: 'PATH, HOME, CI and npm_config_/pnpm_config_ settings (an empty npmrc, no pnpmfile, no switching versions) alone: no SIM_GATEWAY or SIM_TOKEN reaches the shim through its environment',
      },
      {
        file: 'apps/runner/src/pins.ts',
        where: "pnpmIn (through derive.ts and pnpmAsOf): the pin step's moves of a lockfile's packages",
        called: [
          '--config.manage-package-manager-versions=false --config.registry=https://registry.npmjs.org/ --lockfile-only --ignore-scripts --ignore-pnpmfile --reporter=silent --config.reference-time=<ISO time> --config.minimum-release-age-strict=true [--config.minimum-release-age-exclude=<name>@<version>]… update [--recursive [--filter=!<project>]…] <name>[@<version>] --depth Infinity',
          '… update [--recursive] <name>@<release>… (a library moved with its image)',
          "… install (the checkout's .npmrc moved aside)",
        ],
        env: "derive.ts's: PATH (mise's pnpm folder first), HOME, npm_config_manage_package_manager_versions and CI alone",
      },
    ],
    dynamic: [
      {
        file: 'scripts/derive.ts',
        argument: 'path',
        why: "pinnedPnpm: `<the first pnpm on PATH> --version`, which must say mise.lock's version: in a job the sandbox's, locked-tools.sh's",
      },
      {
        file: 'apps/runner/scripts/install-pnpm.ts',
        argument: "join(folder, 'pnpm')",
        why: "the runner image's build checks the pnpm it installed (`--version`); no step here runs it",
      },
    ],
    subcommands: ['install', 'list', 'update', '--version'],
    why: "In a sandbox it is locked-tools.sh's, a stand-in that runs this shim with the Mac's own tools on its PATH, where the real pnpm is. The shim runs the real pnpm with the registry in the gateway's path form (replacing the command line's own `--config.registry`) and a `--config.reference-time` in virtual time where the call gives none.",
  },
  git: {
    answeredBy: 'real',
    spawnedBy: [
      {
        file: 'apps/factory/src/vulnerabilities/inventory.ts',
        where: 'Checkout: the tracked files',
        called: ['-C <root> -c core.fsmonitor=false ls-files -s -z'],
      },
      {
        file: 'apps/factory/src/gates/lockfile-scan.ts',
        where: 'trackedLockfiles and links',
        called: ['-C <root> -c core.fsmonitor=false ls-files -s -z'],
      },
      {
        file: 'apps/factory/src/vulnerabilities/coverage.ts',
        where: "pnpmIn: the checkout's .npmrc files, removed",
        called: ['-C <checkout> ls-files -z -- *.npmrc .npmrc'],
      },
      {
        file: 'scripts/derive.ts',
        where: 'gitIn and gitBytesIn, for derive.ts, derive-in-sandbox.ts and sides.ts, each run in the sandbox',
        called: [
          '-C <dir> -c core.hooksPath=/dev/null -c core.fsmonitor=false -c user.name=pins -c user.email=pins@factory.invalid <init|fetch|checkout|rev-parse|merge-tree|cat-file|diff|reset|clean|add|commit> …',
          'fetch --quiet --depth=<1|2> --no-tags https://github.com/<repo>.git <shas…> (sides.ts readSides; derive-in-sandbox.ts checkedOut, of one commit): the one request to a host that goes around fetch',
        ],
      },
      {
        file: 'apps/runner/src/git.ts',
        where: 'git and gitInput, for apps/runner/src/pins.ts: ls-files, update-index, apply --index, diff --cached',
        called: ['<ls-files|update-index|apply|diff> …'],
        env: "the process's, with GIT_CONFIG_COUNT=3 (core.hooksPath, core.excludesFile and core.attributesFile) in place of the simulation's own GIT_CONFIG_COUNT: its calls are local, and a fetch through it would lose the insteadOf, though GIT_ALLOW_PROTOCOL=file still holds",
      },
    ],
    steps: [
      'vulnerabilities.yml coverage: git -C scanned rev-parse HEAD',
      'vulnerabilities.yml prove "Scan, uploading nothing": the same',
    ],
    why: 'Local repositories alone; the one fetch goes to the fake GitHub by file:// (HOSTS, github.com by git).',
  },
  kustomize: {
    answeredBy: 'real',
    spawnedBy: [
      {
        file: 'apps/factory/src/vulnerabilities/inventory.ts',
        where: 'Checkout: each overlay built, for the images it runs',
        called: ['build <overlay>'],
      },
    ],
    why: "The checkouts' overlays name only local bases; a remote one would be fetched by kustomize itself (by git, which GIT_ALLOW_PROTOCOL=file refuses, or HTTP).",
  },
  'scripts/check-kind.sh': {
    answeredBy: 'real',
    spawnedBy: [],
    steps: ['vulnerabilities.yml coverage "Whether the proof is needed": scripts/check-kind.sh scan'],
    why: "The change's own script, on its own checkout: `scan` runs git and yq there, and asks GitHub nothing.",
  },
  'scripts/locked-tools.sh': {
    answeredBy: 'real',
    spawnedBy: [],
    steps: [
      'review.yml move: node pnpm mise; review.yml review: node cosign',
      'vulnerabilities.yml scan and prove: node kustomize helm yq cosign crane trivy; pins: node pnpm mise',
    ],
    why: "The script's own code, through the runner's `bash` (runner/shims/bash), which stands the job's own folder in for /opt/factory-tools and the shims of runner/shims/machine/ in for what the Mac has not. Its downloads are curl's and docker's, above.",
  },
  'scripts/sandbox.sh': {
    answeredBy: 'real',
    spawnedBy: [],
    steps: [
      'vulnerabilities.yml scan "Scan" and "Deadlines and moves", and prove\'s two: [--read <path>]… [--write <folder>]… [--env <name>]… --timeout 5400 -- node <scan.ts|deadlines.ts> …',
      'scripts/sandbox.ts startOf, in a job: bash scripts/sandbox.sh [--read <root>] --timeout <s> -- <node sides.ts | node derive-in-sandbox.ts | cosign verify …>',
    ],
    why: "The script's own code, as locked-tools.sh's is, its systemd-run answered by the runner (runner/systemd-run.ts).",
  },
  yq: {
    answeredBy: 'real',
    spawnedBy: [
      {
        file: 'apps/factory/src/vulnerabilities/inventory.ts',
        where: 'each YAML file read as JSON',
        called: ['eval-all --output-format=json --indent=0 [.] -'],
      },
      {
        file: 'apps/factory/src/vulnerabilities/graph.ts',
        where: 'main: each lockfile read as JSON',
        called: ['eval-all --output-format=json --indent=0 [.] <file>'],
      },
      {
        file: 'apps/factory/src/vulnerabilities/deadlines.ts',
        where: "indexVersions: a chart's versions in a repository's index",
        called: ['eval --output-format=json --indent=0 [.entries[strenv(CHART)][] | {…}] <file>'],
        env: 'PATH and CHART alone',
      },
    ],
    why: 'Files alone.',
  },
  tar: {
    answeredBy: 'real',
    spawnedBy: [
      {
        file: 'apps/factory/src/vulnerabilities/deadlines.ts',
        where: "realSources.tool: a tool's download unpacked for Trivy",
        called: ['--extract --gzip --no-same-owner --file <dir>/release.tar.gz --directory <dir>'],
      },
      {
        file: 'apps/runner/scripts/install-pnpm.ts',
        where: "the runner image's build: pnpm's release unpacked; no step here runs it",
        called: ['--extract --gzip --no-same-owner --file <archive> --directory <folder>'],
      },
    ],
    why: "Files alone: the world's downloads are gzipped tars (`toolDownload`).",
  },
  node: {
    answeredBy: 'real',
    spawnedBy: [],
    steps: [
      'every step that runs a script: node factory/apps/factory/src/vulnerabilities/{coverage,keep-state,deadlines --verdict,alerts,upload-again,graph}.ts, node scripts/{pins,moves,review-gate}.ts',
      'through scripts/sandbox.sh, in scan and prove: node …/{scan,deadlines}.ts; and scripts/{sides,derive}.ts, by sandbox.ts',
      'through mise exec … -- node, in coverage and graph-proof',
    ],
    why: "The real Node, with the runner's preload (`--import`) and the shims first on PATH. The shims run it too (NODE_OPTIONS unset).",
  },
  gh: {
    answeredBy: 'runner',
    spawnedBy: [],
    steps: [
      'vulnerabilities.yml graph "Submit it": gh api --method POST "repos/$GITHUB_REPOSITORY/dependency-graph/snapshots" --input "$RUNNER_TEMP/graph/snapshot.json" --jq \'…\'',
    ],
    why: "GitHub's CLI reaches api.github.com by HTTPS itself, around the preload's fetch: the runner gives it a gh of its own that posts to the fake GitHub.",
  },
  sudo: {
    answeredBy: 'runner',
    spawnedBy: [],
    steps: [
      'scripts/locked-tools.sh: sudo -n install -d …; scripts/sandbox.sh: sudo -n <useradd|chown|systemd-run|find> …',
    ],
    why: "The simulation's user owns everything a job touches, so the command runs as itself: for the two scripts with the environment the real sudo leaves (runner/shims/machine/sudo).",
  },
  date: {
    answeredBy: 'runner',
    spawnedBy: [],
    steps: [
      'vulnerabilities.yml scan and prove "The day": date -u +%Y-%m-%d, date -u +%Y-%m (the cache keys, and LOOKUPS_DAY, deadlines.ts --memo-day)',
    ],
    why: 'The real date reads the real clock, and the day it gives keys the caches and the memo of lookups: the runner gives a date that answers in virtual time (SIM_CLOCK_OFFSET_MS).',
  },
  chown: {
    answeredBy: 'runner',
    spawnedBy: [],
    steps: ['scripts/sandbox.sh, by sudo'],
    why: "To a user by its number, the real one; to the sandbox's, a check that the user was made.",
  },
  id: {
    answeredBy: 'runner',
    spawnedBy: [],
    steps: ['scripts/locked-tools.sh and scripts/sandbox.sh'],
    why: "The real one, but for whether the sandbox's user is there.",
  },
  sha256sum: {
    answeredBy: 'runner',
    spawnedBy: [],
    steps: ['scripts/locked-tools.sh'],
    why: "It holds the checksum locked to the one the world has of the download, as the stand-in's own bytes are not the release's.",
  },
  sleep: {
    answeredBy: 'runner',
    spawnedBy: [],
    steps: ['scripts/locked-tools.sh'],
    why: 'No wait: no virtual time passes inside a step.',
  },
  'systemd-run': {
    answeredBy: 'runner',
    spawnedBy: [],
    steps: ['scripts/sandbox.sh, by sudo'],
    why: 'The Mac has no systemd (runner/systemd-run.ts).',
  },
  uname: {
    answeredBy: 'runner',
    spawnedBy: [],
    steps: ['scripts/locked-tools.sh'],
    why: "`uname -m` says x86_64, as GitHub's runner, to the two scripts alone.",
  },
  useradd: {
    answeredBy: 'runner',
    spawnedBy: [],
    steps: ['scripts/sandbox.sh, by sudo'],
    why: "The user is the job's own, and none on the Mac.",
  },
  base64: {
    answeredBy: 'real',
    spawnedBy: [],
    steps: ['vulnerabilities.yml scan and prove "Sign in to GHCR": the login written as Docker\'s config.json'],
    why: 'Files and its input alone.',
  },
  tr: {
    answeredBy: 'real',
    spawnedBy: [],
    steps: ['vulnerabilities.yml scan and prove "Sign in to GHCR": the login written as Docker\'s config.json'],
    why: 'Files and its input alone.',
  },
  cat: {
    answeredBy: 'real',
    spawnedBy: [],
    steps: ["vulnerabilities.yml scan and prove: a sandboxed step's summary and output, copied once it has ended"],
    why: 'Files and its input alone.',
  },
  grep: {
    answeredBy: 'real',
    spawnedBy: [],
    steps: ["vulnerabilities.yml scan and prove: a sandboxed step's summary and output, copied once it has ended"],
    why: 'Files and its input alone.',
  },
  rm: {
    answeredBy: 'real',
    spawnedBy: [],
    steps: ["vulnerabilities.yml scan and prove: a sandboxed step's summary and output, copied once it has ended"],
    why: 'Files and its input alone.',
  },
  mkdir: {
    answeredBy: 'real',
    spawnedBy: [],
    steps: [
      'vulnerabilities.yml scan and prove "Take the exceptions from main": mkdir -p factory/policy',
      'and the folders the sandbox writes, and the login\'s: mkdir -p "$RUNNER_TEMP/…"',
    ],
    why: 'Files alone.',
  },
  cp: {
    answeredBy: 'real',
    spawnedBy: [],
    steps: ['vulnerabilities.yml scan and prove "Take the exceptions from main": cp policy-main/… factory/…'],
    why: 'Files alone.',
  },
};

/**
 * Every action the two workflows use, by name without its pin, done natively by the runner (runner/): survey.test.ts
 * holds each `uses:` to this list.
 */
export const ACTIONS: Readonly<Record<string, string>> = {
  'actions/checkout': "a checkout of a repository at a ref, from the fake GitHub's bare repository by file://",
  'jdx/mise-action': "mise's tools on PATH, behind the shims: the real node, git, kustomize, yq and tar",
  'actions/cache/restore': "the runner's own cache, by key",
  'actions/cache/save': "the runner's own cache, by key",
  'actions/upload-artifact': 'an artifact of the run, recorded in the fake GitHub',
  'actions/download-artifact': 'an artifact of the run, from the fake GitHub',
  'github/codeql-action/upload-sarif': "SARIF into the fake GitHub's code scanning, by its category",
  'actions/create-github-app-token': "an installation token of the App's, made by the fake GitHub",
};
