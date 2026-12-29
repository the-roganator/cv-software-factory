/**
 * A factory campaign's opening, kept and taken up again: the reset's push of the baseline, the scan it starts with no
 * state, and the scan dispatched after it, which every campaign that stands on the second scan runs alike, and which
 * is most of a short campaign's real time. The first campaign to run it keeps the simulation as it stands once the
 * second scan is in (`keep`), and each later one on the same ground starts from a copy (`take`), as if it had run it.
 *
 * What is kept is everything the opening changed: the fake GitHub's records and its bare repositories, the runner's
 * runs and Actions' caches, the world, the images built and the builds and Argo CD's syncs still under way, the stubbed
 * checks' counts, the workers' logs, the scan state's keys, and when each of the loop's entries was to run next (the
 * worker's poll, the fake GitHub's minute, each workflow's schedule, the baseline's build), so each keeps its time. A
 * campaign taking it up starts at the opening's own start, as the first did, so what the start writes (the level and
 * the line in the store, the cluster deploying `main`) is written at the same time, then moves the clock to where the
 * opening ended. It is kept only when nothing is under way but what those parts keep (no workflow run, no stubbed check
 * asleep, no canary), when the store holds nothing the opening wrote, and when no app workers run: otherwise the
 * campaign runs on without keeping it, and says why.
 *
 * Its key is everything the opening's outcome could depend on, so a kept one is never taken up where the code under
 * test or the simulation differs: the product's commit (the code under test on the baseline, its workflows and its
 * lockfile among it), the app's baseline, the recorded world's own bytes, every file of the harness's own code (the
 * fakes, the runner, the orchestrator, the core, the forge), the Mac's Node, git and mise tools the steps run, and
 * the campaign's settings that reach the opening. A change to any of them is another key, and another opening.
 *
 * Openings are kept in the state folder's `sim/openings/<key>/`, the newest few. Two campaigns starting at once on
 * the same ground run one opening between them: the first takes a lock and runs it, the others wait for it, for a
 * bounded time, and run their own if it does not come.
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import type { Database } from '../../../../../packages/store/test/postgres.ts';
import { STATE } from '../../bin/paths.ts';
import type { Scan, State } from '../../core/state.ts';
import type { SimBaseline } from '../baseline.ts';
import type { GitHubState } from '../github/github.ts';
import { filesUnder } from '../inputs.ts';
import { cloneTree, type Joined, type Resumed } from '../join.ts';
import { inUse, running, use } from '../live.ts';
import type { PendingBuild } from '../orchestrator/build.ts';
import type { ChecksState } from '../orchestrator/checks.ts';
import type { Cluster } from '../orchestrator/cluster.ts';
import type { LogLine } from '../orchestrator/logs.ts';
import type { BuiltImage } from '../orchestrator/needs.ts';
import type { Simulation } from '../orchestrator/simulation.ts';
import { macTools, type RunDetail } from '../runner/index.ts';
import { World, type WorldState } from '../world/world.ts';

/** Where openings are kept. */
export const OPENINGS = join(STATE, 'sim', 'openings');
/** How many are kept, the newest by when each was last taken up, beside those a running process reads: each is some 450 MB, most of it the bare repositories. */
const KEEP = 3;
/** How long a campaign waits for another's opening before it runs its own: longer than an opening takes, loaded. */
const WAIT_MS = 15 * 60_000;
/** How often it looks while it waits. */
const LOOK_MS = 2_000;
/** What is kept, and how: a kept opening of another shape is never read. */
const FORMAT = 1;

/** The harness's own code, every file of which is in the key: this folder's parent's. */
const HARNESS = join(import.meta.dirname, '../..');

/** What reaches the opening of the campaign's own settings. */
export interface OpeningSettings {
  contentSeenDaysAgo: number;
  level: string;
  line: string;
  /** The checks' rules, with their predicates' source, as the stubbed checks of the opening answer by them. */
  checks: unknown;
}

/** What the campaign's own state took from the opening, and the lines it said of it. */
export interface OpeningOutcome {
  resetAt: string;
  reset: NonNullable<State['reset']>;
  scan0: Scan;
  scan1: Scan;
  said: string[];
}

/** An opening as it is kept. */
interface Kept {
  format: number;
  /** The virtual time the opening started at, and the one it ended at. */
  start: number;
  at: number;
  stateKeys: [string, Buffer][];
  github: GitHubState;
  runs: RunDetail[];
  world: WorldState;
  built: BuiltImage[];
  builds: PendingBuild[];
  syncs: ReturnType<Cluster['pending']>;
  checks: ChecksState;
  logs: LogLine[];
  beat: { name: string; at: number }[];
  outcome: OpeningOutcome;
}

