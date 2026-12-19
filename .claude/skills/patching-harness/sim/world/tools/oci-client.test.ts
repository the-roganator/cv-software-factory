import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { isAnswer, isRefusal } from '../../../../../../apps/factory/src/vulnerabilities/scan.ts';
import { REFUSED_STATUS } from '../../ports.ts';
import { FAULTS } from '../faults.ts';
import { World } from '../world.ts';
import { crane } from './crane.ts';
import { worldFetch } from './fetch.ts';
import { goValue, ociClient, RegistryError } from './oci-client.ts';

const clock = { now: () => Date.parse('2026-12-01T12:00:00Z') };

function world() {
  const w = World.empty(clock);
  const flagd = w.publishImage('ghcr.io/open-feature/flagd:v0.19.0', { contents: { results: [] } });
  const postgres = w.publishImage('postgres:18.6-alpine3.24', { contents: { results: [] } });
  for (let i = 0; i < 1500; i += 1) w.tag(`postgres:t${String(i).padStart(4, '0')}`, postgres.digest);
  return { w, flagd, postgres };
}

const hash = (bytes: Buffer) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

/** What a tool's failure looks like to the scan: an error with the tool's stderr, as `execFile` gives it. */
const asRun = (stderr: string) => Object.assign(new Error(`Command failed\n${stderr}`), { stderr });

describe('the world’s fetch', () => {
  it('refuses a host the world does not stand for, as the gateway does', async () => {
    const answer = await worldFetch(World.empty(clock))('https://example.com/');
    expect(answer.status).toBe(REFUSED_STATUS);
    expect(await answer.text()).toContain('example.com');
  });

  it('fails as fetch fails on a host that gives no answer', async () => {
    const w = World.empty(clock);
    w.fault(FAULTS.none('ghcr.io'));
    await expect(worldFetch(w)('https://ghcr.io/v2/')).rejects.toThrow(new TypeError('fetch failed'));
  });

  it('follows a redirect, and carries no credential to another host', async () => {
    const w = World.empty(clock);
    const seen: (string | null)[] = [];
    const handlers = w.handlers();
    handlers.set(
      'a.example',
      async () => new Response(null, { status: 307, headers: { location: 'https://b.example/x' } }),
    );
    handlers.set('b.example', async (request) => {
      seen.push(request.headers.get('authorization'));
      return new Response('there');
    });
    w.handlers = () => handlers;
    const answer = await worldFetch(w)('https://a.example/', { headers: { authorization: 'Bearer secret' } });
    expect(await answer.text()).toBe('there');
    expect(seen).toEqual([null]);
  });
});

describe('the OCI client', () => {
  it('reads a manifest, a blob and every page of tags, with the token dance', async () => {
    const { w, flagd, postgres } = world();
    const client = ociClient(worldFetch(w));
    const index = await client.manifest('ghcr.io/open-feature/flagd:v0.19.0');
    expect(index.digest).toBe(flagd.digest);
    expect(hash(index.bytes)).toBe(flagd.digest);
    expect(index.mediaType).toBe('application/vnd.oci.image.index.v1+json');
    expect((await client.manifest(`ghcr.io/open-feature/flagd@${flagd.digest}`, 'HEAD')).digest).toBe(flagd.digest);
    const config = flagd.platforms[0]?.config ?? '';
    expect(hash(await client.blob('ghcr.io/open-feature/flagd', config))).toBe(config);
    const tags = await client.tags('postgres');
    expect(tags).toHaveLength(1501);
    expect(tags[0]).toBe('18.6-alpine3.24');
    expect((await client.manifest('docker.io/library/postgres:t1499')).digest).toBe(postgres.digest);
  });

  it('prints a detail as Go prints it', () => {
    expect(goValue({ Tag: 'x', A: [1, 'b'] })).toBe('map[A:[1 b] Tag:x]');
    expect(goValue('sha256:abc')).toBe('sha256:abc');
  });

  it('words a registry’s answer as go-containerregistry does, and the scan reads it as an answer', async () => {
    const { w } = world();
    const client = ociClient(worldFetch(w));
    const tag = await client.manifest('ghcr.io/open-feature/flagd:v9').catch((error: unknown) => error);
    expect(tag).toBeInstanceOf(RegistryError);
    expect((tag as RegistryError).message).toBe(
      'GET https://ghcr.io/v2/open-feature/flagd/manifests/v9: MANIFEST_UNKNOWN: manifest unknown; map[Tag:v9]',
    );
    expect(tag).toMatchObject({ status: 404, code: 'MANIFEST_UNKNOWN' });
    const name = await client.manifest('ghcr.io/nobody/nothing:v1').catch((error: unknown) => error);
    expect((name as Error).message).toBe(
      'GET https://ghcr.io/v2/nobody/nothing/manifests/v1: NAME_UNKNOWN: repository name not known to registry; map[name:nobody/nothing]',
    );
    const head = await client.manifest('postgres:19', 'HEAD').catch((error: unknown) => error);
    expect((head as Error).message).toBe(
      'HEAD https://index.docker.io/v2/library/postgres/manifests/19: unexpected status code 404 Not Found (HEAD responses have no body, use GET for details)',
    );
    for (const error of [tag, name, head]) {
      expect(isAnswer(error)).toBe(true);
      expect(isRefusal(error)).toBe(false);
    }
  });

  it.each([
    [
      'a limit on pulls',
      FAULTS.tooMany('ghcr.io'),
      'GET https://ghcr.io/v2/: TOOMANYREQUESTS: You have reached your pull rate limit.',
    ],
    [
      'a failure of the registry’s own',
      FAULTS.serverError('ghcr.io'),
      'GET https://ghcr.io/v2/: unexpected status code 503 Service Unavailable: Service Unavailable',
    ],
    ['no answer', FAULTS.none('ghcr.io'), 'Get "https://ghcr.io/v2/": EOF'],
  ])('words %s as go-containerregistry does, and the scan reads it so', async (_, fault, line) => {
    const { w } = world();
    w.fault(fault);
    const error = await ociClient(worldFetch(w))
      .manifest('ghcr.io/open-feature/flagd:v0.19.0')
      .catch((e: unknown) => e);
    expect((error as Error).message).toBe(line);
    expect(isAnswer(error)).toBe(false);
    // A dropped connection is neither a registry's answer nor its refusal: the scan tries it again, and covers it with
    // no copy.
    expect(isRefusal(error)).toBe(fault.answer !== 'none');
  });

  it('tries again where go-containerregistry does', async () => {
    const { w, flagd } = world();
    w.fault({ ...FAULTS.serverError('ghcr.io', '/v2/open-feature/flagd/manifests'), times: 2 });
    expect((await ociClient(worldFetch(w)).manifest('ghcr.io/open-feature/flagd:v0.19.0')).digest).toBe(flagd.digest);
    w.fault({ ...FAULTS.tooMany('ghcr.io', '/v2/open-feature/flagd/manifests'), times: 1 });
    await expect(ociClient(worldFetch(w)).manifest('ghcr.io/open-feature/flagd:v0.19.0')).rejects.toMatchObject({
      status: 429,
    });
  });

  it('meets Docker Hub’s faults by any of its names', async () => {
    const { w } = world();
    w.fault(FAULTS.tooMany('registry-1.docker.io'));
    const error = await ociClient(worldFetch(w))
      .manifest('postgres:18.6-alpine3.24')
      .catch((e: unknown) => e);
    expect((error as Error).message).toContain('https://index.docker.io/v2/: TOOMANYREQUESTS');
  });
});

