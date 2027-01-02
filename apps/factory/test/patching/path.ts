/**
 * One scan's findings carried the whole way a move of the app's goes, each step given what the step before it made and
 * nothing written by hand between them: the scan's judgement and its moves (deadlines.ts, moves.ts), the state it seals
 * and the pins job opens (state.ts, read-moves.ts), the job's groups and its making of each (scripts/pins.ts's
 * `groupsOf` and `makeGroup`: github/made.ts's `stepOf`, the runner's pin step on a checkout, apps/runner/src/pins.ts,
 * and `strays` on what it wrote), or for a pin's line alone the pin watch's edit (scripts/move.ts's `edit`), and the
 * review gate's making of the same moves again on main (`proveMove`).
 * Only the ends are a test's: the findings and targets, in the shapes the scan hands on (`deadlines.json`), the
 * registries' answers, and pnpm, which the derivation runs (scripts/derive.ts's `deriveOn`, done here as it does it).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Derivation } from '../../../../scripts/derive.ts';
import type { Undone } from '../../../../scripts/derive-in-sandbox.ts';
import { edit, proveMove } from '../../../../scripts/move.ts';
import { type Derive, groupsOf, makeGroup } from '../../../../scripts/pins.ts';
import { refusalOf, type Move as StepMove, writePins } from '../../../runner/src/pins.ts';
import { groupKey, groupOf, madeByStep, PULL_LANES, riding } from '../../src/github/made.ts';
import { APP_REPOSITORY as APP } from '../../src/repositories.ts';
import { assess, type Sources, stateOf, verdict } from '../../src/vulnerabilities/deadlines.ts';
import { targetText } from '../../src/vulnerabilities/fixes.ts';
import { type Context, type Move, moves, movesFile } from '../../src/vulnerabilities/moves.ts';
import { movesOf, type ReadMove, type ScanRun, sealedDay } from '../../src/vulnerabilities/read-moves.ts';
import type { Finding } from '../../src/vulnerabilities/sarif.ts';
import type { Handoff, ReadTarget, TrivyReport } from '../../src/vulnerabilities/scan.ts';
import { newKey, open, readKey, seal } from '../../src/vulnerabilities/state.ts';
import { FILES } from './app-checkout.ts';

/** The app's checkout the path runs on, written once to a folder of its own (app-checkout.ts). */
export const CHECKOUT = mkdtempSync(join(tmpdir(), 'app-checkout-'));
for (const [path, text] of Object.entries(FILES)) {
  mkdirSync(dirname(join(CHECKOUT, path)), { recursive: true });
  writeFileSync(join(CHECKOUT, path), text);
}
export const fileOf = (path: string): string | undefined => FILES[path];

export const NOW = Date.parse('2026-11-15T05:00:00Z');
const RUN: ScanRun = {
  id: 4242,
  event: 'schedule',
  conclusion: 'success',
  headSha: 'a'.repeat(40),
  updatedAt: '2026-11-15T05:10:00Z',
  url: 'https://github.invalid/run/4242',
};

/** What the registries answer, for the scan and for the pin step alike: one world, so the two cannot disagree. */
export interface World {
  /** Each image repository's tags. */
  tags?: Record<string, string[]>;
  /** The index digest of `<repository>:<tag>`. */
  digests?: Record<string, string>;
  /** The images, by `<repository>:<tag>`, that give no time they were made, as a reproducible build's gives 1970. */
  undated?: string[];
  /** What a newer image still has, by `<repository>:<tag>`: nothing where it is not named. */
  remains?: Record<string, { package: string; advisory: string }[]>;
  /** Node's releases, newest first, as nodejs.org's index lists them. */
  node?: { version: string; date: string }[];
  /** The Node release the image at `<repository>@<digest>` runs, as its configuration's `NODE_VERSION` says. */
  runs?: Record<string, string>;
  /** When npm published `<name>@<version>`. */
  published?: Record<string, string>;
  /** pnpm's update of the checkout's lockfile: each `<name>@<from>` it moves, to what. A copy not named stays. */
  pnpm?: Record<string, string>;
}

