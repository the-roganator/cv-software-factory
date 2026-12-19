/**
 * The image registries, answering the OCI distribution API as the real ones do, from the world's repositories
 * (`world.data.registries`) and its bytes (`world.blobs`): the anonymous bearer token each asks for and how it asks,
 * a manifest by tag or by digest with the headers a reader trusts, a blob, and a repository's tags a page at a time.
 * Every registry an image the scan reads may come from has a host here, whether the world holds any of its images or
 * not, so an image the world lacks is answered with the registry's own 404 and never with the gateway's refusal, which
 * no registry gives.
 *
 * Each errs as the registries do, in their JSON (`{"errors":[{"code":…,"message":…,"detail":…}]}`), because the
 * readers read the code: go-containerregistry prints it (`MANIFEST_UNKNOWN: manifest unknown; map[Tag:x]`), and the
 * scan tells an answer from a fault by it (scan.ts's `isAnswer`).
 */
import { createHash } from 'node:crypto';
import type { HostHandler } from '../../ports.ts';
import { faulted } from '../faults.ts';
import { HUB_HOST } from '../oci.ts';
import type { World } from '../world.ts';

/** How a registry asks for a token: Bearer, from a realm, for a service; none for one that answers anyone. */
interface Challenge {
  realm: string;
  service: string;
}

/** A registry the simulation stands for: where its repositories are in the world's data, and how it asks for a token. */
interface Registry {
  /** The host its repositories are kept under in `world.data.registries`. */
  data: string;
  challenge: Challenge | undefined;
}

const DOCKER_HUB: Registry = {
  data: HUB_HOST,
  challenge: { realm: 'https://auth.docker.io/token', service: 'registry.docker.io' },
};

/** A registry whose token is its own host's `/token`, as GHCR's is: every host the world names but those below. */
const own = (host: string): Registry => ({ data: host, challenge: { realm: `https://${host}/token`, service: host } });

/**
 * The registries the scan's images come from, as each asks for a token. Docker Hub is one registry by three names,
 * whose API is at registry-1.docker.io alone; a client that names another is answered the same.
 */
export const REGISTRIES: Readonly<Record<string, Registry>> = {
  'registry-1.docker.io': DOCKER_HUB,
  'docker.io': DOCKER_HUB,
  'index.docker.io': DOCKER_HUB,
  'ghcr.io': own('ghcr.io'),
  'quay.io': { data: 'quay.io', challenge: { realm: 'https://quay.io/v2/auth', service: 'quay.io' } },
  'gcr.io': { data: 'gcr.io', challenge: { realm: 'https://gcr.io/v2/token', service: 'gcr.io' } },
  'public.ecr.aws': own('public.ecr.aws'),
  // ECR Public by the name Argo CD's chart gives its Redis.
  'ecr-public.aws.com': own('ecr-public.aws.com'),
  'mcr.microsoft.com': { data: 'mcr.microsoft.com', challenge: undefined },
  'registry.k8s.io': { data: 'registry.k8s.io', challenge: undefined },
  'reg.kyverno.io': own('reg.kyverno.io'),
  'docker.elastic.co': {
    data: 'docker.elastic.co',
    challenge: { realm: 'https://docker-auth.elastic.co/auth', service: 'token-service' },
  },
  'cgr.dev': own('cgr.dev'),
};

/** The hosts that give tokens for a registry elsewhere, by the path they answer. */
const TOKEN_HOSTS: Readonly<Record<string, { path: string; service: string }>> = {
  'auth.docker.io': { path: '/token', service: 'registry.docker.io' },
  'docker-auth.elastic.co': { path: '/auth', service: 'token-service' },
};

/** A token a world's registries gave: the service it is good for, and the repositories it may pull. */
interface Minted {
  service: string;
  repositories: Set<string>;
}

/** Every token each world's registries gave, kept with the world, so handlers made again still know them. */
const minted = new WeakMap<World, { count: number; tokens: Map<string, Minted> }>();

function tokensOf(world: World) {
  let kept = minted.get(world);
  if (!kept) {
    kept = { count: 0, tokens: new Map() };
    minted.set(world, kept);
  }
  return kept;
}

/** Every registry host and token host, each answering as its registry does. */
export function registryHosts(world: World): Map<string, HostHandler> {
  const hosts = new Map<string, HostHandler>();
  for (const [host, registry] of Object.entries(REGISTRIES)) {
    const handler = registryHandler(world, host, registry);
    // Docker Hub's other names are behind its faults too: a scenario that limits Docker Hub's pulls limits them all.
    hosts.set(host, registry.data === HUB_HOST && host !== HUB_HOST ? faulted(world, HUB_HOST, handler) : handler);
  }
  for (const host of Object.keys(world.data.registries))
    if (!hosts.has(host)) hosts.set(host, registryHandler(world, host, own(host)));
  for (const [host, { path, service }] of Object.entries(TOKEN_HOSTS))
    hosts.set(host, async (request) => {
      const url = new URL(request.url);
      if (url.pathname.replace(/\/$/, '') !== path) return notFound();
      return token(world, request, service);
    });
  return hosts;
}

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' };
const API_VERSION = { 'docker-distribution-api-version': 'registry/2.0' };

