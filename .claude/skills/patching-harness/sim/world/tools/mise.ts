/**
 * mise, as the workflows' steps and the pin step run it: `which` (the derivation's pnpm, scripts/derive.ts's
 * `pinnedPnpm`), `exec` (each step that runs a checkout's own pnpm), `lock` (the pin step's move of a tool,
 * apps/runner/src/pins.ts's `moveTool`) and `trust`. Nothing is installed: every tool a job runs is on the Mac
 * already, behind the shims where the world answers for it, and `exec` of a version the world does not shim (Node or
 * k3d moved by a pull request) runs the Mac's own install of that version, or fails naming it.
 *
 * `mise lock <tool>` is the world's: as `moveTool` leaves `mise.lock`, the tool's `version` moved and its downloads
 * still the old release's, each platform's download is written again from the new release's assets, read from GitHub's
 * API as the world serves it (so a fault there fails the lock as it fails mise's), and everything else is kept byte for
 * byte. A release or an asset it cannot find fails as mise fails, in mise's own form, which `toolRefused` reads.
 */
import { createHash } from 'node:crypto';
import {
  accessSync,
  constants,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { compareSemver } from '../versions.ts';
import type { World } from '../world.ts';
import { worldFetch } from './fetch.ts';
import { encode, failed, SHIMMED, succeeded, type ToolAnswer, type ToolCall, type ToolResult } from './protocol.ts';
import { SHIMS_MARKER } from './shim-dir.ts';

/** The version the simulation's mise says it is. */
export const MISE_VERSION = '2026.12.0 macos-arm64 (simulated)';

export async function mise(world: World, call: ToolCall): Promise<ToolAnswer> {
  // mise's own options before its command (`-C dir`, `--yes`) are let go: none changes what the world answers.
  const args = [...call.args];
  while (args[0]?.startsWith('-') && !/^(--version|-V)$/.test(args[0])) args.splice(0, args[0] === '-C' ? 2 : 1);
  const [command, ...rest] = args;
  switch (command) {
    case '--version':
    case '-V':
    case 'version':
      return encode(succeeded(`${MISE_VERSION}\n`));
    case 'trust':
      return encode(succeeded());
    case 'which':
      return encode(which(world, call, rest));
    case 'exec':
    case 'x': {
      const at = rest.indexOf('--');
      const [file, ...argv] = at < 0 ? [] : rest.slice(at + 1);
      if (!file) return encode(failed(1, "mise ERROR the simulation's mise runs `exec <tools> -- <command>` alone"));
      return execOf(call, file, argv, at < 0 ? [] : rest.slice(0, at));
    }
    case 'lock':
      return encode(
        await lock(
          world,
          call,
          rest.filter((arg) => !arg.startsWith('-')),
        ),
      );
    default:
      return encode(failed(1, `mise ERROR the simulation's mise does not run \`${call.args.join(' ')}\``));
  }
}

/** Where the Mac's mise keeps what it installed, as mise finds it. */
export const installsDir = () =>
  join(
    process.env.MISE_DATA_DIR ?? join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'mise'),
    'installs',
  );

/**
 * `mise exec <tool>@<version>… -- <command>`, downloading nothing. A tool the world shims (pnpm, Helm…) is its shim,
 * already first on `PATH`, whatever version is asked. Any other is the Mac's own install of that version (the newest
 * that matches a prefix, as `node@24`), put first on `PATH` for the command; one the Mac lacks fails as mise offline
 * fails, naming it, rather than running another version of the tool in its place. A tool named with no version is the
 * one on `PATH`.
 */
function execOf(call: ToolCall, file: string, args: string[], tools: string[], installs = installsDir()): ToolAnswer {
  const dirs: string[] = [];
  for (const spec of tools.filter((arg) => !arg.startsWith('-'))) {
    const at = spec.lastIndexOf('@');
    if (at <= 0) continue;
    const name = spec
      .slice(0, at)
      .replace(/^[a-z]+:/, '')
      .split('/')
      .pop() as string;
    const version = spec.slice(at + 1);
    if ((SHIMMED as readonly string[]).includes(name) || version === 'latest') continue;
    const installed = installedVersion(join(installs, name), version);
    if (!installed)
      return encode(
        failed(
          1,
          `mise ERROR ${name}@${version} is not installed on the Mac, and the simulation's mise installs nothing: \`mise install ${name}@${version}\` there first`,
        ),
      );
    const home = join(installs, name, installed);
    dirs.push(existsSync(join(home, 'bin')) ? join(home, 'bin') : home);
  }
  if (!dirs.length) return { exec: { file, args } };
  const path = [...dirs, call.env.PATH ?? ''].filter(Boolean).join(delimiter);
  // The command found on that PATH, so the version asked for runs and not the one the caller's PATH has first.
  const found = file.includes('/') ? file : dirs.map((dir) => join(dir, file)).find(executable);
  return { exec: { file: found ?? file, args, env: { PATH: path } } };
}

