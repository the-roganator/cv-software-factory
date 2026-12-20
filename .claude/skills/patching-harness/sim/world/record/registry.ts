/**
 * An image registry read as an anonymous puller reads it, for the recording: a manifest by tag or digest as its raw
 * bytes, a repository's every tag as `crane ls` pages through them, and a blob by digest, each asked with the token a
 * registry hands anyone who asks (the Bearer dance of the distribution spec), never a login of anyone's. Its answers
 * are held to their digests, as a puller holds them.
 */
import { createHash } from 'node:crypto';
import { HUB_HOST, MEDIA, parseReference, type Reference } from '../oci.ts';
import type { Answer, Http } from './http.ts';

/** Every form of manifest a registry may give, as a puller asks for them. */
export const ACCEPT = [MEDIA.ociIndex, MEDIA.dockerList, MEDIA.ociManifest, MEDIA.dockerManifest].join(', ');

export interface ManifestAnswer {
  digest: string;
  mediaType: string;
  bytes: Buffer;
}

export class RegistryError extends Error {
  readonly status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'RegistryError';
    this.status = status;
  }
}

/** Google's copy of Docker Hub, which serves the same images by the same digests, anonymously and without a limit. */
export const HUB_COPY = 'mirror.gcr.io';

const sha256 = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

export class Registry {
  readonly #http: Http;
  /** Each repository's anonymous token, asked once a run. */
  readonly #tokens = new Map<string, Promise<string | undefined>>();

  constructor(http: Http) {
    this.#http = http;
  }

