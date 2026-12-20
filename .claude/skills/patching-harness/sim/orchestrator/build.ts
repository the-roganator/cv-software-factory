/**
 * The build of our images, as `build.yml` makes them on a push to `main`, without Docker: for each image the push would
 * build, an image tagged with the commit, a digest that is the image's and the commit's alone, and the SBOM the sign job
 * attests (what the commit's lockfile installs into it, and what its base image holds), published in the world's GHCR
 * after a virtual build's time, signed on `main`. The deploy watch then sees it, as it sees a real build, and opens the
 * deploy pin pull request.
 *
 * What a push builds is `build.yml`'s own rule, read from the workflow at the pushed commit: nothing unless a changed
 * file is under one of its `paths`, and in the factory each group (the console, and the factory's three) only if its
 * inputs changed since the commit its last deploy pull request ran (its `changes` job). The images themselves, their
 * Dockerfiles and their workspace packages are `IMAGES`, which a test holds to `build.yml`.
 *
 * Only a push to `main` builds, and not one whose head commit says `[skip ci]`: `build.yml` runs on nothing else, so
 * an image of ours made from any other commit does not exist here, and `builtOnMain` is the signatures' double's word
 * for which digests `build.yml` signed.
 */
import { createHash } from 'node:crypto';
import { parseAllDocuments } from 'yaml';
import { type GitHubEvent, skipsWorkflows } from '../ports.ts';
import { changed, git, isCommit, show, subjects } from './git.ts';
import type { EventLoop } from './loop.ts';
import type { BuiltImage, OrchestratorGitHub, OrchestratorWorld } from './needs.ts';

/** An image `build.yml` builds: its name under the repository, its Dockerfile, and the workspace package it installs. */
export interface ImageSpec {
  /** The image's own name under `ghcr.io/<owner>/<repository>`, or '' for the repository's one image (the app's). */
  image: string;
  dockerfile: string;
  /** The lockfile's importer the image's `pnpm install --prod --filter <package>...` installs, by its folder. */
  importer: string;
  /**
   * The group the factory's `changes` job decides together, by the words its deploy pull request's subject names it with
   * (`run console <sha>`, `run the factory <sha>`), and the inputs that rebuild it. Absent for the app, whose one image
   * builds on every push its paths let through.
   */
  group?: { deployWords: string; inputs: RegExp };
}

/** The factory's `changes` job's inputs: what each group copies in, and what they share. */
const SHARED = String.raw`^(packages/events/|packages/store/|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.github/workflows/build\.yml)`;
const CONSOLE = {
  deployWords: 'console',
  inputs: new RegExp(`${SHARED}|^(apps/console/|policy/|docs/design/system/(properties\\.css|station\\.ts|mark/))`),
};
const FACTORY = {
  deployWords: 'the factory',
  inputs: new RegExp(`${SHARED}|^(apps/factory/|apps/runner/|packages/triage/|policy/|mise\\.lock)`),
};

/** What `build.yml` builds in each repository: the factory's four images, in two groups, and the app's one. */
export const IMAGES = {
  factory: [
    { image: 'console', dockerfile: 'apps/console/Dockerfile', importer: 'apps/console', group: CONSOLE },
    { image: 'factory', dockerfile: 'apps/factory/Dockerfile', importer: 'apps/factory', group: FACTORY },
    {
      image: 'factory-browser',
      dockerfile: 'apps/factory/Dockerfile.browser',
      importer: 'apps/factory',
      group: FACTORY,
    },
    { image: 'factory-runner', dockerfile: 'apps/runner/Dockerfile', importer: 'apps/runner', group: FACTORY },
  ],
  app: [{ image: '', dockerfile: 'Dockerfile', importer: '.' }],
} satisfies Record<'factory' | 'app', ImageSpec[]>;

/**
 * How long a build takes, from the push to the signed image in GHCR: five minutes, as the harness's runs on GitHub record
 * it, the GitHub worker moving its deploy pull request to the build five to seven minutes after the merge.
 */
export const BUILD_MS = 5 * 60_000;

export type Package = BuiltImage['packages'][number];

/** What the build asks of the world: to publish an image, and what a base image holds, for the SBOM. */
export type BuildWorld = Pick<OrchestratorWorld, 'publishImage' | 'imageContents'>;

export interface BuildOptions {
  github: Pick<OrchestratorGitHub, 'onEvent' | 'gitDir'>;
  world: BuildWorld;
  loop: EventLoop;
  /** The two repositories, `owner/name`. */
  repos: { factory: string; app: string };
  buildMs?: number;
}

const ZERO = /^0+$/;

/** A push's build under way: its entry's name in the loop, the push, and when it ends. */
export interface PendingBuild {
  name: string;
  repo: string;
  after: string;
  before: string | undefined;
  at: number;
}

/** The simulation's `build.yml`. */
export class Build {
  readonly #options: BuildOptions;
  readonly #buildMs: number;
  /** Every image built, in order. */
  readonly built: BuiltImage[] = [];
  readonly #onMain = new Set<string>();
  /** The builds a push started that have not ended, each by its entry in the loop. */
  readonly #pending: PendingBuild[] = [];

