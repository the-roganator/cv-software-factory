/**
 * A world: the data (model.ts) and its bytes (blobs.ts), on the simulation's clock, with what reads it (the hosts,
 * which answer HTTP as the real ones do, and the fake tools, which the shims reach through the gateway) and what
 * changes it (a scenario's edits: a release published, an advisory staged, a host that stops answering).
 *
 * A world is loaded from a recording (`World.load`, the folder record.ts writes), or built in code (synthetic.ts), and
 * changed only in memory: a recording is never written by a run. Everything it answers is as of the clock it is given,
 * which it never reads but through `clock.now()`.
 */
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { type HostHandler, NO_ANSWER, type SimClock, type WorldPort } from '../ports.ts';
import type { Advisory, Severity } from './advisories.ts';
import { Blobs } from './blobs.ts';
import { faulted } from './faults.ts';
import { chartHosts } from './hosts/charts.ts';
import { downloadHosts } from './hosts/downloads.ts';
import { internalHost } from './hosts/internal.ts';
import { nodeHosts } from './hosts/node.ts';
import { npmHosts } from './hosts/npm.ts';
import { registryHosts } from './hosts/registry.ts';
import {
  type ChartVersion,
  type Contents,
  emptyData,
  type Fault,
  type NodeRelease,
  type NpmPackage,
  type Release,
  type RepositoryData,
  type Signature,
  type Signed,
  WORLD_VERSION,
  type WorldData,
} from './model.ts';
import { isIndex, type Made, makeImage, nodeLayer, type Platform, parseReference, type Reference, tar } from './oci.ts';
import { makeShimDir, writeGateway } from './tools/shim-dir.ts';
import { compareSemver } from './versions.ts';

/** The host the fake tools reach the world by, through the gateway: no real host is ever named so. */
export const INTERNAL_HOST = 'world.sim.invalid';

/** Where Trivy's advisory databases are pulled from, as scan.ts pulls them. */
export const DATABASES = ['ghcr.io/aquasecurity/trivy-db:2', 'ghcr.io/aquasecurity/trivy-java-db:1'] as const;

/**
 * Thrown by a handler for a host that gives no answer at all: the gateway drops the connection, as a host that does
 * not answer does, and the client sees no response.
 */
export class NoAnswer extends Error {
  constructor(host: string) {
    super(`${host} gives no answer`);
    this.name = NO_ANSWER;
  }
}

/** Where the gateway is, for an answer that names a URL a client without headers follows (npm's tarballs, charts'). */
export interface Gateway {
  url: string;
  token: string;
}

/** A world as a run left it, beside its recording (`World.snapshot`). */
export interface WorldState {
  data: WorldData;
  made: [string, Buffer][];
  ids: number;
  npm: { name: string; revision: number; pkg: NpmPackage | null }[];
}

export class World implements WorldPort {
  readonly clock: SimClock;
  readonly blobs: Blobs;
  readonly data: WorldData;
  /** Each package's document read so far, and those a scenario changed; the rest are in the recording's `npm/`. */
  readonly #npm = new Map<string, NpmPackage | null>();
  /** How often each package's document has been changed here: what a served copy of it is kept by (hosts/npm.ts). */
  readonly #npmRevisions = new Map<string, number>();
  readonly #npmDir: string | undefined;
  #gateway: Gateway | undefined;
  #shims: string | undefined;
  #ids = 1_000_000;

  constructor(data: WorldData, clock: SimClock, options: { blobs?: Blobs; npmDir?: string } = {}) {
    if (data.version !== WORLD_VERSION) throw new Error(`a world of version ${data.version}, not ${WORLD_VERSION}`);
    this.data = data;
    this.clock = clock;
    this.blobs = options.blobs ?? new Blobs();
    this.#npmDir = options.npmDir;
  }

  /** An empty world, as of the clock's now. */
  static empty(clock: SimClock, name = 'empty'): World {
    const world = new World(emptyData(name, clock.now()), clock);
    world.ensureDatabases();
    return world;
  }

