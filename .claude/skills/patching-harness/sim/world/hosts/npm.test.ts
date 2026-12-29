import { describe, expect, it } from 'vitest';
import { npmUrl, packageVersions } from '../../../../../../apps/factory/src/vulnerabilities/deadlines.ts';
import { FAULTS } from '../faults.ts';
import { NoAnswer, npmTarball, World } from '../world.ts';
import { refuseUnpublished } from './npm.ts';

const DAY = 86_400_000;
const START = Date.parse('2026-12-01T12:00:00Z');

function world() {
  const clock = { at: START, now: () => clock.at };
  const w = World.empty(clock);
  w.publishNpm('left-pad', '1.0.0', { at: START - 30 * DAY, provenance: 'trusted' });
  w.publishNpm('left-pad', '1.1.0', { at: START - 2 * DAY, provenance: 'attested' });
  w.publishNpm('left-pad', '2.1.0-beta.1', { at: START - 3_600_000, provenance: 'none' });
  w.publishNpm('left-pad', '2.0.0', { at: START + DAY, provenance: 'trusted' });
  w.publishNpm('@scope/pkg', '3.0.0', { at: START - 10 * DAY, dependencies: { 'left-pad': '1.1.0' } });
  return { w, clock };
}

/** A version's manifest, and a package's document, as far as the tests read them. */
interface Version {
  name: string;
  version: string;
  dependencies?: Record<string, string>;
  deprecated?: string;
  _npmUser?: { trustedPublisher?: unknown };
  dist?: { tarball?: string; attestations?: { provenance?: { predicateType?: string } } };
}
interface Body extends Version {
  'dist-tags': Record<string, string>;
  versions: Record<string, Version>;
  time: Record<string, string>;
  modified?: string;
}
type Answer = Omit<Response, 'json'> & { json(): Promise<Body> };

/** As a client reaches npm through the gateway: the world's handler for the host, faults and all. */
const route =
  (w: World) =>
  (url: string, init?: RequestInit): Promise<Response> => {
    const handler = w.handlers().get(new URL(url).host);
    if (!handler) throw new Error(`no host for ${url}`);
    return handler(new Request(url, init));
  };
const fetchVia = (w: World) => (url: string, init?: RequestInit) => route(w)(url, init) as Promise<Answer>;