/**
 * An image that runs a Node release, as the registry serves it for the pin step: a configuration that names the release
 * (`NODE_VERSION`) and a manifest that names that configuration, each at the digest of its bytes.
 */
function nodeImage(repository: string, release: string) {
  const sha = (bytes: Buffer) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const config = Buffer.from(JSON.stringify({ config: { Env: [`NODE_VERSION=${release}`] } }));
  const manifest = Buffer.from(JSON.stringify({ repository, config: { digest: sha(config) }, layers: [] }));
  return { digest: sha(manifest), manifest, config: { digest: sha(config), bytes: config } };
}

/** The digest of an image that runs a Node release, for a world's `digests` and `runs`. */
export const runningNode = (repository: string, release: string) => nodeImage(repository, release).digest;

const digestIn = (world: World, repository: string, tag: string) => {
  const digest = world.digests?.[`${repository}:${tag}`];
  if (!digest) throw new Error(`${repository}:${tag}: the test's world has no such image`);
  return digest;
};

/** A reference's repository and tag, its digest left off: `node:24-alpine@sha256:…` is `node` and `24-alpine`. */
function split(reference: string) {
  const [named = ''] = reference.split('@');
  const at = named.lastIndexOf(':');
  return at > named.lastIndexOf('/')
    ? { repository: named.slice(0, at), tag: named.slice(at + 1) }
    : { repository: named, tag: '' };
}

function sourcesOf(world: World): Sources {
  return {
    versions: async (name) => ({
      versions: Object.entries(world.published ?? {}).flatMap(([at, published]) =>
        at.startsWith(`${name}@`) ? [{ version: at.slice(name.length + 1), published }] : [],
      ),
    }),
    releases: async () => world.node ?? [],
    tags: async (repository) => world.tags?.[repository] ?? [],
    async image(reference): Promise<TrivyReport> {
      const { repository, tag } = split(reference);
      return {
        Metadata: {
          ImageID: 'sha256:image',
          ImageConfig: {
            created: world.undated?.includes(`${repository}:${tag}`) ? '1970-01-01T00:00:00Z' : '2026-11-12T00:00:00Z',
          },
        },
        Results: [
          {
            Class: 'os-pkgs',
            Type: 'unknown',
            Vulnerabilities: (world.remains?.[`${repository}:${tag}`] ?? []).map((each) => ({
              PkgName: each.package,
              VulnerabilityID: each.advisory,
            })),
          },
        ],
      };
    },
    async digest(reference) {
      const { repository, tag } = split(reference);
      return digestIn(world, repository, tag);
    },
    async manifests(reference) {
      const { repository, tag } = split(reference);
      return { digest: digestIn(world, repository, tag), platforms: [] };
    },
    chartVersions: async () => [],
    render: async () => '',
    toolReleases: async () => [],
    tool: async () => undefined,
    k3s: async () => undefined,
    node: async (image, digest) => world.runs?.[`${image}@${digest}`],
    file: fileOf,
    alerts: async () => [],
  };
}

