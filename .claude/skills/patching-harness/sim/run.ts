/**
 * Picks of the simulation's tests, run in a few minutes: `make sim TESTS="1 7a"`, or
 *
 *     node .claude/skills/patching-harness/sim/run.ts 1 7a          # each group a campaign of its own, side by side
 *     node .claude/skills/patching-harness/sim/run.ts --together 1 7a   # one campaign of them all, as `harness.ts factory --only`
 *     node .claude/skills/patching-harness/sim/run.ts --changed         # those of the files this branch changes (`changed.ts`)
 *     node .claude/skills/patching-harness/sim/run.ts --jobs 4 1 7a     # at most four groups and files at once
 *
 * Each test named is run with the tests the harness runs beside it (`groupsOf`): those that share a pull request (6,
 * 7a and 9; 14b, 29 and 30; 15 and 18; any two whose moves have a name in common, but a test the harness runs only by
 * name), test 4's two pins, and a test that stands on another's merge or move with that test. Each group is a factory campaign of its own (`campaign.ts`), in a process of its own,
 * judged by the core as a scenario is; every group takes up one opening between them (`scenarios/opening.ts`), the one
 * that runs first keeping it for the rest. The store is a Postgres of the run's own, as `make sim`'s, or
 * `TEST_DATABASE_URL`'s. It prints each group's lines as it ends, and exits 0 only when every test passed.
 *
 * A test that runs in a scenario of its own rather than a pick's campaign (`OWN`: the flows of the harness's scripts,
 * and a test whose world, baseline or opener a campaign as it is does not give it) runs as that scenario file, under
 * vitest, beside the groups, once however many of its tests are named.
 *
 * As many groups and files run at once as the Mac has room for (`defaultJobs`), or as `--jobs` says; the rest wait their
 * turn. A run whose own files were edited while it ran is void, whatever its tests said (`inputs.ts`).
 *
 * It runs every test the simulation proves, whether a pass of the harness runs it too or not; one the harness alone
 * proves it names, with why, and runs none.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { availableParallelism, totalmem } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createDatabase, createTemplate, startPostgres } from '../../../../packages/store/test/postgres.ts';
import { EITHER, harnessAlone, TESTS, type Test, testIds } from '../core/catalogue.ts';
import { SCRIPTED } from '../core/scripted.ts';
import { apart } from '../core/state.ts';
import { pickChanged } from './changed.ts';
import { begin } from './inputs.ts';
import { runFactory, summary } from './scenarios/campaign.ts';

/**
 * Tests whose moves the harness's runs always put in one pull request though no move's name says so (SKILL.md,
 * "Running tests"): Playwright's image moves with its library, in the lockfile's pull request.
 */
const TOGETHER: readonly (readonly string[])[] = [['6', '7a', '9']];

/**
 * The tests that run in a scenario of their own, by its file in `scenarios/`: each a script's flow (`core/scripted.ts`),
 * or a campaign with a world staged (39), a baseline of its own and young.ts's set-up (37, 38), a baseline of its own
 * and its world's advisories (X2), Dependabot as the opener (N8b, N8c) or its pull requests kept (22, beside 1), the
 * title check's variables set (W1a, W1b), or a release published under a pull request (21, which the catalogue does
 * not hold). Batch C, by its name, is the majors' campaign at Lights-out.
 */
export const OWN: Readonly<Record<string, string>> = {
  ...Object.fromEntries(SCRIPTED.map((test) => [test.id, test.scenario])),
  // The app's, each run as the harness's `app <test> --with …` runs it: its own file, with what runs beside it.
  '8a': 'app-8a.test.ts',
  '24': 'app-8a.test.ts',
  '10': 'app-10.test.ts',
  '11': 'app-11.test.ts',
  '12': 'app-12.test.ts',
  '13': 'app-13.test.ts',
  X1a: 'app-13.test.ts',
  X1b: 'app-13.test.ts',
  '16': 'app-16.test.ts',
  '20': 'app-20.test.ts',
  N8a: 'app-20.test.ts',
  '33a': 'app-33.test.ts',
  W2: 'app-W2.test.ts',
  W4: 'app-W4.test.ts',
  W6: 'app-W6.test.ts',
  '21': 'factory-21.test.ts',
  '22': 'factory-22.test.ts',
  '37': 'young-37.test.ts',
  '38': 'young-38.test.ts',
  '39': 'factory-39.test.ts',
  C: 'factory-C.test.ts',
  N8b: 'app-N8.test.ts',
  N8c: 'app-N8.test.ts',
  W1a: 'factory-W1.test.ts',
  W1b: 'factory-W1.test.ts',
  X2: 'factory-X2.test.ts',
};

