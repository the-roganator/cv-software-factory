#!/usr/bin/env node
/**
 * Whether the simulation fails on a fault it should catch. Each mutant under `mutants/` is a fault put in the patching
 * code on purpose (a past fix put back, or a guard taken out), as a patch against the checkout the simulation runs (the
 * baseline with the code under test on it, so the copies' names), with a header that says what it breaks and which
 * tests must fail on it:
 *
 *     Fault: <what the code then does wrong>
 *     Tests: <the tests the run is of, as SIM_ONLY takes them>
 *     Catches: <the tests whose line must read FAIL, as the run prints them>
 *     Missed: <only where no test of the simulation catches it: why, and what holds it instead>
 *
 * For each mutant named, or every one, it puts the patch on top of the code under test (`baseline.ts`'s `SIM_MUTANT`),
 * runs the scenario of those tests (`scenarios/only.test.ts`, or for an app's the file of their own, `run.ts`'s `OWN`),
 * and reads each test's line. A mutant is caught when every
 * test it names under `Catches` fails, and missed when one of them passes: a filter that passes broken code. It is run
 * by hand, minutes a mutant, not by `make check`:
 *
 *     node .claude/skills/patching-harness/sim/mutants.ts [--jobs <n>] [<mutant>...]
 *     node .claude/skills/patching-harness/sim/mutants.ts --list
 *
 * Every patch chosen is tried first on the checkout the simulation runs, and where any does not apply the command names
 * them all and runs none. It exits non-zero unless every mutant was caught, or missed
 * where its header says it is; one that could not be set up is said, and
 * the others still run. The mutants share one Postgres, the command's own (or `TEST_DATABASE_URL`'s): vitest leaves its
 * container behind when a signal ends it, so the command, stopped by one, ends its runs and removes the container itself.
 *
 * A mutant's checkout is removed once its run ends, by the run that made it; one a run found made is another's, which
 * may still be running on it, and is left.
 */