/** An error as a registry gives it: its status, and the error in the distribution API's JSON. */
function registryError(status: number, code: string, message: string, detail?: unknown, headers = {}): Response {
  return new Response(
    `${JSON.stringify({ errors: [{ code, message, ...(detail === undefined ? {} : { detail }) }] })}\n`,
    { status, headers: { ...JSON_HEADERS, ...API_VERSION, ...headers } },
  );
}

const notFound = () => new Response('404 page not found\n', { status: 404, headers: { 'content-type': 'text/plain' } });

/**
 * A token, as a registry's token endpoint gives one to anyone for a public repository's pull: for each repository its
 * scopes name (`repository:<name>:pull`), for the service asked for, or the endpoint's own.
 */
function token(world: World, request: Request, service: string): Response {
  if (request.method !== 'GET') return registryError(405, 'UNSUPPORTED', 'The operation is unsupported.');
  const url = new URL(request.url);
  const repositories = new Set<string>();
  for (const scope of url.searchParams.getAll('scope'))
    for (const each of scope.split(' ')) {
      const match = /^repository:(.+):([\w,*]+)$/.exec(each);
      if (match?.[1] && match[2]?.split(',').some((action) => action === 'pull' || action === '*'))
        repositories.add(match[1]);
    }
  const kept = tokensOf(world);
  kept.count += 1;
  const issued = createHash('sha256')
    .update(`${service}\n${[...repositories].join('\n')}\n${kept.count}`)
    .digest('base64url');
  const value = `sim.${issued}`;
  kept.tokens.set(value, { service: url.searchParams.get('service') ?? service, repositories });
  return new Response(JSON.stringify({ token: value, access_token: value, expires_in: 300, issued_at: world.iso() }), {
    status: 200,
    headers: JSON_HEADERS,
  });
}

/**
 * Whether a request may read a repository (or, with none, the API's root): every request at a registry that answers
 * anyone; at one that asks for a token, a Basic login (a client's `docker login`) or a token it gave for the
 * repository.
 */
function allowed(world: World, registry: Registry, request: Request, repository: string | undefined): boolean {
  if (!registry.challenge) return true;
  const authorization = request.headers.get('authorization') ?? '';
  if (/^Basic \S+/i.test(authorization)) return true;
  const bearer = /^Bearer (\S+)$/i.exec(authorization)?.[1];
  const given = bearer ? tokensOf(world).tokens.get(bearer) : undefined;
  if (!given || given.service !== registry.challenge.service) return false;
  return repository === undefined || given.repositories.has(repository);
}

/** The answer to a request without the token it needs: 401, and the challenge that says where to get one. */
function challenged(challenge: Challenge, repository: string | undefined): Response {
  const scope = repository ? `,scope="repository:${repository}:pull"` : '';
  return registryError(
    401,
    'UNAUTHORIZED',
    'authentication required',
    repository ? [{ Type: 'repository', Class: '', Name: repository, Action: 'pull' }] : undefined,
    { 'www-authenticate': `Bearer realm="${challenge.realm}",service="${challenge.service}"${scope}` },
  );
}

const MANIFEST = /^\/v2\/(.+)\/manifests\/([^/]+)$/;
const BLOB = /^\/v2\/(.+)\/blobs\/([^/]+)$/;
const TAGS = /^\/v2\/(.+)\/tags\/list$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

function registryHandler(world: World, host: string, registry: Registry): HostHandler {
  return async (request) => {
    const url = new URL(request.url);
    const path = url.pathname;
    // A registry whose token endpoint is on its own host.
    if (registry.challenge && new URL(registry.challenge.realm).host === host) {
      const realm = new URL(registry.challenge.realm).pathname;
      if (path.replace(/\/$/, '') === realm) return token(world, request, registry.challenge.service);
    }
    if (path === '/v2' || path === '/v2/') {
      if (!allowed(world, registry, request, undefined) && registry.challenge)
        return challenged(registry.challenge, undefined);
      return new Response(request.method === 'HEAD' ? null : '{}', {
        status: 200,
        headers: { ...JSON_HEADERS, ...API_VERSION },
      });
    }
    const manifest = MANIFEST.exec(path);
    const blob = BLOB.exec(path);
    const tags = TAGS.exec(path);
    const name = manifest?.[1] ?? blob?.[1] ?? tags?.[1];
    if (!name) return notFound();
    if (request.method !== 'GET' && request.method !== 'HEAD')
      return registryError(405, 'UNSUPPORTED', 'The operation is unsupported.');
    if (!allowed(world, registry, request, name) && registry.challenge) return challenged(registry.challenge, name);
    const repository = world.repository(registry.data, name);
    if (!repository) return registryError(404, 'NAME_UNKNOWN', 'repository name not known to registry', { name });
    if (manifest?.[2]) return manifestAnswer(world, request, repository, manifest[2]);
    if (blob?.[2]) return blobAnswer(world, request, blob[2]);
    return tagsAnswer(url, name, Object.keys(repository.tags));
  };
}

