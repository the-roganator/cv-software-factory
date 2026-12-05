/**
 * Moves the toolchain (CONTRIBUTING.md#upgrading-the-toolchain): mise itself, every tool within its range in
 * `mise.toml`, and each tool held to a server to that server's minor release, then checks it and says what moved.
 *
 *     node scripts/upgrade-toolchain.ts [--dry-run]
 *
 * From a clean worktree of `main`, with mise installed by its own installer (Homebrew's mise refuses `self-update`):
 *
 * 1. mise: the newest release as old as `minimum_release_age`. Its Linux downloads' checksums are read from the
 *    release's `SHASUMS256.txt` and each is checked, with cosign, against the release's packslip: a statement of every
 *    download's digest, signed by jdx/mise's release workflow on that release's tag. `mise self-update` moves this
 *    machine's mise to it first, so mise.lock is written by the mise CI runs; then every workflow's `jdx/mise-action`
 *    `version`, the dev container's version and checksums, and `mise.toml`'s `min_version`.
 * 2. A tool held to a server (`HELD`) moves to the server's minor release: its request in `mise.toml` and its lock.
 * 3. `mise upgrade`: every tool within its range, once its release is as old as `minimum_release_age`.
 * 4. What mise leaves: a `sha512:` checksum in `mise.lock` becomes the download's SHA-256, once its SHA-512 is the one
 *    mise wrote; pnpm's `packageManager` in `package.json`, and `pnpm install`, if pnpm moved.
 * 5. `mise install`, `make check`, and `make e2e` if Node or pnpm moved.
 * 6. What moved, one line a tool, for the pull request's description, and what lies beyond each range
 *    (`mise outdated --bump`), which `mise upgrade --bump --interactive` takes, a tool at a time, by hand.
 *
 * `--dry-run` says what would move and writes nothing. Nothing here commits, pushes or opens a pull request.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The platforms the dev container is built for, as its Dockerfile's arguments and mise's downloads name them. */
const CONTAINER = { MISE_SHA256_AMD64: 'linux-x64', MISE_SHA256_ARM64: 'linux-arm64' } as const;

/** Each tool `mise.toml` holds to a server's minor release, and where that server's version is pinned. */
export const HELD = {
  // The Kubernetes of the local cluster's k3s.
  kubectl: { file: 'deploy/k3d/cluster.yaml', kind: 'k3s' },
  // The Argo Rollouts controller, whose image the chart's values pin.
  'argo-rollouts': { file: 'deploy/base/rollouts/values.yaml', kind: 'image-tag' },
  // The Argo CD the Makefile's chart runs.
  argocd: { file: 'Makefile', kind: 'argocd-chart' },
  // The Prometheus the telemetry Application's chart runs.
  promtool: { file: 'deploy/base/telemetry/prometheus.yaml', kind: 'application-chart' },
} as const;

/** A duration as mise writes one (`3d`, `24h`, `30m`), in milliseconds. */
export function durationMs(text: string): number {
  const m = /^(\d+)([dhm])$/.exec(text.trim());
  if (!m) throw new Error(`not a duration: ${text}`);
  return Number(m[1]) * { d: 86_400_000, h: 3_600_000, m: 60_000 }[m[2] as 'd' | 'h' | 'm'];
}

/** Compares two versions of numbers and dots (mise's calendar versions, a tool's semver), a `v` before either. */
export function compareVersions(a: string, b: string): number {
  const parts = (version: string) => version.replace(/^v/, '').split('.').map(Number);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++)
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

export interface Release {
  tag_name: string;
  published_at: string | null;
  draft: boolean;
  prerelease: boolean;
}

/** The newest stable release published at least `age` before `now`, as a version without its `v`. */
export function newestAged(releases: readonly Release[], now: number, age: number): string | undefined {
  return releases
    .filter((release) => !release.draft && !release.prerelease && release.published_at)
    .filter((release) => /^v\d{4}\.\d+\.\d+$/.test(release.tag_name))
    .filter((release) => Date.parse(release.published_at ?? '') <= now - age)
    .map((release) => release.tag_name.slice(1))
    .sort(compareVersions)
    .at(-1);
}

/** Each download's SHA-256 in a `SHASUMS256.txt`, by its name. */
export function shasums(text: string): Map<string, string> {
  return new Map(
    [...text.matchAll(/^([0-9a-f]{64}) +\*?(?:\.\/)?(\S+)$/gm)].map(([, sum = '', name = '']) => [name, sum]),
  );
}

