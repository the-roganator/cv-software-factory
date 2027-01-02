import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  isReason,
  kindOf,
  type Made,
  MOST_REASON,
  openMade,
  pastOf,
  type Refused,
  reasonOf,
  refusedOf,
  sealMade,
  TOOLCHAIN_FILES,
} from '../apps/factory/src/github/made.ts';
import type { ReadMove } from '../apps/factory/src/github/scanning.ts';
import { APP_REPOSITORY, FACTORY_REPOSITORY } from '../apps/factory/src/repositories.ts';
import { newKey, readKey } from '../apps/factory/src/vulnerabilities/state.ts';
import type { Derived, Undone } from './derive-in-sandbox.ts';
import { groupsOf, makeDay, makeGroup } from './pins.ts';
import { headOf } from './read-checkout.ts';

const LOCK = (a: string, b: string) =>
  `lockfileVersion: '9.0'\n\npackages:\n\n  example-a@${a}:\n    resolution: {integrity: sha512-a}\n\n  example-b@${b}:\n    resolution: {integrity: sha512-b}\n`;

function checkout(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'scan-pins-'));
  for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text);
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args], { cwd: dir });
  git('init', '--quiet');
  git('add', '.');
  git('commit', '--quiet', '--message', 'scanned');
  return dir;
}

/** What a derivation answers: these files, and what it refused and asked. */
const wrote = (files: [string, string][], refused: Undone[] = [], asked: [string, string][] = []): Derived => ({
  files: new Map(files),
  refused,
  asked: new Map(asked),
});

const COUNTS = { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0, UNKNOWN: 0 };
const npm = (index: number, name: string, from: string, to: string, lane: ReadMove['lane'] = 'worker'): ReadMove => ({
  repository: FACTORY_REPOSITORY,
  index,
  name: 'a package in `pnpm-lock.yaml`',
  pins: [{ file: 'pnpm-lock.yaml', line: 0 }],
  from: '',
  to: '',
  major: false,
  clears: COUNTS,
  leaves: COUNTS,
  newToday: 0,
  lane,
  lockfile: true,
  withheld: { package: name, from, to: `version ${to}`, pins: [{ file: 'pnpm-lock.yaml', line: 5 }] },
  findings: [],
});