/** The registries as the pin step asks them: each image's manifest by its tag, nodejs.org's index and checksums. */
function getOf(world: World) {
  return async (url: string, init?: RequestInit): Promise<Response> => {
    if (url === 'https://nodejs.org/dist/index.json') return Response.json(world.node ?? []);
    const sums = /^https:\/\/nodejs\.org\/dist\/v([^/]+)\/SHASUMS256\.txt$/.exec(url);
    if (sums) {
      const from = /^node\s*=\s*"([^"]+)"/m.exec(fileOf('mise.toml') ?? '')?.[1] ?? '';
      const names = [...(fileOf('mise.lock') ?? '').matchAll(/nodejs\.org\/dist\/v[^/"]+\/([^/"]+)"/g)].map((m) =>
        (m[1] as string).replaceAll(from, sums[1] as string),
      );
      return new Response(names.map((name) => `${'e'.repeat(64)}  ${name}`).join('\n'));
    }
    // An image at a digest, read for the Node it runs (`nodeImage`): its manifest, and its configuration.
    const read = /^https:\/\/([^/]+)\/v2\/(.+)\/(manifests|blobs)\/(sha256:[0-9a-f]{64})$/.exec(url);
    if (read && init?.method !== 'HEAD') {
      const [, host, path, kind, digest] = read as unknown as [string, string, string, string, string];
      const repository = host === 'registry-1.docker.io' ? path.replace(/^library\//, '') : `${host}/${path}`;
      for (const [at, release] of Object.entries(world.runs ?? {})) {
        if (!at.startsWith(`${repository}@`)) continue;
        const image = nodeImage(repository, release);
        if (kind === 'manifests' && at === `${repository}@${digest}`)
          return new Response(new Uint8Array(image.manifest));
        if (kind === 'blobs' && image.config.digest === digest) return new Response(new Uint8Array(image.config.bytes));
      }
      return new Response(null, { status: 404 });
    }
    const manifest = /^https:\/\/([^/]+)\/v2\/(.+)\/manifests\/([^/]+)$/.exec(url);
    if (manifest) {
      const [, host, path, tag] = manifest as unknown as [string, string, string, string];
      const repository = host === 'registry-1.docker.io' ? path.replace(/^library\//, '') : `${host}/${path}`;
      // A tag's digest; and, asked for by a digest, that digest where a tag of the repository serves it.
      const digest = /^sha256:[0-9a-f]{64}$/.test(tag)
        ? Object.entries(world.digests ?? {}).find(([at, its]) => at.startsWith(`${repository}:`) && its === tag)?.[1]
        : world.digests?.[`${repository}:${tag}`];
      return digest
        ? new Response(null, { headers: { 'docker-content-digest': digest } })
        : new Response(null, { status: 404 });
    }
    return new Response(null, { status: 404 });
  };
}

/** The app's checkout in a folder of its own, committed, as the pins job checks out the commit the scan read. */
function checkedOut(): string {
  const dir = mkdtempSync(join(tmpdir(), 'path-'));
  cpSync(CHECKOUT, dir, { recursive: true });
  const git = gitIn(dir);
  git('init', '--quiet');
  git('add', '--all');
  git('commit', '--quiet', '--message', 'base');
  return dir;
}

const gitIn =
  (dir: string) =>
  (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args], { cwd: dir, encoding: 'utf8' });

/**
 * The derivation as scripts/derive.ts's `deriveOn` makes it, with the world's registries and pnpm: each move made on
 * what the ones before it wrote and committed, a refused one undone alone, and every file that then differs given.
 */
const deriveIn =
  (world: World) => async (dir: string, steps: readonly StepMove[], derivation?: Pick<Derivation, 'refused'>) => {
    const git = gitIn(dir);
    const base = git('rev-parse', 'HEAD').trim();
    const tools = {
      // `pnpm update <name>[@<to>]`: every copy of the package it was asked for, and no other package.
      pnpm: async (at: string, args: string[]) => {
        let lock = readFileSync(join(at, 'pnpm-lock.yaml'), 'utf8');
        for (const [from, to] of Object.entries(world.pnpm ?? {})) {
          const name = from.slice(0, from.lastIndexOf('@'));
          if (!args.some((arg) => arg === name || arg.startsWith(`${name}@`))) continue;
          const was = from.slice(name.length + 1);
          lock = lock
            .replaceAll(`${from}:`, `${name}@${to}:`)
            .replaceAll(`${name}: ${was}`, `${name}: ${to}`)
            // A manifest's copy, in its importer.
            .replace(new RegExp(`(\\n {6}${name}:\\n {8}specifier: \\S+\\n {8}version: )${was}\\n`), `$1${to}\n`);
        }
        writeFileSync(join(at, 'pnpm-lock.yaml'), lock);
      },
      get: getOf(world),
      aside: mkdtempSync(join(tmpdir(), 'aside-')),
      now: NOW,
    };
    for (const step of steps) {
      try {
        await writePins(dir, step, tools);
      } catch (error) {
        if (!derivation?.refused) throw error;
        git('reset', '--quiet', '--hard');
        git('clean', '-fdq');
        derivation.refused(step, error);
        continue;
      }
      git('add', '--all');
      git('commit', '--quiet', '--allow-empty', '--no-verify', '--message', 'move');
    }
    const paths = git('diff', '--name-only', base, 'HEAD').split('\n').filter(Boolean);
    return new Map(paths.map((path) => [path, readFileSync(join(dir, path), 'utf8')]));
  };