  constructor(options: BuildOptions) {
    this.#options = options;
    this.#buildMs = options.buildMs ?? BUILD_MS;
  }

  /** Listens for pushes to `main`; returns what stops it. */
  start(): () => void {
    return this.#options.github.onEvent((event) => this.#onEvent(event));
  }

  /** Takes up the images another run of the same simulation built (its `built`), each as `build.yml` on `main` made it. */
  remember(built: readonly BuiltImage[]): void {
    for (const image of built) {
      this.built.push(image);
      this.#onMain.add(`${image.image}@${image.digest}`);
    }
  }

  /** Whether `build.yml` on `main` made and signed this image at this digest. */
  builtOnMain(image: string, digest: string): boolean {
    return this.#onMain.has(`${image}@${digest}`);
  }

  /** The newest build of an image, if any. */
  latest(image: string): BuiltImage | undefined {
    return this.built.filter((b) => b.image === image).at(-1);
  }

  /**
   * Builds what a push would at `commit`, now: for a scenario that needs an image before any push (the baseline's own
   * images) or a `workflow_dispatch`, which builds every image.
   */
  buildNow(repo: string, commit: string, every = false): BuiltImage[] {
    const specs = this.#which(repo, commit, undefined, every);
    return specs.map((spec) => this.#make(repo, commit, spec));
  }

  #onEvent(event: GitHubEvent): void {
    if (event.name !== 'push' || event.payload.ref !== 'refs/heads/main') return;
    const { repo } = event;
    if (repo !== this.#options.repos.factory && repo !== this.#options.repos.app) return;
    const after = String(event.payload.after ?? '');
    const before = String(event.payload.before ?? '');
    if (!after || ZERO.test(after)) return;
    const gitDir = this.#options.github.gitDir(repo);
    if (skipsWorkflows(git({ gitDir }, ['log', '-1', '--format=%B', after]))) return;
    this.#schedule({
      name: `build ${repo} ${after.slice(0, 7)}`,
      repo,
      after,
      before: before && !ZERO.test(before) ? before : undefined,
      at: this.#options.loop.clock.now() + this.#buildMs,
    });
  }

  /** A push's build, put in the loop at its time, if the push builds anything. */
  #schedule(build: PendingBuild): void {
    const specs = this.#which(build.repo, build.after, build.before, false);
    if (!specs.length) return;
    this.#pending.push(build);
    this.#options.loop.at(build.at, build.name, () => {
      this.#pending.splice(this.#pending.indexOf(build), 1);
      for (const spec of specs) this.#make(build.repo, build.after, spec);
    });
  }

  /** The builds under way, each with the push that started it and when it ends, for another run to take up. */
  pending(): PendingBuild[] {
    return this.#pending.map((build) => ({ ...build }));
  }

  /**
   * Takes up another run's builds (`built` and `pending`): each image it built, as if built here, and each build still
   * under way, ending when it was to, its images worked out again from the push, as they were.
   */
  takeUp(built: readonly BuiltImage[], pending: readonly PendingBuild[]): void {
    this.remember(built);
    for (const build of pending) this.#schedule({ ...build });
  }

  /** The images a push from `before` to `commit` builds, by `build.yml`'s paths and the `changes` job's rule. */
  #which(repo: string, commit: string, before: string | undefined, every: boolean): ImageSpec[] {
    const gitDir = this.#options.github.gitDir(repo);
    const specs: ImageSpec[] = repo === this.#options.repos.factory ? IMAGES.factory : IMAGES.app;
    if (!every && before) {
      const paths = buildPaths(show(gitDir, commit, '.github/workflows/build.yml'));
      const touched = changed(gitDir, before, commit);
      if (!touched.some((file) => paths.some((p) => p.test(file)))) return [];
    }
    if (every) return specs;
    // The factory's `changes` job: a group builds when its inputs changed since the commit its last deploy ran.
    const log = subjects(gitDir, commit);
    const decided = new Map<string, boolean>();
    return specs.filter((spec) => {
      const group = spec.group;
      if (!group) return true;
      let builds = decided.get(group.deployWords);
      if (builds === undefined) {
        const deployed = lastDeployed(log, group.deployWords);
        builds =
          !deployed ||
          !isCommit(gitDir, deployed) ||
          changed(gitDir, deployed, commit).some((file) => group.inputs.test(file));
        decided.set(group.deployWords, builds);
      }
      return builds;
    });
  }

  #make(repo: string, commit: string, spec: ImageSpec): BuiltImage {
    const gitDir = this.#options.github.gitDir(repo);
    const image = `ghcr.io/${repo}${spec.image ? `/${spec.image}` : ''}`;
    const base = runtimeBase(show(gitDir, commit, spec.dockerfile) ?? '');
    const lockfile = show(gitDir, commit, 'pnpm-lock.yaml');
    const fromBase = base ? (this.#options.world.imageContents?.(base) ?? []) : [];
    const built: BuiltImage = {
      image,
      commit,
      tags: [commit],
      digest: imageDigest(image, commit),
      base: base ?? '',
      packages: [...fromBase, ...(lockfile ? lockfilePackages(lockfile, spec.importer) : [])],
      created: new Date(this.#options.loop.clock.now()).toISOString(),
      signedOnMain: true,
    };
    // The registry's digest where the world makes its own, from the image's manifest, as a real build's is.
    built.digest = this.#options.world.publishImage(built) ?? built.digest;
    this.built.push(built);
    this.#onMain.add(`${image}@${built.digest}`);
    return built;
  }
}