/** Each download's SHA-256 a packslip's signed statement names, by its name. */
export function packslipSubjects(bundle: string): Map<string, string> {
  const payload = JSON.parse(Buffer.from(JSON.parse(bundle).dsseEnvelope.payload, 'base64').toString('utf-8'));
  return new Map(
    (payload.subject as { name: string; digest: { sha256: string } }[]).map(({ name, digest }) => [
      name,
      digest.sha256,
    ]),
  );
}

/** A workflow with every `jdx/mise-action` step's `version` moved from one release to another. */
export function workflowMoved(text: string, from: string, to: string): string {
  return text
    .split(/\n(?= +- )/)
    .map((step) =>
      /^ +- uses: jdx\/mise-action@/.test(step)
        ? step.replace(new RegExp(`^( +version: )${from}$`, 'm'), `$1${to}`)
        : step,
    )
    .join('\n');
}

/** The dev container's Dockerfile with mise's version and each platform's checksum moved. */
export function devcontainerMoved(text: string, version: string, sums: Record<keyof typeof CONTAINER, string>): string {
  let moved = text.replace(/^ARG MISE_VERSION=\S+$/m, `ARG MISE_VERSION=${version}`);
  for (const [arg, sum] of Object.entries(sums))
    moved = moved.replace(new RegExp(`^ARG ${arg}=\\S+$`, 'm'), `ARG ${arg}=${sum}`);
  return moved;
}

/** `mise.toml` with its `min_version` moved. */
export function minVersionMoved(toml: string, version: string): string {
  if (!/^min_version = "[^"]+"$/m.test(toml)) throw new Error('mise.toml has no min_version');
  return toml.replace(/^min_version = "[^"]+"$/m, `min_version = "${version}"`);
}

/** A tool's request in `mise.toml`'s [tools]. */
export function requestOf(toml: string, tool: string): string | undefined {
  const tools = toml.slice(toml.indexOf('\n[tools]\n'));
  return new RegExp(`^${tool} = "([^"]+)"$`, 'm').exec(tools)?.[1];
}

/** A version's major and minor release. */
export const minorOf = (version: string) => version.replace(/^v/, '').split(/[.+-]/).slice(0, 2).join('.');

/** Where a held tool's server is pinned, read from that file: a version, or a chart to read one from. */
export function serverPin(
  kind: (typeof HELD)[keyof typeof HELD]['kind'],
  text: string,
): { version: string } | { repo: string; chart: string; version: string } {
  const need = (m: RegExpExecArray | null, what: string) => {
    if (!m?.[1]) throw new Error(`no ${what}`);
    return m[1];
  };
  switch (kind) {
    case 'k3s':
      return { version: need(/^image: rancher\/k3s:(v[\d.]+)-k3s\d+$/m.exec(text), "k3s's image") };
    case 'image-tag':
      return { version: need(/^ +tag: (v[\d.]+)@sha256:[0-9a-f]{64}$/m.exec(text), "the image's tag") };
    case 'argocd-chart':
      return {
        repo: 'https://argoproj.github.io/argo-helm',
        chart: 'argo-cd',
        version: need(/^ARGOCD_CHART := (\S+)$/m.exec(text), 'ARGOCD_CHART'),
      };
    case 'application-chart':
      return {
        repo: need(/^ +- repoURL: (https:\/\/\S+)$/m.exec(text), "the chart's repository"),
        chart: need(/^ +chart: (\S+)$/m.exec(text), 'the chart'),
        version: need(/^ +targetRevision: (\d\S*)$/m.exec(text), "the chart's version"),
      };
  }
}

/** Each tool's locked version in `mise.lock`. */
export function lockedVersions(lock: string): Map<string, string> {
  return new Map(
    [...lock.matchAll(/^\[\[tools\.([\w-]+)\]\]\n(?:[^[\n].*\n)*?version = "([^"]+)"$/gm)].map(
      ([, tool = '', v = '']) => [tool, v],
    ),
  );
}

/** Each platform entry of `mise.lock` whose checksum is a SHA-512, with its download. */
export function sha512Entries(lock: string): { header: string; url: string; sha512: string }[] {
  return [...lock.matchAll(/^(\[tools\.[\w-]+\."platforms\.[\w-]+"\])\n((?:[a-z_]+ = .*\n?)*)/gm)].flatMap(
    ([, header = '', fields = '']) => {
      const sha512 = /^checksum = "sha512:([0-9a-f]{128})"$/m.exec(fields)?.[1];
      const url = /^url = "([^"]+)"$/m.exec(fields)?.[1];
      return sha512 && url ? [{ header, url, sha512 }] : [];
    },
  );
}