/** An opening to take up: what the campaign starts its simulation with, and what it does once it has. */
export interface Taken {
  key: string;
  start: number;
  stateKeys: Map<string, Buffer>;
  world: (clock: { now(): number }) => World;
  resume: Resumed;
  outcome: OpeningOutcome;
  /** Puts back what the simulation's own parts held, and moves its clock, and the store's, to the opening's end. */
  into(simulation: Simulation): Promise<void>;
}

/** The key of an opening: every input its outcome could depend on, hashed (see the module's doc). */
export function openingKey(baseline: SimBaseline, appCommit: string, world: string, settings: OpeningSettings): string {
  const hash = createHash('sha256');
  const add = (label: string, value: string | Buffer) => hash.update(`${label}\0`).update(value).update('\0');
  add('format', String(FORMAT));
  add('product', baseline.commit);
  add('baseline', baseline.baselineCommit);
  add('app', appCommit);
  for (const file of ['world.json', 'record.json'])
    if (existsSync(join(world, file))) add(file, readFileSync(join(world, file)));
  for (const file of filesUnder(HARNESS)) add(relative(HARNESS, file), readFileSync(file));
  add('node', process.version);
  add('git', execFileSync('git', ['--version'], { encoding: 'utf8' }));
  add('tools', macTools(baseline.factory).join('\n'));
  add('settings', JSON.stringify(settings));
  return hash.digest('hex').slice(0, 16);
}

/** The checks' rules as the key reads them: their predicates by their source. */
export function rulesText(rules: unknown): unknown {
  return JSON.parse(JSON.stringify(rules ?? [], (_, value) => (typeof value === 'function' ? String(value) : value)));
}

/**
 * The opening for a key: taken up where one is kept, or, where another campaign is running it, once it is kept. Where
 * none is, and none is running, this campaign is to run it, and holds the lock until it keeps it or gives up
 * (`Lock.release`).
 */
export async function findOpening(key: string, say: (line: string) => void): Promise<Taken | Lock> {
  const dir = join(OPENINGS, key);
  const lock = `${dir}.lock`;
  const deadline = performance.now() + WAIT_MS;
  // Before it is looked for, so another campaign's prune leaves it while this one copies it.
  use(dir);
  let waited = false;
  for (;;) {
    if (existsSync(join(dir, 'ready'))) return take(key, dir);
    mkdirSync(OPENINGS, { recursive: true });
    try {
      mkdirSync(lock);
      writeFileSync(join(lock, 'pid'), String(process.pid));
      return new Lock(lock);
    } catch {
      // Another has it, unless it has gone without letting go.
      if (stale(lock)) {
        rmSync(lock, { recursive: true, force: true });
        continue;
      }
    }
    if (performance.now() >= deadline) {
      say(`no opening kept after ${WAIT_MS / 60_000} minutes of waiting for another campaign's: running its own`);
      return new Lock(undefined);
    }
    if (!waited) say(`waiting for another campaign's opening (${key})`);
    waited = true;
    await new Promise((resolve) => setTimeout(resolve, LOOK_MS));
  }
}

