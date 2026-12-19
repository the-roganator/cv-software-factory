import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { releasedAt } from '../../../../../../apps/factory/src/vulnerabilities/registry.ts';
import { moveTool, PinsRefused } from '../../../../../../apps/runner/src/pins.ts';
import { FAULTS } from '../faults.ts';
import { World } from '../world.ts';
import { RELEASE_PATH, releasesApi } from './releases.ts';

const DAY = 86_400_000;
const START = Date.parse('2026-12-01T12:00:00Z');
const NOT_FOUND = { message: 'Not Found', documentation_url: 'https://docs.github.com/rest', status: '404' };

function world() {
  const clock = { at: START, now: () => clock.at };
  const w = World.empty(clock);
  w.publishRelease('k3d-io/k3d', 'v5.8.0', { at: START - 60 * DAY, assets: [{ name: 'k3d-linux-amd64.tar.gz' }] });
  for (const [i, version] of ['5.8.1', '5.8.2', '5.8.3'].entries())
    w.publishTool('k3d-io/k3d', version, { at: START - (40 - i * 10) * DAY });
  w.publishRelease('k3d-io/k3d', 'v5.9.0-rc.1', { at: START - 2 * DAY, prerelease: true });
  w.publishRelease('k3d-io/k3d', 'v5.9.0', { at: START - DAY, draft: true });
  w.publishTool('k3d-io/k3d', '5.8.4', { at: START + DAY });
  w.publishK3s('v1.31.4+k3s1', ['docker.io/rancher/mirrored-pause:3.6'], { at: START - DAY });
  return { w, clock };
}

/** A release, or a list of them, or an asset, as far as the tests read them. */
interface Body {
  id: number;
  name: string;
  tag_name: string;
  assets: { id: number; browser_download_url: string }[];
}
type Answer = Omit<Response, 'json'> & { json(): Promise<Body & Body[]> };

const get = (w: World) => {
  const handler = releasesApi(w);
  return (url: string, init?: RequestInit) => handler(new Request(url, init));
};
const api = (w: World) => (url: string, init?: RequestInit) => get(w)(url, init) as Promise<Answer>;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("GitHub's releases API", () => {
  it('matches the paths the fake GitHub forwards', () => {
    expect(RELEASE_PATH.test('/repos/k3d-io/k3d/releases')).toBe(true);
    expect(RELEASE_PATH.test('/repos/k3d-io/k3d/releases/tags/v5.8.3')).toBe(true);
    expect(RELEASE_PATH.test('/repos/k3d-io/k3d/pulls')).toBe(false);
    expect(RELEASE_PATH.test('/repos/k3d-io/k3d/releasesx')).toBe(false);
  });

  it('lists the releases published by now, newest first, no draft, with the rate limit', async () => {
    const { w } = world();
    const response = await api(w)('https://api.github.com/repos/k3d-io/k3d/releases?per_page=100');
    expect(response.status).toBe(200);
    expect(response.headers.get('link')).toBeNull();
    expect(response.headers.get('x-ratelimit-limit')).toBe('60');
    expect(response.headers.get('x-ratelimit-remaining')).toBe('59');
    expect(Number(response.headers.get('x-ratelimit-reset'))).toBe(Math.floor((START + 3_600_000) / 1000));
    const body = await response.json();
    expect(body.map((release) => release.tag_name)).toEqual(['v5.9.0-rc.1', 'v5.8.3', 'v5.8.2', 'v5.8.1', 'v5.8.0']);
    const second = body[1];
    if (!second) throw new Error('fewer than two releases');
    expect(second).toMatchObject({
      url: `https://api.github.com/repos/k3d-io/k3d/releases/${second.id}`,
      html_url: 'https://github.com/k3d-io/k3d/releases/tag/v5.8.3',
      draft: false,
      prerelease: false,
      published_at: new Date(START - 20 * DAY).toISOString(),
      assets: [
        {
          name: 'k3d-linux-amd64.tar.gz',
          state: 'uploaded',
          browser_download_url: 'https://github.com/k3d-io/k3d/releases/download/v5.8.3/k3d-linux-amd64.tar.gz',
        },
      ],
    });
    expect(releasedAt(second)).toBe(new Date(START - 20 * DAY).toISOString());
    const authorised = await api(w)('https://api.github.com/repos/k3d-io/k3d/releases', {
      headers: { authorization: 'Bearer t' },
    });
    expect(authorised.headers.get('x-ratelimit-limit')).toBe('5000');
  });

  it("pages a list with GitHub's Link header", async () => {
    const { w } = world();
    const first = await api(w)('https://api.github.com/repos/k3d-io/k3d/releases?per_page=2');
    expect((await first.json()).map((release) => release.tag_name)).toEqual(['v5.9.0-rc.1', 'v5.8.3']);
    const base = 'https://api.github.com/repos/k3d-io/k3d/releases?per_page=2';
    expect(first.headers.get('link')).toBe(`<${base}&page=2>; rel="next", <${base}&page=3>; rel="last"`);
    const last = await api(w)(`${base}&page=3`);
    expect((await last.json()).map((release) => release.tag_name)).toEqual(['v5.8.0']);
    expect(last.headers.get('link')).toBe(`<${base}&page=2>; rel="prev", <${base}&page=1>; rel="first"`);
    expect(await (await api(w)(`${base}&page=4`)).json()).toEqual([]);
  });

  it('gives a release by its tag, by its id, and the latest, as of the clock', async () => {
    const { w, clock } = world();
    const byTag = await api(w)('https://api.github.com/repos/k3s-io/k3s/releases/tags/v1.31.4%2Bk3s1');
    expect(byTag.status).toBe(200);
    const release = await byTag.json();
    expect(release.tag_name).toBe('v1.31.4+k3s1');
    expect((await (await api(w)(`https://api.github.com/repos/k3s-io/k3s/releases/${release.id}`)).json()).id).toBe(
      release.id,
    );
    // The latest is no prerelease.
    expect((await (await api(w)('https://api.github.com/repos/k3d-io/k3d/releases/latest')).json()).tag_name).toBe(
      'v5.8.3',
    );
    expect((await api(w)('https://api.github.com/repos/k3d-io/k3d/releases/tags/v5.8.4')).status).toBe(404);
    expect((await api(w)('https://api.github.com/repos/k3d-io/k3d/releases/tags/v5.9.0')).status).toBe(404);
    clock.at = START + DAY;
    expect((await (await api(w)('https://api.github.com/repos/k3d-io/k3d/releases/latest')).json()).tag_name).toBe(
      'v5.8.4',
    );
  });

  it('gives an asset as JSON, or as its bytes', async () => {
    const { w } = world();
    const release = await (await api(w)('https://api.github.com/repos/k3d-io/k3d/releases/tags/v5.8.3')).json();
    const [asset] = release.assets;
    if (!asset) throw new Error('the release has no asset');
    const id = asset.id;
    const url = `https://api.github.com/repos/k3d-io/k3d/releases/assets/${id}`;
    expect((await (await api(w)(url)).json()).name).toBe('k3d-linux-amd64.tar.gz');
    const bytes = await api(w)(url, { headers: { accept: 'application/octet-stream' } });
    expect(bytes.headers.get('content-type')).toBe('application/octet-stream');
    const download = w.data.downloads[asset.browser_download_url] as string;
    expect(Buffer.from(await bytes.arrayBuffer())).toEqual(w.blobs.get(download));
    expect((await api(w)('https://api.github.com/repos/k3d-io/k3d/releases/assets/1')).status).toBe(404);
  });

  it("answers GitHub's own 404 for a repository or release it does not know", async () => {
    const { w } = world();
    for (const url of [
      'https://api.github.com/repos/nobody/nothing/releases',
      'https://api.github.com/repos/k3d-io/k3d/releases/tags/v0.0.1',
      'https://api.github.com/repos/k3d-io/k3d/releases/123',
    ]) {
      const response = await api(w)(url);
      expect(response.status, url).toBe(404);
      expect(await response.json()).toEqual(NOT_FOUND);
      expect(response.headers.get('x-ratelimit-remaining')).not.toBeNull();
    }
    expect((await api(w)('https://api.github.com/repos/K3D-IO/K3D/releases')).status).toBe(200);
  });

  it("is behind the world's faults on api.github.com", async () => {
    const { w } = world();
    w.fault({ ...FAULTS.rateLimited('api.github.com', '/repos/k3d-io/k3d/releases'), times: 1 });
    const limited = await api(w)('https://api.github.com/repos/k3d-io/k3d/releases?per_page=100');
    expect(limited.status).toBe(403);
    expect(limited.headers.get('x-ratelimit-remaining')).toBe('0');
    expect((await api(w)('https://api.github.com/repos/k3d-io/k3d/releases?per_page=100')).status).toBe(200);
  });
});

