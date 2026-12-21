/**
 * The scan's making of the moves no pin's line writes (github/made.ts): vulnerabilities.yml's `pins` job runs this
 * after the scan, with the scan's state key alone, on a checkout of the commit the scan read, in either repository.
 *
 *     node scripts/pins.ts <state.sealed> <checkout> <out>
 *
 * It makes each move of the day's that rides today, by group (`riding`, `groupOf`), each on a worktree of its own, in
 * the day's order and as of the scan's time (scripts/derive.ts), for the pin watch to commit; the review gate makes
 * them again the same way. What it made is sealed to `<out>`, the artifact `pins`, as it names what a lockfile's moves
 * withhold; the log gives groups and counts alone. It imports no package, and holds no key a tool it runs could read.
 */
// First, before any other import, so it is evaluated first: it takes the key and the token out of the environment.
import './scan-key.ts';

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  groupKey,
  groupOf,
  MADE_VERSION,
  type Made,
  type MadeGroup,
  type MadeStep,
  madeByStep,
  PULL_LANES,
  refusedOf,
  riding,
  sealMade,
  stepOf,
  strays,
} from '../apps/factory/src/github/made.ts';
import { APP_REPOSITORY } from '../apps/factory/src/repositories.ts';
import { movesOf, type ReadMove } from '../apps/factory/src/vulnerabilities/read-moves.ts';
import { open, readKey, STATE_KEY } from '../apps/factory/src/vulnerabilities/state.ts';
import { askedList, lockedVersions, type Move as PinStepMove, refusalOf } from '../apps/runner/src/pins.ts';
import { type Derivation, deriveOn, gitIn } from './derive.ts';
import { SCAN_KEY, SCAN_TOKEN } from './scan-key.ts';

/** The step's words for a refusal, whatever it threw: sealed as the file may hold a reason (github/made.ts's `refusedOf`). */
const words = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The moves to make today, by group, in the day's order: as `riding` chooses, given the fixes the step refused. */
export function groupsOf(moves: readonly ReadMove[], refused?: ReadonlySet<number>): Map<string, ReadMove[]> {
  const out = new Map<string, ReadMove[]>();
  for (const move of riding(moves, refused)) {
    if (!PULL_LANES.has(move.lane) || !madeByStep(move)) continue;
    const key = groupKey(groupOf(move));
    out.set(key, [...(out.get(key) ?? []), move]);
  }
  return out;
}

/** What each made move moved, as its diff shows it: a package's versions in the lockfile, or the step's own. */
function stepsOf(
  made: readonly { index: number; step: PinStepMove }[],
  before: (path: string) => string,
  after: Map<string, string>,
): MadeStep[] {
  return made.map(({ index, step }) => {
    if (step.ecosystem !== 'npm')
      return { move: index, ecosystem: step.ecosystem, name: step.name, before: [step.from], after: [step.to] };
    const lock = 'pnpm-lock.yaml';
    return {
      move: index,
      ecosystem: step.ecosystem,
      name: step.name,
      before: lockedVersions(before(lock), step.name),
      after: lockedVersions(after.get(lock) ?? before(lock), step.name),
    };
  });
}

/**
 * Makes one group's moves on a worktree of the checkout at its commit, as of the scan's time (`asOf`), keeping each
 * digest a tag was found at. The factory's checkout is a workspace whose projects name each other; the app's is held to
 * the registry, as the gate's is.
 */
