/**
 * npm's registry, `registry.npmjs.org`, from the world's packages (`World.npmPackage`): a package's document, one
 * version's manifest by its version or a dist-tag, and a version's tarball. pnpm resolves and installs from it, the
 * scan reads each package's publish times and releases (deadlines.ts's `published` and `versions`), and the pin step
 * reads a fixed release's own record (apps/runner/src/pins.ts's `ownExclusions`).
 *
 * Everything is as of the clock: a version published after now is not there (not in the document, its time, its
 * dist-tags or its tarball), and a package with no version yet is no package. Each version keeps what pnpm's trust
 * policy reads of it (`dist.attestations.provenance`, `_npmUser.trustedPublisher`) as the world has it. A tarball's URL
 * names the gateway's path form (`World.viaGateway`): pnpm follows it as it is, and cannot add a header to it.
 */
import type { HostHandler } from '../../ports.ts';
import type { NpmPackage } from '../model.ts';
import { compareSemver } from '../versions.ts';
import type { World } from '../world.ts';
import { answer, serveDownload } from './downloads.ts';

const REGISTRY = 'https://registry.npmjs.org';

type Manifest = NpmPackage['versions'][string];

/** A package's name and what is asked of it, from a path: a scope's slash may come as `/`, `%2f` or `%2F`. */
export function npmPath(pathname: string): { name: string; rest: string[] } | undefined {
  const segments = pathname
    .replace(/^\/+/, '')
    .split('/')
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    });
  const [first = '', second] = segments;
  if (!first || first === '-') return undefined;
  if (!first.startsWith('@')) return { name: first, rest: segments.slice(1) };
  if (first.includes('/')) return { name: first, rest: segments.slice(1) };
  if (!second) return undefined;
  return { name: `${first}/${second}`, rest: segments.slice(2) };
}

/** Whether a version of a package is published by now; one with no time is as old as the world. */
const shown = (pkg: NpmPackage, version: string, now: number) => {
  const at = pkg.time[version];
  return at === undefined || Date.parse(at) <= now;
};

/** A manifest as the registry gives it, its tarball's URL the one a client without headers follows. */
function served(world: World, manifest: Manifest): Manifest {
  const copy = structuredClone(manifest);
  const dist = copy.dist as { tarball?: unknown } | undefined;
  if (dist && typeof dist.tarball === 'string' && /^https?:\/\//.test(dist.tarball))
    dist.tarball = world.viaGateway(dist.tarball);
  return copy;
}

/**
 * A package's document as the registry has it now: the versions published by now, with their times, `modified` the
 * newest of them, and each dist-tag at its version, or, where that is not out yet, at the newest stable version that
 * is. Nothing where npm has no such package, or none of its versions is out yet.
 */
export function npmDocument(world: World, name: string): (NpmPackage & { modified?: string }) | undefined {
  const pkg = world.npmPackage(name);
  if (!pkg) return undefined;
  const now = world.clock.now();
  const versions = Object.keys(pkg.versions).filter((version) => shown(pkg, version, now));
  if (!versions.length) return undefined;
  const stable = versions.filter((version) => !version.includes('-')).sort(compareSemver);
  const newest = stable.at(-1);
  const tags: Record<string, string> = {};
  for (const [tag, version] of Object.entries(pkg['dist-tags'])) {
    if (versions.includes(version)) tags[tag] = version;
    else if (newest) tags[tag] = newest;
  }
  const time: Record<string, string> = {};
  if (pkg.time.created) time.created = pkg.time.created;
  let modified = pkg.time.created;
  for (const version of versions) {
    const at = pkg.time[version];
    if (at === undefined) continue;
    time[version] = at;
    if (!modified || Date.parse(at) > Date.parse(modified)) modified = at;
  }
  if (modified) time.modified = modified;
  return {
    ...pkg,
    'dist-tags': tags,
    versions: Object.fromEntries(
      versions.map((version) => [version, served(world, pkg.versions[version] as Manifest)]),
    ),
    time,
    ...(modified ? { modified } : {}),
  };
}

const json = (request: Request, status: number, body: unknown) =>
  answer(request, JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const notFound = (request: Request) => json(request, 404, { error: 'Not found' });

/** npm's registry, as of the world's clock. */
export function npmHosts(world: World): Map<string, HostHandler> {
  const registry: HostHandler = async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return notFound(request);
    const url = new URL(request.url);
    const asked = npmPath(url.pathname);
    if (!asked) return notFound(request);
    const { name, rest } = asked;

    if (rest[0] === '-' && rest.length === 2) {
      // A tarball of a version not out yet is not there, whatever bytes the world already holds for it.
      const pkg = world.npmPackage(name);
      const key = `${REGISTRY}/${name}/-/${rest[1]}`;
      const now = world.clock.now();
      const hidden = Object.entries(pkg?.versions ?? {}).some(
        ([version, manifest]) =>
          (manifest.dist as { tarball?: unknown } | undefined)?.tarball === key &&
          !shown(pkg as NpmPackage, version, now),
      );
      if (hidden) return notFound(request);
      return serveDownload(world, new Request(key, { method: request.method })) ?? notFound(request);
    }

    const document = npmDocument(world, name);
    if (!document) return notFound(request);
    // The whole document whatever `Accept` asks. pnpm may ask for the abbreviated one, which npm's registry gives with
    // no `time`, but pnpm reads each version's time for `minimumReleaseAge` and its `--config.reference-time`, and
    // the whole one is a superset it reads as well; one answer for every client keeps pnpm and the scan reading the
    // same times.
    if (rest.length === 0) return json(request, 200, document);
    if (rest.length === 1) {
      const wanted = rest[0] as string;
      const version = document.versions[wanted] ? wanted : document['dist-tags'][wanted];
      const manifest = version === undefined ? undefined : document.versions[version];
      return manifest ? json(request, 200, manifest) : json(request, 404, `version not found: ${wanted}`);
    }
    return notFound(request);
  };
  return new Map([['registry.npmjs.org', registry]]);
}
