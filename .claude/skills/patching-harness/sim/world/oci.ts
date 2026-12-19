/**
 * Images as an OCI registry holds them: a reference read into its registry, repository, tag and digest, and an image
 * made from what it should be (each platform's configuration and layers) into the bytes a registry serves, an index
 * over a manifest per platform, each named by its digest. The world's own images (a scenario's new tag, a synthetic
 * world's every image, the simulation's builds of ours) are made here, so their digests are their bytes' as a real
 * registry's are, and anything that holds an answer to its digest (registry.ts's `byDigest`) believes them.
 */
import { gzipSync } from 'node:zlib';
import { type Blobs, digestOf } from './blobs.ts';

export const MEDIA = {
  ociIndex: 'application/vnd.oci.image.index.v1+json',
  dockerList: 'application/vnd.docker.distribution.manifest.list.v2+json',
  ociManifest: 'application/vnd.oci.image.manifest.v1+json',
  dockerManifest: 'application/vnd.docker.distribution.manifest.v2+json',
  ociConfig: 'application/vnd.oci.image.config.v1+json',
  ociLayer: 'application/vnd.oci.image.layer.v1.tar+gzip',
} as const;

/** Whether a manifest's media type is an index (a list of platforms' manifests). */
export const isIndex = (mediaType: string | undefined) =>
  mediaType === MEDIA.ociIndex || mediaType === MEDIA.dockerList;

/** Docker Hub's names for itself, whose API is at registry-1.docker.io alone. */
const HUB = new Set(['docker.io', 'index.docker.io', 'registry-1.docker.io']);
export const HUB_HOST = 'registry-1.docker.io';

/** An image reference read: its registry's API host, its repository there, and its tag and digest where it names them. */
export interface Reference {
  host: string;
  repository: string;
  tag?: string | undefined;
  digest?: string | undefined;
}

/** Reads a reference (`postgres:18`, `ghcr.io/o/r@sha256:…`, `docker.io/library/x:1@sha256:…`) as a registry reads it. */
export function parseReference(reference: string): Reference {
  const at = reference.indexOf('@');
  const digest = at >= 0 ? reference.slice(at + 1) : undefined;
  const named = at >= 0 ? reference.slice(0, at) : reference;
  const slash = named.lastIndexOf('/');
  const colon = named.lastIndexOf(':');
  const tag = colon > slash ? named.slice(colon + 1) : undefined;
  const path = colon > slash ? named.slice(0, colon) : named;
  const [first = '', ...rest] = path.split('/');
  if (HUB.has(first) && rest.length) {
    const repository = rest.join('/');
    return { host: HUB_HOST, repository: repository.includes('/') ? repository : `library/${repository}`, tag, digest };
  }
  if (rest.length && (first.includes('.') || first.includes(':') || first === 'localhost'))
    return { host: first, repository: rest.join('/'), tag, digest };
  return { host: HUB_HOST, repository: path.includes('/') ? path : `library/${path}`, tag, digest };
}

/** A reference written back, its registry's API host named. */
export const referenceOf = (ref: Reference) =>
  `${ref.host}/${ref.repository}${ref.tag ? `:${ref.tag}` : ''}${ref.digest ? `@${ref.digest}` : ''}`;

/** A platform as an index names it. */
export interface Platform {
  os: string;
  architecture: string;
  variant?: string | undefined;
}

export const platformName = (p: Platform) => `${p.os}/${p.architecture}${p.variant ? `/${p.variant}` : ''}`;

/** One platform's image, as made: its configuration's settings and its layers' bytes. */
export interface PlatformImage {
  platform: Platform;
  /** When the build says it was made, ISO 8601: Trivy's `ImageConfig.created`. */
  created?: string | undefined;
  env?: string[] | undefined;
  labels?: Record<string, string> | undefined;
  /** Each layer's bytes, a gzipped tar. None, and the image has one empty layer. */
  layers?: Buffer[] | undefined;
}

/** What making an image gave: its index's digest, and each platform's manifest and configuration digests. */
export interface Made {
  digest: string;
  platforms: { platform: Platform; manifest: string; config: string }[];
}

/**
 * Makes an image's bytes into the blobs: each platform's configuration, layers and manifest, and the index over them.
 * The same image made twice is the same bytes, so the same digest.
 */
export function makeImage(blobs: Blobs, platforms: readonly PlatformImage[]): Made {
  const made: Made['platforms'] = [];
  for (const each of platforms) {
    const layers = each.layers?.length ? each.layers : [gzipSync(tar([]), { level: 9 })];
    const layerDigests = layers.map((bytes) => ({ digest: blobs.put(bytes), size: bytes.length }));
    const config = {
      architecture: each.platform.architecture,
      os: each.platform.os,
      ...(each.created ? { created: each.created } : {}),
      config: { Env: each.env ?? [], Labels: each.labels ?? {} },
      rootfs: { type: 'layers', diff_ids: layerDigests.map((layer) => layer.digest) },
    };
    const configBytes = JSON.stringify(config);
    const configDigest = blobs.put(configBytes);
    const manifest = {
      schemaVersion: 2,
      mediaType: MEDIA.ociManifest,
      config: { mediaType: MEDIA.ociConfig, digest: configDigest, size: Buffer.byteLength(configBytes) },
      layers: layerDigests.map((layer) => ({ mediaType: MEDIA.ociLayer, ...layer })),
    };
    const manifestBytes = JSON.stringify(manifest);
    made.push({ platform: each.platform, manifest: blobs.put(manifestBytes), config: configDigest });
  }
  const index = {
    schemaVersion: 2,
    mediaType: MEDIA.ociIndex,
    manifests: made.map((each) => ({
      mediaType: MEDIA.ociManifest,
      digest: each.manifest,
      size: blobs.get(each.manifest)?.length ?? 0,
      platform: each.platform,
    })),
  };
  return { digest: blobs.put(JSON.stringify(index)), platforms: made };
}

/** A tar of files, ustar, as a layer holds them. */
export function tar(files: readonly { path: string; bytes: Buffer | string; mode?: number }[]): Buffer {
  const blocks: Buffer[] = [];
  for (const file of files) {
    const bytes = Buffer.isBuffer(file.bytes) ? file.bytes : Buffer.from(file.bytes, 'utf-8');
    const header = Buffer.alloc(512);
    header.write(file.path.slice(0, 100), 0, 'utf-8');
    header.write(`${(file.mode ?? 0o644).toString(8).padStart(7, '0')}\0`, 100, 'ascii');
    header.write('0000000\0', 108, 'ascii');
    header.write('0000000\0', 116, 'ascii');
    header.write(`${bytes.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
    header.write('00000000000\0', 136, 'ascii');
    header.write('        ', 148, 'ascii');
    header.write('0', 156, 'ascii');
    header.write('ustar\0', 257, 'ascii');
    header.write('00', 263, 'ascii');
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
    blocks.push(header, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

/**
 * A layer that holds Node at a release as Node's own builds name it, in `bin/node` (`process.release`'s URL): what the
 * pin step reads from an image whose configuration names no `NODE_VERSION`, as distroless's does not.
 */
export function nodeLayer(version: string, prefix = 'nodejs'): Buffer {
  const binary = `\x7fELF simulated node\0https://nodejs.org/download/release/v${version}/node-v${version}.tar.gz\0`;
  return gzipSync(tar([{ path: `${prefix}/bin/node`, bytes: binary, mode: 0o755 }]), { level: 9 });
}

/** The digest of a JSON document's bytes as written here: what `makeImage` names each. */
export const jsonDigest = (value: unknown) => digestOf(JSON.stringify(value));