/** The installed version a request names: itself, or the newest installed that it is a prefix of. */
function installedVersion(dir: string, version: string): string | undefined {
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => statSync(join(dir, name)).isDirectory());
  } catch {
    return undefined;
  }
  if (names.includes(version)) return version;
  const matching = names.filter((name) => name.startsWith(`${version}.`));
  return matching.sort((a, b) => compareSemver(b, a))[0];
}

/** Whether a file is one a process could run. */
function executable(path: string) {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** A tool on `PATH`, past every shim of the world's, as the Mac has it. */
export function onPath(name: string, path: string, shims: readonly string[]): string | undefined {
  const ours = new Set(shims.map(real));
  for (const dir of path.split(delimiter).filter(Boolean)) {
    const candidate = join(dir, name);
    if (!executable(candidate)) continue;
    if (ours.has(real(dir)) || existsSync(join(dir, SHIMS_MARKER))) continue;
    return candidate;
  }
  return undefined;
}

/** `mise which <tool>`: the shim where the world answers for the tool, so what runs it reaches the world; else the Mac's. */
function which(world: World, call: ToolCall, rest: string[]): ToolResult {
  const name = rest.find((arg) => !arg.startsWith('-'))?.replace(/@.*$/, '');
  if (!name) return failed(1, 'mise ERROR which requires a bin name');
  const shims = [call.shims, world.shimDir()].filter((dir): dir is string => Boolean(dir));
  if ((SHIMMED as readonly string[]).includes(name)) {
    const shim = shims.map((dir) => join(dir, name)).find(executable);
    if (shim) return succeeded(`${shim}\n`);
  }
  const found = call.real?.[name] ?? onPath(name, call.env.PATH ?? '', shims);
  if (!found)
    return failed(
      1,
      `mise ERROR "${name}" is not a valid shim. This likely means you uninstalled a tool and the shim does not point to anything.`,
    );
  return succeeded(`${found}\n`);
}

/** A platform's entry of a tool in `mise.lock`: its table, from its header to the next. */
interface PlatformEntry {
  start: number;
  end: number;
  text: string;
}

/** Each `[[tools.<tool>]]` of a lockfile, with its version, its backend, and its platforms' tables after it. */
function entriesOf(lock: string, tool: string) {
  const tables = [...lock.matchAll(/^\[.*\]$/gm)].map((match) => ({ at: match.index, line: match[0] }));
  const platformHeader = `[tools.${tool}."platforms.`;
  const entries: { version: string; backend: string | undefined; platforms: PlatformEntry[] }[] = [];
  let current: (typeof entries)[number] | undefined;
  for (const [i, { at, line }] of tables.entries()) {
    const end = tables[i + 1]?.at ?? lock.length;
    const body = lock.slice(at, end);
    if (line === `[[tools.${tool}]]`) {
      current = {
        version: /^version = "([^"]+)"$/m.exec(body)?.[1] ?? '',
        backend: /^backend = "([^"]+)"$/m.exec(body)?.[1],
        platforms: [],
      };
      entries.push(current);
    } else if (line.startsWith('[[')) current = undefined;
    else if (current && line.startsWith(platformHeader)) current.platforms.push({ start: at, end, text: body });
  }
  return entries.filter((entry) => entry.version);
}

/** A release of GitHub's as mise reads it: its assets, by the tag with or without its `v`. */
interface Release {
  tag_name: string;
  assets: { id: number; name: string; browser_download_url: string; digest?: string | null }[];
}

class LockFailure extends Error {}

