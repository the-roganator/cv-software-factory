/**
 * The fake Trivy: what the pinned Trivy image is run for, answered from the world, in Trivy's own report (JSON,
 * SchemaVersion 2, or CycloneDX) and, on a failure, Trivy's own last line, which the scan reads (scan.ts's `isAnswer`
 * and `isRefusal`). It runs inside the fake `docker run` (docker.ts), and reads and writes the job's files through the
 * container's mounts.
 *
 * - `image --download-db-only` and `--download-java-db-only`: the database's manifest read from its registry, so a
 *   fault there fails the download as it fails Trivy's, and its metadata written to the cache, built when the world
 *   says (`World.databaseBuiltAt`).
 * - Any other read with `--skip-db-update` refuses where the cache holds no database, as Trivy does on a first run.
 * - `image`: the image pulled through the world's registry (tag, index, the platform's manifest, its configuration),
 *   and what the world says it holds (`World.contentsOf`).
 * - `fs`: every `pnpm-lock.yaml` under the path, each package under `packages:` (lockfile.ts).
 * - `sbom`: an SPDX document's packages by their purls, as Syft wrote them (`spdxOf` makes one for the world's builds).
 * - `rootfs`: a tool's download unpacked, known by the marker the world's download holds (world.ts's `TOOL_MARKER`).
 *
 * Every package is matched against the world's advisories (advisories.ts's `findingsFor`) as the scan runs, so an
 * advisory a scenario stages is found in whatever holds the package, and a lockfile the pin step rewrote is judged on
 * what it now holds.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, relative } from 'node:path';
import { ecosystemOf, findingsFor, type TrivyVulnerability } from '../advisories.ts';
import type { ContentPackage, ContentResult, Contents } from '../model.ts';
import { isIndex, type Platform, parseReference, referenceOf } from '../oci.ts';
import { TOOL_MARKER, type World } from '../world.ts';
import type { Container } from './docker.ts';
import { worldFetch } from './fetch.ts';
import { isLinked, lockDocuments, npmPurl, packagesOf, production } from './lockfile.ts';
import { ociClient } from './oci-client.ts';
import { failed, succeeded, type ToolResult } from './protocol.ts';

/** The options Trivy is given a value with, and those it is not. Any other is refused, so a new one is seen. */
const VALUED = new Set([
  'cache-dir',
  'timeout',
  'format',
  'f',
  'output',
  'o',
  'scanners',
  'image-src',
  'platform',
  'db-repository',
  'java-db-repository',
  'severity',
  'pkg-types',
]);
const FLAGS = new Set([
  'skip-db-update',
  'skip-java-db-update',
  'quiet',
  'q',
  'list-all-pkgs',
  'include-dev-deps',
  'download-db-only',
  'download-java-db-only',
  'no-progress',
  'debug',
]);

/** Where Trivy pulls each database from where it is not told: each in turn, until one serves it. */
const DEFAULT_DB = ['mirror.gcr.io/aquasec/trivy-db:2', 'ghcr.io/aquasecurity/trivy-db:2'];
const DEFAULT_JAVA_DB = ['mirror.gcr.io/aquasec/trivy-java-db:1', 'ghcr.io/aquasecurity/trivy-java-db:1'];
const DAY_MS = 24 * 60 * 60 * 1000;

/** Trivy's command line read: its subcommand, its options by name, and its operands. */
interface Command {
  subcommand: string;
  options: Map<string, string>;
  flags: Set<string>;
  operands: string[];
}

function parse(args: readonly string[]): Command | string {
  const [subcommand = '', ...rest] = args;
  const options = new Map<string, string>();
  const flags = new Set<string>();
  const operands: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] ?? '';
    if (arg === '--') {
      operands.push(...rest.slice(i + 1));
      break;
    }
    if (!arg.startsWith('-') || arg === '-') {
      operands.push(arg);
      continue;
    }
    const [name = '', inline] = arg.replace(/^--?/, '').split(/=(.*)/s);
    if (VALUED.has(name)) {
      const value = inline ?? rest[++i];
      if (value === undefined) return `flag needs an argument: ${arg}`;
      options.set(name.length === 1 ? ({ f: 'format', o: 'output' }[name] ?? name) : name, value);
    } else if (FLAGS.has(name)) flags.add(name === 'q' ? 'quiet' : name);
    else return `the simulation's Trivy does not know ${arg}`;
  }
  return { subcommand, options, flags, operands };
}