describe("npm's registry", () => {
  it('gives the document as of the clock: versions, times, dist-tags and modified', async () => {
    const { w } = world();
    const response = await fetchVia(w)('https://registry.npmjs.org/left-pad');
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(Object.keys(body.versions).sort()).toEqual(['1.0.0', '1.1.0', '2.1.0-beta.1']);
    expect(body.time['2.0.0']).toBeUndefined();
    expect(body.time.created).toBeDefined();
    // `latest` was 2.0.0, which is not out yet: the newest stable version that is.
    expect(body['dist-tags']).toEqual({ latest: '1.1.0' });
    expect(body.modified).toBe(new Date(START - 3_600_000).toISOString());
    expect(body.time.modified).toBe(body.modified);
    // As the scan reads it.
    expect(packageVersions(body)).toEqual({
      latest: '1.1.0',
      versions: [
        { version: '1.0.0', published: new Date(START - 30 * DAY).toISOString() },
        { version: '1.1.0', published: new Date(START - 2 * DAY).toISOString() },
      ],
    });
  });

  it('shows a version once the clock reaches its time', async () => {
    const { w, clock } = world();
    clock.at = START + DAY;
    const body = await (await fetchVia(w)('https://registry.npmjs.org/left-pad')).json();
    expect(body['dist-tags'].latest).toBe('2.0.0');
    expect(body.versions['2.0.0']).toBeDefined();
  });

  it('keeps what the trust policy reads of each version', async () => {
    const { w } = world();
    const body = await (await fetchVia(w)('https://registry.npmjs.org/left-pad')).json();
    expect(body.versions['1.0.0']?._npmUser?.trustedPublisher).toEqual({ id: 'github' });
    expect(body.versions['1.0.0']?.dist?.attestations?.provenance?.predicateType).toBe(
      'https://slsa.dev/provenance/v1',
    );
    expect(body.versions['1.1.0']?._npmUser?.trustedPublisher).toBeUndefined();
    expect(body.versions['1.1.0']?.dist?.attestations?.provenance).toBeDefined();
    expect(body.versions['2.1.0-beta.1']?.dist?.attestations).toBeUndefined();
  });

  it('answers the whole document, times and all, to a request for the abbreviated one', async () => {
    const { w } = world();
    const response = await fetchVia(w)('https://registry.npmjs.org/left-pad', {
      headers: { accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*' },
    });
    expect((await response.json()).time['1.1.0']).toBeDefined();
  });

  it("names each tarball by the gateway's path form where there is a gateway", async () => {
    const { w } = world();
    w.setGateway({ url: 'http://127.0.0.1:9', token: 't' });
    const body = await (await fetchVia(w)('https://registry.npmjs.org/left-pad')).json();
    expect(body.versions['1.0.0']?.dist?.tarball).toBe(
      'http://127.0.0.1:9/_sim/t/registry.npmjs.org/left-pad/-/left-pad-1.0.0.tgz',
    );
    // What the world keeps is not changed by it.
    expect(w.npmPackage('left-pad')?.versions['1.0.0']?.dist).toMatchObject({
      tarball: 'https://registry.npmjs.org/left-pad/-/left-pad-1.0.0.tgz',
    });
  });

  it('reads a scoped name however its slash is written', async () => {
    const { w } = world();
    for (const path of ['@scope%2fpkg', '@scope%2Fpkg', '@scope/pkg']) {
      const response = await fetchVia(w)(`https://registry.npmjs.org/${path}`);
      expect(response.status, path).toBe(200);
      expect((await response.json()).name).toBe('@scope/pkg');
    }
    expect(npmUrl('@scope/pkg')).toBe('https://registry.npmjs.org/@scope%2Fpkg');
    expect((await fetchVia(w)(npmUrl('@scope/pkg'))).status).toBe(200);
  });

  it("gives a version's manifest by its version or a dist-tag, and none not out yet", async () => {
    const { w } = world();
    const get = fetchVia(w);
    expect((await (await get('https://registry.npmjs.org/left-pad/1.0.0')).json()).version).toBe('1.0.0');
    expect((await (await get('https://registry.npmjs.org/left-pad/latest')).json()).version).toBe('1.1.0');
    expect((await (await get('https://registry.npmjs.org/@scope%2Fpkg/3.0.0')).json()).dependencies).toEqual({
      'left-pad': '1.1.0',
    });
    const hidden = await get('https://registry.npmjs.org/left-pad/2.0.0');
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toBe('version not found: 2.0.0');
  });

  it("serves a version's tarball once it is out", async () => {
    const { w, clock } = world();
    const get = fetchVia(w);
    const tarball = await get('https://registry.npmjs.org/left-pad/-/left-pad-1.0.0.tgz');
    expect(tarball.status).toBe(200);
    expect(Buffer.from(await tarball.arrayBuffer())).toEqual(npmTarball('left-pad', '1.0.0'));
    expect((await get('https://registry.npmjs.org/@scope/pkg/-/pkg-3.0.0.tgz')).status).toBe(200);
    expect((await get('https://registry.npmjs.org/left-pad/-/left-pad-2.0.0.tgz')).status).toBe(404);
    clock.at = START + 2 * DAY;
    expect((await get('https://registry.npmjs.org/left-pad/-/left-pad-2.0.0.tgz')).status).toBe(200);
    expect((await get('https://registry.npmjs.org/left-pad/-/left-pad-9.0.0.tgz')).status).toBe(404);
  });

  it('answers 404 for a package it does not have, or none of whose versions is out', async () => {
    const { w } = world();
    w.publishNpm('later', '1.0.0', { at: START + DAY });
    for (const name of ['no-such-package', 'later']) {
      const response = await fetchVia(w)(`https://registry.npmjs.org/${name}`);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'Not found' });
    }
  });

  it("is behind the world's faults", async () => {
    const { w } = world();
    w.fault(FAULTS.none('registry.npmjs.org'));
    await expect(fetchVia(w)('https://registry.npmjs.org/left-pad')).rejects.toBeInstanceOf(NoAnswer);
    w.clearFaults();
    w.fault({ ...FAULTS.serverError('registry.npmjs.org', '/left-pad'), times: 1 });
    expect((await fetchVia(w)('https://registry.npmjs.org/left-pad')).status).toBe(503);
    expect((await fetchVia(w)('https://registry.npmjs.org/left-pad')).status).toBe(200);
  });
});

describe('the start of a run', () => {
  const lockfile = (...entries: string[]) =>
    `lockfileVersion: '9.0'\n\npackages:\n\n${entries.map((entry) => `  '${entry}':\n    resolution: {integrity: sha512-x}\n`).join('\n')}`;

  it('is refused before an entry of the lockfile was published, naming each', () => {
    const { w, clock } = world();
    const locked = lockfile('left-pad@1.1.0', 'left-pad@2.0.0', '@scope/pkg@3.0.0');
    expect(() => refuseUnpublished(w, locked)).toThrow(
      `the run starts at 2026-12-01T12:00:00.000Z, before these entries of the baseline's lockfile were published: left-pad@2.0.0 (2026-12-02T12:00:00.000Z)`,
    );
    clock.at = START + DAY;
    expect(() => refuseUnpublished(w, locked)).not.toThrow();
  });
});
