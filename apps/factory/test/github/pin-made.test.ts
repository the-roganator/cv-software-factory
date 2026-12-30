/**
 * The pin watch and the moves the scan made with the pin step (github/made.ts): a lockfile's packages, what mise
 * pins, and Playwright's image with its library in the lockfile, committed whole as the scan made them, one pull request for each group, and the review gate's rule passing it
 * by asking the same step for the same moves on main.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DiskArtifacts } from '@software-factory/store';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { type Changed, proveMove } from '../../../../scripts/move.ts';
import type { Move as PinStepMove } from '../../../runner/src/pins.ts';
import { LiveActions } from '../../src/github/actions.ts';
import { WatchedHeads } from '../../src/github/branches.ts';
import { IssueGuard, openedBy } from '../../src/github/issues.ts';
import {
  groupKey,
  groupOf,
  type Made,
  type MadeGroup,
  madeByStep,
  namedBy,
  namedMark,
  stepOf,
  strays,
  TOOLCHAIN_FILES,
  toolAt,
  writtenBy,
} from '../../src/github/made.ts';
import { pinBranchFor } from '../../src/github/pin-guard.ts';
import {
  branchOf,
  carriedBy,
  issueOf,
  issueWhyOf,
  PASS_MS,
  PIN_LABEL,
  type PinScope,
  pinWatch,
  STEP_REFUSED,
} from '../../src/github/pins.ts';
import { RefusalRecorder } from '../../src/github/refusals.ts';
import type { Moves, ReadMove } from '../../src/github/scanning.ts';
import { copiesOf } from '../../src/vulnerabilities/marks.ts';
import { client, quiet, type Sent } from './fake.ts';
import { day, digest, FakeRepo, FILES, move, NONE, day as today, trivyCritical, writes } from './pins-harness.ts';

const LOCK = [
  "lockfileVersion: '9.0'",
  '',
  'packages:',
  '',
  '  example-a@1.0.0:',
  '    resolution: {integrity: sha512-a}',
  '',
  '  example-b@2.0.0:',
  '    resolution: {integrity: sha512-b}',
  '',
].join('\n');
const MOVED = LOCK.replace('example-a@1.0.0', 'example-a@1.0.1').replace('example-b@2.0.0', 'example-b@2.0.3');
const MISE_LOCK = ['[[tools.k3d]]', 'version = "5.8.3"', 'backend = "aqua:k3d-io/k3d"', ''].join('\n');
const MISE_MOVED = MISE_LOCK.replace('5.8.3', '5.9.0');
const files = () => ({ ...FILES, 'pnpm-lock.yaml': LOCK, 'mise.lock': MISE_LOCK, 'mise.toml': '[tools]\nk3d = "5"\n' });

const KEY = Buffer.alloc(32, 7);
/** What the state withholds of a lockfile's move, its target in the scan's grammar: `versions 5.7.2 and 7.5.2` for two. */
const withheld = (name: string, from: string, to: string, line: number) => ({
  package: name,
  from,
  to: to.includes(', ') ? `versions ${to.split(', ').join(' and ')}` : `version ${to}`,
  pins: [{ file: 'pnpm-lock.yaml', line }],
});
/** A lockfile's move, as the worker reads it: the public name, and what the state withholds. */
const npm = (index: number, name: string, from: string, to: string, line: number): ReadMove =>
  move({
    index,
    name: 'a package in `deploy/images/example/kustomization.yaml` and `pnpm-lock.yaml`',
    pins: [
      { file: 'deploy/images/example/kustomization.yaml', line: 0 },
      { file: 'pnpm-lock.yaml', line: 0 },
    ],
    from: '',
    to: '',
    lockfile: true,
    lane: 'worker',
    mark: `mark${index}`.padEnd(12, '0'),
    withheld: withheld(name, from, to, line),
    copies: copiesOf(KEY, day('', []).repository, withheld(name, from, to, line)),
    clears: { CRITICAL: 0, HIGH: 0, MEDIUM: 4 + index, LOW: 0, UNKNOWN: 0 },
  });
/** One of k3d's images, which mise.lock's k3d pins: two of the scan's moves at one line. */
const k3d = (index: number, image: string): ReadMove =>
  move({
    index,
    name: `ghcr.io/k3d-io/${image}`,
    pins: [{ file: 'mise.lock', line: 2 }],
    from: '5.8.3',
    to: `image 5.9.0@${digest(image)}`,
    lane: 'worker',
  });
const scan = () => [
  npm(1, 'example-a', '1.0.0', '1.0.1', 5),
  npm(2, 'example-b', '2.0.0', '2.0.3', 8),
  k3d(3, 'k3d-tools'),
  k3d(4, 'k3d-proxy'),
];

const lockGroup = (over: Partial<MadeGroup> = {}): MadeGroup => ({
  files: [...TOOLCHAIN_FILES],
  major: false,
  moves: [1, 2],
  refused: [],
  changed: [{ path: 'pnpm-lock.yaml', text: MOVED }],
  steps: [
    { move: 1, ecosystem: 'npm', name: 'example-a', before: ['1.0.0'], after: ['1.0.1'] },
    { move: 2, ecosystem: 'npm', name: 'example-b', before: ['2.0.0'], after: ['2.0.3'] },
  ],
  ...over,
});
const miseGroup = (): MadeGroup => ({
  files: [...TOOLCHAIN_FILES],
  major: false,
  moves: [3, 4],
  refused: [],
  changed: [{ path: 'mise.lock', text: MISE_MOVED }],
  steps: [
    { move: 3, ecosystem: 'tool', name: 'k3d', before: ['5.8.3'], after: ['5.9.0'] },
    { move: 4, ecosystem: 'tool', name: 'k3d', before: ['5.8.3'], after: ['5.9.0'] },
  ],
});

/** The day's lockfile moves and k3d's, one group: what pnpm and mise write is the toolchain's. */
const toolGroup = (): MadeGroup => ({
  ...lockGroup(),
  moves: [1, 2, 3, 4],
  changed: [...miseGroup().changed, ...lockGroup().changed],
  steps: [...lockGroup().steps, ...miseGroup().steps],
});

/** The day, with what the scan made of it. */
const made = (scanned: string, moves: ReadMove[], groups: MadeGroup[]): Moves => ({
  ...day(scanned, moves),
  made: { version: 1, repository: day(scanned, moves).repository, run: '42000000101', commit: scanned, groups },
});

function harness(repo: FakeRepo, today: () => Moves, only: PinScope = '*', heads?: WatchedHeads) {
  const sent: Sent[] = [];
  const { github } = client(repo.routes(), sent);
  const artifacts = new DiskArtifacts(mkdtempSync(join(tmpdir(), 'pin-made-')));
  const recorder = new RefusalRecorder({ artifacts, log: quiet });
  const actions = new LiveActions(github, { guard: new IssueGuard({ openedBy: openedBy(github), recorder }) });
  const lines: Record<string, unknown>[] = [];
  const log = pino({ level: 'info' }, { write: (line: string) => lines.push(JSON.parse(line)) });
  let clock = Date.parse('2026-11-11T07:00:00Z');
  const reads = { moves: async () => today() };
  const watch = pinWatch(
    { github, reads, actions, recorder, log, now: () => clock, only, ...(heads ? { heads } : {}) },
    day(repo.main, []).repository,
  );
  return {
    sent,
    lines,
    pass: async () => {
      clock += PASS_MS;
      await watch();
    },
  };
}

const openPins = (repo: FakeRepo) => repo.pulls.filter((p) => p.head.startsWith('factory/pin/') && p.state === 'open');
const LOCK_BRANCH = pinBranchFor(TOOLCHAIN_FILES);
const MISE_BRANCH = pinBranchFor(TOOLCHAIN_FILES);

/** What the review gate makes of a branch: the scan's moves made on main by the step, compared with its head. */
/** The moves of the day a branch's pull request names, as the review gate takes them (scripts/move.ts's `namedMoves`). */
const namedOn = (repo: FakeRepo, branch: string, moves: ReadMove[]) => {
  const pull = repo.pulls.find((p) => p.head === branch && p.state === 'open');
  const names = namedBy(pull?.body)?.names;
  return names ? moves.filter((move) => names.includes(move.mark ?? move.name)) : moves;
};

async function gate(
  repo: FakeRepo,
  branch: string,
  moves: ReadMove[],
  wrote: (steps: PinStepMove[]) => Map<string, string>,
) {
  const head = repo.refs.get(branch) as string;
  const asked: PinStepMove[][] = [];
  const change = [...new Set(['pnpm-lock.yaml', 'mise.lock', ...(repo.commits.get(head)?.keys() ?? [])])]
    .filter((path) => repo.file(head, path) !== repo.file(repo.main, path))
    .map(
      (path): Changed => ({
        path,
        status: 'M',
        modes: ['100644', '100644'],
        base: repo.file(repo.main, path),
        head: repo.file(head, path),
      }),
    );
  const result = await proveMove(change, namedOn(repo, branch, moves), {
    base: (path) => repo.file(repo.main, path),
    derive: async (steps) => {
      asked.push([...steps]);
      return wrote([...steps]);
    },
  });
  return { result, asked };
}

