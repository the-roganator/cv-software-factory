/**
 * `actions/cache/restore` and `actions/cache/save`: Actions' cache, kept in the runner's state folder, keyed and scoped
 * as GitHub keys and scopes it. A run reads the caches of its own ref, then of its pull request's base branch, then of
 * the default branch, and writes only its own ref's: so a pull request's run restores what `main` saved, and `main`
 * never reads a pull request's. Within a scope the exact key is looked for first, then each `restore-keys` prefix in
 * turn, the newest entry first. A key once saved in a scope is never saved again there, as GitHub refuses it.
 *
 * An entry's paths are kept as the job means them (under the workspace, the job's temporary folder or its home), and
 * are part of its version, as GitHub's are: a restore that names other paths misses, and one that names the same ones
 * restores into the job's own folders, which differ from job to job here as they do not on GitHub.
 */
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { type ActionContext, ActionFailed, type NativeAction } from '../action.ts';
import { flag, input, lines, local, within } from './inputs.ts';

interface Meta {
  key: string;
  /** The clock's time it was saved at. */
  created: number;
  /** Each path as the job means it (`workspace:…`, `temp:…`, `home:…` or absolute), in the input's order. */
  paths: string[];
  /** Which of them existed and were saved, by index, each copied to its index's folder. */
  saved: number[];
}

/** A path as any job means it, so that the same input names the same entry from every job's folders. */
function portable(context: ActionContext, path: string): string {
  const absolute = local(context, path);
  for (const [name, folder] of [
    ['temp', context.temp],
    ['home', context.home],
    ['workspace', context.workspace],
  ] as const) {
    if (within(folder, absolute)) return `${name}:${relative(folder, absolute)}`;
  }
  return absolute;
}

function concrete(context: ActionContext, path: string): string {
  const at = path.indexOf(':');
  const name = path.slice(0, at);
  const rest = path.slice(at + 1);
  if (name === 'temp') return join(context.temp, rest);
  if (name === 'home') return join(context.home, rest);
  if (name === 'workspace') return join(context.workspace, rest);
  return path;
}

function paths(context: ActionContext): string[] {
  const given = lines(context, 'path');
  if (given.length === 0) throw new ActionFailed('Input required and not supplied: path');
  for (const path of given) {
    if (/[*?[\]!]/.test(path))
      throw new ActionFailed(`the runner caches named paths alone, not a pattern: \`${path}\``);
  }
  return given.map((path) => portable(context, path));
}

const version = (portablePaths: string[]) =>
  createHash('sha256').update(portablePaths.join('\n')).digest('hex').slice(0, 16);

const repositoryFolder = (context: ActionContext) => join(context.state, 'caches', ...context.repo.split('/'));
const scopeFolder = (context: ActionContext, scope: string) =>
  join(repositoryFolder(context), encodeURIComponent(scope));
const entryName = (key: string, portablePaths: string[]) => `${encodeURIComponent(key)}~${version(portablePaths)}`;

/** The scopes a run reads, in order: its own ref's, its base branch's, the default branch's. */
function scopes(context: ActionContext): string[] {
  const out = [context.ref];
  if (context.baseRef) out.push(`refs/heads/${context.baseRef}`);
  out.push(`refs/heads/${context.defaultBranch}`);
  return [...new Set(out.filter(Boolean))];
}

function entries(context: ActionContext, scope: string, portablePaths: string[]): { folder: string; meta: Meta }[] {
  const folder = scopeFolder(context, scope);
  if (!existsSync(folder)) return [];
  const suffix = `~${version(portablePaths)}`;
  return readdirSync(folder)
    .filter((name) => name.endsWith(suffix))
    .map((name) => ({
      folder: join(folder, name),
      meta: JSON.parse(readFileSync(join(folder, name, 'meta.json'), 'utf8')) as Meta,
    }))
    .sort((a, b) => b.meta.created - a.meta.created);
}

function key(context: ActionContext): string {
  const value = input(context, 'key');
  if (!value) throw new ActionFailed('Input required and not supplied: key');
  if (value.length > 512)
    throw new ActionFailed(`Key Validation Error: ${value} cannot be larger than 512 characters.`);
  if (value.includes(',')) throw new ActionFailed(`Key Validation Error: ${value} cannot contain commas.`);
  return value;
}

export const restore: NativeAction = {
  inputs: ['path', 'key', 'restore-keys', 'enableCrossOsArchive', 'fail-on-cache-miss', 'lookup-only'],
  async run(context) {
    const primary = key(context);
    const portablePaths = paths(context);
    const prefixes = lines(context, 'restore-keys');
    const failOnMiss = flag(context, 'fail-on-cache-miss', false);
    const lookupOnly = flag(context, 'lookup-only', false);
    flag(context, 'enableCrossOsArchive', false);
    let found: { folder: string; meta: Meta } | undefined;
    for (const scope of scopes(context)) {
      const here = entries(context, scope, portablePaths);
      found = here.find((entry) => entry.meta.key === primary);
      for (const prefix of prefixes) {
        if (found) break;
        found = here.find((entry) => entry.meta.key.startsWith(prefix));
      }
      if (found) break;
    }
    if (!found) {
      if (failOnMiss) {
        throw new ActionFailed(
          `Failed to restore cache entry. Exiting as fail-on-cache-miss is set. Input key: ${primary}`,
        );
      }
      context.log(`Cache not found for input keys: ${[primary, ...prefixes].join(', ')}`);
      return { 'cache-hit': 'false', 'cache-primary-key': primary, 'cache-matched-key': '' };
    }
    const hit = found.meta.key === primary;
    if (lookupOnly) {
      context.log(`Cache found and can be restored from key: ${found.meta.key}`);
    } else {
      for (const index of found.meta.saved) {
        const to = concrete(context, portablePaths[index] as string);
        rmSync(to, { recursive: true, force: true });
        cpSync(join(found.folder, String(index)), to, { recursive: true });
      }
      context.log(`Cache restored from key: ${found.meta.key}`);
    }
    return { 'cache-hit': hit ? 'true' : 'false', 'cache-primary-key': primary, 'cache-matched-key': found.meta.key };
  },
};

export const save: NativeAction = {
  inputs: ['path', 'key', 'upload-chunk-size', 'enableCrossOsArchive'],
  async run(context) {
    const primary = key(context);
    const portablePaths = paths(context);
    flag(context, 'enableCrossOsArchive', false);
    const saved = portablePaths.flatMap((path, index) => (existsSync(concrete(context, path)) ? [index] : []));
    if (saved.length === 0) {
      context.warn(
        'Path Validation Error: Path(s) specified in the action for caching do(es) not exist, hence no cache is being saved.',
      );
      return {};
    }
    const folder = join(scopeFolder(context, context.ref), entryName(primary, portablePaths));
    if (existsSync(folder)) {
      context.warn(`Unable to reserve cache with key ${primary}, another job may be creating this cache.`);
      return {};
    }
    mkdirSync(folder, { recursive: true });
    for (const index of saved) {
      cpSync(concrete(context, portablePaths[index] as string), join(folder, String(index)), { recursive: true });
    }
    const meta: Meta = { key: primary, created: context.clock.now(), paths: portablePaths, saved };
    writeFileSync(join(folder, 'meta.json'), JSON.stringify(meta, null, 2));
    context.log(`Cache saved with key: ${primary}`);
    return {};
  },
};