/**
 * The derivation as the pins job asks for it (scripts/derive-in-sandbox.ts's `derived`): on a checkout of its own,
 * with each refused move named by its place and in the step's words.
 */
const deriveApart =
  (world: World): Derive =>
  async ({ moves }) => {
    const refused: Undone[] = [];
    const files = await deriveIn(world)(checkedOut(), moves, {
      refused: (move, error) =>
        refused.push({ index: moves.indexOf(move), words: (error as Error).message, ...refusalOf(error) }),
    });
    return { files, refused, asked: new Map() };
  };

/** How far one move got, and what each step made of it. */
export interface Carried {
  /** The scan's move, as `moves.json` gives it to anyone. */
  move: { name: string; from: string; to: string; lane: string; pins: string[] };
  /** The files its group wrote, by the pin step or the pin watch's edit, or why it was not made. */
  wrote?: string[];
  refused?: string;
  /** Why the review gate, making the group again on main, did not pass it. */
  gate?: string;
  /**
   * Set when the pins the step wrote leave the build stage's Node and mise.toml's apart, which the app's own check
   * (its test/node-pins.test.ts) fails on: the pull request opens with a required check it cannot pass.
   */
  nodeApart?: string;
  /**
   * Where it ends: an issue's or nothing's (its lane); not ridden today (a routine update in a group with a fix); refused
   * by the pin step, by `strays` or by the pin watch's edit; refused by the review gate; or passed as `move` or `major`.
   */
  ends: 'issue' | 'rides later' | 'refused' | 'gate' | 'move' | 'major';
}

/**
 * The scan's findings, carried: one entry for each move the scan makes of them, in `moves.json`'s order.
 *
 * `routine` is the day's routine updates, each a move written by hand to the scan's shape for one (no result, nothing
 * cleared, no deadline, a target): they are listed after the findings' moves, as the scan lists them, and carried
 * from there on by each step's own code as a finding's move is.
 */
