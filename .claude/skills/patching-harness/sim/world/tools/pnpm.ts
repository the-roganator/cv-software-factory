/**
 * pnpm, as the workflows' steps run it. The scan's coverage and the graph's proof install a lockfile and list what it
 * installed (coverage.ts's `INSTALL` and `LIST`): those two are answered by the world, from the lockfile itself, since
 * the install would only fetch what the list then names. Every other call (`--version`, the pin step's `update` and
 * `install --lockfile-only`) runs the real pnpm, which resolves against npm as the world serves it.
 *
 * The real pnpm reaches npm only through the gateway's path form (`<gateway>/_sim/<token>/registry.npmjs.org/`), which
 * this gives it in place of any registry the call names, so no request of pnpm's can reach the real registry, nor any
 * host but the gateway. npm's answers are in virtual time, unshifted, so pnpm is given the world's now as its
 * reference time (`--config.reference-time`) where the call gives none, as the pin step's `pnpmAsOf` always does: its
 * `minimumReleaseAge` is then counted on the simulation's clock.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ENV, GATEWAY_PREFIX } from '../../ports.ts';
import type { World } from '../world.ts';
import {
  dependencyKey,
  type Importer,
  importersOf,
  isLinked,
  type LockDocument,
  lockDocuments,
  projectDocument,
  splitKey,
} from './lockfile.ts';
import { encode, failed, succeeded, type ToolAnswer, type ToolCall, type ToolResult } from './protocol.ts';

/** The command a pnpm call runs: its first word that is not an option. */
const commandOf = (args: readonly string[]) => args.find((arg) => !arg.startsWith('-'));

export async function pnpm(world: World, call: ToolCall): Promise<ToolAnswer> {
  const command = commandOf(call.args);
  if (command === 'install' && call.args.includes('--frozen-lockfile')) return encode(install(call));
  if ((command === 'list' || command === 'ls') && call.args.includes('--json')) return encode(list(call));
  const real = call.real?.pnpm;
  if (!real) return encode(failed(127, 'pnpm: the simulation found no real pnpm on PATH past its shims'));
  // Nothing to reach a registry for: run as it was called.
  if (call.args.length === 1 && /^(--version|-v|help|--help|-h)$/.test(call.args[0] ?? ''))
    return { exec: { file: real, args: call.args } };
  const gateway = call.env[ENV.gateway];
  const token = call.env[ENV.token];
  if (!gateway || !token)
    return encode(failed(1, 'pnpm: the simulation gave this call no gateway, so pnpm could reach no registry'));
  const registry = `${gateway.replace(/\/$/, '')}${GATEWAY_PREFIX}/${token}/registry.npmjs.org/`;
  const args: string[] = [];
  for (let i = 0; i < call.args.length; i++) {
    const arg = call.args[i] ?? '';
    // Any registry the call names, in any of pnpm's spellings, is the gateway's: no other is reachable.
    if (/^--(config\.)?registry=/.test(arg) || /^--@[^=]+:registry=/.test(arg)) continue;
    if (arg === '--registry' || arg === '--config.registry') {
      i++;
      continue;
    }
    args.push(arg);
  }
  const at = args.findIndex((arg) => !arg.startsWith('-'));
  const flags = [
    `--config.registry=${registry}`,
    ...(call.args.some((arg) => /^--config\.reference-time[=]?/.test(arg))
      ? []
      : [`--config.reference-time=${world.iso()}`]),
  ];
  // pnpm's own options before its command, as the pin step writes them.
  if (at < 0) args.unshift(...flags);
  else args.splice(at, 0, ...flags);
  return { exec: { file: real, args } };
}

/**
 * `pnpm install --frozen-lockfile`: nothing to install in the simulation, since `pnpm list` answers from the lockfile
 * itself. It fails, as pnpm does, where there is no lockfile to install from.
 */