describe('the moves the scan made with the pin step', () => {
  it('groups a lockfile’s moves and mise’s by the toolchain’s files, and names their tool from its entry', () => {
    const [a, , tools] = scan() as [ReadMove, ReadMove, ReadMove];
    expect(writtenBy(a)).toEqual(TOOLCHAIN_FILES);
    expect(groupOf(tools)).toEqual({ files: TOOLCHAIN_FILES, major: false });
    // pnpm's move writes the lockfile and the manifests beside mise.lock: a lockfile's fix and pnpm's routine update
    // are one group, and no file is in two groups of a day but a major's (rule 8).
    const pnpm = move({
      index: 9,
      name: 'pnpm',
      pins: [{ file: 'mise.lock', line: 7 }],
      from: '12.26.0',
      to: 'tool pnpm 12.29.0',
      lane: 'worker',
      clears: NONE,
    });
    expect(groupKey(groupOf(pnpm))).toBe(groupKey(groupOf(a)));
    const day = [...scan(), pnpm];
    const groups = new Map(day.map((m) => [groupKey(groupOf(m)), groupOf(m).files]));
    const written = [...groups.values()].flat();
    expect(written).toHaveLength(new Set(written).size);
    // Two groups for a file at most: a routine update is in its fixes' group, a major in what waits for Martin.
    const behind = { ...tools, clears: NONE, deadline: undefined };
    const keys = [tools, behind, { ...tools, major: true }, { ...behind, major: true }].map((m) =>
      groupKey(groupOf(m)),
    );
    expect(new Set(keys).size).toBe(2);
    expect(groupKey(groupOf(behind))).toBe(groupKey(groupOf(tools)));
    expect(toolAt(MISE_LOCK, 2)).toBe('k3d');
    expect(toolAt('[settings]\nx = 1\n', 2)).toBeUndefined();
    expect(stepOf(a, undefined)).toEqual({
      ecosystem: 'npm',
      name: 'example-a',
      from: '1.0.0',
      to: '1.0.1',
      fixed: [],
    });
    expect(stepOf(tools, MISE_LOCK)).toEqual({ ecosystem: 'tool', name: 'k3d', from: '5.8.3', to: '5.9.0' });
    // A package at two versions is one move to two.
    const twice = npm(5, 'semver', '5.7.1, 7.5.1', '5.7.2, 7.5.2', 9);
    expect(stepOf(twice, undefined)).toEqual({
      ecosystem: 'npm',
      name: 'semver',
      from: '5.7.1,7.5.1',
      to: '5.7.2,7.5.2',
      fixed: [],
    });
  });

  it('gives the step each of a lockfile’s findings of its package by its fixed versions, and none of a routine update', () => {
    const pin = { file: 'pnpm-lock.yaml', line: 5 };
    const a = npm(1, 'example-a', '1.0.0', '1.0.1', 5);
    const found = (fixed: string) => ({ ...trivyCritical(pin), package: 'example-a', fixed });
    const findings = [found('1.0.1, 2.0.4'), found('1.0.1'), trivyCritical(pin)];
    expect(stepOf({ ...a, findings }, undefined)).toEqual({
      ecosystem: 'npm',
      name: 'example-a',
      from: '1.0.0',
      to: '1.0.1',
      fixed: [['1.0.1', '2.0.4'], ['1.0.1']],
    });
    expect(stepOf({ ...a, clears: NONE, deadline: undefined, findings: [] }, undefined)).toHaveProperty('fixed', []);
  });

  it('opens one pull request for the day’s lockfile moves and k3d’s two, as the scan made them', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    const w = harness(repo, () => made(scanned, scan(), [toolGroup()]));
    await w.pass();
    const pulls = openPins(repo);
    expect(pulls.map((p) => p.head)).toEqual([LOCK_BRANCH]);
    const [pull] = pulls;
    const head = repo.refs.get(LOCK_BRANCH) as string;
    expect(repo.file(head, 'pnpm-lock.yaml')).toBe(MOVED);
    expect(repo.file(head, 'mise.lock')).toBe(MISE_MOVED);
    for (const [path, text] of Object.entries(files()))
      if (!['pnpm-lock.yaml', 'mise.lock'].includes(path)) expect(repo.file(head, path)).toBe(text);
    expect(pull).toMatchObject({ title: 'chore(pin): move 3 pins in mise.lock and 1 more', labels: [PIN_LABEL] });
    // What its diff shows, and nothing the scan found in a package.
    expect(pull?.body).toContain('| `example-a` | `1.0.0` | `1.0.1` |');
    expect(pull?.body).not.toMatch(/GHSA-|CVE-|example-a` \| \d/);
    // The mark names each lockfile move by its own mark, as their public name is one for all of them; k3d's two images
    // are the scan's two moves of one pin, and neither is refused as one of two at its line.
    expect(carriedBy(pull?.body)).toEqual([
      'ghcr.io/k3d-io/k3d-proxy',
      'ghcr.io/k3d-io/k3d-tools',
      'mark10000000',
      'mark20000000',
    ]);
    expect(pull?.body).toContain('| `ghcr.io/k3d-io/k3d-tools` | 3 high, 5 medium | nothing |');
    expect(repo.issues).toEqual([]);
  });

  it('told a lockfile’s public name, closes its pull request, named by marks, once its moves are gone', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    // Marks as the scan writes them, twelve hex digits.
    const marked = scan().map((m) => (m.mark ? { ...m, mark: String(m.index).repeat(12) } : m));
    await harness(repo, () => made(scanned, marked.slice(0, 2), [lockGroup()])).pass();
    expect(openPins(repo).map((p) => p.head)).toEqual([LOCK_BRANCH]);
    const told = [scan()[0]?.name as string];
    await harness(repo, () => made(scanned, [], []), told).pass();
    expect(openPins(repo)).toEqual([]);
  });

  it('carries a file’s fix alone, and its routine update on the next day, each as the scan made it', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    // example-a has a finding its move clears; example-b is merely behind.
    const fix = npm(1, 'example-a', '1.0.0', '1.0.1', 5);
    const behind: ReadMove = { ...npm(2, 'example-b', '2.0.0', '2.0.3', 8), clears: NONE, deadline: undefined };
    const FIXED = LOCK.replace('example-a@1.0.0', 'example-a@1.0.1');
    const fixGroup = lockGroup({
      moves: [1],
      changed: [{ path: 'pnpm-lock.yaml', text: FIXED }],
      steps: lockGroup().steps.slice(0, 1),
    });
    let moves = made(scanned, [fix, behind], [fixGroup]);
    const w = harness(repo, () => moves);
    await w.pass();
    let pulls = openPins(repo);
    expect(pulls.map((p) => p.head)).toEqual([LOCK_BRANCH]);
    expect(repo.file(repo.refs.get(LOCK_BRANCH) as string, 'pnpm-lock.yaml')).toBe(FIXED);
    expect(pulls[0]?.title).toBe('chore(pin): move example-a in pnpm-lock.yaml');
    expect(pulls[0]?.body).not.toMatch(/routine|medium|Clears|Deadline|example-b/);
    // The mark names the scan's run and the move carried, which the review gate makes alone.
    expect(namedBy(pulls[0]?.body)).toEqual({ run: 42_000_000_101, names: [fix.mark] });
    const fixed = await gate(repo, LOCK_BRANCH, [fix, behind], () => new Map([['pnpm-lock.yaml', FIXED]]));
    expect(fixed.result).toMatchObject({ rule: 'move' });

    // The next day, the fix merged: the routine update rides on the same branch, as the scan made it.
    repo.push({ 'pnpm-lock.yaml': FIXED });
    const next = repo.main;
    const AFTER = FIXED.replace('example-b@2.0.0', 'example-b@2.0.3');
    moves = made(
      next,
      [{ ...behind, index: 1 }],
      [
        lockGroup({
          moves: [1],
          changed: [{ path: 'pnpm-lock.yaml', text: AFTER }],
          steps: [{ move: 1, ecosystem: 'npm', name: 'example-b', before: ['2.0.0'], after: ['2.0.3'] }],
        }),
      ],
    );
    await w.pass();
    pulls = openPins(repo);
    expect(pulls.map((p) => p.head)).toEqual([LOCK_BRANCH]);
    expect(repo.file(repo.refs.get(LOCK_BRANCH) as string, 'pnpm-lock.yaml')).toBe(AFTER);
    expect(pulls[0]?.title).toBe('chore(pin): move example-b in pnpm-lock.yaml');
    expect(pulls[0]?.body).toContain('makes one of the day’s routine updates in `pnpm-lock.yaml`');
    expect(pulls[0]?.body).toContain(
      'It is a routine update: a newer release, with no advisory behind it and no deadline.',
    );
    expect(pulls[0]?.body).not.toMatch(/Clears|\| Deadline|example-a/);
    expect(stepOf(behind, undefined)).toMatchObject({ name: 'example-b', to: '2.0.3' });
  });

  it('carries a file’s routine update on a day the step refused its every fix, and an issue for the fix', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    const fix = npm(1, 'example-a', '1.0.0', '1.0.1', 5);
    const behind: ReadMove = { ...npm(2, 'example-b', '2.0.0', '2.0.3', 8), clears: NONE, deadline: undefined };
    const AFTER = LOCK.replace('example-b@2.0.0', 'example-b@2.0.3');
    // The pins job refused the fix, so made the routine update: a fix the App cannot make holds no turn (rule 8).
    const group = lockGroup({
      moves: [2],
      refused: [{ move: 1, reason: 'example-a@1.0.1 would run an install script', kind: 'script' }],
      changed: [{ path: 'pnpm-lock.yaml', text: AFTER }],
      steps: lockGroup().steps.slice(1),
    });
    const w = harness(repo, () => made(scanned, [fix, behind], [group]));
    await w.pass();
    const pulls = openPins(repo);
    expect(pulls.map((p) => p.head)).toEqual([LOCK_BRANCH]);
    expect(repo.file(repo.refs.get(LOCK_BRANCH) as string, 'pnpm-lock.yaml')).toBe(AFTER);
    expect(namedBy(pulls[0]?.body)).toEqual({ run: 42_000_000_101, names: [behind.mark] });
    expect(repo.issues.map((i) => i.title)).toHaveLength(1);
  });

  it('leaves the fix waiting when the scan made it with a routine update that does not ride today', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    const fix = npm(1, 'example-a', '1.0.0', '1.0.1', 5);
    const behind: ReadMove = { ...npm(2, 'example-b', '2.0.0', '2.0.3', 8), clears: NONE, deadline: undefined };
    // A scan whose pins job made both in one group: the watch takes the moves only as the group it would carry.
    const w = harness(repo, () => made(scanned, [fix, behind], [lockGroup()]));
    await w.pass();
    expect(openPins(repo)).toEqual([]);
    expect(w.lines.map((line) => line.msg)).toContain(
      'the scan made other moves here than the watch takes: they wait for a run that made these',
    );
  });

  it('is passed by the review gate, which asks the step for the same moves, in the same order', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    await harness(repo, () => made(scanned, scan(), [toolGroup()])).pass();
    const both = () =>
      new Map([
        ['pnpm-lock.yaml', MOVED],
        ['mise.lock', MISE_MOVED],
      ]);
    const lock = await gate(repo, LOCK_BRANCH, scan(), both);
    expect(lock.asked).toEqual([
      [
        { ecosystem: 'npm', name: 'example-a', from: '1.0.0', to: '1.0.1', fixed: [] },
        { ecosystem: 'npm', name: 'example-b', from: '2.0.0', to: '2.0.3', fixed: [] },
        { ecosystem: 'tool', name: 'k3d', from: '5.8.3', to: '5.9.0' },
        { ecosystem: 'tool', name: 'k3d', from: '5.8.3', to: '5.9.0' },
      ],
    ]);
    expect(lock.result).toMatchObject({ rule: 'move' });
    // Its words name the public list's move alone, never the package.
    expect(JSON.stringify(lock.result)).not.toMatch(/example-a|example-b/);
    // What the step writes on main differing from the pull request is refused, by its line alone.
    const other = await gate(
      repo,
      LOCK_BRANCH,
      scan(),
      () => new Map([...both(), ['pnpm-lock.yaml', LOCK.replace('1.0.0', '1.0.2')]]),
    );
    expect(other.result).toEqual({
      reason: 'pnpm-lock.yaml:5 is not what the pin step writes for the moves it carries',
    });
  });

  it('opens an issue for a move the step refused, saying the kind and naming no package, logs the step’s words, and makes the rest', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    const group = lockGroup({
      moves: [1],
      refused: [
        { move: 2, reason: 'ERR_PNPM_TRUST_DOWNGRADE example-b@2.0.3 has weaker provenance', kind: 'provenance' },
      ],
      changed: [{ path: 'pnpm-lock.yaml', text: LOCK.replace('example-a@1.0.0', 'example-a@1.0.1') }],
      steps: [{ move: 1, ecosystem: 'npm', name: 'example-a', before: ['1.0.0'], after: ['1.0.1'] }],
    });
    const w = harness(repo, () => made(scanned, scan().slice(0, 2), [group]));
    await w.pass();
    expect(openPins(repo).map((p) => p.title)).toEqual(['chore(pin): move example-a in pnpm-lock.yaml']);
    expect(repo.issues.map((i) => i.title)).toEqual([expect.stringMatching(/^Move a package in `?deploy.*\(mark2/)]);
    expect(repo.issues[0]?.body).toContain('could not make it on the commit it read');
    // The kind of refusal, in the watch's own words, and what will make the move go.
    expect(repo.issues[0]?.body).toContain('published with weaker provenance than the release before it');
    expect(repo.issues[0]?.body).toContain('an exception for it in `pnpm-workspace.yaml`, with its reason');
    // A move a finding asks for: neither its package nor its version, and nothing the tool said.
    expect(repo.issues[0]?.body).not.toMatch(/example-b|2\.0\.3|TRUST_DOWNGRADE|log says which/);
    expect(repo.issues[0]?.body).toContain('<!-- factory: pin-target  -->');
    expect(w.lines.find((line) => line.reason)).toMatchObject({
      level: 40,
      move: 2,
      reason: expect.stringContaining('TRUST_DOWNGRADE'),
    });
  });

  describe('a move the step refused as young', () => {
    // pnpm's own words for a release inside the days the step holds it to, as the step keeps them in one line.
    const YOUNG =
      'pnpm refused example-b@2.0.3: 1 version does not meet the minimumReleaseAge constraint: example-b@2.0.3 was published at 2026-11-08T20:04:53.306Z, within the minimumReleaseAge cutoff (2026-11-04T05:00:00.000Z)';
    const A_ALONE = {
      moves: [1],
      changed: [{ path: 'pnpm-lock.yaml', text: LOCK.replace('example-a@1.0.0', 'example-a@1.0.1') }],
      steps: [{ move: 1, ecosystem: 'npm' as const, name: 'example-a', before: ['1.0.0'], after: ['1.0.1'] }],
    };

    it('opens no issue for it, makes the rest of its group, and says once that it waits', async () => {
      const repo = new FakeRepo(files());
      const scanned = repo.main;
      const group = lockGroup({ ...A_ALONE, refused: [{ move: 2, reason: YOUNG, kind: 'young' }] });
      const w = harness(repo, () => made(scanned, scan().slice(0, 2), [group]));
      await w.pass();
      await w.pass();
      expect(openPins(repo).map((p) => p.title)).toEqual(['chore(pin): move example-a in pnpm-lock.yaml']);
      expect(repo.issues).toEqual([]);
      expect(w.lines.filter((line) => String(line.msg).includes('has waited its days'))).toHaveLength(1);
      // The step's own words are the worker's log's, as any refusal's.
      expect(w.lines.find((line) => line.reason)).toMatchObject({ level: 40, move: 2, reason: YOUNG });
    });

    it('goes by the kind the step said of it, and never by its words', async () => {
      const passed = async (refused: { move: number; reason: string; kind: 'young' | 'other' }) => {
        const repo = new FakeRepo(files());
        const scanned = repo.main;
        const group = lockGroup({ ...A_ALONE, refused: [refused] });
        await harness(repo, () => made(scanned, scan().slice(0, 2), [group])).pass();
        return repo.issues.map((issue) => issue.body ?? '');
      };
      // Young by its kind, in words that say nothing of it: no issue.
      expect(await passed({ move: 2, reason: 'it would not', kind: 'young' })).toEqual([]);
      // Of no kind, in a young refusal's words: its issue, which claims nothing.
      const [body, ...rest] = await passed({ move: 2, reason: YOUNG, kind: 'other' });
      expect(rest).toEqual([]);
      expect(body).toContain('The watch makes the move once a scan can; or move it by hand');
    });

    it('leaves its pull request open through the week the waits grow: neither closed, nor opened again', async () => {
      const repo = new FakeRepo(files());
      const scanned = repo.main;
      // A routine update the scan listed at four days old, when that was its wait, and made.
      const update: ReadMove = { ...npm(1, 'example-b', '2.0.0', '2.0.3', 8), clears: NONE, deadline: undefined };
      const wrote = {
        moves: [1],
        changed: [{ path: 'pnpm-lock.yaml', text: LOCK.replace('example-b@2.0.0', 'example-b@2.0.3') }],
        steps: [{ move: 1, ecosystem: 'npm' as const, name: 'example-b', before: ['2.0.0'], after: ['2.0.3'] }],
      };
      const refused = {
        moves: [],
        refused: [{ move: 1, reason: YOUNG, kind: 'young' }],
        changed: [],
        steps: [],
      };
      const days = [lockGroup(wrote), lockGroup(refused), lockGroup(refused), lockGroup(wrote)];
      let at = 0;
      const w = harness(repo, () => {
        const read = today(scanned, [update], 42_000_000_101 + at);
        const group = days[at] as MadeGroup;
        return {
          ...read,
          made: { version: 1, repository: read.repository, run: String(read.run.id), commit: scanned, groups: [group] },
        };
      });
      await w.pass();
      const [pull] = openPins(repo);
      expect(pull?.title).toBe('chore(pin): move example-b in pnpm-lock.yaml');
      const head = repo.refs.get(pull?.head ?? '');
      // The scan still lists it (a move once listed stands), and its step now holds it to seven days: two days so.
      for (at = 1; at <= 2; at++) {
        await w.pass();
        expect(openPins(repo).map((p) => p.number)).toEqual([pull?.number]);
        expect(repo.refs.get(pull?.head ?? '')).toBe(head);
        expect(repo.issues).toEqual([]);
      }
      // Seven days old: made again, on the pull request that stood.
      at = 3;
      await w.pass();
      expect(repo.pulls.filter((p) => p.head.startsWith('factory/pin/')).map((p) => [p.number, p.state])).toEqual([
        [pull?.number, 'open'],
      ]);
      expect(repo.issues).toEqual([]);
    });

    it('closes an issue that stood for the move, saying that it waits and asks nothing', async () => {
      const repo = new FakeRepo(files());
      const scanned = repo.main;
      let reason = 'ERR_PNPM_TRUST_DOWNGRADE example-b@2.0.3 has weaker provenance';
      let kind = 'provenance';
      const w = harness(repo, () =>
        made(scanned, scan().slice(0, 2), [lockGroup({ ...A_ALONE, refused: [{ move: 2, reason, kind }] })]),
      );
      await w.pass();
      expect(repo.issues.map((i) => i.state)).toEqual(['open']);
      reason = YOUNG;
      kind = 'young';
      await w.pass();
      expect(repo.issues.map((i) => i.state)).toEqual(['closed']);
      expect(repo.issues[0]?.comments.at(-1)).toMatch(
        /lists this move, and its pin step holds it until what it resolves has waited its days\. Nothing is asked of anyone/,
      );
    });
  });

  it('says of a move a registry did not answer for that nothing is asked, and closes its issue once a scan makes it', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    const moved = {
      moves: [1],
      changed: [{ path: 'pnpm-lock.yaml', text: LOCK.replace('example-a@1.0.0', 'example-a@1.0.1') }],
      steps: [{ move: 1, ecosystem: 'npm' as const, name: 'example-a', before: ['1.0.0'], after: ['1.0.1'] }],
    };
    // The step's line names the host, for the log alone.
    const refused = { move: 2, reason: 'registry.npmjs.org did not answer.', kind: 'unanswered' as const };
    let groups = [lockGroup({ ...moved, refused: [refused] })];
    const w = harness(repo, () => made(scanned, scan().slice(0, 2), groups));
    await w.pass();
    // Unlike a young release, it has an issue: one that never clears is then an open issue, whose age says so.
    expect(repo.issues).toHaveLength(1);
    const issue = repo.issues[0];
    expect(issue?.state).toBe('open');
    expect(issue?.body).toContain(
      'The scan’s pin step could not make it on the commit it read: a registry did not answer when the step asked it. Nothing is asked of you: the watch makes the move on a later day’s scan, once the registry answers, and closes this issue then.',
    );
    expect(issue?.body).not.toMatch(/registry\.npmjs\.org|move it by hand/);
    expect(issueWhyOf(issue?.body)).toEqual({ issue: 'refused', refusal: 'unanswered' });
    // The rest of its group goes on, and the same refusal the next pass is the same issue.
    expect(openPins(repo).map((p) => p.title)).toEqual(['chore(pin): move example-a in pnpm-lock.yaml']);
    await w.pass();
    expect(repo.issues).toHaveLength(1);
    // A scan whose step was answered refuses nothing: the issue is closed.
    groups = [lockGroup({ ...moved, refused: [] })];
    await w.pass();
    expect(repo.issues.map((each) => each.state)).toEqual(['closed']);
  });

  it('says of a routine update pnpm resolved past its target that the newer release has not waited, naming it, and asks nothing', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    // The step's own line (apps/runner/src/pins.ts, `movePackage`), as the scan sealed it.
    const reason =
      'pnpm resolved example-b to 2.0.2, past the 2.0.1 asked for: a move goes to the release the scan listed, and no further.';
    const update: ReadMove = {
      ...npm(1, 'example-b', '2.0.0', '2.0.1', 8),
      mark: 'markb0000000',
      clears: NONE,
      deadline: undefined,
    };
    const group = lockGroup({
      moves: [],
      refused: [{ move: 1, reason, kind: 'resolved', past: ['2.0.2'] }],
      changed: [],
      steps: [],
    });
    const read = today(scanned, [update], 42_000_000_101);
    const moves: Moves = {
      ...read,
      made: { version: 1, repository: read.repository, run: '42000000101', commit: scanned, groups: [group] },
    };
    const w = harness(repo, () => moves);
    await w.pass();
    expect(openPins(repo)).toEqual([]);
    expect(repo.issues).toHaveLength(1);
    const body = repo.issues[0]?.body ?? '';
    expect(body).toContain(
      'The scan’s pin step could not make it on the commit it read: it asked pnpm for the release the scan listed, and pnpm resolved a newer one, `2.0.2`, which has not waited seven days. Nothing is asked of you: the watch makes the move on a later day’s scan, once the scan lists that release.',
    );
    expect(body).toContain('**A routine update** `example-b` to `2.0.1`');
    // The step's line is the worker's log's, never the issue's.
    expect(body).not.toMatch(/asked for|no further|log says which/);
    expect(w.lines.find((line) => line.reason)).toMatchObject({ level: 40, move: 1, reason });
    // As the step now seals it, its kind and the release beside words nothing reads: the same issue.
    const sealed = new FakeRepo(files());
    const typed = {
      ...group,
      refused: [{ move: 1, reason: 'it would not', kind: 'resolved' as const, past: ['2.0.2'] }],
    };
    await harness(sealed, () => ({
      ...moves,
      made: { ...(moves.made as Made), commit: sealed.main, groups: [typed] },
    })).pass();
    expect(sealed.issues.map((issue) => issue.body)).toEqual([body]);
    // A move a finding asks for never has this refusal; were its reason read so, its issue would name no release.
    const fix = { ...update, clears: { ...NONE, HIGH: 1 }, deadline: '2026-12-01' };
    const said = issueOf(fix, moves, STEP_REFUSED, 'resolved', '2.0.2');
    expect(said.body).toContain('pnpm resolved a newer one, which has not waited');
    expect(said.body).not.toMatch(/example-b|2\.0\.2/);
  });

  it('keeps one issue for a routine major pnpm refused, day after day and release after release, naming its package and release', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    const reason = 'pnpm refused example-b@3.0.0: High-risk trust downgrade (possible package takeover)';
    /** The routine major, at a place in the day's list, and what the scan made of its group: nothing, and why. */
    const day = (index: number, run: number, others: ReadMove[] = [], to = '3.0.0'): Moves => {
      const major: ReadMove = {
        ...npm(index, 'example-b', '2.0.0', to, 8),
        mark: 'markb0000000',
        major: true,
        clears: NONE,
        // What its pins have open is a finding's, and no part of an issue that names the package.
        leaves: { ...NONE, HIGH: 2 },
        deadline: undefined,
      };
      const group = lockGroup({
        major: true,
        moves: [],
        refused: [{ move: index, reason, kind: 'provenance' }],
        changed: [],
        steps: [],
      });
      const read = today(scanned, [...others, major], run);
      return {
        ...read,
        made: { version: 1, repository: read.repository, run: String(run), commit: scanned, groups: [group] },
      };
    };
    let moves = day(1, 42_000_000_101);
    const w = harness(repo, () => moves);
    await w.pass();
    expect(openPins(repo)).toEqual([]);
    expect(repo.issues).toHaveLength(1);
    const [issue] = repo.issues;
    expect(issue?.title).toMatch(/^Move a package in .*pnpm-lock\.yaml \(markb0000000\) to a newer release$/);
    expect(issue?.labels).toEqual([PIN_LABEL]);
    expect(issue?.body).toContain('<!-- factory: pin-issue lockfile-markb0000000 -->');
    expect(issue?.body).toContain(
      'The scan’s pin step could not make it on the commit it read: pnpm refuses the release, which was published with weaker provenance than the release before it.',
    );
    // A routine update has no finding behind it: its issue names the package and the release, in code.
    expect(issue?.body).toContain(
      '**A routine update** `example-b` to `3.0.0`: a newer release, with no advisory behind it and no deadline.',
    );
    expect(issue?.body).toContain('<!-- factory: pin-target version%203.0.0 -->');
    // What pnpm said is the worker's log's, and never the public issue's; nor is what the package's pins have open.
    expect(issue?.body).not.toMatch(
      /trust downgrade|package takeover|log says which|its alerts|2 high|open that it leaves/,
    );
    expect(w.lines.find((line) => line.reason)).toMatchObject({ level: 40, move: 1, mark: 'markb0000000', reason });

    // The next day's scan: another run, the move at another place in its list, the release refused still.
    const first = { number: issue?.number, body: issue?.body, title: issue?.title };
    moves = day(2, 42_000_000_202, [k3d(1, 'k3d-tools')]);
    await w.pass();
    // And a worker started again that day.
    await harness(repo, () => moves).pass();
    expect(repo.issues).toHaveLength(1);
    expect(repo.issues[0]).toMatchObject({ number: first.number, title: first.title, state: 'open' });
    expect(repo.issues[0]?.body).toContain('<!-- factory: pin-issue lockfile-markb0000000 -->');
    expect(repo.issues[0]?.body).toContain('runs/42000000202');
    expect(repo.issues[0]?.comments).toEqual([]);
    // A later release of the same package, refused too: the same issue, by its mark, now naming that release alone.
    moves = day(1, 42_000_000_250, [], '3.0.1');
    await w.pass();
    expect(repo.issues).toHaveLength(1);
    expect(repo.issues[0]).toMatchObject({ number: first.number, title: first.title, state: 'open' });
    expect(repo.issues[0]?.body).toContain('`example-b` to `3.0.1`');
    expect(repo.issues[0]?.body).not.toContain('3.0.0');
    // One Martin closed is opened again for a release later still, as any issue of the watch's is for a later target.
    if (repo.issues[0]) repo.issues[0].state = 'closed';
    await w.pass();
    expect(repo.issues[0]?.state).toBe('closed');
    moves = day(1, 42_000_000_260, [], '3.0.2');
    await w.pass();
    expect(repo.issues[0]).toMatchObject({ number: first.number, state: 'open' });
    expect(repo.issues[0]?.body).toContain('`example-b` to `3.0.2`');
    moves = day(2, 42_000_000_202, [k3d(1, 'k3d-tools')]);
    await w.pass();
    // Once pnpm takes the release and the scan makes the move, its pull request opens and the issue closes.
    const read = today(scanned, [{ ...(day(1, 1).moves[0] as ReadMove) }], 42_000_000_303);
    const UPDATED = LOCK.replace('example-b@2.0.0', 'example-b@3.0.0');
    moves = {
      ...read,
      made: {
        version: 1,
        repository: read.repository,
        run: '42000000303',
        commit: scanned,
        groups: [
          lockGroup({
            major: true,
            moves: [1],
            changed: [{ path: 'pnpm-lock.yaml', text: UPDATED }],
            steps: [{ move: 1, ecosystem: 'npm', name: 'example-b', before: ['2.0.0'], after: ['3.0.0'] }],
          }),
        ],
      },
    };
    await w.pass();
    expect(openPins(repo).map((p) => p.head)).toEqual([pinBranchFor(TOOLCHAIN_FILES, true)]);
    expect(repo.issues[0]?.state).toBe('closed');
  });

  it('waits when a file the step wrote has changed on main, or when the scan made none', async () => {
    const changed = new FakeRepo(files());
    const scanned = changed.main;
    changed.push({ 'pnpm-lock.yaml': `${LOCK}\n` });
    const a = harness(changed, () => made(scanned, scan().slice(0, 2), [lockGroup()]));
    await a.pass();
    expect(writes(a.sent)).toEqual([]);

    const none = new FakeRepo(files());
    const b = harness(none, () => day(none.main, scan().slice(0, 2)));
    await b.pass();
    expect(writes(b.sent)).toEqual([]);
  });

  it('told one move of a group the step made, commits the group whole, as the scan made it and the gate makes it', async () => {
    const repo = new FakeRepo(files());
    const moves = [scan()[0] as ReadMove, { ...(scan()[1] as ReadMove), name: 'a package in `pnpm-lock.yaml`' }];
    const told = moves[0]?.name as string;
    const w = harness(repo, () => made(repo.main, moves, [lockGroup()]), [told]);
    await w.pass();
    const [pull] = openPins(repo);
    expect(pull?.head).toBe(LOCK_BRANCH);
    expect(repo.file(repo.refs.get(LOCK_BRANCH) as string, 'pnpm-lock.yaml')).toBe(MOVED);
    expect(carriedBy(pull?.body)).toEqual(moves.map((move) => move.mark).sort());
    expect((await gate(repo, LOCK_BRANCH, moves, () => new Map([['pnpm-lock.yaml', MOVED]]))).result).toMatchObject({
      rule: 'move',
    });
    // A move of the group it was not told, refused by the step, has no issue of the watch's: one told has.
    const refused = (index: number) =>
      lockGroup({
        moves: [3 - index],
        refused: [{ move: index, reason: 'ERR_PNPM_TRUST_DOWNGRADE', kind: 'provenance' }],
        changed: [{ path: 'pnpm-lock.yaml', text: MOVED }],
      });
    const other = new FakeRepo(files());
    await harness(other, () => made(other.main, moves, [refused(2)]), [told]).pass();
    expect(other.issues).toEqual([]);
    expect(openPins(other)).toHaveLength(1);
    const own = new FakeRepo(files());
    await harness(own, () => made(own.main, moves, [refused(1)]), [told]).pass();
    expect(own.issues).toHaveLength(1);
  });

  it('writes nothing again while the scan makes the same bytes, and moves its branch when they change', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    let group = lockGroup();
    const w = harness(repo, () => made(scanned, scan().slice(0, 2), [group]));
    await w.pass();
    const first = repo.refs.get(LOCK_BRANCH);
    await w.pass();
    expect(repo.refs.get(LOCK_BRANCH)).toBe(first);
    group = lockGroup({ changed: [{ path: 'pnpm-lock.yaml', text: MOVED.replace('1.0.1', '1.0.2') }] });
    await w.pass();
    expect(repo.refs.get(LOCK_BRANCH)).not.toBe(first);
    expect(openPins(repo)).toHaveLength(1);
  });

  it('a restart keeps the head of a pull request whose files the scan wrote, while main has not changed them', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    const today = () => made(scanned, scan().slice(0, 2), [lockGroup()]);
    await harness(repo, today, '*', new WatchedHeads()).pass();
    const first = repo.refs.get(LOCK_BRANCH) as string;
    // main moves elsewhere, then the worker starts again: a new record, and the same head taken as its own.
    repo.push({ 'deploy/k3d/cluster.yaml': 'kind: Simple\n' });
    const heads = new WatchedHeads();
    const again = harness(repo, today, '*', heads);
    await again.pass();
    expect(repo.refs.get(LOCK_BRANCH)).toBe(first);
    expect(heads.get(day(scanned, []).repository, LOCK_BRANCH)).toBe(first);
    expect(writes(again.sent)).toEqual([]);
    // The scan's bytes for the lockfile change: the branch no longer holds them, and is written again.
    const moved = harness(
      repo,
      () =>
        made(scanned, scan().slice(0, 2), [
          lockGroup({ changed: [{ path: 'pnpm-lock.yaml', text: MOVED.replace('1.0.1', '1.0.2') }] }),
        ]),
      '*',
      new WatchedHeads(),
    );
    await moved.pass();
    expect(repo.refs.get(LOCK_BRANCH)).not.toBe(first);
  });

  describe('Node at two of its images, alpine and Debian, which the step moves as one', () => {
    const ALPINE = 'apps/console/Dockerfile';
    const DEBIAN = 'apps/runner/Dockerfile';
    const from = (tag: string, at: string) => `FROM node:${tag}@${at} AS base\n`;
    const mise = (version: string) => `[tools]\nnode = "${version}"\nk3d = "5"\n`;
    const miseLock = (version: string) => `[[tools.node]]\nversion = "${version}"\n\n${MISE_LOCK}`;
    const before = () => ({
      ...files(),
      'mise.toml': mise('24.22.3'),
      'mise.lock': miseLock('24.22.3'),
      [ALPINE]: from('24.22.3-alpine3.24', digest('node/alpine-old')),
      [DEBIAN]: from('24.22.3-trixie-slim', digest('node/debian-old')),
    });
    const after = [
      { path: ALPINE, text: from('24.23.0-alpine3.24', digest('node/alpine')) },
      { path: DEBIAN, text: from('24.23.0-trixie-slim', digest('node/debian')) },
      { path: 'mise.lock', text: miseLock('24.23.0') },
      { path: 'mise.toml', text: mise('24.23.0') },
    ];
    const image = (index: number, pin: string, from: string, to: string): ReadMove =>
      move({ index, name: 'node', pins: [{ file: pin, line: 1 }], from, to: `image ${to}`, lane: 'worker' });
    // The scan's two moves of Node, by image, as it listed them on 3 December 2026 (#1328, #1329).
    const moves = () => [
      image(1, DEBIAN, '24.22.3-trixie-slim', `24.23.0-trixie-slim@${digest('node/debian')}`),
      image(2, ALPINE, '24.22.3-alpine3.24', `24.23.0-alpine3.24@${digest('node/alpine')}`),
    ];
    const nodeGroup = (): MadeGroup => ({
      files: [...TOOLCHAIN_FILES],
      major: false,
      moves: [1, 2],
      refused: [],
      changed: after,
      // Each is Node's move, from the release to the release, as the step makes it (`stepOf`).
      steps: moves().map((m) => ({
        move: m.index,
        ecosystem: 'node' as const,
        name: 'node',
        before: ['24.22.3'],
        after: ['24.23.0'],
      })),
    });
    const NODE_BRANCH = MISE_BRANCH;

    it('is one group and one branch, whichever image a move is at, the runtime that runs Node too', () => {
      const [debian, alpine] = moves() as [ReadMove, ReadMove];
      const runtime = { ...alpine, name: 'gcr.io/distroless/nodejs24-debian13', from: 'nonroot' };
      for (const m of [debian, alpine, runtime]) {
        expect(madeByStep(m)).toBe(true);
        expect(writtenBy(m)).toEqual(TOOLCHAIN_FILES);
        expect(branchOf(m)).toBe(NODE_BRANCH);
      }
      expect(new Set([debian, alpine, runtime].map((m) => groupKey(groupOf(m)))).size).toBe(1);
      // k3d's move writes mise.lock too: it is in the same group, as two groups would each write the file whole.
      expect(groupKey(groupOf(scan()[2] as ReadMove))).toBe(groupKey(groupOf(debian)));
      expect(branchOf(scan()[2] as ReadMove)).toBe(NODE_BRANCH);
      // A major of Node rides apart from Node's other moves, as any major does.
      expect(branchOf({ ...debian, major: true })).not.toBe(NODE_BRANCH);
    });

    it('opens one pull request for both, as the scan made them, and the review gate passes it', async () => {
      const repo = new FakeRepo(before());
      const scanned = repo.main;
      await harness(repo, () => made(scanned, moves(), [nodeGroup()])).pass();
      const pulls = openPins(repo);
      expect(pulls.map((p) => p.head)).toEqual([NODE_BRANCH]);
      expect(pulls[0]?.title).toBe('chore(pin): move node to 24.23.0');
      expect(carriedBy(pulls[0]?.body)).toEqual(['node']);
      const head = repo.refs.get(NODE_BRANCH) as string;
      for (const { path, text } of after) expect(repo.file(head, path)).toBe(text);
      const gated = await gate(repo, NODE_BRANCH, moves(), () => new Map(after.map((f) => [f.path, f.text])));
      expect(gated.asked).toHaveLength(1);
      expect(gated.asked[0]?.map((step) => [step.ecosystem, step.from, step.to])).toEqual([
        ['node', '24.22.3', '24.23.0'],
        ['node', '24.22.3', '24.23.0'],
      ]);
      expect(gated.result).toMatchObject({ rule: 'move' });
      expect(repo.issues).toEqual([]);
    });
  });

  describe('Node and k3d both behind, each a move that writes mise.lock', () => {
    const ALPINE = 'apps/console/Dockerfile';
    const from = (tag: string, at: string) => `FROM node:${tag}@${at} AS base\n`;
    const mise = (version: string) => `[tools]\nnode = "${version}"\nk3d = "5"\n`;
    const miseLock = (node: string, tool: string) =>
      `[[tools.node]]\nversion = "${node}"\n\n[[tools.k3d]]\nversion = "${tool}"\n`;
    const before = () => ({
      ...files(),
      'mise.toml': mise('24.22.3'),
      'mise.lock': miseLock('24.22.3', '5.8.3'),
      [ALPINE]: from('24.22.3-alpine3.24', digest('node/alpine-old')),
    });
    const after = [
      { path: ALPINE, text: from('24.23.0-alpine3.24', digest('node/alpine')) },
      { path: 'mise.lock', text: miseLock('24.23.0', '5.9.0') },
      { path: 'mise.toml', text: mise('24.23.0') },
    ];
    const node = (): ReadMove =>
      move({
        index: 1,
        name: 'node',
        pins: [{ file: ALPINE, line: 1 }],
        from: '24.22.3-alpine3.24',
        to: `image 24.23.0-alpine3.24@${digest('node/alpine')}`,
        lane: 'worker',
      });
    // k3d's two images, at the line of mise.lock its entry's version is on.
    const tool = (index: number, image: string): ReadMove => ({
      ...k3d(index, image),
      pins: [{ file: 'mise.lock', line: 5 }],
    });
    const moves = () => [node(), tool(2, 'k3d-tools'), tool(3, 'k3d-proxy')];
    const group = (): MadeGroup => ({
      files: [...TOOLCHAIN_FILES],
      major: false,
      moves: [1, 2, 3],
      refused: [],
      changed: after,
      steps: [
        { move: 1, ecosystem: 'node', name: 'node', before: ['24.22.3'], after: ['24.23.0'] },
        { move: 2, ecosystem: 'tool', name: 'k3d', before: ['5.8.3'], after: ['5.9.0'] },
        { move: 3, ecosystem: 'tool', name: 'k3d', before: ['5.8.3'], after: ['5.9.0'] },
      ],
    });

    it('is one group, so no move of the day writes mise.lock in a second pull request', () => {
      expect(new Set(moves().map((m) => groupKey(groupOf(m)))).size).toBe(1);
      expect(new Set(moves().map((m) => branchOf(m)))).toEqual(new Set([MISE_BRANCH]));
      // A major still rides apart, as a lockfile's does; a routine update is on the same branch.
      const [first] = moves() as [ReadMove];
      expect(branchOf({ ...first, major: true })).not.toBe(MISE_BRANCH);
      expect(branchOf({ ...(moves()[1] as ReadMove), clears: NONE })).toBe(MISE_BRANCH);
    });

    it('opens one pull request carrying them all, as the scan made them, and the review gate passes it', async () => {
      const repo = new FakeRepo(before());
      const scanned = repo.main;
      await harness(repo, () => made(scanned, moves(), [group()])).pass();
      const pulls = openPins(repo);
      expect(pulls.map((p) => p.head)).toEqual([MISE_BRANCH]);
      expect(pulls[0]?.title).toBe('chore(pin): move 2 pins in mise.lock and 2 more');
      expect(carriedBy(pulls[0]?.body)).toEqual(['ghcr.io/k3d-io/k3d-proxy', 'ghcr.io/k3d-io/k3d-tools', 'node']);
      const head = repo.refs.get(MISE_BRANCH) as string;
      for (const { path, text } of after) expect(repo.file(head, path)).toBe(text);
      const gated = await gate(repo, MISE_BRANCH, moves(), () => new Map(after.map((f) => [f.path, f.text])));
      expect(gated.asked).toHaveLength(1);
      expect(gated.asked[0]?.map((step) => [step.ecosystem, step.name, step.from, step.to])).toEqual([
        ['node', 'node', '24.22.3', '24.23.0'],
        ['tool', 'k3d', '5.8.3', '5.9.0'],
        ['tool', 'k3d', '5.8.3', '5.9.0'],
      ]);
      expect(gated.result).toMatchObject({ rule: 'move' });
      expect(repo.issues).toEqual([]);
    });
  });

  describe('Playwright’s image, which brings its library (test 6)', () => {
    const BROWSER = 'apps/factory/Dockerfile.browser';
    const MANIFEST = 'apps/factory/package.json';
    const PLAYWRIGHT = 'mcr.microsoft.com/playwright';
    const browser = (tag: string, at: string) =>
      `FROM node:24.22.2-trixie-slim AS node\nFROM ${PLAYWRIGHT}:${tag}@${at} AS browsers\n`;
    const manifest = (range: string) => `{\n  "dependencies": {\n    "playwright": "${range}"\n  }\n}\n`;
    const LIBRARY = `${LOCK}  playwright@1.65.0:\n    resolution: {integrity: sha512-p}\n`;
    const withBrowser = () => ({
      ...files(),
      'pnpm-lock.yaml': LIBRARY,
      [BROWSER]: browser('v1.65.0-noble', digest('playwright/old')),
      [MANIFEST]: manifest('^1.65.0'),
    });
    const image = (index: number): ReadMove =>
      move({
        index,
        name: PLAYWRIGHT,
        pins: [{ file: BROWSER, line: 2 }],
        from: 'v1.65.0-noble',
        to: `image v1.65.1-noble@${digest('playwright/new')}`,
        lane: 'worker',
      });
    const changed = (lock: string) => [
      { path: BROWSER, text: browser('v1.65.1-noble', digest('playwright/new')) },
      { path: MANIFEST, text: manifest('^1.65.1') },
      { path: 'pnpm-lock.yaml', text: lock.replace('playwright@1.65.0', 'playwright@1.65.1') },
    ];
    const step = { move: 3, ecosystem: 'docker' as const, name: PLAYWRIGHT, before: ['v1.65.0-noble'] };

    it('is made by the step, in the lockfile’s group, as the day’s lockfile moves are', () => {
      expect(madeByStep(image(3))).toBe(true);
      expect(writtenBy(image(3))).toEqual(TOOLCHAIN_FILES);
      expect(groupOf(image(3))).toEqual(groupOf(scan()[0] as ReadMove));
      expect(stepOf(image(3), undefined)).toEqual({
        ecosystem: 'docker',
        name: PLAYWRIGHT,
        from: 'v1.65.0-noble',
        to: `v1.65.1-noble@${digest('playwright/new')}`,
      });
      // An image that brings nothing is a pin's edit, as it was.
      expect(madeByStep({ ...image(3), name: 'postgres' })).toBe(false);
    });

    it('opens one pull request with the day’s lockfile moves: the image, its library and their ranges together', async () => {
      const repo = new FakeRepo(withBrowser());
      const scanned = repo.main;
      const moves = [...scan().slice(0, 2), image(3)];
      const group = lockGroup({
        moves: [1, 2, 3],
        changed: changed(
          MOVED.replace(
            'example-b@2.0.3:\n    resolution: {integrity: sha512-b}\n',
            'example-b@2.0.3:\n    resolution: {integrity: sha512-b}\n  playwright@1.65.0:\n    resolution: {integrity: sha512-p}\n',
          ),
        ),
        steps: [...lockGroup().steps, { ...step, after: [`v1.65.1-noble@${digest('playwright/new')}`] }],
      });
      await harness(repo, () => made(scanned, moves, [group])).pass();
      const pulls = openPins(repo);
      expect(pulls.map((p) => p.head)).toEqual([LOCK_BRANCH]);
      const head = repo.refs.get(LOCK_BRANCH) as string;
      for (const { path, text } of group.changed) expect(repo.file(head, path)).toBe(text);
      expect(pulls[0]?.title).toBe('chore(pin): move 3 pins in pnpm-lock.yaml and 2 more');
      expect(carriedBy(pulls[0]?.body)).toEqual(['mark10000000', 'mark20000000', PLAYWRIGHT]);
      expect(pulls[0]?.body).toContain(
        '`mcr.microsoft.com/playwright` is one release with its library, `playwright`, `playwright-core`, `@playwright/test`',
      );
      expect(repo.issues).toEqual([]);
    });

    it('titles the image’s pull request alone by its tag, without its digest', async () => {
      const repo = new FakeRepo(withBrowser());
      const scanned = repo.main;
      const group = lockGroup({
        moves: [1],
        changed: changed(LIBRARY),
        steps: [{ ...step, move: 1, after: [`v1.65.1-noble@${digest('playwright/new')}`] }],
      });
      await harness(repo, () => made(scanned, [image(1)], [group])).pass();
      expect(openPins(repo).map((p) => p.title)).toEqual([
        'chore(pin): move mcr.microsoft.com/playwright to v1.65.1-noble',
      ]);
    });
  });
});

