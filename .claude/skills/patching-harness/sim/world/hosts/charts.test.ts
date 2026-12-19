import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { indexVersions } from '../../../../../../apps/factory/src/vulnerabilities/deadlines.ts';
import { FAULTS } from '../faults.ts';
import { chartTarball, NoAnswer, World } from '../world.ts';

const DAY = 86_400_000;
const START = Date.parse('2026-12-01T12:00:00Z');
const ARGO = 'https://argoproj.github.io/argo-helm';
const PROMETHEUS = 'https://prometheus-community.github.io/helm-charts';

function world() {
  const clock = { at: START, now: () => clock.at };
  const w = World.empty(clock);
  w.publishChart(ARGO, 'argo-cd', '9.0.0', { at: START - 10 * DAY, images: ['quay.io/argoproj/argocd:v3.0.0'] });
  w.publishChart(ARGO, 'argo-cd', '9.1.0', { at: START + DAY, images: ['quay.io/argoproj/argocd:v3.1.0'] });
  w.publishChart(ARGO, 'argo-rollouts', '2.0.0', { at: START + DAY, images: [] });
  w.publishChart(PROMETHEUS, 'prometheus', '27.0.0', { at: START - DAY, images: ['quay.io/prometheus/prometheus'] });
  return { w, clock };
}

const fetchVia = (w: World) => (url: string, init?: RequestInit) => {
  const handler = w.handlers().get(new URL(url).host);
  if (!handler) throw new Error(`no host for ${url}`);
  return handler(new Request(url, init));
};

/** yq where it is on the path, as the scan runs it. */
const yq = (() => {
  try {
    execFileSync('yq', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe('chart repositories', () => {
  it('give an index of the versions made by now, each URL by the gateway', async () => {
    const { w } = world();
    w.setGateway({ url: 'http://127.0.0.1:9', token: 't' });
    const response = await fetchVia(w)(`${ARGO}/index.yaml`);
    expect(response.status).toBe(200);
    const index = JSON.parse(await response.text());
    expect(index.apiVersion).toBe('v1');
    expect(index.generated).toBe(new Date(START).toISOString());
    expect(Object.keys(index.entries)).toEqual(['argo-cd']);
    expect(index.entries['argo-cd']).toMatchObject([
      {
        name: 'argo-cd',
        version: '9.0.0',
        created: new Date(START - 10 * DAY).toISOString(),
        urls: ['http://127.0.0.1:9/_sim/t/argoproj.github.io/argo-helm/argo-cd-9.0.0.tgz'],
      },
    ]);
  });

  it('tell apart repositories on one host by their path', async () => {
    const { w } = world();
    const index = JSON.parse(await (await fetchVia(w)(`${PROMETHEUS}/index.yaml`)).text());
    expect(Object.keys(index.entries)).toEqual(['prometheus']);
    expect((await fetchVia(w)('https://argoproj.github.io/other/index.yaml')).status).toBe(404);
  });

  it.skipIf(!yq)("are read by the scan's indexVersions, through yq", async () => {
    const { w } = world();
    const dir = mkdtempSync(join(tmpdir(), 'sim-charts-'));
    try {
      const file = join(dir, 'index.yaml');
      writeFileSync(file, await (await fetchVia(w)(`${ARGO}/index.yaml`)).text());
      expect(await indexVersions(file, 'argo-cd')).toEqual([
        { version: '9.0.0', created: new Date(START - 10 * DAY).toISOString() },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serve a version's tarball once it is made", async () => {
    const { w, clock } = world();
    const tarball = await fetchVia(w)(`${ARGO}/argo-cd-9.0.0.tgz`);
    expect(tarball.status).toBe(200);
    expect(tarball.headers.get('content-type')).toBe('application/octet-stream');
    expect(Buffer.from(await tarball.arrayBuffer())).toEqual(
      chartTarball('argo-cd', '9.0.0', ['quay.io/argoproj/argocd:v3.0.0']),
    );
    expect((await fetchVia(w)(`${ARGO}/argo-cd-9.1.0.tgz`)).status).toBe(404);
    clock.at = START + DAY;
    expect((await fetchVia(w)(`${ARGO}/argo-cd-9.1.0.tgz`)).status).toBe(200);
    const index = JSON.parse(await (await fetchVia(w)(`${ARGO}/index.yaml`)).text());
    expect(index.entries['argo-cd'].map((each: { version: string }) => each.version)).toEqual(['9.1.0', '9.0.0']);
    expect(Object.keys(index.entries)).toEqual(['argo-cd', 'argo-rollouts']);
  });

  it("serve a tarball kept on GitHub's releases by its version's time", async () => {
    const { w } = world();
    const url = 'https://github.com/argoproj/argo-helm/releases/download/argo-cd-9.2.0/argo-cd-9.2.0.tgz';
    w.data.downloads[url] = w.blobs.put('a chart');
    w.data.charts[ARGO]?.['argo-cd']?.unshift({
      name: 'argo-cd',
      version: '9.2.0',
      created: new Date(START + DAY).toISOString(),
      urls: [url],
    });
    expect((await fetchVia(w)(url)).status).toBe(404);
    w.data.charts[ARGO]?.['argo-cd']?.splice(0, 1, {
      name: 'argo-cd',
      version: '9.2.0',
      created: new Date(START - DAY).toISOString(),
      urls: [url],
    });
    expect(await (await fetchVia(w)(url)).text()).toBe('a chart');
  });

  it("are behind the world's faults", async () => {
    const { w } = world();
    w.fault({ ...FAULTS.none('argoproj.github.io'), times: 1 });
    await expect(fetchVia(w)(`${ARGO}/index.yaml`)).rejects.toBeInstanceOf(NoAnswer);
    expect((await fetchVia(w)(`${ARGO}/index.yaml`)).status).toBe(200);
  });
});
