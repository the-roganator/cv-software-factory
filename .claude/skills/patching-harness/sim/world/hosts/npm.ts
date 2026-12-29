/**
 * npm's registry, `registry.npmjs.org`, from the world's packages (`World.npmPackage`): a package's document, one
 * version's manifest by its version or a dist-tag, and a version's tarball. pnpm resolves and installs from it, the
 * scan reads each package's publish times and releases (deadlines.ts's `published` and `versions`).
 *
 * Everything is as of the clock: a version published after now is not there (not in the document, its time, its
 * dist-tags or its tarball), and a package with no version yet is no package. Each version keeps what pnpm's trust
 * policy reads of it (`dist.attestations.provenance`, `_npmUser.trustedPublisher`) as the world has it. A tarball's URL
 * names the gateway's path form (`World.viaGateway`): pnpm follows it as it is, and cannot add a header to it.
 */
import type { HostHandler } from '../../ports.ts';
import type { NpmPackage } from '../model.ts';
import { lockDocuments, packagesOf } from '../tools/lockfile.ts';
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

/**
 * Refuses a start before a release the baseline pins was out, naming each: npm, as of the clock, would not have it, and
 * the pin step's pnpm would refuse the whole lockfile for it, hours into a run.
 */
export function refuseUnpublished(world: World, lockfile: string) {
  const now = world.clock.now();
  const names = lockDocuments(lockfile)
    .flatMap(packagesOf)
    .flatMap(({ name, version }) => {
      const pkg = world.npmPackage(name);
      return pkg && !shown(pkg, version, now) ? [`${name}@${version} (${pkg.time[version]})`] : [];
    });
  if (names.length)
    throw new Error(
      `the run starts at ${world.iso()}, before these entries of the baseline's lockfile were published: ${[...new Set(names)].join(', ')}`,
    );
}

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

/** A package's document as served, and what it was made of: the package's revision, the gateway, and its window. */
interface Served {
  revision: number;
  gateway: string;
  /** The clock's time from which it was made, and the time the next of its versions comes out: it holds between. */
  from: number;
  until: number;
  document: ReturnType<typeof npmDocument>;
  text: string;
}

/**
 * Each package's document as last served, by world: a scan asks the same few hundred packages thousands of times, and
 * making one (every version's manifest copied, the whole written as JSON) costs more than anything else the registry
 * does. A kept one is served only while nothing it is made of has changed: the package as the world has it (its
 * revision, which a scenario's publish or replacement moves), the gateway its tarballs' URLs name, and the versions out
 * by now, which change only when the clock passes the next one's time, or goes back before the time it was made at.
 */
const SERVED = new WeakMap<World, Map<string, Served>>();

/** The time the first version not out by `now` comes out, or never. */
function nextRelease(world: World, name: string, now: number): number {
  const pkg = world.npmPackage(name);
  let next = Number.POSITIVE_INFINITY;
  for (const version of Object.keys(pkg?.versions ?? {})) {
    const at = pkg?.time[version];
    if (at === undefined) continue;
    const time = Date.parse(at);
    if (time > now && time < next) next = time;
  }
  return next;
}

/** A package's document as of now, and its JSON, made again only when what it is made of has changed. */
function servedDocument(world: World, name: string): Served {
  let kept = SERVED.get(world);
  if (!kept) {
    kept = new Map();
    SERVED.set(world, kept);
  }
  const now = world.clock.now();
  const revision = world.npmRevision(name);
  const gateway = world.gateway ? `${world.gateway.url} ${world.gateway.token}` : '';
  const found = kept.get(name);
  if (found && found.revision === revision && found.gateway === gateway && found.from <= now && now < found.until)
    return found;
  const document = npmDocument(world, name);
  const served: Served = {
    revision,
    gateway,
    from: now,
    until: nextRelease(world, name, now),
    document,
    text: document ? JSON.stringify(document) : '',
  };
  kept.set(name, served);
  return served;
}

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

    const { document, text } = servedDocument(world, name);
    if (!document) return notFound(request);
    // The whole document whatever `Accept` asks. pnpm may ask for the abbreviated one, which npm's registry gives with
    // no `time`, but pnpm reads each version's time for `minimumReleaseAge` and its `--config.reference-time`, and
    // the whole one is a superset it reads as well; one answer for every client keeps pnpm and the scan reading the
    // same times.
    if (rest.length === 0)
      return answer(request, text, { status: 200, headers: { 'content-type': 'application/json' } });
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