describe('the files a group’s moves write', () => {
  const sha = (of: string) => `sha256:${of.repeat(64)}`;
  const from = (image: string, tag: string, of: string) => `FROM ${image}:${tag}@${sha(of)} AS base\nRUN true\n`;
  const lockfile = {
    lockfile: true,
    name: 'a package in `pnpm-lock.yaml`',
    to: '',
    pins: [{ file: 'pnpm-lock.yaml', line: 0 }],
  };
  const image = (name: string, file: string) => ({
    lockfile: false,
    name,
    to: `image 2.0.0@${sha('b')}`,
    pins: [{ file, line: 1 }],
  });
  const node = image('node', 'apps/console/Dockerfile');
  const wrote = (path: string, before: string, after: string) => ({ path, before, after });
  const moved = (path: string, name: string) => wrote(path, from(name, '1.0.0', 'a'), from(name, '2.0.0', 'b'));

  it('lets a lockfile’s moves write the lockfile and the manifests, and nothing else', () => {
    const own = [wrote('pnpm-lock.yaml', LOCK, MOVED), wrote('apps/console/package.json', '{}', '{ }')];
    expect(strays([lockfile], own)).toBeUndefined();
    expect(strays([lockfile], [...own, wrote('mise.lock', MISE_LOCK, MISE_MOVED)])).toBe(
      'mise.lock is not a file these moves write',
    );
    expect(strays([lockfile], [...own, moved('apps/console/Dockerfile', 'node')])).toBe(
      'apps/console/Dockerfile is not a file these moves write',
    );
  });

  it('lets Node’s move write mise’s files and every FROM of an image that runs Node, whichever pin the scan named', () => {
    // The scan names an image once, at one of its pins: the step moves Node at each Dockerfile that runs it.
    const own = [
      wrote('mise.toml', 'node = "1.0.0"', 'node = "2.0.0"'),
      wrote('mise.lock', MISE_LOCK, MISE_MOVED),
      moved('apps/console/Dockerfile', 'node'),
      moved('apps/factory/Dockerfile', 'node'),
      moved('apps/runner/Dockerfile', 'gcr.io/distroless/nodejs24-debian13'),
    ];
    expect(strays([node], own)).toBeUndefined();
    expect(strays([node], [...own, moved('deploy/images/syft/Dockerfile', 'ghcr.io/anchore/syft')])).toBe(
      'deploy/images/syft/Dockerfile is not a file these moves write',
    );
    expect(strays([node], [...own, wrote('pnpm-lock.yaml', LOCK, MOVED)])).toBe(
      'pnpm-lock.yaml is not a file these moves write',
    );
  });

  it('holds a Dockerfile to its FROMs: no other line, and none added or removed', () => {
    const before = from('node', '1.0.0', 'a');
    expect(strays([node], [wrote('apps/console/Dockerfile', before, before.replace('RUN true', 'RUN false'))])).toBe(
      'apps/console/Dockerfile is not a file these moves write',
    );
    expect(strays([node], [wrote('apps/console/Dockerfile', before, `${from('node', '2.0.0', 'b')}RUN more\n`)])).toBe(
      'apps/console/Dockerfile is not a file these moves write',
    );
  });

  it('lets an image that runs Node bring its Node, and one with a library its lockfile, and each its own FROMs alone', () => {
    const runtime = image('gcr.io/distroless/nodejs24-debian13', 'apps/console/Dockerfile');
    expect(
      strays(
        [runtime],
        [
          moved('apps/console/Dockerfile', runtime.name),
          moved('apps/factory/Dockerfile', 'node'),
          wrote('mise.lock', MISE_LOCK, MISE_MOVED),
        ],
      ),
    ).toBeUndefined();
    const playwright = image('mcr.microsoft.com/playwright', 'apps/factory/Dockerfile.browser');
    const own = [
      moved('apps/factory/Dockerfile.browser', playwright.name),
      wrote('pnpm-lock.yaml', LOCK, MOVED),
      wrote('package.json', '{}', '{ }'),
    ];
    expect(strays([playwright], own)).toBeUndefined();
    expect(strays([playwright], [...own, moved('apps/factory/Dockerfile', 'node')])).toBe(
      'apps/factory/Dockerfile is not a file these moves write',
    );
    expect(strays([playwright], [...own, wrote('mise.toml', 'node = "1.0.0"', 'node = "2.0.0"')])).toBe(
      'mise.toml is not a file these moves write',
    );
  });

  it('lets a tool mise pins write mise.lock alone', () => {
    const tool = k3d(3, 'k3d-tools');
    expect(strays([tool], [wrote('mise.lock', MISE_LOCK, MISE_MOVED)])).toBeUndefined();
    expect(strays([tool], [wrote('mise.toml', 'k3d = "5"', 'k3d = "6"')])).toBe(
      'mise.toml is not a file these moves write',
    );
  });

  it('lets pnpm’s move write its manifests and the lockfile too, and no other tool’s', () => {
    const pnpm = { ...k3d(3, 'k3d-tools'), name: 'pnpm' };
    const own = [wrote('mise.lock', MISE_LOCK, MISE_MOVED), wrote('package.json', '{}', '{ }')];
    expect(strays([pnpm], [...own, wrote('pnpm-lock.yaml', LOCK, MOVED)])).toBeUndefined();
    expect(strays([k3d(3, 'k3d-tools')], own)).toBe('package.json is not a file these moves write');
  });

  it('leaves a group whose files stray unwritten, and says so once', async () => {
    const dockerfile = 'apps/example/Dockerfile';
    const repo = new FakeRepo({ ...files(), [dockerfile]: from('node', '1.0.0', 'a') });
    const stray = lockGroup({
      changed: [
        { path: dockerfile, text: from('node', '2.0.0', 'b') },
        { path: 'pnpm-lock.yaml', text: MOVED },
      ],
    });
    const h = harness(repo, () => made(repo.main, scan().slice(0, 2), [stray]));
    await h.pass();
    await h.pass();
    expect(writes(h.sent)).toEqual([]);
    expect(h.lines.filter((line) => String(line.msg).includes('wrote a file these moves do not write'))).toMatchObject([
      { stray: `${dockerfile} is not a file these moves write` },
    ]);
  });
});