  /**
   * When a recorded world was recorded: its data's `recordedAt`, read from the head of `world.json`, where the recording
   * writes it, without reading the rest.
   */
  static recordedAt(dir: string): number {
    const file = join(dir, 'world.json');
    const fd = openSync(file, 'r');
    try {
      const head = Buffer.alloc(4096);
      const read = readSync(fd, head, 0, head.length, 0);
      const found = /"recordedAt":(\d+)[,}]/.exec(head.subarray(0, read).toString('utf-8'));
      if (found) return Number(found[1]);
    } finally {
      closeSync(fd);
    }
    return (JSON.parse(readFileSync(file, 'utf-8')) as WorldData).recordedAt;
  }

  /** A recorded world, from the folder record.ts wrote: read, never written. */
  static load(dir: string, clock: SimClock): World {
    const data = JSON.parse(readFileSync(join(dir, 'world.json'), 'utf-8')) as WorldData;
    const world = new World(data, clock, { blobs: new Blobs(dir), npmDir: join(dir, 'npm') });
    world.ensureDatabases();
    return world;
  }

  /**
   * The world as it stands, for a world of another run to take up (`World.restored`): its data, the bytes made since
   * it was loaded, the packages a scenario changed and its count of ids. What the recording holds on disk is not in it.
   */
  snapshot(): WorldState {
    return {
      data: this.data,
      made: this.blobs.made(),
      ids: this.#ids,
      npm: [...this.#npmRevisions].map(([name, revision]) => ({ name, revision, pkg: this.#npm.get(name) ?? null })),
    };
  }

  /** A recorded world as another run left it (`snapshot`), its recording's files read from `dir` as `load` reads them. */
  static restored(dir: string, state: WorldState, clock: SimClock): World {
    const world = new World(state.data, clock, { blobs: new Blobs(dir), npmDir: join(dir, 'npm') });
    for (const [digest, bytes] of state.made) world.blobs.alias(digest, bytes);
    world.#ids = state.ids;
    for (const { name, revision, pkg } of state.npm) {
      world.#npm.set(name, pkg);
      world.#npmRevisions.set(name, revision);
    }
    return world;
  }

  /** Writes the world to a folder: its data, every package's document and every blob. */
  save(dir: string) {
    mkdirSync(join(dir, 'npm'), { recursive: true });
    writeFileSync(join(dir, 'world.json'), `${JSON.stringify(this.data)}\n`);
    for (const name of this.npmNames()) {
      const pkg = this.npmPackage(name);
      if (pkg) writeFileSync(join(dir, 'npm', npmFile(name)), JSON.stringify(pkg));
    }
    this.blobs.save(dir);
  }

  // The ports.

  handlers(): Map<string, HostHandler> {
    const all = new Map<string, HostHandler>();
    for (const hosts of [registryHosts(this), npmHosts(this), nodeHosts(this), chartHosts(this), downloadHosts(this)])
      for (const [host, handler] of hosts) if (!all.has(host)) all.set(host, faulted(this, host, handler));
    // The fake tools' way in: never faulted, and never a host a real client names.
    all.set(INTERNAL_HOST, internalHost(this));
    return all;
  }

  /**
   * The world's own folder of shims, made once, outside the tracked tree (tools/shim-dir.ts): each runs the tracked
   * `shims/call.ts`, and finds the gateway beside it, where `setGateway` writes it.
   */
  shimDir(): string {
    if (!this.#shims) {
      this.#shims = makeShimDir();
      writeGateway(this.#shims, this.#gateway);
    }
    return this.#shims;
  }

  /**
   * Where the gateway is: the answers that name a URL for pnpm or Helm to follow name it in the gateway's path form, and
   * the shims find it beside them, for a step that runs a tool with an environment of its own.
   */
  setGateway(gateway: Gateway | undefined) {
    this.#gateway = gateway;
    if (this.#shims) writeGateway(this.#shims, gateway);
  }

  get gateway(): Gateway | undefined {
    return this.#gateway;
  }

  /** A URL as a client without headers reaches it: the gateway's path form where there is a gateway, else itself. */
  viaGateway(url: string): string {
    if (!this.#gateway) return url;
    const parsed = new URL(url);
    return `${this.#gateway.url.replace(/\/$/, '')}/_sim/${this.#gateway.token}/${parsed.host}${parsed.pathname}${parsed.search}`;
  }

  /** A time on the clock as ISO 8601. */
  iso(at = this.clock.now()) {
    return new Date(at).toISOString();
  }

  /** A fresh id, for a release or an asset. */
  nextId() {
    return ++this.#ids;
  }

  // Images.

  /** A repository at its registry, made where `create` is given. */
  repository(host: string, name: string, create?: 'create'): RepositoryData | undefined {
    if (create && !this.data.registries[host]) this.data.registries[host] = {};
    const registry = this.data.registries[host];
    if (!registry) return undefined;
    if (create && !registry[name]) registry[name] = { tags: {}, manifests: [] };
    return registry[name];
  }

  /** The digest a reference names: its own, or its tag's in its repository now. */
  digestOf(reference: string | Reference): string | undefined {
    const ref = typeof reference === 'string' ? parseReference(reference) : reference;
    if (ref.digest) return ref.digest;
    return this.repository(ref.host, ref.repository)?.tags[ref.tag ?? 'latest'];
  }

  /** A manifest's JSON and media type, where the world holds its bytes. */
  manifest(digest: string): { mediaType: string; json: Record<string, unknown> } | undefined {
    const json = this.blobs.json<Record<string, unknown>>(digest);
    if (!json) return undefined;
    return { mediaType: typeof json.mediaType === 'string' ? json.mediaType : '', json };
  }

  /**
   * The platform manifest an image's digest stands for on a platform: the digest itself for a single manifest, or the
   * index's entry for the platform (linux/amd64 where none is given).
   */
  platformManifest(digest: string, platform: Platform = { os: 'linux', architecture: 'amd64' }): string | undefined {
    const manifest = this.manifest(digest);
    if (!manifest) return undefined;
    if (!isIndex(manifest.mediaType) && !Array.isArray(manifest.json.manifests)) return digest;
    const entries = (manifest.json.manifests ?? []) as { digest?: string; platform?: Partial<Platform> }[];
    return entries.find(
      (entry) =>
        entry.platform?.os === platform.os &&
        entry.platform.architecture === platform.architecture &&
        (!platform.variant || entry.platform.variant === platform.variant),
    )?.digest;
  }

  /** What an image holds, by a platform manifest's digest, or by the index that lists it. */
  contentsOf(manifest: string, index?: string): Contents | undefined {
    return this.data.contents[manifest] ?? (index ? this.data.contents[index] : undefined);
  }

  /**
   * Publishes an image at a tag, as of the clock: each platform's image made (oci.ts), served by its repository, the
   * tag moved to it, and what each platform holds recorded. With `node`, each platform runs that Node: in its
   * configuration's `NODE_VERSION`, or, for an image whose configuration names none (distroless's), in `bin/node`.
   */
  publishImage(
    reference: string,
    image: {
      platforms?: Platform[];
      contents: Contents;
      node?: string | undefined;
      nodeIn?: 'env' | 'layer' | undefined;
      env?: string[] | undefined;
      labels?: Record<string, string> | undefined;
      created?: string | undefined;
    },
  ): Made {
    const ref = parseReference(reference);
    const platforms = image.platforms ?? [
      { os: 'linux', architecture: 'amd64' },
      { os: 'linux', architecture: 'arm64' },
    ];
    const nodeIn = image.nodeIn ?? 'env';
    const made = makeImage(
      this.blobs,
      platforms.map((platform) => ({
        platform,
        created: image.created ?? this.iso(),
        env: [
          ...(image.env ?? ['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin']),
          ...(image.node && nodeIn === 'env' ? [`NODE_VERSION=${image.node}`] : []),
        ],
        labels: image.labels,
        layers: image.node && nodeIn === 'layer' ? [nodeLayer(image.node)] : undefined,
      })),
    );
    this.serve(ref, made);
    for (const each of made.platforms) this.data.contents[each.manifest] = structuredClone(image.contents);
    if (ref.tag) this.tag(reference, made.digest);
    return made;
  }

  /** Makes a repository serve an image's index and platform manifests. */
  serve(ref: Reference, made: Made) {
    const repository = this.repository(ref.host, ref.repository, 'create') as RepositoryData;
    for (const digest of [made.digest, ...made.platforms.map((each) => each.manifest)])
      if (!repository.manifests.includes(digest)) repository.manifests.push(digest);
  }

  /** Moves a tag to a digest, whether or not its repository serves it (`unserve` takes one away). */
  tag(reference: string, digest: string) {
    const ref = parseReference(reference);
    if (!ref.tag) throw new Error(`${reference} names no tag`);
    (this.repository(ref.host, ref.repository, 'create') as RepositoryData).tags[ref.tag] = digest;
  }

  /** A repository no longer serves a digest: asked for by it, it answers that there is no such manifest. */
  unserve(reference: string) {
    const ref = parseReference(reference);
    const repository = this.repository(ref.host, ref.repository);
    if (repository && ref.digest) repository.manifests = repository.manifests.filter((d) => d !== ref.digest);
  }

  /**
   * An image of ours, as the simulation's build makes one: published at its reference (by tag, or by digest alone where
   * it names none), signed and its SBOMs attested by `signer` where given, as `build.yml` on main signs, or not.
   */
  buildOurs(
    reference: string,
    image: {
      contents: Contents;
      node: string;
      revision: string;
      /** Each platform's SPDX document, as Syft made it; one for every platform where a single one is given. */
      sboms: unknown[];
      signer?: Signature | undefined;
      platforms?: Platform[];
      /**
       * Labels beside the revision, as `build.yml`'s metadata gives each image (its title among them): two images built
       * from one commit are two images, at two digests, as on GHCR.
       */
      labels?: Record<string, string> | undefined;
    },
  ): Made {
    const made = this.publishImage(reference, {
      contents: image.contents,
      node: image.node,
      labels: { ...image.labels, 'org.opencontainers.image.revision': image.revision },
      ...(image.platforms ? { platforms: image.platforms } : {}),
    });
    const ref = parseReference(reference);
    if (!ref.tag) this.serve(ref, made);
    if (image.signer) this.sign(made.digest, image.signer, image.sboms);
    return made;
  }

  /** Signs an image's index, and attests each SBOM given, as `signer`. */
  sign(digest: string, signer: Signature, sboms: unknown[] = []) {
    const signed: Signed = this.data.signed[digest] ?? { signatures: [], attestations: [] };
    signed.signatures.push(signer);
    for (const sbom of sboms)
      signed.attestations.push({
        signer,
        predicateType: 'https://spdx.dev/Document',
        predicate: this.blobs.putJson(sbom),
      });
    this.data.signed[digest] = signed;
  }

  // npm.

  /** A package's document, or undefined where npm has no such package. */
  npmPackage(name: string): NpmPackage | undefined {
    if (!this.#npm.has(name)) {
      const file = this.#npmDir && join(this.#npmDir, npmFile(name));
      this.#npm.set(name, file && existsSync(file) ? (JSON.parse(readFileSync(file, 'utf-8')) as NpmPackage) : null);
    }
    return this.#npm.get(name) ?? undefined;
  }

  /** Every package the world has a document for. */
  npmNames(): string[] {
    const names = new Set<string>();
    if (this.#npmDir && existsSync(this.#npmDir))
      for (const file of readdirSync(this.#npmDir)) if (file.endsWith('.json')) names.add(npmName(file));
    for (const [name, pkg] of this.#npm) if (pkg) names.add(name);
    return [...names].sort();
  }

  /** Puts a package's whole document in place of what the world had. */
  setNpmPackage(pkg: NpmPackage) {
    this.#npm.set(pkg.name, pkg);
    this.#npmChanged(pkg.name);
  }

  /** A package's revision here: none until a scenario changes its document, one more at each change. */
  npmRevision(name: string): number {
    return this.#npmRevisions.get(name) ?? 0;
  }

  #npmChanged(name: string) {
    this.#npmRevisions.set(name, this.npmRevision(name) + 1);
  }

  /**
   * Publishes a version of a package, as of the clock (or `at`): its manifest the newest version's before it with its
   * own name, version and dependencies where given, its provenance as `provenance` says (a trusted publisher's, an
   * attestation alone, or none), and `latest` moved to it where it is the newest stable release.
   */
  publishNpm(
    name: string,
    version: string,
    options: {
      at?: number | undefined;
      dependencies?: Record<string, string> | undefined;
      provenance?: 'trusted' | 'attested' | 'none' | undefined;
      deprecated?: string | undefined;
    } = {},
  ) {
    const pkg: NpmPackage = this.npmPackage(name) ?? {
      name,
      'dist-tags': {},
      versions: {},
      time: { created: this.iso(options.at) },
    };
    const before = Object.keys(pkg.versions).sort(compareSemver).at(-1);
    const base = before ? structuredClone(pkg.versions[before]) : undefined;
    const tarball = `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-${version}.tgz`;
    const bytes = npmTarball(name, version);
    const { _npmUser: _, deprecated: __, ...inherited } = (base ?? {}) as Record<string, unknown>;
    const manifest: NpmPackage['versions'][string] = {
      ...inherited,
      name,
      version,
      ...(options.dependencies ? { dependencies: options.dependencies } : {}),
      ...(options.deprecated ? { deprecated: options.deprecated } : {}),
      dist: {
        tarball,
        integrity: `sha512-${createHashBase64('sha512', bytes)}`,
        shasum: createHashHex('sha1', bytes),
        ...(options.provenance === 'trusted' || options.provenance === 'attested'
          ? {
              attestations: {
                url: `https://registry.npmjs.org/-/npm/v1/attestations/${name}@${version}`,
                provenance: { predicateType: 'https://slsa.dev/provenance/v1' },
              },
            }
          : {}),
      },
      ...(options.provenance === 'trusted'
        ? {
            _npmUser: {
              name: 'GitHub Actions',
              email: 'npm-oidc-no-reply@github.com',
              trustedPublisher: { id: 'github' },
            },
          }
        : { _npmUser: { name: 'simulated', email: 'simulated@example.invalid' } }),
    };
    pkg.versions[version] = manifest;
    const at = this.iso(options.at);
    pkg.time[version] = at;
    pkg.time.modified = at;
    const latest = pkg['dist-tags'].latest;
    if (!/-/.test(version) && (!latest || compareSemver(version, latest) > 0)) pkg['dist-tags'].latest = version;
    this.#npm.set(name, pkg);
    this.#npmChanged(name);
    this.data.downloads[tarball] = this.blobs.put(bytes);
  }

  // Node.

  /** Publishes a release of Node, as of the clock (or `at`), newest first in the index. */
  publishNode(version: string, options: { at?: number | undefined; lts?: string | false; security?: boolean } = {}) {
    const v = version.replace(/^v/, '');
    const release: NodeRelease = {
      version: `v${v}`,
      date: this.iso(options.at).slice(0, 10),
      files: ['linux-arm64', 'linux-x64', 'osx-arm64-tar', 'osx-x64-tar', 'src'],
      lts: options.lts ?? false,
      security: options.security ?? false,
    };
    const releases = this.data.node.releases.filter((each) => each.version !== release.version);
    releases.push(release);
    releases.sort((a, b) => compareSemver(b.version, a.version));
    this.data.node.releases = releases;
  }

  /** Stages an entry of Node's own vulnerability database, as `vuln/core/index.json` gives it. */
  stageNodeAdvisory(
    id: string,
    entry: { cve?: string[]; vulnerable: string; patched?: string; severity: string; overview?: string; ref?: string },
  ) {
    this.data.node.database[id] = { ...entry };
  }

  // Releases on GitHub: tools and k3s.

  /** A repository's releases, newest first. */
  releasesOf(repository: string): Release[] {
    return this.data.releases[repository] ?? [];
  }

  /**
   * Publishes a release on GitHub, as of the clock (or `at`): each asset served at its download URL, its bytes given
   * or made to hold what `contents` says (a tool's download, which Trivy reads unpacked).
   */
  publishRelease(
    repository: string,
    tag: string,
    options: {
      at?: number | undefined;
      assets?: { name: string; bytes?: Buffer | string; contents?: Contents; updatedAt?: number }[];
      prerelease?: boolean;
      draft?: boolean;
    } = {},
  ): Release {
    const at = this.iso(options.at);
    const release: Release = {
      id: this.nextId(),
      tag_name: tag,
      name: tag,
      draft: options.draft ?? false,
      prerelease: options.prerelease ?? false,
      created_at: at,
      published_at: options.draft ? null : at,
      assets: [],
    };
    for (const asset of options.assets ?? []) {
      const url = `https://github.com/${repository}/releases/download/${tag}/${asset.name}`;
      const bytes = asset.bytes ?? toolDownload({ repository, tag, asset: asset.name });
      const digest = this.blobs.put(bytes);
      this.data.downloads[url] = digest;
      if (asset.contents) this.data.tools[url] = structuredClone(asset.contents);
      release.assets.push({
        id: this.nextId(),
        name: asset.name,
        size: Buffer.byteLength(bytes),
        content_type: 'application/octet-stream',
        created_at: at,
        updated_at: asset.updatedAt === undefined ? at : this.iso(asset.updatedAt),
        browser_download_url: url,
        digest,
      });
    }
    const releases = this.releasesOf(repository).filter((each) => each.tag_name !== tag);
    this.data.releases[repository] = [release, ...releases];
    return release;
  }

  /**
   * Publishes a tool's release, as its last release's downloads named again for the new version: each holds what the
   * last one's did, or `contents` where given, for Trivy to read.
   */
  publishTool(
    repository: string,
    version: string,
    options: { at?: number; contents?: Contents; tagPrefix?: string } = {},
  ) {
    const published = this.releasesOf(repository).filter((each) => !each.draft && !each.prerelease);
    // Named as its own major's newest names its downloads, where it has one: an older line's may be newer, and differ.
    const major = (tag: string) => tag.replace(/^v/, '').split('.')[0];
    const last = published.find((each) => major(each.tag_name) === major(version)) ?? published[0];
    const lastVersion = last?.tag_name.replace(/^v/, '');
    const prefix = options.tagPrefix ?? (last?.tag_name.startsWith('v') ? 'v' : '');
    const assets = (last?.assets ?? []).map((asset) => {
      const name = lastVersion ? asset.name.split(lastVersion).join(version) : asset.name;
      const contents = options.contents ?? this.data.tools[asset.browser_download_url];
      return { name, ...(contents ? { contents } : {}) };
    });
    return this.publishRelease(repository, `${prefix}${version}`, {
      ...(options.at === undefined ? {} : { at: options.at }),
      assets,
    });
  }

  /** Publishes a release of k3s, its `k3s-images.txt` listing the images given. */
  publishK3s(tag: string, images: string[], options: { at?: number } = {}) {
    return this.publishRelease('k3s-io/k3s', tag, {
      ...(options.at === undefined ? {} : { at: options.at }),
      assets: [{ name: 'k3s-images.txt', bytes: `${images.join('\n')}\n` }],
    });
  }

  // Charts.

  /** A chart repository's charts, by its URL, with or without a trailing slash. */
  chartRepository(url: string): Record<string, ChartVersion[]> | undefined {
    return this.data.charts[url.replace(/\/$/, '')];
  }

  /**
   * Publishes a chart version, as of the clock (or `at`): its tarball given (a real chart's, from a recording), or made
   * as a chart whose every template runs the images given, whatever the values.
   */
  publishChart(
    repo: string,
    chart: string,
    version: string,
    options: { at?: number; tarball?: Buffer; images?: string[]; appVersion?: string },
  ): ChartVersion {
    const key = repo.replace(/\/$/, '');
    const bytes = options.tarball ?? chartTarball(chart, version, options.images ?? []);
    const url = `${key}/${chart}-${version}.tgz`;
    this.data.downloads[url] = this.blobs.put(bytes);
    const entry: ChartVersion = {
      apiVersion: 'v2',
      name: chart,
      version,
      ...(options.appVersion ? { appVersion: options.appVersion } : {}),
      created: this.iso(options.at),
      digest: createHashHex('sha256', bytes),
      urls: [url],
    };
    if (!this.data.charts[key]) this.data.charts[key] = {};
    const charts = this.data.charts[key];
    const versions = (charts[chart] ?? []).filter((each) => each.version !== version);
    versions.push(entry);
    versions.sort((a, b) => compareSemver(b.version, a.version));
    charts[chart] = versions;
    return entry;
  }

  // Advisories, and Trivy's database.

  /** Stages an advisory, in place of any of the same id. */
  stageAdvisory(advisory: Advisory) {
    this.data.advisories = [...this.data.advisories.filter((each) => each.id !== advisory.id), advisory];
  }

  /**
   * Stages an advisory of an npm package, rated by the publisher (GitHub's advisory database) and by Trivy at
   * `severity`, or each its own: every version below `fixed` (and from `introduced`) has it.
   */
  stageNpmAdvisory(options: {
    id: string;
    package: string;
    fixed?: string[];
    introduced?: string;
    severity: Severity;
    publisher?: Severity;
    title?: string;
  }) {
    const ranges = (options.fixed?.length ? options.fixed : [undefined]).map((fixed) => ({
      ...(options.introduced ? { introduced: options.introduced } : {}),
      ...(fixed ? { fixed } : {}),
    }));
    this.stageAdvisory({
      id: options.id,
      title: options.title ?? `A staged advisory of ${options.package}`,
      url: `https://github.com/advisories/${options.id}`,
      severity: options.severity,
      dataSource: {
        ID: 'ghsa',
        Name: 'GitHub Security Advisory npm',
        URL: 'https://github.com/advisories?query=type%3Areviewed+ecosystem%3Anpm',
      },
      vendorSeverity: { ghsa: severityNumber(options.publisher ?? options.severity) },
      affected: [
        { ecosystem: 'npm', package: options.package, ranges, ...(options.fixed ? { fixed: options.fixed } : {}) },
      ],
    });
  }

  /** Withdraws an advisory. */
  withdrawAdvisory(id: string) {
    this.data.advisories = this.data.advisories.filter((each) => each.id !== id);
  }

  /**
   * Trivy's two advisory databases, at the tags the scan pulls them by, where the world has neither: tiny images, as
   * the fake Trivy only needs their registry to serve them (tools/trivy.ts), so a fault there fails the pull.
   */
  ensureDatabases() {
    for (const reference of DATABASES)
      if (!this.digestOf(reference))
        this.publishImage(reference, {
          platforms: [{ os: 'linux', architecture: 'amd64' }],
          contents: { results: [] },
          created: this.iso(this.data.recordedAt),
        });
  }

  /** When Trivy's advisory database was built: an hour before the clock's now, unless a scenario made it older. */
  databaseBuiltAt(): number {
    return this.data.database.builtAt ?? this.clock.now() - 3_600_000;
  }

  /** Makes Trivy's database as old as a scenario says, built at that time. */
  buildDatabaseAt(at: number | undefined) {
    this.data.database.builtAt = at;
  }

  // Faults.

  /** A host stops answering as it should, until cleared (or for `times` requests). */
  fault(fault: Fault) {
    this.data.faults.push(structuredClone(fault));
  }

  /** Clears a host's faults, or every fault. */
  clearFaults(host?: string) {
    this.data.faults = host ? this.data.faults.filter((each) => each.host !== host) : [];
  }
}

const severityNumber = (severity: Severity) => ({ LOW: 1, MEDIUM: 2, HIGH: 3, CRITICAL: 4, UNKNOWN: 0 })[severity];

const createHashHex = (algorithm: string, bytes: Uint8Array | string) =>
  createHash(algorithm).update(bytes).digest('hex');
const createHashBase64 = (algorithm: string, bytes: Uint8Array | string) =>
  createHash(algorithm).update(bytes).digest('base64');

/** A package's file name in a recording's `npm/`: its name with the scope's slash encoded. */
export const npmFile = (name: string) => `${encodeURIComponent(name)}.json`;
const npmName = (file: string) => decodeURIComponent(file.slice(0, -'.json'.length));

/** A package's tarball as the world makes one: its `package.json` alone. */
export function npmTarball(name: string, version: string): Buffer {
  return gzipSync(tar([{ path: 'package/package.json', bytes: JSON.stringify({ name, version }) }]), { level: 9 });
}

/** The file a tool's download made by the world holds, which the fake Trivy reads to know what it is. */
export const TOOL_MARKER = '.sim-world-download.json';

/** A tool's download as the world makes one: a gzipped tar holding the marker that names it. */
export function toolDownload(about: { repository: string; tag: string; asset: string }): Buffer {
  return gzipSync(tar([{ path: TOOL_MARKER, bytes: JSON.stringify(about) }]), { level: 9 });
}

/** A chart made by the world: one Deployment whose containers run each image given, whatever the values. */
export function chartTarball(chart: string, version: string, images: readonly string[]): Buffer {
  const containers = images
    .map((image, i) => `        - name: c${i}\n          image: ${JSON.stringify(image)}`)
    .join('\n');
  return gzipSync(
    tar([
      { path: `${chart}/Chart.yaml`, bytes: `apiVersion: v2\nname: ${chart}\nversion: ${version}\n` },
      { path: `${chart}/values.yaml`, bytes: '{}\n' },
      {
        path: `${chart}/templates/deployment.yaml`,
        bytes: `apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: {{ .Release.Name }}\nspec:\n  selector:\n    matchLabels:\n      app: {{ .Release.Name }}\n  template:\n    metadata:\n      labels:\n        app: {{ .Release.Name }}\n    spec:\n      containers:\n${containers}\n`,
      },
    ]),
    { level: 9 },
  );
}

/** Makes a folder's parent where it is missing. */
export const ensureParent = (file: string) => mkdirSync(dirname(file), { recursive: true });
