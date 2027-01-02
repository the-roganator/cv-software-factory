/**
 * A job's locked tools, as scripts/locked-tools.sh puts them in `/opt/factory-tools`: each download answered by an
 * archive of the real one's shape, holding in the tool's place a stand-in (`standIn`) that runs the world's fake where
 * it has one (mise, pnpm, Helm, cosign, crane, Trivy) and the Mac's own tool where it has none (Node, kustomize, yq).
 *
 * A stand-in's bytes are not the release's, so its checksum could never be the one locked. The world says what the real
 * download's is, where it was recorded, in a file beside it, `<output>.sim-sha256`, which the runner's `sha256sum`
 * holds the locked one to (../../runner/shims/machine/); where the world does not know, the file says `unrecorded`.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { delimiter, join, posix, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { ENV, REFUSED_STATUS } from '../../ports.ts';
import { nodeShasums } from '../hosts/node.ts';
import { assetShown, releaseShown } from '../hosts/releases.ts';
import { tar } from '../oci.ts';
import type { World } from '../world.ts';
import { worldFetch } from './fetch.ts';
import { executable, installsDir } from './mise.ts';
import { failed, SHIMMED, succeeded, type ToolCall, type ToolResult } from './protocol.ts';
import { SHIMS_MARKER } from './shim-dir.ts';

/** The repositories whose releases hold a tool the script installs, and the tool. */
const REPOSITORIES: Readonly<Record<string, string>> = {
  'google/go-containerregistry': 'crane',
  'jdx/mise': 'mise',
  'kubernetes-sigs/kustomize': 'kustomize',
  'mikefarah/yq': 'yq',
  'pnpm/pnpm': 'pnpm',
  'sigstore/cosign': 'cosign',
};

/** What a download holds: the tool, its version, and where its executable is in the archive. */
interface Download {
  name: string;
  version: string;
  /** The executable's place in the archive, as the real one has it. */
  inside: string;
  /** The real download's SHA-256, where the world has it. */
  checksum?: string | undefined;
}

/** What a URL downloads, or why nothing does: each URL is one the real host would serve a Linux runner. */
function downloadOf(world: World, url: string): Download | { status: number } | undefined {
  const node = /^https:\/\/nodejs\.org\/dist\/v([\d.]+)\/(node-v\1-linux-(?:x64|arm64))\.tar\.gz$/.exec(url);
  if (node) {
    const [, version = '', stem = ''] = node;
    const line = world.data.node.shasums[version]
      ? nodeShasums(world, version)
          .split('\n')
          .find((each) => each.endsWith(`  ${stem}.tar.gz`))
      : undefined;
    return { name: 'node', version, inside: `${stem}/bin/node`, checksum: line?.split(' ')[0] };
  }
  const helm = /^https:\/\/get\.helm\.sh\/helm-v([\d.]+)-(linux-(?:amd64|arm64))\.tar\.gz$/.exec(url);
  if (helm) return { name: 'helm', version: helm[1] ?? '', inside: `${helm[2]}/helm` };
  const github = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/download\/(.+)\/([^/]+)$/.exec(url);
  const [, repository = '', tag = '', file = ''] = github ?? [];
  const name = REPOSITORIES[repository];
  if (!name) return undefined;
  const version = /(\d+\.\d+\.\d+[\w.-]*)$/.exec(tag)?.[1] ?? '';
  const releases = world.releasesOf(repository);
  if (!releases.length) return { name, version, inside: name };
  const now = world.clock.now();
  const release = releases.find((each) => each.tag_name === decodeURIComponent(tag) && releaseShown(each, now));
  const asset = release?.assets.find((each) => each.name === file && assetShown(each, now));
  if (!asset) return { status: 404 };
  return { name, version, inside: name, checksum: asset.digest?.replace(/^sha256:/, '') };
}

const quoted = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/** The caller's `PATH` with none of the world's shims on it, nor any folder of the job's: the Mac's own tools. */
function macPath(call: ToolCall): string[] {
  const job = call.env[ENV.job];
  return (call.env.PATH ?? '')
    .split(delimiter)
    .filter((dir) => dir && !existsSync(join(dir, SHIMS_MARKER)) && !(job && dir.startsWith(`${job}/`)));
}