/** Trivy's fatal line, as its logger writes it, on the simulation's clock. */
const fatal = (world: World, message: string): ToolResult =>
  failed(1, `${world.iso()}\tFATAL\tFatal error\t${message}`);

/** A package as Trivy writes it in a result's `Packages`. */
interface TrivyPackage {
  ID?: string;
  Name: string;
  Identifier: { PURL?: string; UID: string };
  Version: string;
  SrcName?: string;
  SrcVersion?: string;
  Dev?: boolean;
  FilePath?: string;
}

/** One of Trivy's results, before its packages are left out (they are only with `--list-all-pkgs`). */
interface Result {
  Target: string;
  Class: string;
  Type: string;
  Packages: TrivyPackage[];
  Vulnerabilities: TrivyVulnerability[];
}

const uid = (...parts: string[]) => createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 16);

/** A package's purl as Trivy gives it, by the result it is in. */
function purlOf(result: { class: string; type: string }, pkg: ContentPackage, os?: Contents['os']) {
  const version = encodeURIComponent(pkg.version).replace(/%2B/g, '+');
  if (result.class === 'os-pkgs' && os) {
    const type = os.family === 'alpine' ? 'apk' : os.family === 'debian' || os.family === 'ubuntu' ? 'deb' : 'rpm';
    return `pkg:${type}/${os.family}/${pkg.name}@${version}?distro=${os.family}-${os.name}`;
  }
  const kind = PURL_TYPES[result.type];
  if (kind === 'npm') return npmPurl(pkg.name, pkg.version);
  return kind ? `pkg:${kind}/${pkg.name}@${version}` : undefined;
}

/** A language's purl type, by the result types Trivy gives its packages. */
const PURL_TYPES: Record<string, string> = {
  'node-pkg': 'npm',
  pnpm: 'npm',
  npm: 'npm',
  gobinary: 'golang',
  gomod: 'golang',
  jar: 'maven',
  'python-pkg': 'pypi',
  'rust-binary': 'cargo',
  gemspec: 'gem',
};

/** A content's result as Trivy reports it: its packages, and each one's findings. */
function resultOf(world: World, result: ContentResult, os: Contents['os'], target: string): Result {
  const ecosystem = ecosystemOf(result, os);
  const packages: TrivyPackage[] = [];
  const vulnerabilities: TrivyVulnerability[] = [];
  for (const pkg of result.packages) {
    const id = pkg.id ?? `${pkg.name}@${pkg.version}`;
    const purl = purlOf(result, pkg, os);
    const identifier = { ...(purl ? { PURL: purl } : {}), UID: uid(target, id, pkg.path ?? '') };
    packages.push({
      ID: id,
      Name: pkg.name,
      Identifier: identifier,
      Version: pkg.version,
      ...(pkg.srcName ? { SrcName: pkg.srcName } : {}),
      ...(pkg.srcVersion ? { SrcVersion: pkg.srcVersion } : {}),
      ...(pkg.path ? { FilePath: pkg.path } : {}),
    });
    for (const found of findingsFor(world.data.advisories, ecosystem, { ...pkg, id }))
      vulnerabilities.push({ ...found, PkgIdentifier: identifier } as TrivyVulnerability);
  }
  return {
    Target: target,
    Class: result.class,
    Type: result.type,
    Packages: packages,
    Vulnerabilities: vulnerabilities,
  };
}

/** A report's results as written: packages only with `--list-all-pkgs`, no empty list of findings. */
const written = (results: Result[], all: boolean) =>
  results.map(({ Packages, Vulnerabilities, ...rest }) => ({
    ...rest,
    ...(all && Packages.length ? { Packages } : {}),
    ...(Vulnerabilities.length ? { Vulnerabilities } : {}),
  }));

