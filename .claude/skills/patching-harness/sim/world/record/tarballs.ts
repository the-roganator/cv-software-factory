/**
 * npm's tarballs a step fetches itself. A world holds no other: pnpm installs offline from the Mac's store. The pin
 * step's move of pnpm runs `pnpm self-update <release>` (apps/runner/src/pins.ts's `movePnpm`), which fetches that
 * release's tarball from npm whatever the store holds, and then its native binary for the host, the optional
 * dependency `@pnpm/exe.<platform>-<arch>` (on the Mac, darwin-arm64). So the recording keeps each release of both,
 * from the one a checkout's `packageManager` names to the newest of its major, each held to the integrity the world's
 * document of it names and kept by its URL, where the world's npm serves it (hosts/npm.ts).
 *
 * The same for a world already recorded, adding only those it lacks:
 *
 *     node .claude/skills/patching-harness/sim/world/record/tarballs.ts <world> <checkout>…
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Blobs } from '../blobs.ts';
import type { NpmPackage, WorldData } from '../model.ts';
import { compareSemver } from '../versions.ts';
import { npmFile } from '../world.ts';
import { Http } from './http.ts';

/** What a world's tarballs are kept in: its downloads by URL, and its blobs. */
interface Kept {
  data: Pick<WorldData, 'downloads'>;
  blobs: Pick<Blobs, 'put'>;
}

/** The packages whose tarballs pnpm's self-update fetches on this host: pnpm, and its native binary for the host. */
export const SELF_UPDATE = ['pnpm', `@pnpm/exe.${process.platform}-${process.arch}`];

/** The pnpm a checkout's root manifest names (`packageManager`), its version alone. */
export function managerOf(checkout: string): string | undefined {
  const file = join(checkout, 'package.json');
  if (!existsSync(file)) return undefined;
  const named = String((JSON.parse(readFileSync(file, 'utf-8')) as { packageManager?: unknown }).packageManager ?? '');
  return /^pnpm@(\d+\.\d+\.\d+)/.exec(named)?.[1];
}

/** The releases of pnpm's a move may go to: each of the major `from` is on, from it on, no prerelease. */
export function wantedReleases(pkg: Pick<NpmPackage, 'versions'>, from: string): string[] {
  const major = from.split('.')[0];
  return Object.keys(pkg.versions)
    .filter((v) => /^\d+\.\d+\.\d+$/.test(v) && v.split('.')[0] === major && compareSemver(v, from) >= 0)
    .sort(compareSemver);
}

/**
 * Each release's tarball, fetched and held to its document's integrity, kept in the world. Gives what it could not
 * keep, each in a line; a tarball the world already holds is not fetched again.
 */
export async function keepTarballs(
  world: Kept,
  http: Pick<Http, 'get'>,
  pkg: Pick<NpmPackage, 'name' | 'versions'>,
  versions: readonly string[],
): Promise<string[]> {
  const missed: string[] = [];
  for (const version of versions) {
    const dist = pkg.versions[version]?.dist as { tarball?: string; integrity?: string } | undefined;
    if (!dist?.tarball || !dist.integrity) {
      missed.push(`npm ${pkg.name}@${version}: its document names no tarball and integrity`);
      continue;
    }
    if (world.data.downloads[dist.tarball]) continue;
    const answer = await http.get(dist.tarball, { timeoutMs: 300_000 });
    if (answer.status !== 200) {
      missed.push(`npm ${pkg.name}@${version}: ${dist.tarball} answered ${answer.status}`);
      continue;
    }
    const [algorithm = '', expected = ''] = dist.integrity.split('-', 2);
    const got = createHash(algorithm).update(answer.body).digest('base64');
    if (got !== expected) {
      missed.push(`npm ${pkg.name}@${version}: the tarball is not the integrity its document names`);
      continue;
    }
    world.data.downloads[dist.tarball] = world.blobs.put(answer.body);
  }
  return missed;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [dir, ...checkouts] = process.argv.slice(2);
  if (!dir || !checkouts.length) {
    console.error('Usage: tarballs.ts <world> <checkout>…');
    process.exit(2);
  }
  const data = JSON.parse(readFileSync(join(dir, 'world.json'), 'utf-8')) as WorldData;
  const blobs = new Blobs(dir);
  const read = (name: string) => JSON.parse(readFileSync(join(dir, 'npm', npmFile(name)), 'utf-8')) as NpmPackage;
  const from = checkouts
    .map(managerOf)
    .filter((v): v is string => Boolean(v))
    .sort(compareSemver)[0];
  if (!from) throw new Error('No checkout names pnpm in its packageManager.');
  const versions = wantedReleases(read('pnpm'), from);
  const http = new Http({ cache: join(dir, '.cache', 'http') });
  const missed: string[] = [];
  for (const name of SELF_UPDATE) missed.push(...(await keepTarballs({ data, blobs }, http, read(name), versions)));
  writeFileSync(join(dir, 'world.json'), `${JSON.stringify(data)}\n`);
  blobs.save(dir);
  console.log(
    `${SELF_UPDATE.join(' and ')} ${versions.join(', ')}: kept, but ${missed.length ? missed.join('; ') : 'none missed'}`,
  );
}