/** What reqwest says of an answer that is not a success, as mise prints it. */
function httpError(url: string, response: Response) {
  if (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')
    return new LockFailure(`GitHub rate limit exceeded for url (${url})`);
  const kind = response.status >= 500 ? 'server' : 'client';
  return new LockFailure(
    `HTTP status ${kind} error (${response.status} ${response.statusText || statusText(response.status)}) for url (${url})`,
  );
}

const statusText = (status: number) =>
  ({
    403: 'Forbidden',
    404: 'Not Found',
    429: 'Too Many Requests',
    500: 'Internal Server Error',
    502: 'Bad Gateway',
    503: 'Service Unavailable',
  })[status] ?? '';

async function releaseOf(world: World, repository: string, tags: string[]): Promise<Release> {
  const get = worldFetch(world);
  for (const tag of tags) {
    const url = `https://api.github.com/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`;
    let response: Response;
    try {
      response = await get(url, { headers: { accept: 'application/vnd.github+json' } });
    } catch {
      throw new LockFailure(`error sending request for url (${url})`);
    }
    if (response.status === 404) continue;
    if (!response.ok) throw httpError(url, response);
    return (await response.json()) as Release;
  }
  throw new LockFailure(`no release of ${repository} is tagged ${tags.join(' or ')}`);
}

/** An asset's checksum: GitHub's digest of it, or its bytes hashed where GitHub gives none. */
async function checksumOf(world: World, asset: { browser_download_url: string; digest?: string | null }) {
  if (asset.digest) return asset.digest;
  const response = await worldFetch(world)(asset.browser_download_url).catch(() => {
    throw new LockFailure(`error sending request for url (${asset.browser_download_url})`);
  });
  if (!response.ok) throw httpError(asset.browser_download_url, response);
  return `sha256:${createHash('sha256')
    .update(Buffer.from(await response.arrayBuffer()))
    .digest('hex')}`;
}

/**
 * A platform's download moved to a version, with its checksum: from the release's asset on GitHub, by the old asset's
 * name with its version moved, where the download is a release's; otherwise the same URL with its version moved,
 * hashed as mise hashes what it downloads (helm's from get.helm.sh, kubectl's from dl.k8s.io). Nothing where the
 * download is already the version's.
 */
async function movedDownload(
  world: World,
  url: string,
  version: string,
  repository: string,
): Promise<{ url: string; checksum: string; api?: string } | undefined> {
  const download = /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\/(.+)\/([^/]+)$/.exec(url);
  if (download) {
    const [, oldTag = '', oldAsset = ''] = download;
    // A tag may start with its tool's own name, as kustomize's do (`kustomize/v5.8.3`).
    const [, module = '', v = '', oldVersion = ''] = /^(.*\/)?(v?)(.*)$/.exec(oldTag) ?? [];
    if (oldVersion === version) return undefined;
    const tags = (v ? [`v${version}`, version] : [version, `v${version}`]).map((tag) => `${module}${tag}`);
    const release = await releaseOf(world, repository, tags);
    const name = oldAsset.split(oldVersion).join(version);
    const asset = release.assets.find((each) => each.name === name);
    if (!asset) throw new LockFailure(`no asset ${name} in ${repository}'s release ${release.tag_name}`);
    return {
      url: asset.browser_download_url,
      checksum: await checksumOf(world, asset),
      api: `https://api.github.com/repos/${repository}/releases/assets/${asset.id}`,
    };
  }
  // What follows a hyphen is a pre-release only by its word: in helm's names it is the platform (`-linux-arm64`).
  const oldVersion = /\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)[\w.]*)?/.exec(new URL(url).pathname)?.[0];
  if (!oldVersion || oldVersion === version) return undefined;
  const moved = url.split(oldVersion).join(version);
  return { url: moved, checksum: await checksumOf(world, { browser_download_url: moved }) };
}

/** `mise lock <tool>…` in the call's folder: each platform's download moved to the entry's version. */
async function lock(world: World, call: ToolCall, tools: string[]): Promise<ToolResult> {
  const path = join(call.cwd, 'mise.lock');
  if (!existsSync(path)) return failed(1, `mise ERROR no mise.lock in ${call.cwd}`);
  if (!tools.length) return failed(1, "mise ERROR the simulation's mise locks the tools it is named alone");
  let text = readFileSync(path, 'utf-8');
  for (const tool of tools) {
    const entries = entriesOf(text, tool);
    if (!entries.length) return failed(1, `mise ERROR ${tool} is not in mise.lock`);
    // Rewritten from the end, so each entry's place is still where it was found.
    const edits: { start: number; end: number; text: string }[] = [];
    for (const entry of entries) {
      const repository = /^aqua:(.+)$/.exec(entry.backend ?? '')?.[1];
      if (!repository)
        return failed(
          1,
          `mise ERROR failed to lock ${tool}@${entry.version}: the simulation's mise locks aqua tools alone`,
        );
      for (const platform of entry.platforms) {
        const url = /^url = "([^"]+)"$/m.exec(platform.text)?.[1];
        if (!url) continue;
        try {
          const moved = await movedDownload(world, url, entry.version, repository);
          if (!moved) continue;
          // The checksum first, as mise writes it, whether the pin step left one or not.
          let rewritten = platform.text
            .replace(/^url = "[^"]*"$/m, `url = "${moved.url}"`)
            .replace(/^checksum = "[^"]*"\n/m, '')
            .replace(/^(?=checksum_source = |url = )/m, `checksum = "${moved.checksum}"\n`);
          if (moved.api) rewritten = rewritten.replace(/^url_api = "[^"]*"$/m, `url_api = "${moved.api}"`);
          edits.push({ start: platform.start, end: platform.end, text: rewritten });
        } catch (error) {
          if (!(error instanceof LockFailure)) throw error;
          return failed(1, `mise ERROR failed to lock ${tool}@${entry.version}: ${error.message}`);
        }
      }
    }
    for (const edit of edits.sort((a, b) => b.start - a.start))
      text = `${text.slice(0, edit.start)}${edit.text}${text.slice(edit.end)}`;
  }
  writeFileSync(path, text);
  return succeeded();
}
