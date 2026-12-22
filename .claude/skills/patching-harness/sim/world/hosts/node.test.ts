import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  advisoriesFor,
  entries,
  NODE_DATABASE,
  readable,
} from '../../../../../../apps/factory/src/vulnerabilities/node.ts';
import { moveNode, nodeLockMoved, PinsRefused, shasums } from '../../../../../../apps/runner/src/pins.ts';
import { FAULTS } from '../faults.ts';
import { NoAnswer, World } from '../world.ts';
import { nodeFiles } from './node.ts';

const DAY = 86_400_000;
const START = Date.parse('2026-12-01T12:00:00Z');

function world() {
  const clock = { at: START, now: () => clock.at };
  const w = World.empty(clock);
  w.publishNode('24.24.0', { at: START - 30 * DAY, lts: 'Krypton' });
  w.publishNode('24.25.0', { at: START - 3 * DAY, lts: 'Krypton', security: true });
  w.publishNode('24.26.0', { at: START + DAY, lts: 'Krypton' });
  return { w, clock };
}

/** A release in Node's index, as far as the tests read it. */
type Answer = Omit<Response, 'json'> & { json(): Promise<{ version: string; date: string }[]> };

const route =
  (w: World) =>
  (url: string, init?: RequestInit): Promise<Response> => {
    const handler = w.handlers().get(new URL(url).host);
    if (!handler) throw new Error(`no host for ${url}`);
    return handler(new Request(url, init));
  };
const fetchVia = (w: World) => (url: string, init?: RequestInit) => route(w)(url, init) as Promise<Answer>;