describe('a move the pin step made, whose merge was undone on main', () => {
  it('holds its group, which the step makes whole, with an issue for each of its moves, until the move’s target changes', async () => {
    const repo = new FakeRepo(files());
    let scanned = repo.main;
    let group = lockGroup({
      moves: [1],
      changed: [{ path: 'pnpm-lock.yaml', text: LOCK.replace('a@1.0.0', 'a@1.0.1') }],
    });
    group.steps = group.steps.slice(0, 1);
    let moves = scan().slice(0, 1);
    const w = harness(repo, () => made(scanned, moves, [group]));
    await w.pass();
    const [pull] = openPins(repo);
    expect(pull?.head).toBe(LOCK_BRANCH);
    // Merged, then reverted on main; the next day's scan lists it again, with another package beside it.
    const merged = repo.push({ 'pnpm-lock.yaml': repo.file(LOCK_BRANCH, 'pnpm-lock.yaml') as string });
    Object.assign(pull as object, { state: 'closed', merged_at: '2026-11-11T09:00:00Z', merge_commit_sha: merged });
    repo.push({ 'pnpm-lock.yaml': LOCK });
    scanned = repo.main;
    group = lockGroup();
    moves = scan().slice(0, 2);
    await w.pass();
    await w.pass();
    expect(openPins(repo)).toEqual([]);
    const open = repo.issues.filter((i) => i.state === 'open');
    expect(open.map((i) => i.body.includes('its merge was then undone on `main`')).sort()).toEqual([false, true]);
    expect(open.find((i) => !i.body.includes('its merge was then undone'))?.body).toContain(
      'together with a move you closed, or whose merge was undone on `main`',
    );
    expect(w.lines.filter((line) => String(line.msg).includes('undone on main'))).toHaveLength(1);

    // A later release of the package undone is another move: the group is made, and both issues close.
    group = lockGroup({ changed: [{ path: 'pnpm-lock.yaml', text: MOVED.replace('a@1.0.1', 'a@1.0.2') }] });
    group.steps = [{ ...(group.steps[0] as MadeGroup['steps'][number]), after: ['1.0.2'] }, ...group.steps.slice(1)];
    moves = [npm(1, 'example-a', '1.0.0', '1.0.2', 5), ...moves.slice(1)];
    await w.pass();
    expect(openPins(repo).map((p) => p.head)).toEqual([LOCK_BRANCH]);
    expect(repo.issues.filter((i) => i.state === 'open')).toEqual([]);
  });

  it('holds it so too for a major Martin closed that a Critical moves into it', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    const [first, second] = scan() as [ReadMove, ReadMove];
    let moves = [{ ...first, major: true }];
    let group = lockGroup({ major: true, moves: [1] });
    group.steps = group.steps.slice(0, 1);
    const w = harness(repo, () => made(scanned, moves, [group]));
    await w.pass();
    const [pull] = openPins(repo);
    expect(pull?.head).toBe(pinBranchFor(TOOLCHAIN_FILES, true));
    repo.close(pull?.number as number);
    moves = [{ ...first, major: true, findings: [trivyCritical({ file: 'pnpm-lock.yaml', line: 5 })] }, second];
    group = lockGroup();
    await w.pass();
    expect(openPins(repo)).toEqual([]);
    expect(repo.issues.filter((i) => i.state === 'open').map((i) => i.body.includes('a move you closed'))).toEqual([
      true,
    ]);
  });
});