  /** A path of a repository's API, with its anonymous token where the registry asks for one. */
  async #ask(host: string, repository: string, path: string, method: 'GET' | 'HEAD' = 'GET', accept?: string) {
    const url = `https://${host}/v2/${repository}/${path}`;
    const headers: Record<string, string> = accept ? { accept } : {};
    const token = await this.#tokens.get(`${host}/${repository}`);
    if (token) headers.authorization = `Bearer ${token}`;
    let answer = await this.#http.get(url, { method, headers });
    if (answer.status === 401) {
      const once = this.#token(host, repository, answer);
      this.#tokens.set(`${host}/${repository}`, once);
      const fresh = await once;
      if (fresh)
        answer = await this.#http.get(url, { method, headers: { ...headers, authorization: `Bearer ${fresh}` } });
    }
    return answer;
  }

  async #token(host: string, repository: string, challenged: Answer): Promise<string | undefined> {
    const challenge = challenged.headers['www-authenticate'] ?? '';
    const fields = Object.fromEntries([...challenge.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    if (!/^Bearer /i.test(challenge) || !fields.realm?.startsWith('https://')) return undefined;
    const query = new URLSearchParams({
      ...(fields.service ? { service: fields.service } : {}),
      scope: `repository:${repository}:pull`,
    });
    const answer = await this.#http.get(`${fields.realm}?${query}`, { keep: false });
    if (answer.status !== 200) throw new RegistryError(`${host} gave no anonymous token for ${repository}`, 401);
    const body = JSON.parse(answer.body.toString('utf-8')) as { token?: string; access_token?: string };
    return body.token ?? body.access_token;
  }

  /**
   * A path's answer by digest, from Google's copy of Docker Hub first where the image is Docker Hub's: Docker Hub
   * counts each anonymous GET of a manifest against a limit of a hundred an hour, and the copy's bytes are the same,
   * held to the same digest.
   */
  async #byDigest(ref: Reference, path: string, accept?: string) {
    if (ref.host === HUB_HOST) {
      const copied = await this.#ask(HUB_COPY, ref.repository, path, 'GET', accept);
      if (copied.status === 200) return copied;
    }
    return this.#ask(ref.host, ref.repository, path, 'GET', accept);
  }

  /** A manifest, by a reference's digest or tag (or another given), as the registry's raw bytes. */
  async manifest(reference: string | Reference, by?: string): Promise<ManifestAnswer> {
    const ref = typeof reference === 'string' ? parseReference(reference) : reference;
    let at = by ?? ref.digest ?? ref.tag ?? 'latest';
    // Docker Hub's tag read by a HEAD, which it does not count, and its manifest then by digest.
    if (ref.host === HUB_HOST && !at.startsWith('sha256:')) at = await this.digest(ref, at);
    const answer = at.startsWith('sha256:')
      ? await this.#byDigest(ref, `manifests/${at}`, ACCEPT)
      : await this.#ask(ref.host, ref.repository, `manifests/${at}`, 'GET', ACCEPT);
    if (answer.status !== 200)
      throw new RegistryError(`${ref.host}/${ref.repository}:${at}: manifest ${answer.status}`, answer.status);
    const digest = sha256(answer.body);
    if (at.startsWith('sha256:') && digest !== at)
      throw new RegistryError(`${ref.host}/${ref.repository}@${at} answered with other bytes`);
    const mediaType =
      (JSON.parse(answer.body.toString('utf-8')) as { mediaType?: string }).mediaType ??
      answer.headers['content-type'] ??
      '';
    return { digest, mediaType, bytes: answer.body };
  }

  /** The digest a tag names now, from a HEAD, which no registry counts as a pull; a GET where it gives none. */
  async digest(reference: string | Reference, tag?: string): Promise<string> {
    const ref = typeof reference === 'string' ? parseReference(reference) : reference;
    const at = tag ?? ref.tag ?? 'latest';
    const answer = await this.#ask(ref.host, ref.repository, `manifests/${at}`, 'HEAD', ACCEPT);
    const named = answer.headers['docker-content-digest'];
    if (answer.status === 200 && named?.startsWith('sha256:')) return named;
    if (answer.status !== 200 && answer.status !== 405)
      throw new RegistryError(`${ref.host}/${ref.repository}:${at}: ${answer.status}`, answer.status);
    if (ref.host === HUB_HOST) throw new RegistryError(`${ref.host}/${ref.repository}:${at}: no digest in its answer`);
    return (await this.manifest(ref, at)).digest;
  }

  /** Every tag of a repository, every page of them, as `crane ls` reads them. */
  async tags(reference: string | Reference, most = 20_000): Promise<string[]> {
    const ref = typeof reference === 'string' ? parseReference(reference) : reference;
    const tags: string[] = [];
    let path: string | undefined = 'tags/list?n=1000';
    while (path && tags.length < most) {
      const answer = await this.#ask(ref.host, ref.repository, path);
      if (answer.status !== 200)
        throw new RegistryError(`${ref.host}/${ref.repository}: tags ${answer.status}`, answer.status);
      const body = JSON.parse(answer.body.toString('utf-8')) as { tags?: string[] | null };
      const page = body.tags ?? [];
      tags.push(...page);
      // The next page, from the Link header: `</v2/<name>/tags/list?last=…&n=…>; rel="next"`.
      const link = /<([^>]+)>;\s*rel="next"/.exec(answer.headers.link ?? '')?.[1];
      const next = link ? link.replace(/^https?:\/\/[^/]+/, '').replace(`/v2/${ref.repository}/`, '') : undefined;
      path = next && next !== path && page.length ? next.replace(/^\//, '') : undefined;
    }
    return [...new Set(tags)];
  }

  /** A blob by its digest, held to it. */
  async blob(reference: string | Reference, digest: string): Promise<Buffer> {
    const ref = typeof reference === 'string' ? parseReference(reference) : reference;
    const answer = await this.#byDigest(ref, `blobs/${digest}`);
    if (answer.status !== 200)
      throw new RegistryError(`${ref.host}/${ref.repository}@${digest}: blob ${answer.status}`, answer.status);
    if (sha256(answer.body) !== digest)
      throw new RegistryError(`${ref.host}/${ref.repository}@${digest} answered with other bytes`);
    return answer.body;
  }
}
