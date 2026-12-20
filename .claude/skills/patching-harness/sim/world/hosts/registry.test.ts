import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { digestOf, nodeInImage } from '../../../../../../apps/factory/src/vulnerabilities/registry.ts';
import { worldFetch } from '../tools/fetch.ts';
import { World } from '../world.ts';

const clock = { now: () => Date.parse('2026-12-01T12:00:00Z') };
const CONTENTS = { results: [] };

function world() {
  const w = World.empty(clock);
  const node = w.publishImage('node:24.22.3-alpine3.24', { contents: CONTENTS, node: '24.22.3' });
  const distroless = w.publishImage('gcr.io/distroless/nodejs24-debian13:nonroot', {
    contents: CONTENTS,
    node: '24.22.1',
    nodeIn: 'layer',
  });
  const flagd = w.publishImage('ghcr.io/open-feature/flagd:v0.19.0', { contents: CONTENTS });
  for (const tag of ['v0.18.0', 'v0.17.0', 'v0.16.0', 'latest'])
    w.tag(`ghcr.io/open-feature/flagd:${tag}`, flagd.digest);
  const playwright = w.publishImage('mcr.microsoft.com/playwright:v1.65.0-noble', { contents: CONTENTS });
  return { w, node, distroless, flagd, playwright };
}

const call = (w: World, url: string, init?: RequestInit) => {
  const handler = w.handlers().get(new URL(url).host);
  if (!handler) throw new Error(`no handler for ${url}`);
  return handler(new Request(url, init));
};

const token = async (w: World, url: string) =>
  ((await (await call(w, url)).json()) as { token: string; access_token: string; expires_in: number }).token;