/**
 * The tests of the whole factory campaign (`scenarios/factory-campaign.test.ts`): every factory test the simulation
 * proves, whether a pass of the harness runs it too or not, but those run only by name (`apart`) and 39, whose
 * scenario stages a world of its own.
 */
export const CAMPAIGN: readonly string[] = TESTS.filter(
  (test) => test.campaign === 'factory' && !harnessAlone(test) && !apart(test) && test.id !== '39',
).map((test) => test.id);

/** The tests named split into the pick's campaigns and the scenario files of their own, each file once. */
export function pickOf(named: readonly string[]): { groups: string[][]; files: string[] } {
  const ids = named.flatMap((id) => testIds(id));
  const files = [...new Set(ids.filter((id) => OWN[id]).map((id) => OWN[id] as string))];
  const rest = ids.filter((id) => !OWN[id]);
  return { groups: rest.length ? groupsOf(rest) : [], files };
}

/** How long a group may run, from its own start, before it is stopped: a campaign's own limit, and the opening's wait. */
const GROUP_LIMIT_MS = 45 * 60_000;

/** The groups the named tests are run in: each test with every test the harness runs beside it. */
export function groupsOf(named: readonly string[], catalogue: readonly Test[] = TESTS): string[][] {
  const ids = named.flatMap((id) => testIds(id));
  const known = new Map(catalogue.map((test) => [test.id, test]));
  for (const id of ids) {
    const test = known.get(id);
    if (!test) throw new Error(`No test ${id} in the catalogue.`);
    if (test.campaign !== 'factory') throw new Error(`Test ${id} is the ${test.campaign}'s, which this does not run.`);
    if (harnessAlone(test)) throw new Error(`Test ${id} is proven by the harness alone: ${harnessAlone(test)}`);
  }
  // Joined: a pull request shared, by a move's name or by the harness's word; a test of either pin with both; a test
  // with the test it stands on.
  const campaign = catalogue.filter((test) => test.campaign === 'factory' && !harnessAlone(test));
  const parent = new Map(campaign.map((test) => [test.id, test.id]));
  const root = (id: string): string => {
    const up = parent.get(id) as string;
    return up === id ? id : root(up);
  };
  const join = (a: string, b: string) => {
    if (parent.has(a) && parent.has(b)) parent.set(root(a), root(b));
  };
  for (const a of campaign.filter((test) => !apart(test)))
    for (const b of campaign.filter((test) => !apart(test)))
      if (a !== b && a.moves.some((move) => b.moves.includes(move))) join(a.id, b.id);
  for (const together of [...TOGETHER, ...EITHER.map((either) => either.pins)])
    for (const id of together) join(together[0] as string, id);
  // A test that stands on another's merge or move is run with it; that one, named alone, runs without it. 19 is judged
  // on any move of its scan merging, and pins none of its own: it runs beside 1.
  for (const id of ids) {
    const test = known.get(id) as Test;
    const of = test.duplicate?.of ?? test.reverted?.of ?? (test.unread ? '1' : undefined);
    if (of) join(id, of);
  }
  // Each group whole but for tests that stand on another and were not named, in the catalogue's order.
  const tops = [...new Set(ids.map(root))];
  const standsOn = (test: Test) => Boolean(test.duplicate ?? test.reverted) && !ids.includes(test.id);
  return tops.map((top) => campaign.filter((test) => root(test.id) === top && !standsOn(test)).map((test) => test.id));
}

/** One group's campaign, in this process: the store copied from the run's template, the lines written as they come. */
async function group(only: string[]): Promise<number> {
  const url = process.env.SIM_DATABASE_URL;
  const template = process.env.SIM_DATABASE_TEMPLATE;
  if (!url || !template) throw new Error('A group runs with the run’s SIM_DATABASE_URL and SIM_DATABASE_TEMPLATE.');
  const store = await createDatabase(url, `sim_pick_${only.join('_').toLowerCase()}`, template);
  let result: Awaited<ReturnType<typeof runFactory>> | undefined;
  try {
    result = await runFactory({
      only,
      store,
      say: (line) => process.stderr.write(`[sim ${only.join(',')}] ${line}\n`),
    });
    process.stdout.write(`${summary(result)}\n`);
    return result.lines.every((line) => /^\S+ +PASS /.test(line)) ? 0 : 1;
  } finally {
    await result?.simulation.stop();
    await store.end();
  }
}

/**
 * How many groups and files run at once by default: a campaign is its own process and the steps' it starts, some two
 * cores' work, and holds the whole recorded world, so one for each two cores and for each 4 GB.
 */
export const defaultJobs = (cores = availableParallelism(), memory = totalmem()): number =>
  Math.max(1, Math.min(Math.floor(cores / 2), Math.floor(memory / 4 / 1024 ** 3)));