/** The report in CycloneDX, as coverage.ts reads it: each package a component with its purl. */
function cyclonedx(world: World, artifact: string, results: Result[]) {
  const components = results.flatMap((result) =>
    result.Packages.map((pkg) => {
      const scope = /^(@[^/]+)\/(.+)$/.exec(pkg.Name);
      return {
        'bom-ref': pkg.Identifier.PURL ?? pkg.Identifier.UID,
        type: 'library',
        ...(scope ? { group: scope[1], name: scope[2] } : { name: pkg.Name }),
        version: pkg.Version,
        ...(pkg.Identifier.PURL ? { purl: pkg.Identifier.PURL } : {}),
        properties: [
          { name: 'aquasecurity:trivy:PkgID', value: pkg.ID ?? `${pkg.Name}@${pkg.Version}` },
          { name: 'aquasecurity:trivy:PkgType', value: result.Type },
        ],
      };
    }),
  );
  return {
    $schema: 'http://cyclonedx.org/schema/bom-1.6.schema.json',
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    serialNumber: `urn:uuid:${uuidOf(world.iso(), artifact)}`,
    version: 1,
    metadata: {
      timestamp: world.iso().replace(/\.\d{3}Z$/, '+00:00'),
      tools: { components: [{ type: 'application', group: 'aquasecurity', name: 'trivy', version: 'simulated' }] },
      component: { 'bom-ref': uid(artifact), type: 'application', name: artifact },
    },
    components: [
      ...results.map((result) => ({
        'bom-ref': uid(artifact, result.Target),
        type: 'application',
        name: result.Target,
        properties: [{ name: 'aquasecurity:trivy:Type', value: result.Type }],
      })),
      ...components,
    ],
    dependencies: [],
    vulnerabilities: [],
  };
}

const uuidOf = (...parts: string[]) => {
  const hex = createHash('sha256').update(parts.join('\0')).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/** Where a path of the container is on the host, for reading; a throw, in Trivy's words, where nothing holds it. */
function readable(container: Container, path: string): string {
  const mounted = container.host(path);
  if (!mounted || !existsSync(mounted.path)) throw new Error(`stat ${path}: no such file or directory`);
  return mounted.path;
}

/** The report written where `--output` says, through the mounts, or given on stdout. */
function deliver(command: Command, container: Container, report: unknown): ToolResult {
  const text = `${JSON.stringify(report, null, 2)}\n`;
  const output = command.options.get('output');
  if (!output) return succeeded(text);
  const mounted = container.host(container.resolve(output));
  // Written inside the container and gone with it: nothing mounted holds it.
  if (!mounted) return succeeded();
  if (mounted.readOnly) return failed(1, `open ${output}: read-only file system`);
  mkdirSync(dirname(mounted.path), { recursive: true });
  writeFileSync(mounted.path, text);
  return succeeded();
}

/** The cache's folder on the host, where one is mounted. */
const cacheOf = (command: Command, container: Container) => {
  const dir = command.options.get('cache-dir');
  return dir ? container.host(container.resolve(dir)) : undefined;
};

/** Whether the cache holds a database Trivy would read without pulling one: there, and not past its next update. */
function freshDatabase(world: World, cache: string | undefined, dir: string) {
  if (!cache) return false;
  try {
    const meta = JSON.parse(readFileSync(join(cache, dir, 'metadata.json'), 'utf-8')) as { NextUpdate?: string };
    return Date.parse(meta.NextUpdate ?? '') > world.clock.now();
  } catch {
    return false;
  }
}

/**
 * A database pulled from its registry into the cache, as Trivy pulls one: its manifest read, so the registry's faults
 * are the pull's, and its metadata written as Trivy writes it, built when the world says.
 */
async function download(
  world: World,
  container: Container,
  command: Command,
  which: 'db' | 'java-db',
): Promise<ToolResult | undefined> {
  const given = command.options.get(which === 'db' ? 'db-repository' : 'java-db-repository');
  const repositories = given ? given.split(',') : which === 'db' ? DEFAULT_DB : DEFAULT_JAVA_DB;
  let failure: { repository: string; error: unknown } | undefined;
  for (const repository of repositories) {
    try {
      await ociClient(worldFetch(world)).manifest(repository);
      failure = undefined;
      break;
    } catch (error) {
      failure = { repository, error };
    }
  }
  if (failure) {
    const what = which === 'db' ? 'vulnerability DB' : 'Java DB';
    return fatal(
      world,
      `init error: ${which === 'db' ? 'DB' : 'Java DB'} error: failed to download ${what}: OCI artifact error: failed to download ${what}: failed to download artifact from ${failure.repository}: OCI repository error: 1 error occurred:\n\t* ${(failure.error as Error).message}`,
    );
  }
  const cache = cacheOf(command, container);
  if (!cache) return undefined;
  if (cache.readOnly)
    return fatal(world, `init error: DB error: mkdir ${command.options.get('cache-dir')}: read-only file system`);
  const built = world.databaseBuiltAt();
  const dir = join(cache.path, which);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'metadata.json'),
    JSON.stringify({
      Version: which === 'db' ? 2 : 1,
      NextUpdate: new Date(built + DAY_MS).toISOString(),
      UpdatedAt: new Date(built).toISOString(),
      DownloadedAt: world.iso(),
    }),
  );
  writeFileSync(join(dir, which === 'db' ? 'trivy.db' : 'trivy-java.db'), 'the simulation answers from its world\n');
  return undefined;
}