function install(call: ToolCall): ToolResult {
  const lockfile = join(call.cwd, 'pnpm-lock.yaml');
  if (!existsSync(lockfile))
    return failed(
      1,
      ' ERR_PNPM_NO_LOCKFILE  Cannot install with "frozen-lockfile" because pnpm-lock.yaml is absent\n\nNote that in CI environments this setting is true by default. If you still need to run install in such cases, use "pnpm install --no-frozen-lockfile"',
    );
  try {
    lockDocuments(readFileSync(lockfile, 'utf-8'));
  } catch (error) {
    return failed(1, ` ERR_PNPM_BROKEN_LOCKFILE  The lockfile at "${lockfile}" is broken: ${(error as Error).message}`);
  }
  return succeeded('Lockfile is up to date, resolution step is skipped\nAlready up to date\n\nDone in 0.1s\n');
}

/** A package as `pnpm list --json` names it. */
interface Listed {
  from: string;
  version: string;
  resolved?: string;
  path?: string;
  deduped?: true;
  dependencies?: Record<string, Listed>;
  optionalDependencies?: Record<string, Listed>;
}

/**
 * `pnpm list --recursive --depth Infinity --json`: each project of the lockfile's importers, and its dependencies'
 * trees, as pnpm 12 prints them. A package's whole tree is at its first place alone; anywhere after, it is named and
 * marked `deduped`, so every package is named and its dependencies walked once.
 */
function list(call: ToolCall): ToolResult {
  const file = join(call.cwd, 'pnpm-lock.yaml');
  if (!existsSync(file)) return succeeded('[]\n');
  let doc: LockDocument | undefined;
  try {
    doc = projectDocument(lockDocuments(readFileSync(file, 'utf-8')));
  } catch (error) {
    return failed(1, ` ERR_PNPM_BROKEN_LOCKFILE  The lockfile at "${file}" is broken: ${(error as Error).message}`);
  }
  if (!doc) return succeeded('[]\n');
  const recursive = call.args.includes('--recursive') || call.args.includes('-r');
  const store = join(call.cwd, 'node_modules', '.pnpm');
  const seen = new Set<string>();

  const entry = (name: string, key: string): Listed => {
    const pkg = splitKey(key);
    const from = pkg?.name ?? name;
    const version = pkg?.version ?? key;
    const listed: Listed = {
      from,
      version,
      resolved: `https://registry.npmjs.org/${from}/-/${from.split('/').at(-1)}-${version}.tgz`,
      path: join(store, `${key.replace(/\//g, '+')}`, 'node_modules', from),
    };
    if (seen.has(key)) return { ...listed, deduped: true };
    seen.add(key);
    const snapshot = doc?.snapshots?.[key];
    const dependencies = children(snapshot?.dependencies ?? {});
    const optional = children(snapshot?.optionalDependencies ?? {});
    return {
      ...listed,
      ...(Object.keys(dependencies).length ? { dependencies } : {}),
      ...(Object.keys(optional).length ? { optionalDependencies: optional } : {}),
    };
  };
  const children = (deps: Record<string, string | { version?: string }>) => {
    const out: Record<string, Listed> = {};
    for (const [name, value] of Object.entries(deps)) {
      const version = typeof value === 'string' ? value : (value.version ?? '');
      const key = dependencyKey(name, value);
      if (!key) {
        if (isLinked(version)) out[name] = { from: name, version, path: join(call.cwd, version.replace(/^\w+:/, '')) };
        continue;
      }
      out[name] = entry(name, key);
    }
    return out;
  };
  const importers = importersOf(doc).filter(([path]) => recursive || path === '.');
  const projects = importers.map(([path, importer]: [string, Importer]) => {
    const dir = join(call.cwd, path);
    const manifest = readManifest(dir);
    const dependencies = children(importer.dependencies ?? {});
    const devDependencies = children(importer.devDependencies ?? {});
    const optionalDependencies = children(importer.optionalDependencies ?? {});
    return {
      ...(manifest.name ? { name: manifest.name } : {}),
      ...(manifest.version ? { version: manifest.version } : {}),
      path: dir,
      private: manifest.private === true,
      ...(Object.keys(dependencies).length ? { dependencies } : {}),
      ...(Object.keys(devDependencies).length ? { devDependencies } : {}),
      ...(Object.keys(optionalDependencies).length ? { optionalDependencies } : {}),
    };
  });
  return succeeded(`${JSON.stringify(projects, null, 2)}\n`);
}

function readManifest(dir: string): { name?: string; version?: string; private?: unknown } {
  try {
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf-8')) as {
      name?: string;
      version?: string;
      private?: unknown;
    };
  } catch {
    return {};
  }
}