/** `mise.lock` with one platform entry's SHA-512 replaced by its SHA-256. */
export function checksumReplaced(lock: string, header: string, sha512: string, sha256: string): string {
  const at = lock.indexOf(`${header}\n`);
  const end = lock.indexOf('\n\n', at);
  const section = lock.slice(at, end === -1 ? undefined : end);
  return lock.replace(section, section.replace(`checksum = "sha512:${sha512}"`, `checksum = "sha256:${sha256}"`));
}

/** npm's integrity (`sha512-<base64>`) as the hex `packageManager` names after `+sha512.`. */
export const integrityHex = (integrity: string) =>
  Buffer.from(integrity.replace(/^sha512-/, ''), 'base64').toString('hex');

const sh = (command: string, args: string[], options: { cwd?: string; quiet?: boolean } = {}) =>
  execFileSync(command, args, {
    encoding: 'utf-8',
    cwd: options.cwd,
    stdio: options.quiet ? ['ignore', 'pipe', 'pipe'] : ['inherit', 'pipe', 'inherit'],
  }).trim();

/** Runs a command where its output is seen, and stops on its failure. */
function run(command: string, args: string[], cwd?: string) {
  console.log(`\n$ ${[command, ...args].join(' ')}`);
  const result = spawnSync(command, args, { stdio: 'inherit', cwd });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed`);
}

const read = (file: string) => readFileSync(file, 'utf-8');

/** mise's release to move to and its two Linux checksums, each checked against the signed packslip. */
function miseRelease(version: string, dir: string): Record<keyof typeof CONTAINER, string> {
  sh('gh', [
    'release',
    'download',
    `v${version}`,
    '-R',
    'jdx/mise',
    '-D',
    dir,
    '-p',
    'SHASUMS256.txt',
    '-p',
    'packslip.sigstore.json',
  ]);
  const sums = shasums(read(join(dir, 'SHASUMS256.txt')));
  const signed = packslipSubjects(read(join(dir, 'packslip.sigstore.json')));
  const out = {} as Record<keyof typeof CONTAINER, string>;
  for (const [arg, platform] of Object.entries(CONTAINER) as [keyof typeof CONTAINER, string][]) {
    const name = `mise-v${version}-${platform}`;
    const sum = sums.get(name);
    if (!sum || signed.get(name) !== sum) throw new Error(`${name}: SHASUMS256.txt and the packslip disagree`);
    sh(
      'cosign',
      [
        'verify-blob-attestation',
        '--bundle',
        join(dir, 'packslip.sigstore.json'),
        '--type',
        'https://packslip.dev/release/v1',
        '--certificate-identity',
        `https://github.com/jdx/mise/.github/workflows/release.yml@refs/tags/v${version}`,
        '--certificate-oidc-issuer',
        'https://token.actions.githubusercontent.com',
        '--digest',
        sum,
        '--digestAlg',
        'sha256',
      ],
      { quiet: true },
    );
    out[arg] = sum;
  }
  return out;
}

/** The version a held tool's server runs. */
function serverVersion(tool: keyof typeof HELD): string {
  const pin = serverPin(HELD[tool].kind, read(HELD[tool].file));
  if (!('chart' in pin)) return pin.version;
  const chart = sh('helm', ['show', 'chart', pin.chart, '--repo', pin.repo, '--version', pin.version], { quiet: true });
  const app = /^appVersion: "?([^"\s]+)"?$/m.exec(chart)?.[1];
  if (!app) throw new Error(`${pin.chart} ${pin.version} names no appVersion`);
  return app;
}