/** The fake Trivy, run in a container (docker.ts): its report, or its failure. */
export async function trivy(world: World, args: readonly string[], container: Container): Promise<ToolResult> {
  const command = parse(args);
  if (typeof command === 'string') return fatal(world, command);
  if (command.flags.has('download-db-only') || command.flags.has('download-java-db-only')) {
    const failure = await download(world, container, command, command.flags.has('download-db-only') ? 'db' : 'java-db');
    return failure ?? succeeded();
  }
  const format = command.options.get('format') ?? 'table';
  if (format !== 'json' && format !== 'cyclonedx')
    return fatal(world, `the simulation's Trivy writes json or cyclonedx, not ${format}`);
  const cache = cacheOf(command, container);
  if (command.flags.has('skip-db-update')) {
    if (!cache || !existsSync(join(cache.path, 'db', 'metadata.json')))
      return fatal(world, 'init error: DB error: --skip-db-update cannot be specified on the first run');
  } else if (!freshDatabase(world, cache?.path, 'db')) {
    const failure = await download(world, container, command, 'db');
    if (failure) return failure;
  }

  const target = command.operands.at(-1);
  if (!target) return fatal(world, `"trivy ${command.subcommand}" requires exactly 1 argument`);
  let artifact: { name: string; type: string; metadata?: Record<string, unknown>; results: Result[] };
  try {
    switch (command.subcommand) {
      case 'image':
        artifact = await image(world, command, target);
        break;
      case 'fs':
        artifact = {
          name: target,
          type: 'filesystem',
          results: lockfiles(world, readable(container, container.resolve(target)), command),
        };
        break;
      case 'sbom':
        artifact = {
          name: target,
          type: 'spdx',
          ...sbom(world, readable(container, container.resolve(target)), target),
        };
        break;
      case 'rootfs':
        artifact = {
          name: target,
          type: 'filesystem',
          results: rootfs(world, readable(container, container.resolve(target))),
        };
        break;
      default:
        return fatal(world, `the simulation's Trivy does not run "${command.subcommand}"`);
    }
  } catch (error) {
    return fatal(world, (error as Error).message);
  }
  const report =
    format === 'cyclonedx'
      ? cyclonedx(world, artifact.name, artifact.results)
      : {
          SchemaVersion: 2,
          CreatedAt: world.iso(),
          ArtifactName: artifact.name,
          ArtifactType: artifact.type,
          ...(artifact.metadata ? { Metadata: artifact.metadata } : {}),
          Results: written(artifact.results, command.flags.has('list-all-pkgs')),
        };
  return deliver(command, container, report);
}

/** A reference with its tag and digest taken off, as Trivy names the image's repository in `RepoDigests`. */
function repositoryName(reference: string) {
  const named = reference.split('@')[0] ?? reference;
  const slash = named.lastIndexOf('/');
  const colon = named.lastIndexOf(':');
  return colon > slash ? named.slice(0, colon) : named;
}