export async function carry(
  findings: Finding[],
  targets: ReadTarget[],
  world: World,
  routine: Move[] = [],
): Promise<Carried[]> {
  // The scan: its judgement, its moves, `moves.json` and the state, sealed and opened as the pins job opens it.
  const handoff: Handoff = {
    repository: APP,
    started: new Date(NOW - 600_000).toISOString(),
    cache: '/nowhere',
    findings,
    excepted: [],
    targets,
  };
  // The scan a wait before, whose first sight of each image's digest this one reads, so content first seen then has
  // waited: no one scan can show the end of a wait, and the path is from a fix that is listed. Of it the state keeps
  // the sightings alone, so each finding is new today as with no state.
  const earlier = NOW - 7 * 86_400_000;
  const before = await assess(
    { ...handoff, started: new Date(earlier - 600_000).toISOString() },
    sourcesOf(world),
    earlier,
  );
  const empty = sealedDay(movesFile([], { repository: APP, now: earlier }), [], [], []);
  const sighted = stateOf(APP, 'before', [], [], empty, before.sightings.kept(false));
  const sources: Sources = { ...sourcesOf(world), state: async () => ({ state: sighted }) };
  const judged = await assess(handoff, sources, NOW);
  const context: Context = { repository: APP, now: NOW };
  const found = moves(judged.judged, context);
  const list = [...found, ...routine];
  const { counts, bySeverity } = verdict(judged.rows, false, found);
  const run = String(RUN.id);
  const written = movesFile(list, context, run, [], counts, bySeverity);
  const day = sealedDay(written, list, [], judged.judged);
  const state = stateOf(
    APP,
    run,
    judged.rows,
    judged.judged.map((each) => each.finding),
    day,
  );
  const key = readKey(newKey());
  const opened = movesOf(RUN, open(seal(state, key), key, APP, run), key);
  const read = opened.moves;
  const scanned = opened.file?.scanned;

  const out: Carried[] = read.map((each, index) => {
    const move = list[index];
    const shown = written.moves[index];
    if (!move || !shown) throw new Error(`no move ${index + 1}`);
    return {
      move: {
        name: move.lockfile ? `${move.name} (withheld)` : shown.name,
        from: move.from,
        to: move.to ? targetText(move.to) : '',
        lane: shown.lane,
        pins: shown.pins.map((pin) => pin.file),
      },
      ends: PULL_LANES.has(each.lane) ? 'rides later' : 'issue',
    };
  });
  const of = (index: number) => out[read.findIndex((each) => each.index === index)] as Carried;
  const derive = deriveIn(world);
  const prove = async (ridden: readonly ReadMove[], changed: ReadonlyMap<string, string>) => {
    const text = (path: string) => changed.get(path) ?? fileOf(path) ?? '';
    const built = /^FROM node:(\d+\.\d+\.\d+)-/m.exec(text('Dockerfile'))?.[1];
    const pinned = /^node\s*=\s*"([^"]+)"/m.exec(text('mise.toml'))?.[1];
    // The review gate makes the same moves again on main, and compares.
    const proved = await proveMove(
      [...changed].map(([path, head]) => ({
        path,
        status: 'M',
        modes: ['100644', '100644'],
        base: fileOf(path),
        head,
      })),
      ridden,
      { base: fileOf, derive: (steps) => derive(checkedOut(), steps), scanned },
    );
    for (const each of ridden)
      Object.assign(of(each.index), {
        wrote: [...changed.keys()],
        ...(built !== pinned
          ? { nodeApart: `the Dockerfile builds on Node ${built} and mise.toml pins ${pinned}` }
          : {}),
        ...('rule' in proved
          ? { ends: proved.rule }
          : { ends: 'gate', gate: 'reason' in proved ? proved.reason : proved.none }),
      });
  };

  // The pins job: each group the pin step makes, on the commit the scan read.
  for (const group of groupsOf(read).values()) {
    let made: Awaited<ReturnType<typeof makeGroup>>;
    try {
      made = await makeGroup(checkedOut(), group, deriveApart(world), NOW);
    } catch (error) {
      // `strays`: the step wrote a file its moves do not, and nothing of the day is made.
      for (const each of group) Object.assign(of(each.index), { ends: 'refused', refused: (error as Error).message });
      continue;
    }
    for (const each of made.refused) Object.assign(of(each.move), { ends: 'refused', refused: each.reason });
    const ridden = group.filter((each) => made.moves.includes(each.index));
    if (ridden.length) await prove(ridden, new Map(made.changed.map((each) => [each.path, each.text])));
  }
  // The pin watch's edits of a pin's line, each group by the watch's own edit (scripts/move.ts's `edit`).
  const edits = new Map<string, ReadMove[]>();
  for (const move of riding(read).filter((each) => !madeByStep(each))) {
    const key = groupKey(groupOf(move));
    edits.set(key, [...(edits.get(key) ?? []), move]);
  }
  for (const group of edits.values()) {
    const edited = edit(group, fileOf, scanned);
    if ('reason' in edited)
      for (const each of group) Object.assign(of(each.index), { ends: 'refused', refused: edited.reason });
    else await prove(group, edited.files);
  }
  return out;
}