describe('Martin’s stops on a package the lockfile has at several versions', () => {
  /** The scan's move of the package: the copies it is of, their target, and the package's versions before and after. */
  interface Of {
    from: string;
    to: string;
    before: string[];
    after: string[];
    major?: boolean;
  }
  const lockOf = (versions: string[]) =>
    ["lockfileVersion: '9.0'", '', 'packages:', '', ...versions.map((v) => `  semver@${v}: {}`), ''].join('\n');
  /** Whether the move is made on `main`, once Martin closed the first one, or merged it and put it back. */
  async function madeAfter(stop: 'closes' | 'reverts' | 'keeps', first: Of, then: Of, old = false) {
    const repo = new FakeRepo({ ...files(), 'pnpm-lock.yaml': lockOf(first.before) });
    let of = first;
    let scanned = repo.main;
    const today = () => {
      const major = of.major ?? false;
      const step = { move: 1, ecosystem: 'npm' as const, name: 'semver', before: of.before, after: of.after };
      const changed = [{ path: 'pnpm-lock.yaml', text: lockOf(of.after) }];
      const group = lockGroup({ major, moves: [1], changed, steps: [step] });
      return made(scanned, [{ ...npm(1, 'semver', of.from, of.to, 5), major }], [group]);
    };
    const w = harness(repo, today);
    await w.pass();
    const [pull] = openPins(repo);
    if (!pull) throw new Error('The watch opened no pull request.');
    // A description from before a copy had a mark of its own.
    const whole = createHash('sha256')
      .update(JSON.stringify(['semver', first.before, first.after]))
      .digest('hex');
    if (old) pull.body = pull.body.replace(/pin-made [0-9a-f,]+/, `pin-made ${whole}`);
    if (stop === 'closes') repo.close(pull.number);
    else {
      const sha = repo.push({ 'pnpm-lock.yaml': lockOf(first.after) });
      Object.assign(pull, { state: 'closed', merged_at: '2026-11-11T09:00:00Z', merge_commit_sha: sha });
    }
    repo.push({ 'pnpm-lock.yaml': lockOf(then.before) });
    of = then;
    scanned = repo.main;
    await w.pass();
    return openPins(repo).length === 1;
  }
  const OLD = { from: '7.8.5', to: '7.8.6', before: ['5.7.2', '7.8.5'], after: ['5.7.2', '7.8.6'] };
  const BOTH = { from: '5.7.2, 7.8.5', to: '5.7.3, 7.8.6', before: OLD.before, after: ['5.7.3', '7.8.6'] };

  it.each<[string, Of, Of]>([
    ['another copy has moved', OLD, { ...OLD, before: ['5.7.3', '7.8.5'], after: ['5.7.3', '7.8.6'] }],
    ['another copy has gone', OLD, { ...OLD, before: ['7.8.5'], after: ['7.8.6'] }],
    ['another copy has its target', OLD, { ...OLD, before: ['7.8.5', '7.8.6'], after: ['7.8.6'] }],
    ['one of the two copies it is of has gone', BOTH, { ...OLD, before: ['7.8.5'], after: ['7.8.6'] }],
  ])('leaves a move he closed closed where %s', async (_, first, then) => {
    expect(await madeAfter('closes', first, then)).toBe(false);
  });

  const THERE = { ...OLD, before: ['5.7.2', '7.8.5', '7.8.6'], after: ['5.7.2', '7.8.6'] };
  it.each<[string, Of, Of]>([
    ['another copy has moved', OLD, { ...OLD, before: ['5.7.3', '7.8.5'], after: ['5.7.3', '7.8.6'] }],
    [
      'so has another, and main had the target all along',
      THERE,
      { ...THERE, before: ['5.7.3', '7.8.5', '7.8.6'], after: ['5.7.3', '7.8.6'] },
    ],
    ['one of the two copies it is of has gone', BOTH, { ...OLD, before: ['7.8.5'], after: ['7.8.6'] }],
  ])('leaves a move he reverted unmade where %s', async (_, first, then) => {
    expect(await madeAfter('reverts', first, then)).toBe(false);
  });

  it.each<[string, Of, Of]>([
    ['a later target', OLD, { ...OLD, to: '7.8.7', after: ['5.7.2', '7.8.7'] }],
    ['the copy on another line', OLD, { ...OLD, from: '5.7.2', to: '5.7.3', after: ['5.7.3', '7.8.5'] }],
    ['one copy more', OLD, BOTH],
    [
      'the major of a copy the move left where it was',
      { ...OLD, from: '5.7.2, 7.8.5' },
      { from: '5.7.2', to: '7.8.6', before: ['5.7.2'], after: ['7.8.6'], major: true },
    ],
    [
      'the fix of a copy whose major he closed',
      { from: '5.7.2', to: '7.8.6', before: ['5.7.2', '7.8.5'], after: ['7.8.5', '7.8.6'], major: true },
      { ...OLD, major: true },
    ],
  ])('makes %s, where he closed the move', async (_, first, then) => {
    expect(await madeAfter('closes', first, then)).toBe(true);
  });

  it('makes a move he reverted once it is of one copy more', async () => {
    expect(await madeAfter('reverts', OLD, BOTH)).toBe(true);
  });

  it('makes the fix of a copy a merged move left behind, or that came after it', async () => {
    const left = { from: '7.8.5', to: '7.8.6', before: ['7.8.5'], after: ['7.8.5', '7.8.6'] };
    expect(await madeAfter('keeps', left, { ...left, before: ['7.8.5', '7.8.6'], after: ['7.8.6'] })).toBe(true);
    // Where a parent's range stopped the merge at the fix, short of the target.
    const short = { ...left, to: '7.9.0' };
    expect(await madeAfter('keeps', short, { ...short, before: ['7.8.5', '7.8.6'], after: ['7.8.6'] })).toBe(true);
    // And beside the fix of a copy the merge had nothing to do with.
    const both = { ...BOTH, before: ['5.7.2', '7.8.5', '7.8.6'] };
    expect(await madeAfter('keeps', { ...OLD, after: both.before }, both)).toBe(true);
  });

  it('holds what he closed or put back by the mark of a description written before each copy had one', async () => {
    expect(await madeAfter('closes', BOTH, BOTH, true)).toBe(false);
    expect(await madeAfter('reverts', BOTH, BOTH, true)).toBe(false);
  });
});

describe('the mark that names a pull request’s run and moves', () => {
  it('reads back what it wrote, its names sorted and once each', () => {
    const body = `Moves.\n\n${namedMark(4021, ['vite', '@scope/pkg', 'vite'])}\n`;
    expect(namedBy(body)).toEqual({ run: 4021, names: ['@scope/pkg', 'vite'] });
  });

  it('reads nothing from a description with no mark, a broken one, or one that names no move', () => {
    expect(namedBy('a pull request of someone’s')).toBeUndefined();
    expect(namedBy('<!-- factory: pin-moves 12 %5B -->')).toBeUndefined();
    expect(namedBy(namedMark(12, []))).toBeUndefined();
    expect(namedBy(undefined)).toBeUndefined();
  });
});