/** An image's digest: the image's name and the commit, hashed, so the same build is the same digest in every run. */
export function imageDigest(image: string, commit: string): string {
  return `sha256:${createHash('sha256').update(`${image}\n${commit}`).digest('hex')}`;
}

/** The commit the last deploy pull request on `main` ran, for a group named so in its subject. */
export function lastDeployed(log: string[], words: string): string | undefined {
  const pattern = new RegExp(`^chore\\(deploy\\): run (.+ and )?${words} ([0-9a-f]{7,40}) `);
  for (const subject of log) {
    const sha = pattern.exec(subject)?.[2];
    if (sha) return sha;
  }
  return undefined;
}

/** `build.yml`'s `on.push.paths`, as patterns: `**` any depth, `*` within a folder. None read is every path. */
export function buildPaths(workflow: string | undefined): RegExp[] {
  if (!workflow) return [/./];
  const [document] = parseAllDocuments(workflow);
  const on = (document?.toJS() as { on?: { push?: { paths?: string[] } } } | undefined)?.on;
  const paths = on?.push?.paths;
  if (!Array.isArray(paths) || !paths.length) return [/./];
  return paths.map((glob) => {
    let pattern = '';
    for (let i = 0; i < glob.length; i++) {
      const c = glob[i] as string;
      if (c === '*' && glob[i + 1] === '*') {
        pattern += '.*';
        i++;
      } else if (c === '*') pattern += '[^/]*';
      else pattern += c.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    }
    return new RegExp(`^${pattern}$`);
  });
}

/** The image the Dockerfile's last stage runs on: the last `FROM` that names an image, not an earlier stage. */
export function runtimeBase(dockerfile: string): string | undefined {
  const stages = new Set<string>();
  let base: string | undefined;
  for (const line of dockerfile.split('\n')) {
    const [, from, as] = /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?\s*$/i.exec(line) ?? [];
    if (!from) continue;
    base = stages.has(from.toLowerCase()) ? base : from;
    if (as) stages.add(as.toLowerCase());
  }
  return base;
}

interface Importer {
  dependencies?: Record<string, { version: string }>;
  optionalDependencies?: Record<string, { version: string }>;
}
interface Snapshot {
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

/**
 * The packages `pnpm install --prod --filter <importer>...` puts in an image, from a lockfile (version 9): the importer's
 * dependencies, those of each workspace package it links, and every package they bring, by name and version, each
 * once. Development dependencies are not in an image, and are not here.
 */
export function lockfilePackages(lockfile: string, importer: string): Package[] {
  // pnpm 11 and later write a document of their own configuration's dependencies first.
  const documents = parseAllDocuments(lockfile).map((d) => d.toJS() as Record<string, unknown> | null);
  const main = documents.filter((d) => d && 'importers' in d).at(-1);
  const importers = (main?.importers ?? {}) as Record<string, Importer>;
  const snapshots = (main?.snapshots ?? {}) as Record<string, Snapshot>;
  const found = new Map<string, Package>();
  const seenImporters = new Set<string>();
  const seenKeys = new Set<string>();

  const visitKey = (key: string) => {
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    const at = key.replace(/\(.*$/, '');
    const split = at.lastIndexOf('@');
    if (split <= 0) return;
    const name = at.slice(0, split);
    const version = at.slice(split + 1);
    found.set(`${name}@${version}`, { name, version, purl: npmPurl(name, version) });
    const snapshot = snapshots[key];
    for (const [dep, v] of Object.entries({ ...snapshot?.dependencies, ...snapshot?.optionalDependencies }))
      visitKey(`${dep}@${v}`);
  };
  const visitImporter = (path: string) => {
    if (seenImporters.has(path)) return;
    seenImporters.add(path);
    const entry = importers[path];
    for (const [name, { version }] of Object.entries({ ...entry?.dependencies, ...entry?.optionalDependencies })) {
      if (version.startsWith('link:')) visitImporter(joinPath(path, version.slice('link:'.length)));
      else visitKey(`${name}@${version}`);
    }
  };
  visitImporter(importer);
  return [...found.values()];
}

/** A package's purl, as Syft writes one for npm: the scope's `@` escaped. */
export function npmPurl(name: string, version: string): string {
  return `pkg:npm/${name.replace(/^@/, '%40')}@${version}`;
}

/** A relative path from a workspace folder, as pnpm writes `link:` (`apps/factory` + `../../packages/store`). */
function joinPath(from: string, relative: string): string {
  const parts = from === '.' ? [] : from.split('/');
  for (const part of relative.split('/')) {
    if (part === '..') parts.pop();
    else if (part !== '.' && part) parts.push(part);
  }
  return parts.length ? parts.join('/') : '.';
}