/**
 * A tool's stand-in, a script: the world's shim, or the Mac's own install of the version, or the job's where the Mac
 * lacks that version, as `jdx/mise-action` is answered. Its `PATH` is the Mac's, as a sandbox's holds only the job's
 * locked tools, and the world runs the real pnpm and Helm behind their fakes.
 */
export function standIn(
  world: World,
  call: ToolCall,
  { name, from, version }: { name: string; from: string; version?: string },
): string {
  const installed = version
    ? ['bin', ''].map((bin) => join(installsDir(), name, version, bin)).filter((dir) => executable(join(dir, name)))
    : [];
  const path = [...installed.slice(0, 1), ...macPath(call)];
  const shimmed = (SHIMMED as readonly string[]).includes(name);
  const target = shimmed
    ? join(world.shimDir(), name)
    : path.map((dir) => join(dir, name)).find((file) => executable(file));
  if (!target) throw new Error(`the Mac has no ${name} ${version ?? ''}, which ${from} is: run mise install`);
  return [
    '#!/bin/bash',
    `# The simulation's ${name}, for ${from} (world/tools/locked.ts).`,
    ...(shimmed ? [`export PATH=${quoted(path.join(delimiter))}`] : []),
    `exec ${quoted(target)} "$@"`,
    '',
  ].join('\n');
}

/** curl's options as the script gives them: each that takes a value, and each that does not. */
const VALUED = new Set(['--proto', '--proto-redir', '--retry', '--connect-timeout', '--max-time', '--output']);
const FLAGS = new Set(['--fail', '--silent', '--show-error', '--location', '--retry-all-errors']);

/**
 * `curl`, for a locked tool's download alone, its host's faults met and tried again as `--retry` says, with no wait, as
 * no virtual time passes inside a step. Any other URL is refused: a step reads every other host by `fetch`.
 */
export async function curl(world: World, call: ToolCall): Promise<ToolResult> {
  const options = new Map<string, string>();
  const urls: string[] = [];
  for (let i = 0; i < call.args.length; i++) {
    const arg = call.args[i] ?? '';
    if (VALUED.has(arg)) options.set(arg, call.args[++i] ?? '');
    else if (FLAGS.has(arg)) options.set(arg, '');
    else if (arg.startsWith('-')) return failed(2, `curl: option ${arg}: is not one the simulation's curl takes`);
    else urls.push(arg);
  }
  const [url = ''] = urls;
  const output = options.get('--output');
  if (urls.length !== 1 || !output || !options.has('--fail'))
    return failed(2, "curl: the simulation's curl downloads one URL, with --fail, to --output");
  const said = downloadOf(world, url);
  if (!said)
    return failed(
      7,
      `curl: (7) the simulation has no download ${url}: a locked tool's is added to world/tools/locked.ts`,
    );

  const get = worldFetch(world);
  let refused = '';
  for (let tries = Number(options.get('--retry') ?? 0); tries >= 0; tries--) {
    try {
      const { status } = await get(url, { method: 'HEAD' });
      // A 404 is the world's that keeps no bytes of a tool's download: what it holds is `downloadOf`'s to say.
      refused = status >= 400 && status !== 404 && status !== REFUSED_STATUS ? String(status) : '';
      if (!refused) break;
    } catch {
      refused = 'none';
    }
  }
  if (refused === 'none') return failed(52, 'curl: (52) Empty reply from server');
  if (refused || 'status' in said)
    return failed(22, `curl: (22) The requested URL returned error: ${refused || ('status' in said && said.status)}`);

  const file = resolve(call.cwd, output);
  const script = standIn(world, call, { name: said.name, from: url, version: said.version });
  const bytes = /\.tar\.gz$/.test(url)
    ? gzipSync(tar([{ path: posix.normalize(said.inside), bytes: script, mode: 0o755 }]))
    : script;
  writeFileSync(file, bytes);
  writeFileSync(`${file}.sim-sha256`, `${said.checksum ?? 'unrecorded'}\n`);
  return succeeded();
}
