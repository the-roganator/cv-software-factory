/**
 * A pnpm lockfile (version 9) as the fake tools read it: its YAML documents (pnpm 11 and later write the env lockfile,
 * pnpm itself and its config dependencies, as a document of its own before the project's), each document's packages
 * by their keys under `packages:`, its importers and what each names, and its snapshots' dependencies. Trivy, Syft and
 * `pnpm list` all answer from this one reading, so what each says of a lockfile agrees with the others, as the real
 * three agree on a lockfile pnpm wrote.
 */
import { parseAllDocuments } from 'yaml';

/** A dependency as an importer or a snapshot names it: a version, with its peers, or an importer's `{ specifier, version }`. */
type DependencyValue = string | { specifier?: string; version?: string };

export interface Importer {
  dependencies?: Record<string, DependencyValue>;
  devDependencies?: Record<string, DependencyValue>;
  optionalDependencies?: Record<string, DependencyValue>;
  configDependencies?: Record<string, DependencyValue>;
  packageManagerDependencies?: Record<string, DependencyValue>;
}

export interface LockDocument {
  lockfileVersion?: string | number;
  importers?: Record<string, Importer | null>;
  packages?: Record<string, unknown> | null;
  snapshots?: Record<
    string,
    { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> } | null
  > | null;
}

/** A package of the lockfile, by its name and version, and its key as the lockfile writes it. */
export interface LockPackage {
  name: string;
  version: string;
}

/** Every YAML document of a lockfile that holds anything, parsed; a throw where one is not YAML. */
export function lockDocuments(text: string): LockDocument[] {
  return parseAllDocuments(text)
    .flatMap((doc) => {
      if (!('toJS' in doc)) return [];
      if (doc.errors.length) throw new Error(`it is not YAML: ${doc.errors[0]?.message.split('\n')[0]}`);
      return [doc.toJS({ maxAliasCount: -1 }) as unknown];
    })
    .filter((doc): doc is LockDocument => doc !== null && typeof doc === 'object' && !Array.isArray(doc));
}

/** A key's peers left off: `a@1.0.0(b@2.0.0)` is `a@1.0.0`. */
export const withoutPeers = (key: string) => key.replace(/\(.*$/, '');

/** A package's name and version from its key (`@scope/name@1.2.3`, peers and all). */
export function splitKey(key: string): LockPackage | undefined {
  const bare = withoutPeers(key);
  const at = bare.indexOf('@', 1);
  if (at <= 0) return undefined;
  return { name: bare.slice(0, at), version: bare.slice(at + 1) };
}

/** Whether a version is one of the workspace's own, which no tool names as a package. */
export const isLinked = (version: string) => /^(link|file|workspace|portal):/.test(version);

const versionOf = (value: DependencyValue) => (typeof value === 'string' ? value : (value.version ?? ''));

/**
 * The snapshot a dependency resolves to, by its key there: `name@version(peers)`, or for an alias the package it
 * stands for (`string-width-cjs: string-width@4.2.3`). Undefined for one of the workspace's own.
 */
export function dependencyKey(name: string, value: DependencyValue): string | undefined {
  const version = versionOf(value);
  if (!version || isLinked(version)) return undefined;
  return /^@?[^@(]+@/.test(withoutPeers(version)) ? version : `${name}@${version}`;
}

/** Every package a document lists under `packages:`, the workspace's own left out. */
export function packagesOf(doc: LockDocument): LockPackage[] {
  return Object.keys(doc.packages ?? {})
    .map(splitKey)
    .filter((pkg): pkg is LockPackage => pkg !== undefined && !isLinked(pkg.version));
}

/** The importers of a document, each by its path, as entries. */
export const importersOf = (doc: LockDocument): [string, Importer][] =>
  Object.entries(doc.importers ?? {}).map(([path, importer]) => [path, importer ?? {}]);

/** What a snapshot depends on, by the snapshots' keys. */
export function snapshotDependencies(doc: LockDocument, key: string): string[] {
  const entry = doc.snapshots?.[key];
  return Object.entries({ ...entry?.dependencies, ...entry?.optionalDependencies })
    .map(([name, value]) => dependencyKey(name, value))
    .filter((dep): dep is string => dep !== undefined);
}

/** A package's id, `name@version` with no peers, from a snapshot's key. */
export function idOf(key: string) {
  const pkg = splitKey(key);
  return pkg ? `${pkg.name}@${pkg.version}` : undefined;
}

/**
 * The packages a production dependency reaches, by id: from each importer's dependencies and optional dependencies
 * through the snapshots. Every other package is a development dependency's alone.
 */
export function production(docs: readonly LockDocument[]): Set<string> {
  const reached = new Set<string>();
  for (const doc of docs) {
    const queue = importersOf(doc).flatMap(([, importer]) =>
      Object.entries({ ...importer.dependencies, ...importer.optionalDependencies })
        .map(([name, value]) => dependencyKey(name, value))
        .filter((key): key is string => key !== undefined),
    );
    const seen = new Set<string>();
    for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
      if (seen.has(key)) continue;
      seen.add(key);
      const id = idOf(key);
      if (id) reached.add(id);
      queue.push(...snapshotDependencies(doc, key));
    }
  }
  return reached;
}

/**
 * Whether a document is pnpm's env lockfile, which pins pnpm itself and its config dependencies: its importers name
 * nothing but those.
 */
export function isEnvDocument(doc: LockDocument): boolean {
  const importers = importersOf(doc);
  return (
    importers.length > 0 &&
    importers.every(
      ([, importer]) => !importer.dependencies && !importer.devDependencies && !importer.optionalDependencies,
    )
  );
}

/** The document pnpm installs a project from: the last that is not the env lockfile, or the last. */
export function projectDocument(docs: readonly LockDocument[]): LockDocument | undefined {
  return docs.findLast((doc) => !isEnvDocument(doc)) ?? docs.at(-1);
}

/** An npm package's URL, as Trivy and Syft write it: a scope's `@` encoded. */
export const npmPurl = (name: string, version: string) =>
  `pkg:npm/${name.replace(/^@/, '%40')}@${encodeURIComponent(version).replace(/%2B/g, '+')}`;