import { spawn, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { constants } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { startPostgres } from '../../../../packages/store/test/postgres.ts';
import { TESTS, testIds } from '../core/catalogue.ts';
import { CHECKOUT, simBaseline } from './baseline.ts';
import { isVoid } from './inputs.ts';
import { OWN } from './run.ts';

const MUTANTS = join(import.meta.dirname, 'mutants');
const SCENARIOS = join(import.meta.dirname, 'scenarios');
const SCENARIO = join(SCENARIOS, 'only.test.ts');

/**
 * The scenario a mutant's tests run in: the factory's campaign of them (`scenarios/only.test.ts`), as a factory test
 * runs by `SIM_ONLY`; or, for tests no factory campaign runs (an app's, N8b and N8c), the one file of their own they
 * share (`OWN`). Undefined where they are neither.
 */
export function scenarioOf(tests: readonly string[]): string | undefined {
  const ids = tests.flatMap((id) => testIds(id));
  if (ids.every((id) => TESTS.find((t) => t.id === id)?.campaign === 'factory')) return SCENARIO;
  const own = [...new Set(ids.map((id) => OWN[id]))];
  return own.length === 1 && own[0] ? join(SCENARIOS, own[0]) : undefined;
}
/**
 * The longest a mutant's run may take, in real time. A campaign of a few tests takes minutes, but a mutant that lets
 * through what must be held leaves its run watching to the limit of its virtual time, which on a busy machine is more
 * than vitest's own limit for a scenario: the run is given this, so it ends in its verdicts.
 */
const RUN_LIMIT_MS = 45 * 60_000;

/** How long a stopped run is given to end before it is killed. */
const GRACE_MS = 10_000;

export interface Mutant {
  name: string;
  path: string;
  fault: string;
  tests: string[];
  catches: string[];
  /** Why no test of the simulation catches it, where none does: it must then be missed. */
  missed?: string;
}

export interface Outcome {
  mutant: Mutant;
  /**
   * `caught`: every test under `Catches` failed; `missed`: one passed; `no verdict`: the run gave no line for one,
   * or was void;
   * `not run`: the mutant could not be set up.
   */
  result: 'caught' | 'missed' | 'no verdict' | 'not run';
  /** Each test's line, as the run printed it. */
  lines: string[];
  realMs: number;
  /** The end of the run's output, where it gave no line for a test it should have; or why it was not run. */
  tail?: string;
}

const list = (text: string | undefined) =>
  (text ?? '')
    .split(',')
    .map((each) => each.trim())
    .filter(Boolean);

/** A mutant's header, read from the lines before its diff. */
export function readMutant(path: string, text: string): Mutant {
  const header = text.slice(0, Math.max(0, text.indexOf('diff --git ')));
  const field = (name: string) => new RegExp(`^${name}: *(.+)$`, 'm').exec(header)?.[1]?.trim();
  const name = path.replace(/^.*\//, '').replace(/\.patch$/, '');
  const fault = field('Fault');
  const tests = list(field('Tests'));
  const catches = list(field('Catches'));
  if (!fault || !tests.length || !catches.length || !text.includes('diff --git '))
    throw new Error(`The mutant ${name} needs a Fault, Tests and Catches line, then its diff.`);
  const missed = field('Missed');
  return { name, path, fault, tests, catches, ...(missed ? { missed } : {}) };
}

/** Each test's line in a run's output (`core/verdict.ts`'s `printed`), by its id. */
export function linesOf(output: string): Map<string, { mark: string; line: string }> {
  const lines = new Map<string, { mark: string; line: string }>();
  for (const line of output.split('\n')) {
    const found = /^(\S+) +(PASS|FAIL|NOT RUN|NO VERDICT) +/.exec(line);
    if (found) lines.set(found[1] as string, { mark: found[2] as string, line: line.trimEnd() });
  }
  return lines;
}

/** Whether a mutant was caught, from its run's lines. */
export function judged(mutant: Mutant, lines: Map<string, { mark: string }>): Outcome['result'] {
  const marks = mutant.catches.map((id) => lines.get(id)?.mark);
  if (marks.some((mark) => mark === 'PASS')) return 'missed';
  if (marks.every((mark) => mark === 'FAIL')) return 'caught';
  return 'no verdict';
}

/** The patches that do not apply to a checkout's files as they stand, each with git's reason. */
export function unapplied(patches: readonly Pick<Mutant, 'name' | 'path'>[], checkout: string) {
  return patches.flatMap(({ name, path }) => {
    const tried = spawnSync('git', ['apply', '--check', '--whitespace=nowarn', path], {
      cwd: checkout,
      encoding: 'utf8',
    });
    return tried.status === 0 ? [] : [{ name, why: (tried.stderr || String(tried.error ?? '')).trim() }];
  });
}

/**
 * Runs a command to its end and gives its output. It leads a process group of its own, so that on `stop`, or past
 * `limitMs`, all it started in that group ends with it: asked to first, and killed `graceMs` later.
 */
export function runGroup(
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; limitMs: number; stop: AbortSignal; graceMs?: number },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const signal = (name: NodeJS.Signals) => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, name);
      } catch {
        // The group has ended.
      }
    };
    let killer: NodeJS.Timeout | undefined;
    const end = () => {
      signal('SIGTERM');
      killer ??= setTimeout(() => signal('SIGKILL'), options.graceMs ?? GRACE_MS);
    };
    const limit = setTimeout(end, options.limitMs);
    const settled = () => {
      clearTimeout(limit);
      clearTimeout(killer);
      options.stop.removeEventListener('abort', end);
    };
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      out += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      err += chunk;
    });
    child.on('error', (error) => {
      settled();
      reject(error);
    });
    child.on('close', () => {
      settled();
      resolve(`${out}\n${err}`);
    });
    if (options.stop.aborted) end();
    else options.stop.addEventListener('abort', end, { once: true });
  });
}

/** Whether a mutant ended as its header says: caught, or missed where it gives why no test catches it. */
export const asExpected = ({ mutant, result }: Outcome): boolean => result === (mutant.missed ? 'missed' : 'caught');

/** One mutant's run, on the command's Postgres. It throws where the mutant cannot be set up. */
async function run(mutant: Mutant, databaseUrl: string, stop: AbortSignal): Promise<Outcome> {
  const scenario = scenarioOf(mutant.tests);
  if (!scenario) throw new Error(`The mutant ${mutant.name}'s tests run in no one scenario.`);
  const began = performance.now();
  const madeAfter = Date.now();
  // The checkout made here, once, so what stops it being made says so before vitest starts.
  const baseline = simBaseline({ mutant: mutant.path });
  const ready = Date.parse(readFileSync(join(baseline.productRoot, '.git', 'sim-ready'), 'utf8').trim());
  const ours = ready >= madeAfter;
  const limit = RUN_LIMIT_MS - 60_000;
  const vitest = ['exec', 'vitest', 'run', '--project', 'simulation'];
  try {
    const output = await runGroup('pnpm', [...vitest, `--testTimeout=${limit}`, `--hookTimeout=${limit}`, scenario], {
      cwd: CHECKOUT,
      env: {
        ...process.env,
        SIM_MUTANT: mutant.path,
        SIM_ONLY: mutant.tests.join(','),
        TEST_DATABASE_URL: databaseUrl,
      },
      limitMs: RUN_LIMIT_MS,
      stop,
    });
    const lines = linesOf(output);
    // A run whose inputs changed under it (`inputs.ts`) shows nothing of the mutant, whatever its lines say.
    const result = isVoid(output) ? 'no verdict' : judged(mutant, lines);
    return {
      mutant,
      result,
      lines: [...lines.values()].map((each) => each.line),
      realMs: performance.now() - began,
      ...(result === 'no verdict' ? { tail: output.trim().split('\n').slice(-40).join('\n') } : {}),
    };
  } finally {
    if (ours) rmSync(baseline.productRoot, { recursive: true, force: true });
  }
}