/** The repository's own `mise.lock` entry for Node, with a tool after it, as the pin step reads it. */
const LOCK = (() => {
  const lock = readFileSync(join(import.meta.dirname, '../../../../../../mise.lock'), 'utf-8');
  const entry = /^\[\[tools\.node\]\]\n[\s\S]*?(?=^\[\[)/m.exec(lock)?.[0];
  if (!entry) throw new Error('mise.lock has no entry for node');
  return { entry, version: /^version = "([^"]+)"$/m.exec(entry)?.[1] ?? '' };
})();

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A checkout the pin step can move Node in: `mise.toml`, `mise.lock`, and git, which it lists Dockerfiles with. */
function checkout(from: string) {
  const dir = mkdtempSync(join(tmpdir(), 'sim-node-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'mise.toml'), `[tools]\nnode = "${from}"\n`);
  writeFileSync(join(dir, 'mise.lock'), `${LOCK.entry.replaceAll(LOCK.version, from)}[[tools.pnpm]]\nversion = "1"\n`);
  execFileSync('git', ['init', '-q', dir]);
  return dir;
}

describe('nodejs.org', () => {
  it("gives the index as of the clock's day, newest first", async () => {
    const { w, clock } = world();
    const index = await (await fetchVia(w)('https://nodejs.org/dist/index.json')).json();
    expect(index.map((release) => release.version)).toEqual(['v24.25.0', 'v24.24.0']);
    expect(index[0]).toMatchObject({ date: '2026-11-28', lts: 'Krypton', security: true });
    // Dated by its day alone: out from the start of it.
    clock.at = Date.parse('2026-12-02T00:00:00Z');
    expect((await (await fetchVia(w)('https://nodejs.org/dist/index.json')).json())[0]?.version).toBe('v24.26.0');
  });

  it("makes a release's checksums, the same each time, for every download mise.lock names", async () => {
    const { w } = world();
    const first = await (await fetchVia(w)('https://nodejs.org/dist/v24.25.0/SHASUMS256.txt')).text();
    const again = await (await fetchVia(w)('https://nodejs.org/dist/v24.25.0/SHASUMS256.txt')).text();
    expect(first).toBe(again);
    const sums = shasums(first);
    expect([...sums.keys()]).toEqual(nodeFiles('24.25.0'));
    for (const url of LOCK.entry.matchAll(/^url = "https:\/\/nodejs\.org\/dist\/v[^/]+\/([^"]+)"$/gm))
      expect(sums.has((url[1] as string).replaceAll(LOCK.version, '24.25.0')), url[1]).toBe(true);
    // As the pin step writes them into mise.lock.
    const lock = `${LOCK.entry.replaceAll(LOCK.version, '24.24.0')}`;
    expect(nodeLockMoved(lock, '24.24.0', '24.25.0', sums)).toContain(
      `checksum = "sha256:${sums.get('node-v24.25.0-linux-x64.tar.gz')}"`,
    );
  });

  it('checks a download the world serves against its own bytes, and keeps a recorded file as it is', async () => {
    const { w } = world();
    const bytes = Buffer.from('a build of node');
    w.data.downloads['https://nodejs.org/dist/v24.25.0/node-v24.25.0-linux-x64.tar.gz'] = w.blobs.put(bytes);
    const sums = shasums(await (await fetchVia(w)('https://nodejs.org/dist/v24.25.0/SHASUMS256.txt')).text());
    expect(sums.get('node-v24.25.0-linux-x64.tar.gz')).toBe(createHash('sha256').update(bytes).digest('hex'));
    const download = await fetchVia(w)('https://nodejs.org/dist/v24.25.0/node-v24.25.0-linux-x64.tar.gz');
    expect(Buffer.from(await download.arrayBuffer())).toEqual(bytes);

    w.data.node.shasums['24.24.0'] = w.blobs.put(`${'a'.repeat(64)}  node-v24.24.0-linux-x64.tar.gz\n`);
    expect(await (await fetchVia(w)('https://nodejs.org/dist/v24.24.0/SHASUMS256.txt')).text()).toBe(
      `${'a'.repeat(64)}  node-v24.24.0-linux-x64.tar.gz\n`,
    );
  });

  it('has no checksums for a release not in the index, nor anything else it does not hold', async () => {
    const { w } = world();
    expect((await fetchVia(w)('https://nodejs.org/dist/v24.26.0/SHASUMS256.txt')).status).toBe(404);
    expect((await fetchVia(w)('https://nodejs.org/dist/v9.9.9/SHASUMS256.txt')).status).toBe(404);
    expect((await fetchVia(w)('https://nodejs.org/dist/v24.25.0/node-v24.25.0.pkg')).status).toBe(404);
  });

  it("is read by the pin step's moveNode: a release out its days moves mise.toml and mise.lock", async () => {
    const { w } = world();
    const dir = checkout('24.24.0');
    // Judged as of a scan five days on, when 24.25.0 has waited its seven.
    const later = START + 5 * DAY;
    await moveNode(dir, { ecosystem: 'node', name: 'node', from: '24.24.0', to: '24.25.0' }, route(w), later);
    expect(readFileSync(join(dir, 'mise.toml'), 'utf-8')).toContain('node = "24.25.0"');
    const lock = readFileSync(join(dir, 'mise.lock'), 'utf-8');
    const sums = shasums(await (await fetchVia(w)('https://nodejs.org/dist/v24.25.0/SHASUMS256.txt')).text());
    expect(lock).toContain(`checksum = "sha256:${sums.get('node-v24.25.0-darwin-arm64.tar.gz')}"`);
    expect(lock).not.toContain('24.24.0');
  });

  it('refuses through moveNode a release too young, and one not out yet', async () => {
    const { w } = world();
    const young = moveNode(
      checkout('24.24.0'),
      { ecosystem: 'node', name: 'node', from: '24.24.0', to: '24.25.0' },
      route(w),
      START,
    );
    await expect(young).rejects.toMatchObject({ kind: 'young' });
    const later = moveNode(
      checkout('24.24.0'),
      { ecosystem: 'node', name: 'node', from: '24.24.0', to: '24.26.0' },
      route(w),
      START,
    );
    await expect(later).rejects.toThrow(PinsRefused);
    await expect(later).rejects.toThrow("Node 24.26.0 is not a release of nodejs.org's.");
  });

  it("is behind the world's faults", async () => {
    const { w } = world();
    w.fault(FAULTS.none('nodejs.org', '/dist/index.json'));
    await expect(fetchVia(w)('https://nodejs.org/dist/index.json')).rejects.toBeInstanceOf(NoAnswer);
    expect((await fetchVia(w)('https://nodejs.org/dist/v24.25.0/SHASUMS256.txt')).status).toBe(200);
  });
});

describe("Node's vulnerability database", () => {
  it('gives the entries staged, which the scan reads and matches', async () => {
    const { w } = world();
    w.stageNodeAdvisory('170', {
      cve: ['CVE-2026-0001'],
      vulnerable: '24.x || 25.x',
      patched: '^24.25.0 || ^25.3.0',
      severity: 'high',
      overview: 'A staged advisory.',
    });
    const response = await fetchVia(w)(NODE_DATABASE);
    expect(response.status).toBe(200);
    const database = entries(await response.text());
    expect(() => readable(database)).not.toThrow();
    expect(advisoriesFor('24.24.0', database)).toMatchObject([{ advisory: 'CVE-2026-0001', severity: 'HIGH' }]);
    expect(advisoriesFor('24.25.0', database)).toEqual([]);
  });

  it('answers 404 for any other file it does not hold', async () => {
    const { w } = world();
    expect((await fetchVia(w)('https://raw.githubusercontent.com/nodejs/node/main/README.md')).status).toBe(404);
  });
});
