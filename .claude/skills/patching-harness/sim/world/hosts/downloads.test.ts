import { describe, expect, it } from 'vitest';
import { FAULTS } from '../faults.ts';
import { toolDownload, World } from '../world.ts';
import { serveDownload } from './downloads.ts';

const DAY = 86_400_000;
const START = Date.parse('2026-12-01T12:00:00Z');
const IMAGES = ['docker.io/rancher/mirrored-pause:3.6', 'docker.io/rancher/klipper-helm:v0.9.4-build20250113'];

function world() {
  const clock = { at: START, now: () => clock.at };
  const w = World.empty(clock);
  w.publishK3s('v1.31.4+k3s1', IMAGES, { at: START - DAY });
  w.publishK3s('v1.31.5+k3s1', IMAGES, { at: START + DAY });
  w.publishRelease('k3d-io/k3d', 'v5.8.3', {
    at: START - 10 * DAY,
    assets: [{ name: 'k3d-linux-amd64.tar.gz' }],
  });
  w.publishRelease('k3d-io/k3d', 'v5.9.0', {
    at: START - DAY,
    draft: true,
    assets: [{ name: 'k3d-linux-amd64.tar.gz' }],
  });
  return { w, clock };
}

const fetchVia = (w: World) => (url: string, init?: RequestInit) => {
  const handler = w.handlers().get(new URL(url).host);
  if (!handler) throw new Error(`no host for ${url}`);
  return handler(new Request(url, init));
};

const k3sList = (tag: string) =>
  `https://github.com/k3s-io/k3s/releases/download/${encodeURIComponent(tag)}/k3s-images.txt`;

describe("GitHub's downloads", () => {
  it("serve a k3s release's list of images, its tag encoded as the scan encodes it", async () => {
    const { w } = world();
    const response = await fetchVia(w)(k3sList('v1.31.4+k3s1'));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await response.text()).toBe(`${IMAGES.join('\n')}\n`);
  });

  it('have no asset of a release not yet published, nor of a draft', async () => {
    const { w, clock } = world();
    expect((await fetchVia(w)(k3sList('v1.31.5+k3s1'))).status).toBe(404);
    expect(
      (await fetchVia(w)('https://github.com/k3d-io/k3d/releases/download/v5.9.0/k3d-linux-amd64.tar.gz')).status,
    ).toBe(404);
    clock.at = START + DAY;
    expect((await fetchVia(w)(k3sList('v1.31.5+k3s1'))).status).toBe(200);
  });

  it("serve a tool's download as bytes, its query let go", async () => {
    const { w } = world();
    const url = 'https://github.com/k3d-io/k3d/releases/download/v5.8.3/k3d-linux-amd64.tar.gz';
    const response = await fetchVia(w)(`${url}?raw=true`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/octet-stream');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(
      toolDownload({ repository: 'k3d-io/k3d', tag: 'v5.8.3', asset: 'k3d-linux-amd64.tar.gz' }),
    );
    const head = await fetchVia(w)(url, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
  });

  it('serve what the world holds on the hosts GitHub sends a download to, and 404 for the rest', async () => {
    const { w } = world();
    const url = 'https://release-assets.githubusercontent.com/github-production-release-asset/1/abc';
    w.data.downloads[url] = w.blobs.put('bytes');
    expect(await (await fetchVia(w)(url)).text()).toBe('bytes');
    expect((await fetchVia(w)('https://objects.githubusercontent.com/nothing')).status).toBe(404);
    expect((await fetchVia(w)('https://github.com/k3d-io/k3d/releases/download/v5.8.3/missing')).status).toBe(404);
    expect(serveDownload(w, new Request('https://example.invalid/nothing'))).toBeUndefined();
  });

  it("are behind the world's faults", async () => {
    const { w } = world();
    w.fault(FAULTS.serverError('github.com', '/k3s-io/k3s/releases/download/', 502));
    expect((await fetchVia(w)(k3sList('v1.31.4+k3s1'))).status).toBe(502);
  });
});