/** Runs each piece of work, at most `limit` at once, each starting as another ends, and gives what each gave, in order. */
export async function atMost<T>(limit: number, work: readonly (() => Promise<T>)[]): Promise<T[]> {
  const given = new Array<T>(work.length);
  let next = 0;
  const worker = async () => {
    for (let at = next++; at < work.length; at = next++) given[at] = await (work[at] as () => Promise<T>)();
  };
  await Promise.all(Array.from({ length: Math.min(limit, work.length) }, worker));
  return given;
}

/** A group's or a file's end: its output, and the code it exited with. */
interface End {
  only: string[];
  code: number;
  out: string;
}

/** A process's end, stopped once it has run for `limitMs`, where given, from now. */
export function endOf(child: ChildProcess, only: string[], limitMs?: number): Promise<End> {
  return new Promise((resolve, reject) => {
    let out = '';
    child.stdout?.on('data', (chunk) => {
      out += String(chunk);
    });
    const limit = limitMs === undefined ? undefined : setTimeout(() => child.kill('SIGTERM'), limitMs);
    child.on('error', (error) => {
      clearTimeout(limit);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(limit);
      resolve({ only, code: code ?? 1, out });
    });
  });
}

/** What the command's arguments ask for. */
export function asked(args: string[]): { together: boolean; changed: boolean; jobs: number; named: string[] } {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { together: { type: 'boolean' }, changed: { type: 'boolean' }, jobs: { type: 'string' } },
  });
  const jobs = values.jobs === undefined ? defaultJobs() : Number(values.jobs);
  if (!Number.isInteger(jobs) || jobs < 1) throw new Error('--jobs takes a whole number, one or more.');
  return {
    together: values.together ?? false,
    changed: values.changed ?? false,
    jobs,
    named: positionals.flatMap((arg) => arg.split(/[\s,]+/).filter(Boolean)),
  };
}

/** Runs each group in a process of its own, side by side, and gives each one's output and whether it passed. */
async function main(args: string[]): Promise<number> {
  const { together, changed, jobs, named } = asked(args);
  const say = (line: string) => process.stderr.write(`${line}\n`);
  if (!named.length && !changed) {
    say(
      'Name the tests: run.ts [--together] [--jobs <n>] <test>… | --changed (make sim TESTS="1 7a", make sim CHANGED=1)',
    );
    return 2;
  }
  const picked = changed ? pickChanged() : undefined;
  for (const line of picked?.said ?? []) say(line);
  const { groups, files } = pickOf([...new Set([...named, ...(picked?.tests ?? [])])]);
  const runs = together && groups.length ? [groups.flat()] : groups;
  if (!runs.length && !files.length) return 0;
  const end = begin();
  say(`Running ${[...runs.map((g) => g.join(',')), ...files].join(' · ')}, at most ${jobs} at once`);
  const given = process.env.TEST_DATABASE_URL;
  if (!given) say('Starting its Postgres');
  const server = given ? { url: given, stop: () => {} } : await startPostgres();
  let ends: End[];
  try {
    const template = await createTemplate(server.url);
    try {
      const env = { ...process.env, SIM_DATABASE_URL: server.url, SIM_DATABASE_TEMPLATE: template.name };
      ends = await atMost(jobs, [
        ...files.map((file) => () => scenarioFile(file, server.url)),
        ...runs.map((only) => () => {
          const group = ['--no-warnings', join(import.meta.dirname, 'run.ts'), '--group', only.join(',')];
          const child = spawn(process.execPath, group, { env, stdio: ['ignore', 'pipe', 'inherit'] });
          return endOf(child, only, GROUP_LIMIT_MS);
        }),
      ]);
    } finally {
      await template.drop().catch(() => {});
    }
  } finally {
    server.stop();
  }
  for (const { only, code, out } of ends)
    process.stdout.write(`\n── ${only.join(', ')}${code === 0 ? '' : ' (failed)'}\n${out || '(no verdict)\n'}`);
  // Said again under the verdicts, where a long run's reader looks.
  for (const line of picked?.unmatched ?? []) say(line);
  end();
  return ends.every(({ code }) => code === 0) ? 0 : 1;
}

/** A scenario file of its own, run by vitest as `make sim ARGS=<file>` runs it, on the run's Postgres. */
function scenarioFile(file: string, url: string): Promise<End> {
  const args = ['exec', 'vitest', 'run', '--project', 'simulation', join(import.meta.dirname, 'scenarios', file)];
  const child = spawn('pnpm', args, {
    cwd: join(import.meta.dirname, '../../../..'),
    env: { ...process.env, TEST_DATABASE_URL: url },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  return endOf(child, [file]);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--group');
  const work = at >= 0 ? group((args[at + 1] ?? '').split(',').filter(Boolean)) : main(args);
  work.then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
      process.exit(2);
    },
  );
}