/**
 * A manifest, by digest only where the repository serves it, and by tag at the tag's digest, whether the repository
 * serves that or not: a tag at a digest the registry no longer serves still names it, and is still read where the
 * bytes are there, while asking by the digest fails.
 */
function manifestAnswer(
  world: World,
  request: Request,
  repository: { tags: Record<string, string>; manifests: string[] },
  reference: string,
): Response {
  const byDigest = reference.includes(':');
  if (byDigest && (!DIGEST.test(reference) || !repository.manifests.includes(reference)))
    return registryError(404, 'MANIFEST_UNKNOWN', 'manifest unknown', { Revision: reference });
  const digest = byDigest ? reference : repository.tags[reference];
  if (!digest) return registryError(404, 'MANIFEST_UNKNOWN', 'manifest unknown', { Tag: reference });
  const bytes = world.blobs.get(digest);
  if (!bytes && request.method === 'GET')
    return registryError(
      404,
      'MANIFEST_UNKNOWN',
      'manifest unknown',
      byDigest ? { Revision: digest } : { Tag: reference },
    );
  const mediaType = bytes ? mediaTypeOf(bytes) : 'application/vnd.oci.image.index.v1+json';
  if (!accepts(request.headers.get('accept'), mediaType))
    return registryError(404, 'MANIFEST_UNKNOWN', 'manifest unknown', {
      reason: `the manifest is ${mediaType}, which the request does not accept`,
    });
  return new Response(request.method === 'HEAD' ? null : new Uint8Array(bytes ?? []), {
    status: 200,
    headers: {
      ...API_VERSION,
      'content-type': mediaType,
      'content-length': String(bytes?.length ?? 0),
      'docker-content-digest': digest,
      etag: `"${digest}"`,
    },
  });
}

/** A manifest's own `mediaType`, or Docker's schema 2 for one that names none, as a registry takes it. */
function mediaTypeOf(bytes: Buffer): string {
  try {
    const json = JSON.parse(bytes.toString('utf-8')) as { mediaType?: unknown; manifests?: unknown };
    if (typeof json.mediaType === 'string') return json.mediaType;
    return Array.isArray(json.manifests)
      ? 'application/vnd.oci.image.index.v1+json'
      : 'application/vnd.oci.image.manifest.v1+json';
  } catch {
    return 'application/octet-stream';
  }
}

/** Whether an `Accept` header takes a media type: any header that names it or a wildcard, and no header at all. */
function accepts(accept: string | null, mediaType: string): boolean {
  if (!accept?.trim()) return true;
  return accept
    .split(',')
    .map((each) => each.split(';')[0]?.trim())
    .some((each) => each === mediaType || each === '*/*' || each === 'application/*');
}

/** A blob, by its digest: the bytes as they are kept, or the registry's 404. */
function blobAnswer(world: World, request: Request, digest: string): Response {
  const bytes = DIGEST.test(digest) ? world.blobs.get(digest) : undefined;
  if (!bytes) return registryError(404, 'BLOB_UNKNOWN', 'blob unknown to registry', digest);
  return new Response(request.method === 'HEAD' ? null : new Uint8Array(bytes), {
    status: 200,
    headers: {
      ...API_VERSION,
      'content-type': 'application/octet-stream',
      'content-length': String(bytes.length),
      'docker-content-digest': digest,
      etag: `"${digest}"`,
    },
  });
}

/**
 * A repository's tags, sorted, a page at a time where `n` is given: those after `last`, and a `Link` to the next page
 * while there are more.
 */
function tagsAnswer(url: URL, name: string, all: string[]): Response {
  const last = url.searchParams.get('last');
  const n = url.searchParams.get('n');
  const after = all.sort().filter((tag) => last === null || tag > last);
  const size = n === null ? after.length : Number.parseInt(n, 10);
  if (!Number.isFinite(size) || size < 0)
    return registryError(400, 'PAGINATION_NUMBER_INVALID', 'invalid number of results requested', { n });
  const page = after.slice(0, size);
  const more = page.length < after.length && page.length > 0;
  const headers: Record<string, string> = { ...JSON_HEADERS, ...API_VERSION };
  if (more)
    headers.link = `</v2/${name}/tags/list?last=${encodeURIComponent(page.at(-1) ?? '')}&n=${size}>; rel="next"`;
  return new Response(JSON.stringify({ name, tags: page }), { status: 200, headers });
}