describe('the registries', () => {
  it('stands for every registry the scan reads, and Docker Hub by all its names', () => {
    const hosts = World.empty(clock).handlers();
    for (const host of [
      'registry-1.docker.io',
      'docker.io',
      'index.docker.io',
      'auth.docker.io',
      'ghcr.io',
      'quay.io',
      'gcr.io',
      'mcr.microsoft.com',
      'registry.k8s.io',
      'public.ecr.aws',
      'ecr-public.aws.com',
      'reg.kyverno.io',
      'docker.elastic.co',
      'cgr.dev',
    ])
      expect(hosts.has(host), host).toBe(true);
  });

  it.each([
    ['registry-1.docker.io', 'library/node', 'https://auth.docker.io/token', 'registry.docker.io'],
    ['ghcr.io', 'open-feature/flagd', 'https://ghcr.io/token', 'ghcr.io'],
    ['quay.io', 'argoproj/argocd', 'https://quay.io/v2/auth', 'quay.io'],
    ['gcr.io', 'distroless/nodejs24-debian13', 'https://gcr.io/v2/token', 'gcr.io'],
    ['public.ecr.aws', 'docker/library/redis', 'https://public.ecr.aws/token', 'public.ecr.aws'],
  ])('asks for %s’s own token, and takes the one it gave', async (host, repository, realm, service) => {
    const { w } = world();
    const root = await call(w, `https://${host}/v2/`);
    expect(root.status).toBe(401);
    expect(root.headers.get('www-authenticate')).toBe(`Bearer realm="${realm}",service="${service}"`);
    const url = `https://${host}/v2/${repository}/tags/list`;
    const refused = await call(w, url);
    expect(refused.status).toBe(401);
    expect(refused.headers.get('www-authenticate')).toBe(
      `Bearer realm="${realm}",service="${service}",scope="repository:${repository}:pull"`,
    );
    expect(await refused.json()).toMatchObject({ errors: [{ code: 'UNAUTHORIZED' }] });
    const answer = (await (
      await call(w, `${realm}?service=${service}&scope=repository:${repository}:pull`)
    ).json()) as Record<string, unknown>;
    expect(answer).toMatchObject({ expires_in: 300 });
    expect(answer.access_token).toBe(answer.token);
    const authorization = `Bearer ${answer.token}`;
    expect((await call(w, `https://${host}/v2/`, { headers: { authorization } })).status).toBe(200);
    expect((await call(w, url, { headers: { authorization } })).status).not.toBe(401);
    // A token is for the repositories it was asked for, and a token no registry gave is none.
    expect((await call(w, `https://${host}/v2/other/thing/tags/list`, { headers: { authorization } })).status).toBe(
      401,
    );
    expect((await call(w, url, { headers: { authorization: 'Bearer made-up' } })).status).toBe(401);
    expect((await call(w, url, { headers: { authorization: 'Basic dXNlcjpwYXNz' } })).status).not.toBe(401);
  });

  it('gives GHCR’s token without a service, as the review gate asks for it', async () => {
    const { w, flagd } = world();
    const given = await token(w, 'https://ghcr.io/token?scope=repository:open-feature/flagd:pull');
    const answer = await call(w, `https://ghcr.io/v2/open-feature/flagd/manifests/${flagd.digest}`, {
      headers: { authorization: `Bearer ${given}` },
    });
    expect(answer.status).toBe(200);
  });

  it('answers anyone at the registries that ask for no token', async () => {
    const { w, playwright } = world();
    expect((await call(w, 'https://mcr.microsoft.com/v2/')).status).toBe(200);
    const answer = await call(w, 'https://mcr.microsoft.com/v2/playwright/manifests/v1.65.0-noble');
    expect(answer.headers.get('docker-content-digest')).toBe(playwright.digest);
    expect((await call(w, 'https://registry.k8s.io/v2/kube-state-metrics/kube-state-metrics/tags/list')).status).toBe(
      404,
    );
  });

  describe('with a token', () => {
    const read = async (w: World, url: string, init: RequestInit = {}) => {
      const { host, pathname } = new URL(url);
      const repository = /^\/v2\/(.+)\/(manifests|blobs|tags)\//.exec(pathname)?.[1] ?? '';
      const realm =
        host === 'ghcr.io'
          ? 'https://ghcr.io/token'
          : host === 'gcr.io'
            ? 'https://gcr.io/v2/token'
            : 'https://auth.docker.io/token';
      const given = await token(w, `${realm}?scope=repository:${repository}:pull`);
      return call(w, url, { ...init, headers: { ...(init.headers as object), authorization: `Bearer ${given}` } });
    };

    it('serves a manifest by tag and by digest, with the headers a reader trusts, and HEAD without a body', async () => {
      const { w, flagd } = world();
      const byTag = await read(w, 'https://ghcr.io/v2/open-feature/flagd/manifests/v0.19.0', {
        headers: { accept: 'application/vnd.oci.image.index.v1+json' },
      });
      const bytes = Buffer.from(await byTag.arrayBuffer());
      expect(byTag.status).toBe(200);
      expect(byTag.headers.get('content-type')).toBe('application/vnd.oci.image.index.v1+json');
      expect(byTag.headers.get('docker-content-digest')).toBe(flagd.digest);
      expect(byTag.headers.get('content-length')).toBe(String(bytes.length));
      expect(byTag.headers.get('etag')).toBe(`"${flagd.digest}"`);
      expect(`sha256:${createHash('sha256').update(bytes).digest('hex')}`).toBe(flagd.digest);
      const head = await read(w, `https://ghcr.io/v2/open-feature/flagd/manifests/${flagd.digest}`, {
        method: 'HEAD',
      });
      expect(head.status).toBe(200);
      expect(head.headers.get('docker-content-digest')).toBe(flagd.digest);
      expect(head.headers.get('content-length')).toBe(String(bytes.length));
      expect((await head.arrayBuffer()).byteLength).toBe(0);
      const platform = flagd.platforms[0]?.manifest ?? '';
      const single = await read(w, `https://ghcr.io/v2/open-feature/flagd/manifests/${platform}`);
      expect(single.headers.get('content-type')).toBe('application/vnd.oci.image.manifest.v1+json');
    });

    it('answers a reader that accepts no form the manifest is in with no manifest', async () => {
      const { w } = world();
      const answer = await read(w, 'https://ghcr.io/v2/open-feature/flagd/manifests/v0.19.0', {
        headers: { accept: 'application/vnd.docker.distribution.manifest.v2+json' },
      });
      expect(answer.status).toBe(404);
      expect(await answer.json()).toMatchObject({ errors: [{ code: 'MANIFEST_UNKNOWN' }] });
    });

    it('errs as the registries do, in their JSON', async () => {
      const { w, node } = world();
      const tag = await read(w, 'https://ghcr.io/v2/open-feature/flagd/manifests/v9');
      expect(tag.status).toBe(404);
      expect(await tag.json()).toEqual({
        errors: [{ code: 'MANIFEST_UNKNOWN', message: 'manifest unknown', detail: { Tag: 'v9' } }],
      });
      // A digest another repository serves is not this one's.
      const elsewhere = await read(w, `https://ghcr.io/v2/open-feature/flagd/manifests/${node.digest}`);
      expect(elsewhere.status).toBe(404);
      expect(await elsewhere.json()).toMatchObject({ errors: [{ code: 'MANIFEST_UNKNOWN' }] });
      const name = await read(w, 'https://ghcr.io/v2/nobody/nothing/manifests/v1');
      expect(name.status).toBe(404);
      expect(await name.json()).toMatchObject({
        errors: [{ code: 'NAME_UNKNOWN', message: 'repository name not known to registry' }],
      });
      const blob = await read(w, `https://ghcr.io/v2/open-feature/flagd/blobs/sha256:${'0'.repeat(64)}`);
      expect(blob.status).toBe(404);
      expect(await blob.json()).toMatchObject({ errors: [{ code: 'BLOB_UNKNOWN' }] });
      const missing = await read(w, 'https://registry-1.docker.io/v2/library/postgres/manifests/18');
      expect(await missing.json()).toMatchObject({ errors: [{ code: 'NAME_UNKNOWN' }] });
    });

    it('serves a blob as its bytes', async () => {
      const { w, flagd } = world();
      const config = flagd.platforms[0]?.config ?? '';
      const answer = await read(w, `https://ghcr.io/v2/open-feature/flagd/blobs/${config}`);
      expect(answer.headers.get('content-type')).toBe('application/octet-stream');
      expect(answer.headers.get('docker-content-digest')).toBe(config);
      expect(JSON.parse(Buffer.from(await answer.arrayBuffer()).toString())).toMatchObject({ os: 'linux' });
    });

    it('lists tags sorted, a page at a time, with a link to the next', async () => {
      const { w } = world();
      const base = 'https://ghcr.io/v2/open-feature/flagd/tags/list';
      expect(await (await read(w, base)).json()).toEqual({
        name: 'open-feature/flagd',
        tags: ['latest', 'v0.16.0', 'v0.17.0', 'v0.18.0', 'v0.19.0'],
      });
      const first = await read(w, `${base}?n=2`);
      expect(await first.json()).toEqual({ name: 'open-feature/flagd', tags: ['latest', 'v0.16.0'] });
      expect(first.headers.get('link')).toBe('</v2/open-feature/flagd/tags/list?last=v0.16.0&n=2>; rel="next"');
      const last = await read(w, `${base}?n=2&last=v0.17.0`);
      expect(await last.json()).toEqual({ name: 'open-feature/flagd', tags: ['v0.18.0', 'v0.19.0'] });
      expect(last.headers.get('link')).toBeNull();
    });

    it('names a tag at a digest it no longer serves, and fails asked for the digest', async () => {
      const { w, flagd } = world();
      w.unserve(`ghcr.io/open-feature/flagd@${flagd.digest}`);
      const head = await read(w, 'https://ghcr.io/v2/open-feature/flagd/manifests/v0.19.0', { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(head.headers.get('docker-content-digest')).toBe(flagd.digest);
      const byDigest = await read(w, `https://ghcr.io/v2/open-feature/flagd/manifests/${flagd.digest}`);
      expect(byDigest.status).toBe(404);
      expect(await byDigest.json()).toMatchObject({ errors: [{ code: 'MANIFEST_UNKNOWN' }] });
    });
  });

  describe('read by the real readers (registry.ts)', () => {
    it('gives a tag’s digest', async () => {
      const { w, node, flagd, distroless } = world();
      const get = worldFetch(w);
      expect(await digestOf('node', '24.22.3-alpine3.24', get)).toBe(node.digest);
      expect(await digestOf('docker.io/library/node', '24.22.3-alpine3.24', get)).toBe(node.digest);
      expect(await digestOf('ghcr.io/open-feature/flagd', 'v0.19.0', get)).toBe(flagd.digest);
      expect(await digestOf('gcr.io/distroless/nodejs24-debian13', 'nonroot', get)).toBe(distroless.digest);
      await expect(digestOf('ghcr.io/open-feature/flagd', 'v9', get)).rejects.toMatchObject({ kind: 'other' });
    });

    it('reads the Node an image runs, from its configuration or from bin/node', async () => {
      const { w, node, distroless } = world();
      const get = worldFetch(w);
      expect(await nodeInImage('node', node.digest, get)).toBe('24.22.3');
      expect(await nodeInImage('gcr.io/distroless/nodejs24-debian13', distroless.digest, get)).toBe('24.22.1');
    });
  });
});