describe("the pin step's moveTool, against it", () => {
  /** A checkout whose `mise.lock` pins k3d at a version, from its aqua repository, in mise.toml's range. */
  function checkout(version: string) {
    const dir = mkdtempSync(join(tmpdir(), 'sim-tool-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'mise.toml'), '[tools]\nk3d = "5"\n');
    writeFileSync(
      join(dir, 'mise.lock'),
      `[[tools.k3d]]\nversion = "${version}"\nbackend = "aqua:k3d-io/k3d"\n\n[[tools.yq]]\nversion = "4"\n`,
    );
    execFileSync('git', ['init', '-q', dir]);
    return dir;
  }

  it('moves a tool to a release out its days, and has mise lock it', async () => {
    const { w } = world();
    const dir = checkout('5.8.2');
    const calls: string[][] = [];
    await moveTool(
      dir,
      { ecosystem: 'tool', name: 'k3d', from: '5.8.2', to: '5.8.3', days: 7 },
      async (_dir, args) => {
        calls.push(args);
      },
      get(w),
      START,
    );
    expect(calls).toEqual([['lock', 'k3d']]);
    expect(readFileSync(join(dir, 'mise.lock'), 'utf-8')).toContain('version = "5.8.3"');
  });

  it('refuses a release too young, one not published yet, and a draft', async () => {
    const { w } = world();
    const mise = async () => {};
    const move = (to: string, days: number) =>
      moveTool(checkout('5.8.3'), { ecosystem: 'tool', name: 'k3d', from: '5.8.3', to, days }, mise, get(w), START);
    await expect(move('5.8.3', 7)).resolves.toBeUndefined();
    w.publishTool('k3d-io/k3d', '5.8.5', { at: START - 2 * DAY });
    await expect(move('5.8.5', 7)).rejects.toMatchObject({ kind: 'young' });
    await expect(move('5.8.4', 1)).rejects.toThrow(PinsRefused);
    await expect(move('5.8.4', 1)).rejects.toThrow("k3d 5.8.4 is not a published release of k3d-io/k3d's.");
    await expect(move('5.9.0', 1)).rejects.toThrow("k3d 5.9.0 is not a published release of k3d-io/k3d's.");
  });
});
