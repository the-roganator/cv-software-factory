/**
 * Node's releases and its own vulnerability database: `nodejs.org`'s `dist/index.json`, which the scan and the pin step
 * read each release's day from (deadlines.ts's `releases`, apps/runner/src/pins.ts's `moveNode`), each release's
 * `SHASUMS256.txt`, whose checksums the pin step writes into `mise.lock`, and nodejs/security-wg's
 * `vuln/core/index.json` on `raw.githubusercontent.com`, which the scan matches each image's Node against (node.ts).
 *
 * A release dated after the clock's day is not in the index, and has no checksums: nodejs.org dates a release by its
 * day alone. A release's checksums are the world's where it holds them (a recording's), or else made from the release,
 * the same each time it is asked, with a line for each download `mise.lock` names for Node, checked against the
 * world's own bytes where it holds the download.
 */
import { createHash } from 'node:crypto';
import type { HostHandler } from '../../ports.ts';
import type { World } from '../world.ts';
import { chartAnswer } from './charts.ts';
import { answer, notFound, serveDownload } from './downloads.ts';

const DATABASE_PATH = '/nodejs/security-wg/main/vuln/core/index.json';

/** The releases in Node's index as of the clock's day, newest first. */
export function nodeIndex(world: World) {
  const today = world.iso().slice(0, 10);
  return world.data.node.releases.filter((release) => release.date <= today);
}

/**
 * The downloads a release's `SHASUMS256.txt` lists, named as nodejs.org names them: every platform's archive, both
 * compressions, so any entry a `mise.lock` keeps for Node finds its checksum.
 */
export function nodeFiles(version: string): string[] {
  const v = `node-v${version}`;
  const platforms = [
    'darwin-arm64',
    'darwin-x64',
    'linux-arm64',
    'linux-armv7l',
    'linux-ppc64le',
    'linux-s390x',
    'linux-x64',
  ];
  return [
    ...platforms.flatMap((platform) => [`${v}-${platform}.tar.gz`, `${v}-${platform}.tar.xz`]),
    `${v}-headers.tar.gz`,
    `${v}-headers.tar.xz`,
    `${v}-win-arm64.7z`,
    `${v}-win-arm64.zip`,
    `${v}-win-x64.7z`,
    `${v}-win-x64.zip`,
    `${v}-x64.msi`,
    `${v}.pkg`,
    `${v}.tar.gz`,
    `${v}.tar.xz`,
  ].sort();
}

/**
 * A release's `SHASUMS256.txt`: the world's, or one made from the release, each download's checksum that of the bytes
 * the world serves for it, or else one of its name alone.
 */
export function nodeShasums(world: World, version: string): string {
  const kept = world.data.node.shasums[version];
  const bytes = kept === undefined ? undefined : world.blobs.get(kept);
  if (bytes) return bytes.toString('utf-8');
  return nodeFiles(version)
    .map((file) => {
      const held = world.data.downloads[`https://nodejs.org/dist/v${version}/${file}`];
      const sum = held?.startsWith('sha256:')
        ? held.slice('sha256:'.length)
        : createHash('sha256').update(`node ${version} ${file}`).digest('hex');
      return `${sum}  ${file}\n`;
    })
    .join('');
}

/** nodejs.org and raw.githubusercontent.com, as of the world's clock. */
export function nodeHosts(world: World): Map<string, HostHandler> {
  const nodejs: HostHandler = async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return notFound(request);
    const { pathname } = new URL(request.url);
    if (pathname === '/dist/index.json')
      return answer(request, JSON.stringify(nodeIndex(world)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const sums = /^\/dist\/v(\d+\.\d+\.\d+)\/SHASUMS256\.txt$/.exec(pathname)?.[1];
    if (sums !== undefined) {
      if (!nodeIndex(world).some((release) => release.version === `v${sums}`)) return notFound(request);
      return answer(request, nodeShasums(world, sums), {
        status: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }
    return serveDownload(world, request) ?? notFound(request);
  };
  // GitHub's raw files: Node's database, and whatever else the world holds there (a chart repository, a download).
  const raw: HostHandler = async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return notFound(request);
    if (new URL(request.url).pathname === DATABASE_PATH)
      return answer(request, `${JSON.stringify(world.data.node.database, null, 2)}\n`, {
        status: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    return (
      chartAnswer(world, request) ??
      serveDownload(world, request) ??
      answer(request, '404: Not Found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } })
    );
  };
  return new Map([
    ['nodejs.org', nodejs],
    ['raw.githubusercontent.com', raw],
  ]);
}