async function main() {
  const dry = process.argv.includes('--dry-run');
  if (!dry && sh('git', ['status', '--porcelain'], { quiet: true }))
    throw new Error('the tree has changes: run this from a clean worktree of main');
  const toml = read('mise.toml');
  const age = durationMs(/^minimum_release_age = "([^"]+)"$/m.exec(toml)?.[1] ?? '');
  const before = lockedVersions(read('mise.lock'));
  const moves: [string, string, string][] = [];
  const temp = mkdtempSync(join(tmpdir(), 'upgrade-toolchain-'));

  try {
    // 1. mise itself.
    const pinned = /^ARG MISE_VERSION=(\S+)$/m.exec(read('.devcontainer/Dockerfile'))?.[1] ?? '';
    // Each release's fields this reads, not its notes, which run to megabytes.
    const fields = '[.[] | {tag_name, published_at, draft, prerelease}]';
    const list = sh('gh', ['api', 'repos/jdx/mise/releases?per_page=60', '--jq', fields], { quiet: true });
    const releases = JSON.parse(list) as Release[];
    const target = newestAged(releases, Date.now(), age);
    const moving = target && compareVersions(target, pinned) > 0 ? target : undefined;
    const sums = moving ? miseRelease(moving, temp) : undefined;
    // This machine's mise first, from outside the checkout: once mise.toml's min_version names the new release, the
    // older mise would read it as a release it may not run under.
    const running = sh('mise', ['--version'], { quiet: true }).split(' ')[0];
    const wanted = moving ?? pinned;
    if (!dry && running !== wanted) run('mise', ['self-update', '--yes', wanted], temp);
    if (moving && sums) {
      moves.push(['mise', pinned, moving]);
      if (!dry) {
        for (const file of readdirSync('.github/workflows').filter((name) => name.endsWith('.yml'))) {
          const path = `.github/workflows/${file}`;
          writeFileSync(path, workflowMoved(read(path), pinned, moving));
        }
        writeFileSync('.devcontainer/Dockerfile', devcontainerMoved(read('.devcontainer/Dockerfile'), moving, sums));
        writeFileSync('mise.toml', minVersionMoved(read('mise.toml'), moving));
      }
    }

    // 2. Each tool held to a server, to the server's minor release.
    for (const tool of Object.keys(HELD) as (keyof typeof HELD)[]) {
      const server = minorOf(serverVersion(tool));
      const request = requestOf(read('mise.toml'), tool);
      if (request === server) continue;
      console.log(`${tool}: held to ${server} by ${HELD[tool].file}, requested as ${request}`);
      if (!dry) run('mise', ['upgrade', '--bump', `${tool}@${server}`]);
    }

    // 3. Every tool within its range.
    run('mise', dry ? ['upgrade', '--dry-run'] : ['upgrade']);
    if (!dry) finish(before, moves, temp);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }

  // 6. What moved, and what lies beyond the ranges.
  console.log(dry ? '\nmise would move (the tools, as above):' : '\nMoved:');
  for (const [tool, from, to] of moves) console.log(`- ${tool} ${from} → ${to}`);
  if (!moves.length) console.log('- nothing');
  console.log('\nBeyond each range (`mise upgrade --bump --interactive` takes them by hand):');
  const outdated = JSON.parse(sh('mise', ['outdated', '--bump', '--json'], { quiet: true }) || '{}');
  const beyond = beyondRanges(outdated, Object.keys(HELD));
  for (const line of beyond) console.log(`- ${line}`);
  if (!beyond.length) console.log('- nothing');
}

/**
 * What `mise outdated --bump --json` finds past each tool's range, one line a tool: not a tool held to a server,
 * which moves with it above.
 */
export function beyondRanges(
  outdated: Record<string, { requested: string; current: string; bump: string | null; latest: string }>,
  held: readonly string[],
): string[] {
  return Object.entries(outdated)
    .filter(([tool, { bump }]) => bump && !held.includes(tool))
    .map(([tool, { requested, current, latest }]) => `${tool} ${current} → ${latest} (requested as ${requested})`);
}

/** Steps 4 and 5: what mise leaves, then the checks. */
function finish(before: Map<string, string>, moves: [string, string, string][], temp: string) {
  // 4. What mise leaves.
  let lock = read('mise.lock');
  for (const { header, url, sha512 } of sha512Entries(lock)) {
    const file = join(temp, 'download');
    sh('curl', ['-fsSL', '--proto', '=https', '-o', file, url], { quiet: true });
    const bytes = readFileSync(file);
    if (createHash('sha512').update(bytes).digest('hex') !== sha512)
      throw new Error(`${url}: not the SHA-512 mise wrote`);
    lock = checksumReplaced(lock, header, sha512, createHash('sha256').update(bytes).digest('hex'));
    rmSync(file);
  }
  writeFileSync('mise.lock', lock);
  const after = lockedVersions(lock);
  for (const [tool, version] of after)
    if (before.get(tool) !== version) moves.push([tool, before.get(tool) ?? '-', version]);
  const pnpm = after.get('pnpm');
  if (pnpm && pnpm !== before.get('pnpm')) {
    const hex = integrityHex(sh('pnpm', ['view', `pnpm@${pnpm}`, 'dist.integrity'], { quiet: true }));
    const manifest = read('package.json').replace(
      /"packageManager": "pnpm@[^"]+"/,
      `"packageManager": "pnpm@${pnpm}+sha512.${hex}"`,
    );
    writeFileSync('package.json', manifest);
    run('mise', ['exec', '--', 'pnpm', 'install']);
  }

  // 5. Checks.
  run('mise', ['install']);
  run('mise', ['exec', '--', 'make', 'check']);
  if (moves.some(([tool]) => tool === 'node' || tool === 'pnpm')) run('mise', ['exec', '--', 'make', 'e2e']);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