export async function makeGroup(
  checkout: string,
  moves: readonly ReadMove[],
  work: string,
  derive: (dir: string, steps: PinStepMove[], derivation: Derivation) => Promise<Map<string, string>> = deriveOn,
  asOf?: number,
): Promise<MadeGroup> {
  const { files, major } = groupOf(moves[0] as ReadMove);
  const dir = join(work, 'checkout');
  await gitIn(checkout)('worktree', 'add', '--quiet', '--detach', dir, 'HEAD');
  try {
    const before = (path: string) => {
      try {
        return readFileSync(join(dir, path), 'utf-8');
      } catch {
        return '';
      }
    };
    const refused: MadeGroup['refused'] = [];
    const steps: { index: number; step: PinStepMove }[] = [];
    const lock = before('mise.lock');
    for (const move of moves) {
      const step = stepOf(move, lock || undefined);
      if (typeof step === 'string') refused.push(refusedOf(move.index, step));
      else steps.push({ index: move.index, step });
    }
    const lockBefore = new Map([['pnpm-lock.yaml', before('pnpm-lock.yaml')]]);
    const refusedSteps = new Set<PinStepMove>();
    const own = join(work, 'derive');
    mkdirSync(own);
    const asked = new Map<string, string>();
    const changed = await derive(
      dir,
      steps.map(({ step }) => step),
      {
        work: own,
        workspace: (moves[0] as ReadMove).repository !== APP_REPOSITORY,
        token: SCAN_TOKEN,
        asOf,
        asked,
        refused: (step, error) => {
          refusedSteps.add(step);
          const index = steps.find((each) => each.step === step)?.index;
          if (index !== undefined) refused.push(refusedOf(index, words(error), refusalOf(error)));
        },
      },
    );
    const made = steps.filter(({ step }) => !refusedSteps.has(step));
    // Each file the step wrote is one these moves write, by its text at the commit scanned: anything else is the
    // step's fault, and nothing of the day is sealed.
    const show = gitIn(checkout);
    const wrote = await Promise.all(
      [...changed].map(async ([path, after]) => ({ path, before: await show('show', `HEAD:${path}`), after })),
    );
    const stray = strays(
      moves.filter((move) => made.some(({ index }) => index === move.index)),
      wrote,
    );
    if (stray) throw new Error(`The pin step wrote a file its moves do not: ${stray}.`);
    return {
      files,
      major,
      moves: made.map(({ index }) => index),
      refused: refused.sort((a, b) => a.move - b.move),
      changed: [...changed].map(([path, text]) => ({ path, text })).sort((a, b) => (a.path < b.path ? -1 : 1)),
      steps: stepsOf(made, (path) => lockBefore.get(path) ?? before(path), changed),
      asked: askedList(asked),
    };
  } finally {
    await gitIn(checkout)('worktree', 'remove', '--force', dir).catch(() => {});
  }
}

/**
 * Every group of the day, made (`make`). A group whose fixes the step all refused has its routine updates made after,
 * on their own, and keeps the fixes' refusals: a fix the App cannot make holds no turn (rule 8).
 */
export async function makeDay(
  moves: readonly ReadMove[],
  make: (group: ReadMove[]) => Promise<MadeGroup>,
): Promise<MadeGroup[]> {
  const made = new Map<string, MadeGroup>();
  const refused = new Set<number>();
  // Twice: the second time, only a group whose fixes the first refused has anything left to make.
  for (let time = 0; time < 2; time++)
    for (const [key, group] of groupsOf(moves, refused)) {
      const before = made.get(key);
      if (before?.moves.length) continue;
      const tried = new Set(before?.refused.map((each) => each.move));
      const left = group.filter((move) => !tried.has(move.index));
      if (!left.length) continue;
      const each = await make(left);
      for (const { move } of each.refused) refused.add(move);
      const all = [...(before?.refused ?? []), ...each.refused].sort((a, b) => a.move - b.move);
      made.set(key, { ...each, refused: all });
    }
  return [...made.values()];
}

async function main(argv: string[]) {
  const [statePath, checkout, out] = argv;
  if (!statePath || !checkout || !out) {
    console.error('Usage: node scripts/pins.ts <state.sealed> <checkout> <out>');
    process.exit(2);
  }
  if (!SCAN_KEY) throw new Error(`the pins job holds no ${STATE_KEY} to read the scan's state with`);
  const key = readKey(SCAN_KEY);
  const repository = process.env.GITHUB_REPOSITORY ?? '';
  const run = process.env.GITHUB_RUN_ID ?? '';
  const scanRun = { id: Number(run), event: '', conclusion: null, headSha: '', updatedAt: '', url: '' };
  const state = open(readFileSync(statePath), key, repository, run);
  const { moves } = movesOf(scanRun, state, key);
  const commit = (await gitIn(checkout)('rev-parse', 'HEAD')).trim();
  const groups = await makeDay(moves, async (each) => {
    const work = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), 'pins-'));
    try {
      const group = await makeGroup(checkout, each, work, deriveOn, Date.parse(state.day.judged));
      console.log(
        `${group.files.join(', ')}${group.major ? ' (major)' : ''}: made ${group.moves.length} of ${each.length} moves, wrote ${group.changed.length} files${group.refused.length ? `; the step refused move ${group.refused.map((r) => r.move).join(', ')} of the day` : ''}.`,
      );
      return group;
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
  if (!groups.length) console.log('No move of the day is one the pin step makes.');
  const made: Made = { version: MADE_VERSION, repository, run, commit, groups };
  writeFileSync(out, sealMade(made, key));
}

if (import.meta.main) {
  await main(process.argv.slice(2));
  process.exit();
}