describe('crane', () => {
  it('gives a tag’s digest, its repository’s tags and its manifest’s bytes', async () => {
    const { w, flagd } = world();
    const digest = await crane(w, ['digest', 'ghcr.io/open-feature/flagd:v0.19.0']);
    expect(digest).toMatchObject({ code: 0, stderr: '' });
    expect(digest.stdout.toString()).toBe(`${flagd.digest}\n`);
    const ls = await crane(w, ['ls', 'docker.io/library/postgres']);
    expect(ls.stdout.toString().split('\n').filter(Boolean)).toHaveLength(1501);
    const manifest = await crane(w, ['manifest', 'ghcr.io/open-feature/flagd:v0.19.0']);
    expect(hash(manifest.stdout)).toBe(flagd.digest);
  });

  it('falls back on a GET where the HEAD fails, and ends a failure with its error', async () => {
    const { w } = world();
    const digest = await crane(w, ['digest', 'ghcr.io/open-feature/flagd:v9']);
    expect(digest.code).toBe(1);
    expect(digest.stderr).toContain('HEAD request failed, falling back on GET: HEAD https://ghcr.io/');
    expect(digest.stderr.trim().split('\n').at(-1)).toBe(
      'Error: GET https://ghcr.io/v2/open-feature/flagd/manifests/v9: MANIFEST_UNKNOWN: manifest unknown; map[Tag:v9]',
    );
    expect(isAnswer(asRun(digest.stderr))).toBe(true);
    const manifest = await crane(w, ['manifest', 'docker.io/library/nothing:1']);
    expect(manifest.stderr).toBe(
      'Error: fetching manifest docker.io/library/nothing:1: GET https://index.docker.io/v2/library/nothing/manifests/1: NAME_UNKNOWN: repository name not known to registry; map[name:library/nothing]\n',
    );
    expect(isAnswer(asRun(manifest.stderr))).toBe(true);
    w.fault(FAULTS.tooMany('ghcr.io'));
    const ls = await crane(w, ['ls', 'ghcr.io/open-feature/flagd']);
    expect(ls.code).toBe(1);
    expect(isRefusal(asRun(ls.stderr))).toBe(true);
    expect(isAnswer(asRun(ls.stderr))).toBe(false);
  });

  it('names a tag at a digest the registry no longer serves, which fails asked for by the digest', async () => {
    const { w, flagd } = world();
    w.unserve(`ghcr.io/open-feature/flagd@${flagd.digest}`);
    expect((await crane(w, ['digest', 'ghcr.io/open-feature/flagd:v0.19.0'])).stdout.toString()).toBe(
      `${flagd.digest}\n`,
    );
    const byDigest = await crane(w, ['manifest', `ghcr.io/open-feature/flagd@${flagd.digest}`]);
    expect(byDigest.code).toBe(1);
    expect(byDigest.stderr).toContain('MANIFEST_UNKNOWN');
    expect(isAnswer(asRun(byDigest.stderr))).toBe(true);
  });

  it('says what it does not do', async () => {
    const { w } = world();
    expect(await crane(w, ['copy', 'a', 'b'])).toMatchObject({ code: 1 });
    expect((await crane(w, ['copy', 'a'])).stderr).toContain('does not do');
    expect((await crane(w, ['digest', '--platform', 'linux/amd64', 'x'])).stderr).toContain('takes no flags');
  });
});