/** An image pulled through the world's registry, and what it holds, as Trivy reports it. */
async function image(world: World, command: Command, target: string) {
  const fail = (why: string) =>
    new Error(
      `run error: image scan error: scan error: unable to initialize a scan service: unable to initialize an image scan service: unable to find the specified image "${target}" in ["remote"]: 1 error occurred:\n\t* remote error: ${why}`,
    );
  const client = ociClient(worldFetch(world));
  const ref = parseReference(target);
  const repository = referenceOf({ host: ref.host, repository: ref.repository });
  const [os = 'linux', architecture = 'amd64', variant] = (command.options.get('platform') ?? 'linux/amd64').split('/');
  const platform: Platform = { os, architecture, variant };
  let top: Awaited<ReturnType<typeof client.manifest>>;
  let manifest: { digest: string; json: { config?: { digest?: string }; mediaType?: string } };
  let config: Record<string, unknown> & { rootfs?: { diff_ids?: string[] } };
  try {
    top = await client.manifest(target);
    const json = JSON.parse(top.bytes.toString('utf-8')) as {
      mediaType?: string;
      manifests?: { digest?: string; platform?: Partial<Platform> }[];
    };
    if (isIndex(top.mediaType) || isIndex(json.mediaType) || Array.isArray(json.manifests)) {
      const entry = (json.manifests ?? []).find(
        (each) =>
          each.platform?.os === platform.os &&
          each.platform.architecture === platform.architecture &&
          (!platform.variant || each.platform.variant === platform.variant),
      );
      if (!entry?.digest)
        throw new Error(
          `no child with platform ${command.options.get('platform') ?? 'linux/amd64'} in index ${target}`,
        );
      const child = await client.manifest(`${repository}@${entry.digest}`);
      manifest = { digest: child.digest, json: JSON.parse(child.bytes.toString('utf-8')) };
    } else manifest = { digest: top.digest, json };
    const configDigest = manifest.json.config?.digest;
    if (!configDigest) throw new Error(`the manifest ${manifest.digest} names no configuration`);
    config = JSON.parse((await client.blob(repository, configDigest)).toString('utf-8'));
  } catch (error) {
    throw fail((error as Error).message);
  }
  const contents = world.contentsOf(manifest.digest, top.digest);
  if (!contents)
    throw fail(
      `the simulated world holds no contents for ${target} (${manifest.digest}): a scenario must say what it holds`,
    );
  const name = repositoryName(target);
  const results = contents.results.map((result) =>
    resultOf(
      world,
      result,
      contents.os,
      result.class === 'os-pkgs' && contents.os
        ? `${target} (${contents.os.family} ${contents.os.name})`
        : result.target,
    ),
  );
  return {
    name: target,
    type: 'container_image',
    metadata: {
      ...(contents.os ? { OS: { Family: contents.os.family, Name: contents.os.name } } : {}),
      ImageID: manifest.json.config?.digest,
      DiffIDs: config.rootfs?.diff_ids ?? [],
      ...(ref.tag ? { RepoTags: [`${name}:${ref.tag}`] } : {}),
      RepoDigests: [`${name}@${top.digest}`],
      ImageConfig: config,
    },
    results,
  };
}

/** Every `pnpm-lock.yaml` under a folder, as Trivy's pnpm analyser finds them. */
function findLockfiles(dir: string): string[] {
  if (statSync(dir).isFile()) return [dir];
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== 'node_modules' && entry.name !== '.git')
      found.push(...findLockfiles(path));
    else if (entry.isFile() && entry.name === 'pnpm-lock.yaml') found.push(path);
  }
  return found.sort();
}

/**
 * Each lockfile under a folder, a result of its packages: every one under `packages:` in any of its documents, each a
 * development dependency's where no importer's production dependencies reach it, those left out but with
 * `--include-dev-deps`. Every document is read: coverage hands Trivy a whole lockfile, and its proof holds Trivy to
 * every package `pnpm list` names, which pnpm reads from the project's document, after the env lockfile's.
 */
