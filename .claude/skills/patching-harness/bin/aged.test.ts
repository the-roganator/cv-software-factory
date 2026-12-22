import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { SLACK, sightings } from '../../../../apps/factory/src/vulnerabilities/kinds/wait.ts';
import { movesFile } from '../../../../apps/factory/src/vulnerabilities/moves.ts';
import { type SealedWaiting, sealedDay } from '../../../../apps/factory/src/vulnerabilities/read-moves.ts';
import {
  newKey,
  open,
  readKey,
  STATE_VERSION,
  type State,
  type StateFinding,
  type StateSeen,
  seal,
} from '../../../../apps/factory/src/vulnerabilities/state.ts';
import { waitDays } from '../../../../policy/vulnerabilities.ts';

/**
 * The step staged/factory/28-content-seen-days-ago.patch adds to the copies' scan, run here as the patch writes it: its
 * script is read out of the patch, and given a state this repository's own code sealed.
 */
const PATCH = join(import.meta.dirname, '../staged/factory/28-content-seen-days-ago.patch');
const script = () => {
  const lines = readFileSync(PATCH, 'utf8').split('\n');
  const from = lines.findIndex((line) => line.endsWith("<<'JS'"));
  const to = lines.findIndex((line, index) => index > from && line.trim() === '+          JS'.trim());
  if (from < 0 || to < 0) throw new Error('the patch holds no script');
  return lines
    .slice(from + 1, to)
    .map((line) => line.replace(/^\+ {0,10}/, ''))
    .join('\n');
};

const REPOSITORY = 'the-roganator/cv-software-factory-scratch';
const RUN = '4242';
const DAY = 86_400_000;
const day = (ago: number) => new Date(Date.now() - ago).toISOString().replace(/\.\d+Z$/, 'Z');
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** The script run on a state and its run's `moves.json`, as the step runs it: from a folder whose `factory/` is this repository. */
function agedWith(
  state: State,
  moves: object,
  days: string,
  key = newKey(),
): { state: State; moves: { waiting?: { why: string; until?: string }[] } } {
  const dir = mkdtempSync(join(tmpdir(), 'aged-'));
  dirs.push(dir);
  symlinkSync(resolve(import.meta.dirname, '../../../..'), join(dir, 'factory'));
  const file = join(dir, 'state.sealed');
  const movesFile = join(dir, 'moves.json');
  writeFileSync(file, seal(state, readKey(key)));
  writeFileSync(movesFile, JSON.stringify(moves));
  execFileSync(process.execPath, ['--input-type=module', '-', file, movesFile], {
    cwd: dir,
    input: script(),
    env: { ...process.env, SCAN_STATE_KEY: key, DAYS: days, GITHUB_REPOSITORY: REPOSITORY, GITHUB_RUN_ID: RUN },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return {
    state: open(readFileSync(file), readKey(key), REPOSITORY, RUN),
    moves: JSON.parse(readFileSync(movesFile, 'utf8')),
  };
}
const aged = (state: State, days: string, key?: string): State => agedWith(state, { moves: [] }, days, key).state;

/** A finding of postgres's, which the step leaves: its own day is what its deadline counts from. */
const FINDING: StateFinding = {
  advisory: 'CVE-2026-0001',
  package: 'musl',
  installed: '1.2.5',
  file: 'deploy/base/postgres/statefulset.yaml',
  line: 21,
  repository: 'postgres',
  type: 'alpine',
  severity: 'HIGH',
  seen: day(9 * DAY),
  item: 'postgres:18.6-alpine3.24',
  label: 'postgres:18.6-alpine3.24',
};
/** A state as the scan seals one: its sightings, and a day whose moves are none and whose pins that wait are these. */
const stateOf = (sighted: StateSeen[], waiting: SealedWaiting[] = []): State => ({
  version: STATE_VERSION,
  repository: REPOSITORY,
  run: RUN,
  findings: [FINDING],
  sighted,
  day: { ...sealedDay(movesFile([], { repository: REPOSITORY, now: Date.now() }, RUN), [], [], []), waiting },
});
const NONE = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 };
const DIGEST = `sha256:${'ab'.repeat(32)}`;
const TARGET = `image 18.7-alpine3.24@${DIGEST}`;
/** When a release first seen at `seen` comes due: its wait after the sight, less a daily scan's slack. */
const dueOf = (seen: string) => day(Date.now() - (Date.parse(seen) - SLACK + waitDays * DAY));
/** A pin of postgres's that waits, in the sealed day. */
const waitingOf = (why: SealedWaiting['why'], until?: string): SealedWaiting => ({
  name: 'postgres',
  pins: [{ file: 'deploy/base/postgres/statefulset.yaml', line: 21 }],
  from: '18.6-alpine3.24',
  lockfile: false,
  why,
  ...(until ? { to: TARGET, until } : {}),
  clears: { ...NONE, HIGH: 1 },
  leaves: NONE,
  findings: [{ advisory: 'CVE-2026-0001', package: 'musl', severity: 'HIGH' }],
});

describe("the copies' scan, putting its state's sightings back", () => {
  it('writes a digest first seen today as seen that many days ago, and seals the state for the same run', () => {
    const seen = day(60_000);
    const after = aged(stateOf([{ what: DIGEST, seen }]), '2');
    expect(Date.parse(seen) - Date.parse(after.sighted[0]?.seen ?? '')).toBe(2 * DAY);
    expect(after.findings).toEqual([FINDING]);
  });

  it('moves a pin of the sealed day and of moves.json that waits for that sight back the same, and no other', () => {
    const seen = day(60_000);
    const due = dueOf(seen);
    const other = day(-3 * DAY);
    const waiting = [waitingOf('content', due), waitingOf('content', other), waitingOf('no-better')];
    const moves = { waiting: [{ why: 'content', until: due }, { why: 'content', until: other }, { why: 'no-better' }] };
    const after = agedWith(stateOf([{ what: DIGEST, seen }], waiting), moves, '2');
    expect(Date.parse(due) - Date.parse(after.moves.waiting?.[0]?.until ?? '')).toBe(2 * DAY);
    // Another day is no sighting's: a release's own (a tool's, Node's, k3s's), or a library's an image brings.
    expect(after.moves.waiting?.[1]?.until).toBe(other);
    expect(after.moves.waiting?.[2]).toEqual({ why: 'no-better' });
    // The sealed day, which the worker acts on, says the same as its public view.
    expect(after.state.day.waiting.map((each) => each.until)).toEqual(after.moves.waiting?.map((each) => each.until));
  });

  it('leaves a sighting already that old, so a state read and written again goes no further back', () => {
    const seen = day(3 * DAY);
    expect(aged(stateOf([{ what: DIGEST, seen }]), '2').sighted).toEqual([{ what: DIGEST, seen }]);
  });

  it('puts back what the scan’s own code wrote, so the scan after it finds the digest has waited', () => {
    // The first scan after a reset, with no state: the digest is first seen now, and waits seven days.
    const now = Date.now();
    const first = sightings([], now);
    expect(first.day(DIGEST) + waitDays * DAY).toBeGreaterThan(now);
    const state = stateOf(first.kept(false));
    // The scan after it, on the state the step put back: the same digest, due now.
    const later = Date.now();
    const second = sightings(aged(state, '7').sighted, later);
    expect(second.day(DIGEST) + waitDays * DAY).toBeLessThanOrEqual(later);
  });

  it('refuses a number of days that is not one', () => {
    expect(() => aged(stateOf([]), 'many')).toThrow(/whole number of days/);
  });
});
