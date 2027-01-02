/**
 * The scan's making of the moves no pin's line writes (github/made.ts): vulnerabilities.yml's `pins` job runs this
 * after the scan, with the scan's state key alone, on a checkout of the commit the scan read, in either repository.
 *
 *     node scripts/pins.ts <state.sealed> <checkout> <out>
 *
 * It makes each move of the day's that rides today, by group (`riding`, `groupOf`), each on that commit afresh, for the
 * pin watch to commit. git, pnpm and mise run in the sandbox (derive-in-sandbox.ts), and what comes back is checked here
 * against the checkout, which no tool has touched. What it made is sealed to `<out>`, the artifact `pins`, as it names
 * what a lockfile's moves withhold; the log gives groups and counts alone. It imports no package.
 */
// First, before any other import, so it is evaluated first: it takes the key and the token out of the environment.
import './scan-key.ts';

import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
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
import { askedList, lockedVersions, type Move as PinStepMove } from '../apps/runner/src/pins.ts';
import { type DeriveAsked, type Derived, derived } from './derive-in-sandbox.ts';
import { headOf, textAt } from './read-checkout.ts';
import { GRACE_MS } from './sandbox.ts';
import { SCAN_KEY, SCAN_TOKEN } from './scan-key.ts';

/** When every group is made, from the script's start: inside the job's 30 minutes, with room to seal and upload. */
const MAKING_MS = 25 * 60_000;
const STARTED = Date.now();

/** Makes moves on a commit: in the sandbox, unless a test gives another. */
export type Derive = (asked: DeriveAsked) => Promise<Derived>;
const inTime: Derive = (asked) =>
  derived(asked, Math.max(1, Math.floor((STARTED + MAKING_MS - GRACE_MS - Date.now()) / 1000)));

/** The moves to make today, by group, in the day's order: as `riding` chooses, given what the step refused (`made`). */
export function groupsOf(moves: readonly ReadMove[], made?: Pick<Made, 'groups'>): Map<string, ReadMove[]> {
  const out = new Map<string, ReadMove[]>();
  for (const move of riding(moves, made)) {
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

/** The pin step's move for each of the scan's, by its place in the day, and those it has none for, refused. */
function stepsFor(moves: readonly ReadMove[], lock: string) {
  const steps: { index: number; step: PinStepMove }[] = [];
  const refused: MadeGroup['refused'] = [];
  for (const move of moves) {
    const step = stepOf(move, lock || undefined);
    if (typeof step === 'string') refused.push(refusedOf(move.index, step));
    else steps.push({ index: move.index, step });
  }
  return { steps, refused };
}

/**
 * Throws unless each file the step wrote is one these moves write, by its text at the commit scanned, read from the
 * checkout and never from the step's answer: anything else is the step's fault, and nothing of the day is sealed.
 */
function holdToMoves(checkout: string, moves: readonly ReadMove[], changed: ReadonlyMap<string, string>): void {
  const wrote = [...changed].map(([path, after]) => {
    const before = textAt(checkout, path);
    if (before === undefined) throw new Error('The pin step wrote a file the commit scanned does not hold.');
    return { path, before, after };
  });
  const stray = strays(moves, wrote);
  if (stray) throw new Error(`The pin step wrote a file its moves do not: ${stray}.`);
}

/**
 * Makes one group's moves on the commit the checkout is at, as of the scan's time (`asOf`), keeping each digest a tag
 * was found at. The factory's checkout is a workspace whose projects name each other; the app's is held to the
 * registry, as the gate's is.
 */
export async function makeGroup(
  checkout: string,
  moves: readonly ReadMove[],
  derive: Derive = inTime,
  asOf?: number,
): Promise<MadeGroup> {
  const first = moves[0] as ReadMove;
  const { files, major } = groupOf(first);
  const before = (path: string) => textAt(checkout, path) ?? '';
  const { steps, refused } = stepsFor(moves, before('mise.lock'));
  const { files: changed, ...said } = await derive({
    source: pathToFileURL(realpathSync(checkout)).href,
    commit: headOf(checkout),
    moves: steps.map(({ step }) => step),
    workspace: first.repository !== APP_REPOSITORY,
    token: SCAN_TOKEN,
    asOf,
    asked: new Map(),
    undo: true,
  });
  const undone = new Set(said.refused.map(({ index }) => index));
  for (const { index, words, ...why } of said.refused) {
    const move = steps[index]?.index;
    if (move !== undefined) refused.push(refusedOf(move, words, why));
  }
  const made = steps.filter((_, at) => !undone.has(at));
  const indexes = new Set(made.map(({ index }) => index));
  holdToMoves(
    checkout,
    moves.filter((move) => indexes.has(move.index)),
    changed,
  );
  return {
    files,
    major,
    moves: made.map(({ index }) => index),
    refused: refused.sort((a, b) => a.move - b.move),
    changed: [...changed].map(([path, text]) => ({ path, text })).sort((a, b) => (a.path < b.path ? -1 : 1)),
    steps: stepsOf(made, before, changed),
    asked: askedList(said.asked),
  };
}

/** Every group of the day, made; then of one whose fixes the step all refused, its routine updates (rule 8). */
export async function makeDay(moves: readonly ReadMove[], make: (group: ReadMove[]) => Promise<MadeGroup>) {
  const made = new Map<string, MadeGroup>();
  for (const [key, group] of groupsOf(moves)) made.set(key, await make(group));
  for (const [key, group] of groupsOf(moves, { groups: [...made.values()] })) {
    const before = made.get(key);
    const left = group.filter((move) => !before?.refused.some((each) => each.move === move.index));
    if (!before || before.moves.length || !left.length) continue;
    const after = await make(left);
    made.set(key, { ...after, refused: [...before.refused, ...after.refused].sort((a, b) => a.move - b.move) });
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
  const groups = await makeDay(moves, async (each) => {
    const group = await makeGroup(checkout, each, inTime, Date.parse(state.day.judged));
    console.log(
      `${group.files.join(', ')}${group.major ? ' (major)' : ''}: made ${group.moves.length} of ${each.length} moves, wrote ${group.changed.length} files${group.refused.length ? `; the step refused move ${group.refused.map((r) => r.move).join(', ')} of the day` : ''}.`,
    );
    return group;
  });
  if (!groups.length) console.log('No move of the day is one the pin step makes.');
  const made: Made = { version: MADE_VERSION, repository, run, commit: headOf(checkout), groups };
  writeFileSync(out, sealMade(made, key));
}

if (import.meta.main) {
  await main(process.argv.slice(2));
  process.exit();
}
