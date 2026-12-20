/**
 * An anonymous registry client, as go-containerregistry is one, for the fake tools that read images the way crane,
 * Trivy and cosign do: the registry's root asked first, for its challenge; a token from the realm it names, for the
 * repository's pull; then the manifest, blob or tags, tried again on the failures go-containerregistry tries again.
 *
 * A failure is a `RegistryError` whose message is go-containerregistry's own line, word for word where it matters,
 * because the scan reads the line a tool prints (scan.ts's `isAnswer` and `isRefusal`): `GET <url>: MANIFEST_UNKNOWN:
 * manifest unknown; map[Tag:x]` for the registry's answer, `unexpected status code 503 Service Unavailable: <body>`
 * for a failure with no error of the registry's in it, and `Get "<url>": EOF` for no answer at all.
 */
import { createHash } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import { HUB_HOST, parseReference, type Reference } from '../oci.ts';
import type { Fetch } from './fetch.ts';

/** A registry's failure, as go-containerregistry words it: its status and the registry's error code where it gave them. */
export class RegistryError extends Error {
  override name = 'RegistryError';
  status?: number;
  code?: string;
  constructor(message: string, status?: number, code?: string) {
    super(message);
    if (status !== undefined) this.status = status;
    if (code !== undefined) this.code = code;
  }
}

/** Every form a manifest may take, as the real readers ask for one (registry.ts's `MANIFESTS`). */
export const MANIFESTS = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

export interface Manifest {
  digest: string;
  mediaType: string;
  /** The manifest's bytes as the registry gave them; none for a HEAD. */
  bytes: Buffer;
}

export interface OciClient {
  /** A manifest by tag or digest: its digest, media type and bytes (a HEAD's, none). */
  manifest(reference: string, method?: 'GET' | 'HEAD'): Promise<Manifest>;
  /** A blob of a repository, by digest, held to it. */
  blob(repositoryReference: string, digest: string): Promise<Buffer>;
  /** Every tag of a repository, every page read. */
  tags(repositoryReference: string): Promise<string[]>;
  /** Asks the registry for a token to read the repository, as a client does before reading anything of it. */
  reach(repositoryReference: string): Promise<void>;
}

/** The statuses go-containerregistry tries again, as its transport does. */
const RETRIED = new Set([408, 499, 500, 502, 503, 504, 522]);
const TRIES = 3;

/**
 * The host go-containerregistry asks for an image: Docker Hub's by the name it gives it (`index.docker.io`), which the
 * world answers as registry-1.docker.io, so the lines it prints name it as crane's do.
 */
const apiHost = (ref: Reference) => (ref.host === HUB_HOST ? 'index.docker.io' : ref.host);

/** Go's `%v` of a JSON value, as go-containerregistry prints an error's detail: `map[Tag:x]`, `[a b]`. */
export function goValue(value: unknown): string {
  if (value === null || value === undefined) return '<nil>';
  if (Array.isArray(value)) return `[${value.map(goValue).join(' ')}]`;
  if (typeof value === 'object')
    return `map[${Object.keys(value)
      .sort()
      .map((key) => `${key}:${goValue((value as Record<string, unknown>)[key])}`)
      .join(' ')}]`;
  return String(value);
}

/** Go's name for a request's method in a failed request's error (`url.Error`): `Get`, `Head`. */
const goOp = (method: string) => method.charAt(0) + method.slice(1).toLowerCase();

/** A response that is not what was asked for, as go-containerregistry's `transport.Error` words it. */
async function failure(method: string, url: string, response: Response): Promise<RegistryError> {
  const status = response.status;
  const text = STATUS_CODES[status] ?? '';
  const raw = method === 'HEAD' ? '' : await response.text().catch(() => '');
  let errors: { code?: unknown; message?: unknown; detail?: unknown }[] = [];
  try {
    const parsed = JSON.parse(raw) as { errors?: unknown };
    if (Array.isArray(parsed.errors)) errors = parsed.errors as typeof errors;
  } catch {
    // Not the registry's JSON: the body is printed as it is.
  }
  const line = (each: (typeof errors)[number]) =>
    `${String(each.code ?? '')}: ${String(each.message ?? '')}${
      each.detail === undefined || each.detail === null || (typeof each.detail === 'string' && !each.detail)
        ? ''
        : `; ${goValue(each.detail)}`
    }`;
  let said: string;
  if (errors.length === 1 && errors[0]) said = line(errors[0]);
  else if (errors.length > 1) said = `multiple errors returned: ${errors.map(line).join('; ')}`;
  else if (raw) said = `unexpected status code ${status} ${text}: ${raw}`;
  else if (method === 'HEAD')
    said = `unexpected status code ${status} ${text} (HEAD responses have no body, use GET for details)`;
  else said = `unexpected status code ${status} ${text}`;
  const code = typeof errors[0]?.code === 'string' ? errors[0].code : undefined;
  return new RegistryError(`${method} ${url}: ${said}`, status, code);
}