/** A lock whose process is not running, or which has stood for longer than any opening takes. */
function stale(lock: string): boolean {
  try {
    const pid = Number(readFileSync(join(lock, 'pid'), 'utf8'));
    if (Date.now() - statSync(lock).mtimeMs > WAIT_MS) return true;
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** This campaign's hold on running an opening, let go of once it is kept or will not be. */
export class Lock {
  readonly #path: string | undefined;

  constructor(path: string | undefined) {
    this.#path = path;
  }

  release(): void {
    if (this.#path) rmSync(this.#path, { recursive: true, force: true });
  }
}

/** Reads a kept opening, and marks it taken now, so the newest kept are the ones in use. */
function take(key: string, dir: string): Taken {
  const kept = deserialize(readFileSync(join(dir, 'kept.bin'))) as Kept;
  if (kept.format !== FORMAT) throw new Error(`The opening in ${dir} is of another format.`);
  writeFileSync(join(dir, 'ready'), new Date().toISOString());
  const worldDir = readFileSync(join(dir, 'world'), 'utf8');
  return {
    key,
    start: kept.start,
    stateKeys: new Map(kept.stateKeys),
    world: (clock) => World.restored(worldDir, kept.world, clock),
    resume: { github: kept.github, runs: kept.runs, git: join(dir, 'git'), caches: join(dir, 'caches') },
    outcome: kept.outcome,
    into: async (simulation) => {
      simulation.build.takeUp(kept.built, kept.builds);
      simulation.cluster.takeUp(kept.syncs);
      simulation.checks.restore(kept.checks);
      simulation.logs.lines.splice(0, simulation.logs.lines.length, ...kept.logs);
      await simulation.loop.moveTo(kept.at);
      simulation.loop.resume(kept.beat);
    },
  };
}

/** Why an opening cannot be kept as the simulation stands, or undefined when it can. */
export function unkeepable(simulation: Simulation, storeBefore: string, storeNow: string): string | undefined {
  if (simulation.app) return "the app's workers run, whose state is not kept";
  const busy = simulation.loop.busy;
  if (busy.length) return `work is under way: ${busy.join(', ')}`;
  // What is waiting must be a repeating entry, or a build or a sync under way, which those parts keep.
  let syncs: string[];
  try {
    syncs = simulation.cluster.pending().syncs.map((sync) => sync.name);
  } catch (error) {
    return (error as Error).message;
  }
  const kept = new Set([...simulation.build.pending().map((build) => build.name), ...syncs]);
  const waiting = simulation.loop.pending().filter((entry) => !entry.repeats && !kept.has(entry.name));
  if (waiting.length) return `the loop has ${waiting.map((e) => e.name).join(', ')} still to run`;
  if (storeBefore !== storeNow) return 'the opening wrote to the store, which is not kept';
  return undefined;
}

/**
 * Every table of the store with its rows' count, as one line each: what the opening must leave as the simulation's
 * start left it, as the store is not kept.
 */
export async function storeCounts(store: Database): Promise<string> {
  const tables = await store.owner<{ schema: string; name: string }[]>`
    select table_schema as schema, table_name as name from information_schema.tables
    where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')
    order by 1, 2`;
  const lines: string[] = [];
  for (const { schema, name } of tables) {
    const [row] = await store.owner<
      { n: string }[]
    >`select count(*)::text as n from ${store.owner(schema)}.${store.owner(name)}`;
    lines.push(`${schema}.${name} ${row?.n}`);
  }
  return lines.join('\n');
}

/**
 * Keeps the opening as the simulation stands, for later campaigns on the same key: written beside where it goes, then
 * put in place whole, so a campaign never reads half of one.
 */
export function keep(
  key: string,
  simulation: Simulation,
  joined: Joined,
  world: string,
  start: number,
  stateKeys: Map<string, Buffer>,
  outcome: OpeningOutcome,
): void {
  const dir = join(OPENINGS, key);
  if (existsSync(join(dir, 'ready'))) return;
  const building = `${dir}.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    mkdirSync(building, { recursive: true });
    cloneTree(join(joined.root, 'git'), join(building, 'git'));
    cloneTree(joined.runner.cacheFolder, join(building, 'caches'));
    const kept: Kept = {
      format: FORMAT,
      start,
      at: simulation.clock.now(),
      stateKeys: [...stateKeys],
      github: joined.github.snapshot(),
      runs: joined.runner.snapshot(),
      world: joined.world.snapshot(),
      built: simulation.build.built,
      builds: simulation.build.pending(),
      syncs: simulation.cluster.pending(),
      checks: simulation.checks.snapshot(),
      logs: simulation.logs.lines,
      beat: simulation.loop.pending().map((entry) => ({ name: entry.name, at: entry.at })),
      outcome,
    };
    writeFileSync(join(building, 'kept.bin'), serialize(kept));
    writeFileSync(join(building, 'world'), world);
    writeFileSync(join(building, 'ready'), new Date().toISOString());
    rmSync(dir, { recursive: true, force: true });
    renameSync(building, dir);
  } finally {
    rmSync(building, { recursive: true, force: true });
  }
  prune();
}

/**
 * Takes away all but the newest kept openings, by when each was last kept or taken up, and never one a running process
 * reads: a campaign copies the one it takes up as it starts. Each goes by a rename first, so none is found half gone.
 */
export function prune(openings = OPENINGS, live?: string): void {
  for (const name of readdirSync(openings)) {
    const pid = /\.(\d+)\.pruning$/.exec(name)?.[1];
    if (pid && !running(Number(pid))) rmSync(join(openings, name), { recursive: true, force: true });
  }
  const kept = readdirSync(openings)
    .filter((name) => /^[0-9a-f]{16}$/.test(name))
    .flatMap((name) => {
      const at = statSync(join(openings, name, 'ready'), { throwIfNoEntry: false })?.mtimeMs;
      return at === undefined ? [] : [{ dir: join(openings, name), at }];
    })
    .sort((a, b) => b.at - a.at);
  for (const { dir } of kept.slice(KEEP)) {
    if (inUse(dir, live)) continue;
    const going = join(openings, `.${basename(dir)}.${process.pid}.pruning`);
    try {
      renameSync(dir, going);
    } catch (error) {
      // Another campaign is taking it away.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    rmSync(going, { recursive: true, force: true });
  }
}
