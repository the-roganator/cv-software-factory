/**
 * The fake Syft, as the dependency graph runs it (graph.ts): `scan --quiet dir:/src --output github-json` over the
 * lockfiles copied, each at its path, into the mounted folder. Its answer is a GitHub dependency snapshot as Syft
 * writes one: a manifest per `pnpm-lock.yaml`, keyed by its path in the container, each package resolved by its purl,
 * and Syft's own habits kept (every package direct and at runtime, and as its dependencies the packages that depend
 * on it), which graph.ts's `snapshot` puts right from the lockfile.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, posix, relative } from 'node:path';
import type { World } from '../world.ts';
import type { Container } from './docker.ts';
import {
  dependencyKey,
  idOf,
  importersOf,
  isLinked,
  type LockDocument,
  lockDocuments,
  npmPurl,
  packagesOf,
  snapshotDependencies,
} from './lockfile.ts';
import { failed, succeeded, type ToolResult } from './protocol.ts';

/** Every `pnpm-lock.yaml` under a folder, as Syft's pnpm cataloguer finds them. */
function findLockfiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== 'node_modules') found.push(...findLockfiles(path));
    else if (entry.isFile() && entry.name === 'pnpm-lock.yaml') found.push(path);
  }
  return found.sort();
}

/**
 * Each package a lockfile resolves, by id (`name@version`), with the ids of those that depend on it: every key under
 * `packages:` and `snapshots:`, and every one an importer names, in every document.
 */
function resolvedOf(docs: readonly LockDocument[]): Map<string, Set<string>> {
  const dependents = new Map<string, Set<string>>();
  const add = (id: string | undefined) => {
    if (id && !dependents.has(id)) dependents.set(id, new Set());
  };
  for (const doc of docs) {
    for (const pkg of packagesOf(doc)) add(`${pkg.name}@${pkg.version}`);
    for (const [, importer] of importersOf(doc))
      for (const deps of Object.values(importer) as Record<string, string | { version?: string }>[])
        for (const [name, value] of Object.entries(deps ?? {})) {
          const key = dependencyKey(name, value);
          add(key && idOf(key));
        }
    for (const key of Object.keys(doc.snapshots ?? {})) {
      const id = idOf(key);
      if (!id || isLinked(id.slice(id.indexOf('@', 1) + 1))) continue;
      add(id);
      for (const dep of snapshotDependencies(doc, key)) {
        const depId = idOf(dep);
        if (!depId) continue;
        add(depId);
        dependents.get(depId)?.add(id);
      }
    }
  }
  return dependents;
}

const purlOfId = (id: string) => {
  const at = id.indexOf('@', 1);
  return npmPurl(id.slice(0, at), id.slice(at + 1));
};

export async function syft(world: World, args: readonly string[], inside: Container): Promise<ToolResult> {
  const rest = args[0] === 'scan' ? args.slice(1) : [...args];
  let output = 'syft-table';
  let source: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] ?? '';
    if (arg === '--quiet' || arg === '-q') continue;
    if (arg === '--output' || arg === '-o') output = rest[++i] ?? '';
    else if (arg.startsWith('--output=')) output = arg.slice('--output='.length);
    else if (arg.startsWith('-')) return failed(1, `Error: the simulation's Syft does not know ${arg}`);
    else source = arg;
  }
  if (output !== 'github-json')
    return failed(1, `Error: the simulation's Syft writes github-json alone, not ${output}`);
  const path = source?.replace(/^dir:/, '');
  if (!source?.startsWith('dir:') || !path) return failed(1, `Error: the simulation's Syft scans a dir: source alone`);
  const scanned = inside.resolve(path);
  const host = inside.host(scanned);
  if (!host)
    return failed(1, `Error: could not determine source: unable to stat ${scanned}: no such file or directory`);
  const manifests: Record<string, unknown> = {};
  for (const file of findLockfiles(host.path)) {
    const location = posix.join(scanned, relative(host.path, file).split('\\').join('/'));
    let docs: LockDocument[];
    try {
      docs = lockDocuments(readFileSync(file, 'utf-8'));
    } catch {
      // Syft passes over a file its cataloguer cannot parse, and names nothing of it.
      continue;
    }
    const resolved: Record<string, unknown> = {};
    for (const [id, dependents] of resolvedOf(docs)) {
      const purl = purlOfId(id);
      resolved[purl] = {
        package_url: purl,
        relationship: 'direct',
        scope: 'runtime',
        ...(dependents.size ? { dependencies: [...dependents].sort().map(purlOfId) } : {}),
      };
    }
    if (!Object.keys(resolved).length) continue;
    manifests[location] = {
      name: location,
      file: { source_location: location },
      metadata: { 'syft:filesystem': scanned },
      resolved,
    };
  }
  const snapshot = {
    version: 0,
    job: {},
    detector: { name: 'syft', url: 'https://github.com/anchore/syft', version: 'simulated' },
    metadata: {},
    manifests,
    scanned: world.iso().replace(/\.\d{3}Z$/, 'Z'),
  };
  return succeeded(`${JSON.stringify(snapshot)}\n`);
}