/** The client, reaching the registries by `fetch`: in the simulation, the world's (`worldFetch`). */
export function ociClient(fetch: Fetch): OciClient {
  /** The authorization each repository is read with, once found: a bearer token, or nothing at a registry that asks none. */
  const auth = new Map<string, Promise<string | undefined>>();

  /** One request, tried again as go-containerregistry tries one: on no answer, and on the statuses it retries. */
  async function send(method: string, url: string, headers: Record<string, string>): Promise<Response> {
    for (let attempt = 1; ; attempt += 1) {
      let response: Response;
      try {
        response = await fetch(url, { method, headers, redirect: 'follow' });
      } catch (error) {
        // Only a request that got no answer is the registry's failure: anything else is the simulation's own.
        if (!(error instanceof TypeError)) throw error;
        if (attempt < TRIES) continue;
        // A dropped connection, as Go prints it.
        throw new RegistryError(`${goOp(method)} "${url}": EOF`);
      }
      if (!RETRIED.has(response.status) || attempt >= TRIES) return response;
      await response.body?.cancel();
    }
  }

  /** The authorization to read a repository with: the registry's root asked for its challenge, then its realm. */
  function authorize(host: string, repository: string): Promise<string | undefined> {
    const key = `${host}/${repository}`;
    let found = auth.get(key);
    if (!found) {
      found = (async () => {
        const root = `https://${host}/v2/`;
        const ping = await send('GET', root, {});
        if (ping.status === 200) {
          await ping.body?.cancel();
          return undefined;
        }
        if (ping.status !== 401) throw await failure('GET', root, ping);
        await ping.body?.cancel();
        const challenge = ping.headers.get('www-authenticate') ?? '';
        const fields = Object.fromEntries([...challenge.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
        if (!/^Bearer /i.test(challenge) || !fields.realm)
          throw new RegistryError(`GET ${root}: unsupported challenge: ${challenge || 'none'}`, 401);
        const query = new URLSearchParams({
          scope: `repository:${repository}:pull`,
          ...(fields.service ? { service: fields.service } : {}),
        });
        const tokenUrl = `${fields.realm}?${query}`;
        const answer = await send('GET', tokenUrl, {});
        if (!answer.ok) throw await failure('GET', tokenUrl, answer);
        const body = (await answer.json().catch(() => ({}))) as { token?: string; access_token?: string };
        const token = body.token ?? body.access_token;
        if (!token) throw new RegistryError(`GET ${tokenUrl}: no token in response`, answer.status);
        return `Bearer ${token}`;
      })();
      auth.set(key, found);
      // A failure is asked again next time, never kept.
      found.catch(() => auth.delete(key));
    }
    return found;
  }

  async function get(ref: Reference, path: string, method: string, accept: string): Promise<Response> {
    const host = apiHost(ref);
    const authorization = await authorize(host, ref.repository);
    const url = `https://${host}/v2/${ref.repository}/${path}`;
    const response = await send(method, url, { accept, ...(authorization ? { authorization } : {}) });
    if (!response.ok) throw await failure(method, url, response);
    return response;
  }

  return {
    async manifest(reference, method = 'GET') {
      const ref = parseReference(reference);
      const wanted = ref.digest ?? ref.tag ?? 'latest';
      const response = await get(ref, `manifests/${wanted}`, method, MANIFESTS);
      const bytes = method === 'HEAD' ? Buffer.alloc(0) : Buffer.from(await response.arrayBuffer());
      const mediaType = response.headers.get('content-type') ?? '';
      if (method === 'HEAD') {
        const digest = response.headers.get('docker-content-digest');
        if (!digest)
          throw new RegistryError(
            `HEAD https://${apiHost(ref)}/v2/${ref.repository}/manifests/${wanted}: response did not include Content-Digest header`,
            response.status,
          );
        return { digest, mediaType, bytes };
      }
      const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
      if (ref.digest && digest !== ref.digest)
        throw new RegistryError(
          `manifest digest: "${digest}" does not match requested digest: "${ref.digest}" for "${reference}"`,
        );
      return { digest, mediaType, bytes };
    },

    async blob(repositoryReference, digest) {
      const ref = parseReference(repositoryReference);
      const response = await get(ref, `blobs/${digest}`, 'GET', '*/*');
      const bytes = Buffer.from(await response.arrayBuffer());
      const got = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
      if (got !== digest)
        throw new RegistryError(`error verifying sha256 checksum after reading ${got}; expected ${digest}`);
      return bytes;
    },

    async tags(repositoryReference) {
      const ref = parseReference(repositoryReference);
      const all: string[] = [];
      let path: string | undefined = 'tags/list?n=1000';
      while (path) {
        const response: Response = await get(ref, path, 'GET', 'application/json');
        const body = (await response.json()) as { tags?: string[] | null };
        all.push(...(body.tags ?? []));
        const next = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get('link') ?? '')?.[1];
        path = next ? next.replace(/^https:\/\/[^/]+/, '').replace(`/v2/${ref.repository}/`, '') : undefined;
      }
      return all;
    },

    async reach(repositoryReference) {
      const ref = parseReference(repositoryReference);
      await authorize(apiHost(ref), ref.repository);
    },
  };
}