function lockfiles(world: World, dir: string, command: Command): Result[] {
  const root = statSync(dir).isFile() ? dirname(dir) : dir;
  return findLockfiles(dir).map((file) => {
    const docs = lockDocuments(readFileSync(file, 'utf-8'));
    const reached = production(docs);
    const target = relative(root, file);
    const seen = new Set<string>();
    const result: ContentResult = { target, class: 'lang-pkgs', type: 'pnpm', packages: [] };
    const dev = new Set<string>();
    for (const pkg of docs.flatMap(packagesOf)) {
      const id = `${pkg.name}@${pkg.version}`;
      if (seen.has(id) || isLinked(pkg.version)) continue;
      seen.add(id);
      if (!reached.has(id)) {
        if (!command.flags.has('include-dev-deps')) continue;
        dev.add(id);
      }
      result.packages.push({ name: pkg.name, version: pkg.version, id });
    }
    const read = resultOf(world, result, undefined, target);
    for (const pkg of read.Packages) pkg.Dev = dev.has(pkg.ID ?? '');
    return read;
  });
}

/** An SPDX package, as far as Trivy reads one. */
interface SpdxPackage {
  name?: string;
  versionInfo?: string;
  sourceInfo?: string;
  primaryPackagePurpose?: string;
  externalRefs?: { referenceCategory?: string; referenceType?: string; referenceLocator?: string }[];
}

/** A language's result, by a purl's type: the result type Trivy gives it, and the target it names. */
const SBOM_LANGUAGES: Record<string, { type: string; target: string }> = {
  npm: { type: 'node-pkg', target: 'Node.js' },
  golang: { type: 'gobinary', target: 'Go' },
  pypi: { type: 'python-pkg', target: 'Python' },
  maven: { type: 'jar', target: 'Java' },
  cargo: { type: 'rust-binary', target: 'Rust' },
  gem: { type: 'gemspec', target: 'Ruby' },
};

/**
 * An SPDX SBOM's packages, as Trivy reads one: each by its purl, each language's a result of its own. An operating
 * system's packages are read only where the document names the operating system, as a package whose purpose is
 * `OPERATING-SYSTEM`: Syft writes none, and the real Trivy then gives the OS as `none` and reads no Debian or Alpine
 * package from the SBOM at all, whatever their purls' `distro` says (seen with the pinned 0.77.0 on our console's
 * SBOM). So an image of ours read from its SBOM has its language's findings alone. `pkg:generic/node` is no package
 * Trivy reports: the scan reads Node from the SBOM itself (node.ts's `nodeInSbom`).
 */