/**
 * Runs each mutant, `jobs` at a time, and says each as it ends. One that throws is that mutant's own outcome, and the
 * others go on; once stopped, no other starts.
 */
export async function runEach(
  chosen: readonly Mutant[],
  jobs: number,
  runOne: (mutant: Mutant) => Promise<Outcome>,
  stop: AbortSignal,
  say: (line: string) => void = console.log,
): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  const queue = [...chosen];
  const worker = async () => {
    while (!stop.aborted) {
      const mutant = queue.shift();
      if (!mutant) return;
      const began = performance.now();
      say(`${mutant.name}: tests ${mutant.tests.join(', ')}, must fail ${mutant.catches.join(', ')}`);
      const outcome = await runOne(mutant).catch(
        (error: unknown): Outcome => ({
          mutant,
          result: 'not run',
          lines: [],
          realMs: performance.now() - began,
          tail: error instanceof Error ? error.message : String(error),
        }),
      );
      outcomes.push(outcome);
      say(`${mutant.name}: ${outcome.result}, ${(outcome.realMs / 60_000).toFixed(1)} min`);
      for (const line of outcome.lines) say(`  ${line}`);
      if (outcome.tail) say(outcome.tail.replace(/^/gm, '  | '));
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, chosen.length) }, worker));
  return outcomes;
}

function mutants(): Mutant[] {
  return readdirSync(MUTANTS)
    .filter((file) => file.endsWith('.patch'))
    .sort()
    .map((file) => readMutant(join(MUTANTS, file), readFileSync(join(MUTANTS, file), 'utf8')));
}

async function main(args: string[]) {
  const all = mutants();
  if (args.includes('--list')) {
    for (const m of all) console.log(`${m.name.padEnd(24)} ${m.tests.join(', ').padEnd(14)} ${m.fault}`);
    return 0;
  }
  const jobsAt = args.indexOf('--jobs');
  const jobs = jobsAt >= 0 ? Number(args[jobsAt + 1]) : 1;
  if (!Number.isInteger(jobs) || jobs < 1) throw new Error('--jobs takes a whole number, one or more.');
  const named = args.filter((arg, i) => !arg.startsWith('--') && (jobsAt < 0 || i !== jobsAt + 1));
  const unknown = named.filter((name) => !all.some((m) => m.name === name));
  if (unknown.length) throw new Error(`No mutant ${unknown.join(', ')}: --list names them.`);
  const chosen = named.length ? all.filter((m) => named.includes(m.name)) : all;

  // With no mutant, the checkout every simulation of this code runs in, which is made once and kept.
  const { productRoot } = simBaseline({ mutant: '' });
  const stale = unapplied(chosen, productRoot);
  if (stale.length) {
    console.error(`${stale.length} of ${chosen.length} do not apply to the code under test, so none was run:`);
    for (const { name, why } of stale) console.error(`${name}\n${why.replace(/^/gm, '  | ')}`);
    console.error(
      'Write each again on the code as it stands, its header still true. Where mutants.test.ts passes, it is the baseline that is behind: build one from the main this checkout starts from.',
    );
    return 1;
  }

  const stop = new AbortController();
  let stopped: NodeJS.Signals | undefined;
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
    process.on(name, () => {
      stopped ??= name;
      stop.abort();
    });
  const given = process.env.TEST_DATABASE_URL;
  const server = given ? { url: given, stop: () => {} } : await startPostgres();
  let outcomes: Outcome[];
  try {
    outcomes = await runEach(chosen, jobs, (mutant) => run(mutant, server.url, stop.signal), stop.signal);
  } finally {
    server.stop();
  }
  if (stopped) {
    console.error(`\nStopped by ${stopped}, with ${outcomes.length} of ${chosen.length} mutants started.`);
    return 128 + constants.signals[stopped];
  }
  const caught = outcomes.filter((o) => o.result === 'caught').length;
  const unexpected = outcomes.filter((o) => !asExpected(o));
  const known = outcomes.filter((o) => asExpected(o) && o.mutant.missed).map((o) => o.mutant.name);
  console.log(
    `\n${caught} of ${outcomes.length} caught${known.length ? `; missed, as their headers say: ${known.join(', ')}` : ''}`,
  );
  for (const { mutant, result } of unexpected)
    console.log(
      `${mutant.name}: ${result}${mutant.missed && result === 'caught' ? ', though its header says it is missed: take its Missed line out' : ''}`,
    );
  return unexpected.length ? 1 : 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