describe('the scan’s making of the moves the pin step makes', () => {
  it('makes the factory’s worker moves and the app’s line moves the step makes, by group, in the order of moves.json', () => {
    const image: ReadMove = {
      ...npm(3, '', '', ''),
      lockfile: false,
      name: 'postgres',
      pins: [{ file: 'a.yaml', line: 1 }],
    };
    const tools: ReadMove = {
      ...image,
      index: 4,
      name: 'ghcr.io/k3d-io/k3d-tools',
      pins: [{ file: 'mise.lock', line: 2 }],
    };
    // Playwright's image brings its library in the lockfile: it is made with the day's lockfile moves, in their order.
    const playwright: ReadMove = {
      ...image,
      index: 5,
      name: 'mcr.microsoft.com/playwright',
      pins: [{ file: 'apps/factory/Dockerfile.browser', line: 26 }],
      from: 'v1.65.0-noble',
      to: `image v1.65.1-noble@sha256:${'1'.repeat(64)}`,
    };
    // Node's image brings the Node it runs, which the step moves wherever it is pinned: the toolchain's group.
    const node: ReadMove = {
      ...image,
      index: 6,
      name: 'node',
      pins: [{ file: 'apps/factory/Dockerfile', line: 11 }],
      from: '24.22.2-alpine3.24',
      to: `image 24.22.3-alpine3.24@sha256:${'2'.repeat(64)}`,
    };
    // Node's Debian image, and the runtime that runs Node, are moves of Node too: the same group, not one each.
    const debian: ReadMove = {
      ...node,
      index: 7,
      pins: [
        { file: 'apps/factory/Dockerfile.browser', line: 24 },
        { file: 'apps/runner/Dockerfile', line: 11 },
      ],
      from: '24.22.2-trixie-slim',
      to: `image 24.22.3-trixie-slim@sha256:${'3'.repeat(64)}`,
    };
    const runtime: ReadMove = {
      ...node,
      index: 8,
      name: 'gcr.io/distroless/nodejs24-debian13',
      pins: [{ file: 'apps/console/Dockerfile', line: 54 }],
      from: 'nonroot',
      to: `image nonroot@sha256:${'4'.repeat(64)}`,
    };
    const moves = [
      npm(1, 'example-a', '1.0.0', '1.0.1'),
      image,
      npm(2, 'example-b', '2.0.0', '2.0.3'),
      tools,
      playwright,
      node,
      debian,
      runtime,
    ];
    const groups = [...groupsOf(moves).values()];
    // The lockfile's, Playwright's, mise's tools' and Node's are the toolchain's one group: no file is in two.
    expect(groups.map((group) => group.map((move) => move.index))).toEqual([[1, 2, 4, 5, 6, 7, 8]]);
    // The app's are grouped as the factory's are.
    const app = moves.map((move) => ({ ...move, repository: APP_REPOSITORY }));
    expect([...groupsOf(app).values()].map((group) => group.map((move) => move.index))).toEqual([
      [1, 2, 4, 5, 6, 7, 8],
    ]);
    // An issue's lane is not the watch's.
    expect(groupsOf([npm(1, 'example-a', '1.0.0', '1.0.1', 'issue')]).size).toBe(0);
  });

  it('makes a package found only in an image of ours with the day’s lockfile moves, by the lockfile', async () => {
    const kustomization = 'deploy/overlays/local/image/kustomization.yaml';
    const inImage = (move: ReadMove): ReadMove => ({ ...move, pins: [{ file: kustomization, line: 0 }] });
    const app = [npm(1, 'example-a', '1.0.0', '1.0.1'), inImage(npm(2, 'example-b', '2.0.0', '2.0.3'))].map((move) => ({
      ...move,
      repository: APP_REPOSITORY,
    }));
    const groups = [...groupsOf(app).values()];
    expect(groups.map((group) => group.map((move) => move.index))).toEqual([[1, 2]]);
    // Alone it is still the toolchain's group, and what pnpm writes there is its own, not a stray.
    const dir = checkout({ 'pnpm-lock.yaml': LOCK('1.0.0', '2.0.0') });
    const group = await makeGroup(
      dir,
      [app[1] as ReadMove],
      async () => wrote([['pnpm-lock.yaml', LOCK('1.0.0', '2.0.3')]]),
      Date.parse('2026-11-20T05:00:00Z'),
    );
    expect([group.files, group.moves]).toEqual([['mise.lock', 'mise.toml', 'pnpm-lock.yaml'], [2]]);
  });

  it('seals nothing of a group whose step wrote a file its moves do not', async () => {
    const dockerfile = `FROM node:1.0.0@sha256:${'a'.repeat(64)}\n`;
    const dir = checkout({ 'pnpm-lock.yaml': LOCK('1.0.0', '2.0.0'), Dockerfile: dockerfile });
    await expect(
      makeGroup(dir, [npm(1, 'example-a', '1.0.0', '1.0.1')], async () =>
        wrote([
          ['pnpm-lock.yaml', LOCK('1.0.1', '2.0.0')],
          ['Dockerfile', dockerfile.replace('1.0.0', '2.0.0')],
        ]),
      ),
    ).rejects.toThrow('The pin step wrote a file its moves do not: Dockerfile is not a file these moves write.');
    // A file the commit does not hold, or holds as a link, has no text there to compare.
    symlinkSync('Dockerfile', join(dir, 'linked'));
    for (const path of ['new.yaml', 'linked'])
      await expect(
        makeGroup(dir, [npm(1, 'example-a', '1.0.0', '1.0.1')], async () => wrote([[path, 'x']])),
      ).rejects.toThrow('The pin step wrote a file the commit scanned does not hold.');
  });

  it('keeps what each made move moved, as the diff shows it, and a refused move with the step’s words', async () => {
    const dir = checkout({ 'pnpm-lock.yaml': LOCK('1.0.0', '2.0.0') });
    const group = await makeGroup(
      dir,
      [npm(1, 'example-a', '1.0.0', '1.0.1'), npm(2, 'example-b', '2.0.0', '2.0.3')],
      async ({ moves, ...asked }) => {
        // On the commit scanned, from its checkout, as of the scan's time, keeping each tag's answer (C-1).
        expect(asked).toMatchObject({
          source: pathToFileURL(realpathSync(dir)).href,
          commit: headOf(dir),
          workspace: true,
          asOf: Date.parse('2026-11-20T05:00:00Z'),
          asked: new Map(),
          undo: true,
        });
        expect(moves.map((step) => step.name)).toEqual(['example-a', 'example-b']);
        return wrote(
          [['pnpm-lock.yaml', LOCK('1.0.1', '2.0.0')]],
          [{ index: 1, words: 'example-b@2.0.3 is too young', kind: 'young' }],
          [
            ['node:24-slim', `sha256:${'9'.repeat(64)}`],
            ['localhost:5000/tools:v1', `sha256:${'8'.repeat(64)}`],
          ],
        );
      },
      Date.parse('2026-11-20T05:00:00Z'),
    );
    expect(group).toEqual({
      files: TOOLCHAIN_FILES,
      major: false,
      moves: [1],
      // With the kind the step said of it, which no reader takes from the words.
      refused: [{ move: 2, reason: 'example-b@2.0.3 is too young', kind: 'young' }],
      changed: [{ path: 'pnpm-lock.yaml', text: LOCK('1.0.1', '2.0.0') }],
      steps: [{ move: 1, ecosystem: 'npm', name: 'example-a', before: ['1.0.0'], after: ['1.0.1'] }],
      asked: [
        { image: 'localhost:5000/tools', tag: 'v1', digest: `sha256:${'8'.repeat(64)}` },
        { image: 'node', tag: '24-slim', digest: `sha256:${'9'.repeat(64)}` },
      ],
    });
  });

  it('makes a file’s fixes alone, its routine updates on a day it has none, and what waits for Martin apart', async () => {
    const NONE = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 };
    const behind = (index: number, name: string, from: string, to: string, major = false): ReadMove => ({
      ...npm(index, name, from, to),
      clears: NONE,
      major,
    });
    const moves = [
      npm(1, 'example-a', '1.0.0', '1.0.1'),
      behind(2, 'example-b', '2.0.0', '2.0.3'),
      behind(3, 'example-c', '3.0.0', '3.1.0'),
      behind(4, 'example-d', '4.0.0', '5.0.0', true),
    ];
    const indices = (day: readonly ReadMove[]) =>
      [...groupsOf(day).values()].map((group) => group.map((move) => move.index));
    // The fix alone, the routine updates left for a day with no fix, and the routine major apart.
    expect(indices(moves)).toEqual([[1], [4]]);
    // The next day, the fix merged: the routine updates together.
    expect(indices(moves.slice(1))).toEqual([[2, 3], [4]]);
    // The app's are chosen and grouped the same.
    expect(indices(moves.map((move) => ({ ...move, repository: APP_REPOSITORY })))).toEqual([[1], [4]]);

    const dir = checkout({ 'pnpm-lock.yaml': LOCK('1.0.0', '2.0.0') });
    const made = [];
    for (const group of [[moves[0] as ReadMove], moves.slice(1, 3)])
      made.push(
        await makeGroup(dir, group, async ({ commit, moves: steps }) => {
          // Each group on the commit scanned.
          expect(commit).toBe(headOf(dir));
          const names = steps.map((step) => step.name);
          return wrote([
            [
              'pnpm-lock.yaml',
              LOCK(names.includes('example-a') ? '1.0.1' : '1.0.0', names.includes('example-b') ? '2.0.3' : '2.0.0'),
            ],
          ]);
        }),
      );
    expect(made[0]).toMatchObject({ files: TOOLCHAIN_FILES, major: false, moves: [1] });
    expect(made[0]?.changed).toEqual([{ path: 'pnpm-lock.yaml', text: LOCK('1.0.1', '2.0.0') }]);
    expect(made[1]).toMatchObject({ files: TOOLCHAIN_FILES, major: false, moves: [2, 3] });
    expect(made[1]?.changed).toEqual([{ path: 'pnpm-lock.yaml', text: LOCK('1.0.0', '2.0.3') }]);
  });

  it('makes a file’s routine updates the day the step refuses its every fix, and keeps the refusals', async () => {
    const NONE = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 };
    const behind = (index: number, name: string): ReadMove => ({ ...npm(index, name, '2.0.0', '2.0.3'), clears: NONE });
    const moves = [
      npm(1, 'example-a', '1.0.0', '1.0.1'),
      npm(2, 'example-c', '3.0.0', '3.0.1'),
      behind(3, 'example-b'),
    ];
    const asked: number[][] = [];
    const make = (refuse: ReadonlySet<number>) => async (group: ReadMove[]) => {
      asked.push(group.map((move) => move.index));
      const indexes = group.map((move) => move.index);
      return {
        files: [...TOOLCHAIN_FILES],
        major: false,
        moves: indexes.filter((index) => !refuse.has(index)),
        refused: indexes.filter((index) => refuse.has(index)).map((index) => refusedOf(index, 'refused')),
        changed: [],
        steps: [],
      };
    };
    // Both fixes refused: the routine update is made on its own, and the group keeps both refusals.
    const day = await makeDay(moves, make(new Set([1, 2])));
    expect(asked).toEqual([[1, 2], [3]]);
    expect(day.map((group) => [group.moves, group.refused.map((r) => r.move)])).toEqual([[[3], [1, 2]]]);
    // One fix made: the routine update waits for a day with none.
    asked.length = 0;
    const one = await makeDay(moves, make(new Set([1])));
    expect(asked).toEqual([[1, 2]]);
    expect(one.map((group) => group.moves)).toEqual([[2]]);
  });

  it('seals no reason its reader refuses: whatever the step says of a refusal is one line, cut to the most', async () => {
    const dir = checkout({ 'pnpm-lock.yaml': LOCK('1.0.0', '2.0.0') });
    // Each as a step might fail: its own words, a command's whole failure over many lines, nothing, and too much.
    const said = [
      'pnpm refused example-a@1.0.1: High-risk trust downgrade (possible package takeover)',
      'Command failed: pnpm --config.registry=https://registry.npmjs.org/ update example-b@2.0.3\nError:   × updating dependencies\n  ╰─▶ Failed to resolve dependency: High-\n      risk trust downgrade\n\n',
      '\n\n',
      `${'x'.repeat(9000)}\tand more`,
      'a\u0000b\u001b[31mc',
    ];
    const moves = said.map((_, i) => npm(i + 1, `example-${'abcde'[i]}`, '1.0.0', '1.0.1'));
    const group = await makeGroup(dir, moves, async () =>
      wrote(
        [],
        said.map((words, index) => ({ index, words, kind: 'other' })),
      ),
    );
    expect(group.moves).toEqual([]);
    expect(group.refused.map((each) => each.reason)).toEqual([
      said[0],
      'Command failed: pnpm --config.registry=https://registry.npmjs.org/ update example-b@2.0.3',
      'the pin step refused it, and said nothing of why',
      'x'.repeat(MOST_REASON),
      'a b [31mc',
    ]);
    for (const { reason } of group.refused) expect(isReason(reason), reason).toBe(true);
    // The whole day's file opens, as the worker and the review gate open it: one refusal costs no other move.
    const key = readKey(newKey());
    const made: Made = {
      version: 1,
      repository: FACTORY_REPOSITORY,
      run: '7',
      commit: 'a'.repeat(40),
      groups: [group],
    };
    expect(openMade(sealMade(made, key), key, FACTORY_REPOSITORY, '7')).toEqual(made);
    // What the writer would never seal is still refused by the reader: a reason of two lines, or of none.
    for (const reason of ['two\nlines', '', 'x'.repeat(MOST_REASON + 1)]) {
      const bad = sealMade({ ...made, groups: [{ ...group, refused: [{ move: 1, reason }] }] }, key);
      expect(() => openMade(bad, key, FACTORY_REPOSITORY, '7')).toThrow(/give group 1 a refusal that is not one/);
      expect(isReason(reasonOf(reason))).toBe(true);
    }
    // What a step says of a refusal besides fails no file, in any shape: a step from before it said a kind, this
    // step, and a later one whose kinds and keys this reader does not know. One refusal it cannot make out costs the
    // day's other moves nothing.
    const refusal = (more: object) => {
      const odd = { ...made, groups: [{ ...group, refused: [{ move: 1, reason: 'it would not', ...more }] }] };
      return openMade(sealMade(odd as Made, key), key, FACTORY_REPOSITORY, '7').groups[0]?.refused[0] as Refused;
    };
    const read = (more: object) => [kindOf(refusal(more)), pastOf(refusal(more))];
    expect(read({})).toEqual(['other', undefined]);
    expect(read({ kind: 'lock' })).toEqual(['lock', undefined]);
    expect(read({ kind: 'resolved' })).toEqual(['resolved', undefined]);
    expect(read({ kind: 'resolved', past: ['1.0.1', '2.0.0-rc.1'] })).toEqual(['resolved', '1.0.1, 2.0.0-rc.1']);
    for (const kind of ['registry-away', 'young_tool', 'Tired of it', '', null, 7, ['young']])
      expect(read({ kind, past: ['1.0.1'], seen: 'elsewhere' }), JSON.stringify(kind)).toEqual(['other', undefined]);
    // The releases reach an issue, where the public reads, only as versions and only of a `resolved` refusal: a list
    // that is anything else names none, and the refusal is `resolved` still.
    for (const past of [
      [],
      '1.0.1',
      ['1.0.1', '`x` [y](z)'],
      [7],
      Array.from({ length: 17 }, () => '1.0.1'),
      { 0: '1.0.1' },
    ])
      expect(read({ kind: 'resolved', past }), JSON.stringify(past)).toEqual(['resolved', undefined]);
    expect(read({ past: ['1.0.1'] })).toEqual(['other', undefined]);
    // The writer seals a `resolved` refusal as one whatever its releases: those that are versions, the first sixteen.
    expect(refusedOf(3, 'two\nlines', { kind: 'resolved', past: ['`x`'] })).toEqual({
      move: 3,
      reason: 'two',
      kind: 'resolved',
    });
    expect(refusedOf(3, 'it would not', { kind: 'resolved', past: ['`x`', '1.0.2'] }).past).toEqual(['1.0.2']);
    const many = Array.from({ length: 20 }, (_, i) => `1.0.${i}`);
    expect(refusedOf(3, 'it would not', { kind: 'resolved', past: many }).past).toEqual(many.slice(0, 16));
    expect(refusedOf(3, 'it would not', { kind: 'resolved', past: ['1.0.1'] })).toEqual({
      move: 3,
      reason: 'it would not',
      kind: 'resolved',
      past: ['1.0.1'],
    });
    expect(refusedOf(3, 'it would not')).toEqual({ move: 3, reason: 'it would not', kind: 'other' });
    // A move the step cannot even name (`stepOf`'s words) is a refusal held to the same rule.
    const unnamed = { ...npm(1, 'example-a', '1.0.0', '1.0.1'), withheld: undefined };
    const none = await makeGroup(dir, [unnamed], async () => wrote([]));
    expect(none.refused).toEqual([
      { move: 1, reason: 'a lockfile’s move whose package the scan’s state does not give', kind: 'other' },
    ]);
  });

  it('makes the app’s on its checkout held to the registry, as its line and the gate do (S2-M1)', async () => {
    const dir = checkout({ 'pnpm-lock.yaml': LOCK('1.0.0', '2.0.0') });
    const move = { ...npm(1, 'example-a', '1.0.0', '1.0.1'), repository: APP_REPOSITORY };
    let workspace: boolean | undefined;
    await makeGroup(dir, [move], async (asked) => {
      workspace = asked.workspace;
      return wrote([]);
    });
    expect(workspace).toBe(false);
  });

  it('reads the commit a checkout is at without running git, on a branch, detached or packed', () => {
    const dir = checkout({ 'mise.lock': '' });
    const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
    const commit = git('rev-parse', 'HEAD');
    expect(headOf(dir)).toBe(commit);
    git('pack-refs', '--all');
    expect(headOf(dir)).toBe(commit);
    git('checkout', '--quiet', '--detach');
    expect(headOf(dir)).toBe(commit);
    expect(() => headOf(mkdtempSync(join(tmpdir(), 'scan-pins-')))).toThrow('is at no commit');
  });

  it('seals what it made for its repository and run alone', () => {
    const key = readKey(newKey());
    const made: Made = {
      version: 1,
      repository: FACTORY_REPOSITORY,
      run: '7',
      commit: 'a'.repeat(40),
      groups: [
        {
          files: ['mise.lock'],
          major: false,
          moves: [4],
          refused: [],
          changed: [{ path: 'mise.lock', text: 'x' }],
          steps: [{ move: 4, ecosystem: 'tool', name: 'k3d', before: ['5.8.3'], after: ['5.9.0'] }],
          asked: [{ image: 'node', tag: '24-slim', digest: `sha256:${'9'.repeat(64)}` }],
        },
      ],
    };
    const sealed = sealMade(made, key);
    expect(sealed.toString('latin1')).not.toContain('k3d');
    expect(openMade(sealed, key, FACTORY_REPOSITORY, '7')).toEqual(made);
    expect(() => openMade(sealed, key, FACTORY_REPOSITORY, '8')).toThrow(/does not open with this key for run 8/);
    expect(() => openMade(sealed, readKey(newKey()), FACTORY_REPOSITORY, '7')).toThrow(/does not open/);
    const bad = sealMade(
      { ...made, groups: [{ ...(made.groups[0] as Made['groups'][number]), changed: [{ path: '../x', text: '' }] }] },
      key,
    );
    expect(() => openMade(bad, key, FACTORY_REPOSITORY, '7')).toThrow(/a file that is not one/);
    const wrong = sealMade(
      {
        ...made,
        groups: [
          {
            ...(made.groups[0] as Made['groups'][number]),
            asked: [{ image: 'node', tag: '24-slim', digest: 'md5:1' }],
          },
        ],
      },
      key,
    );
    expect(() => openMade(wrong, key, FACTORY_REPOSITORY, '7')).toThrow(/a registry's answer that is not one/);
    // One made before the answers were kept still opens.
    const { asked: _, ...older } = made.groups[0] as Made['groups'][number];
    expect(openMade(sealMade({ ...made, groups: [older] }, key), key, FACTORY_REPOSITORY, '7').groups[0]).toEqual(
      older,
    );
  });
});