function sbom(world: World, file: string, name: string) {
  const document = JSON.parse(readFileSync(file, 'utf-8')) as { packages?: SpdxPackage[] };
  const named = (document.packages ?? []).find((pkg) => pkg.primaryPackagePurpose === 'OPERATING-SYSTEM');
  const os: Contents['os'] = named?.name ? { family: named.name, name: named.versionInfo ?? '' } : undefined;
  const groups = new Map<string, ContentResult>();
  for (const pkg of document.packages ?? []) {
    const purl = pkg.externalRefs?.find((ref) => ref.referenceType === 'purl')?.referenceLocator;
    const parsed = purl ? /^pkg:([^/]+)\/(.+)@([^@?#]+)(?:\?([^#]*))?/.exec(purl) : null;
    if (!parsed?.[1] || !parsed[2] || !parsed[3]) continue;
    const [, kind, path, rawVersion] = parsed;
    const version = decodeURIComponent(rawVersion);
    if (kind === 'deb' || kind === 'apk' || kind === 'rpm') {
      if (!os) continue;
      const key = `os ${os.family}`;
      const group = groups.get(key) ?? { target: '', class: 'os-pkgs', type: os.family, packages: [] };
      group.packages.push({ name: path.split('/').slice(1).join('/'), version });
      groups.set(key, group);
      continue;
    }
    const language = SBOM_LANGUAGES[kind];
    if (!language) continue;
    const group = groups.get(kind) ?? {
      target: language.target,
      class: 'lang-pkgs',
      type: language.type,
      packages: [],
    };
    group.packages.push({ name: decodeURIComponent(path), version });
    groups.set(kind, group);
  }
  const results = [...groups.values()].map((group) =>
    resultOf(world, group, os, group.class === 'os-pkgs' && os ? `${name} (${os.family} ${os.name})` : group.target),
  );
  return { results, metadata: { OS: os ? { Family: os.family, Name: os.name } : { Family: 'none', Name: '' } } };
}

/** A tool's download unpacked: what the world says it holds, by the marker that names the download. */
function rootfs(world: World, dir: string): Result[] {
  const marker = join(dir, TOOL_MARKER);
  if (!existsSync(marker)) return [];
  const about = JSON.parse(readFileSync(marker, 'utf-8')) as { repository?: string; tag?: string; asset?: string };
  const contents =
    world.data.tools[`https://github.com/${about.repository}/releases/download/${about.tag}/${about.asset}`];
  return (contents?.results ?? []).map((result) => resultOf(world, result, contents?.os, result.target));
}

/**
 * An SPDX 2.3 document of what an image holds, as Syft makes one and `build.yml` attests it: each package with its
 * purl, and where it was found (`sourceInfo`, which scan.ts's `sbomPaths` reads), and Node as `pkg:generic/node`.
 */
export function spdxOf(contents: Contents, node: string, name: string, created = '2026-01-01T00:00:00Z'): unknown {
  const packages: Record<string, unknown>[] = [];
  const os = contents.os;
  let n = 0;
  const spdxId = (kind: string) => `SPDXRef-Package-${kind}-${++n}`;
  for (const result of contents.results)
    for (const pkg of result.packages) {
      const purl = purlOf(result, pkg, os);
      if (!purl) continue;
      const kind = purl.slice(4, purl.indexOf('/'));
      packages.push({
        name: pkg.name,
        SPDXID: spdxId(kind),
        versionInfo: pkg.version,
        supplier: 'NOASSERTION',
        downloadLocation: 'NOASSERTION',
        filesAnalyzed: false,
        sourceInfo:
          result.class === 'os-pkgs'
            ? os?.family === 'alpine'
              ? 'acquired package info from APK DB: /lib/apk/db/installed'
              : `acquired package info from DPKG DB: /var/lib/dpkg/status, /usr/share/doc/${pkg.name}/copyright`
            : pkg.path
              ? `acquired package info from installed node module manifest file: ${posix.join('/', pkg.path)}`
              : `acquired package info from ${result.target}`,
        licenseConcluded: 'NOASSERTION',
        licenseDeclared: 'NOASSERTION',
        copyrightText: 'NOASSERTION',
        externalRefs: [{ referenceCategory: 'PACKAGE-MANAGER', referenceType: 'purl', referenceLocator: purl }],
      });
    }
  packages.push({
    name: 'node',
    SPDXID: spdxId('binary'),
    versionInfo: node,
    supplier: 'NOASSERTION',
    downloadLocation: 'NOASSERTION',
    filesAnalyzed: false,
    sourceInfo: 'acquired package info from the following paths: /usr/local/bin/node',
    licenseConcluded: 'NOASSERTION',
    licenseDeclared: 'NOASSERTION',
    copyrightText: 'NOASSERTION',
    externalRefs: [
      {
        referenceCategory: 'SECURITY',
        referenceType: 'cpe23Type',
        referenceLocator: `cpe:2.3:a:nodejs:node.js:${node}:*:*:*:*:*:*:*`,
      },
      { referenceCategory: 'PACKAGE-MANAGER', referenceType: 'purl', referenceLocator: `pkg:generic/node@${node}` },
    ],
  });
  return {
    spdxVersion: 'SPDX-2.3',
    dataLicense: 'CC0-1.0',
    SPDXID: 'SPDXRef-DOCUMENT',
    name,
    documentNamespace: `https://anchore.com/syft/image/${name.replace(/[^\w.-]+/g, '-')}-${uuidOf(name, node, created)}`,
    creationInfo: {
      licenseListVersion: '3.27',
      creators: ['Organization: Anchore, Inc', 'Tool: syft-1.58.0'],
      created,
    },
    packages,
    relationships: packages.map((pkg) => ({
      spdxElementId: 'SPDXRef-DOCUMENT',
      relatedSpdxElement: pkg.SPDXID,
      relationshipType: 'DESCRIBES',
    })),
  };
}
