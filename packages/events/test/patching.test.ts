/**
 * The dependency sense's day, `patching.read`: its shape, on one invented sample day in the shape `packages/samples`
 * will hold, and its public view, which leaves out a lockfile move's package.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { publicView } from '../src/public.ts';
import { PAYLOADS } from '../src/schemas.ts';
import { upcast } from '../src/upcast.ts';
import { LINE_TYPES, PATCHING_ONLY_TYPES, VERSIONS } from '../src/versions.ts';
import { ASKS_NOTHING, asksNothing, PIN_REFUSALS, RUNNING_ROWS } from '../src/vocabulary.ts';

const DAY = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'patching-day.json'), 'utf8'));
const schema = PAYLOADS['patching.read'];
/** A day as version 4 wrote it: no pins that wait, no pull requests, no time read. */
const v4 = (day: typeof DAY) => {
  const { read: _, ...rest } = day;
  return {
    ...rest,
    repositories: day.repositories.map(({ waiting: _w, pulls: _p, ...r }: Record<string, unknown>) => r),
  };
};
/** What a day of an earlier version reads as: version 5's, with none of what version 4 lacked. */
const asRead = (day: typeof DAY) => {
  const { read: _, ...rest } = day;
  return {
    ...rest,
    repositories: day.repositories.map((r: Record<string, unknown>) => ({ ...r, waiting: [], pulls: [] })),
  };
};
const view = (payload: unknown) =>
  publicView('patching.read', { summary: 'The day', payload: schema.parse(payload), artifacts: [] }).payload;

describe("the day's moves", () => {
  it('is a line event at version 5, appended by the sense alone', () => {
    expect(VERSIONS['patching.read']).toBe(5);
    expect(LINE_TYPES).toContain('patching.read');
    expect(PATCHING_ONLY_TYPES).toEqual(['patching.read']);
  });

  it('has a row of each kind the vocabulary names, and no other', () => {
    const rows = schema.parse(DAY).rows.map((r) => r.row);
    expect(rows).toEqual([...RUNNING_ROWS]);
    const other = { ...DAY, rows: [{ ...DAY.rows[1], row: 'something-else' }] };
    expect(schema.safeParse(other).success).toBe(false);
  });

  it('reads the sample day, with a row of each kind', () => {
    const day = schema.parse(DAY);
    expect(day.repositories.map((r) => r.repository)).toEqual([
      'the-roganator/cv-software-factory',
      'the-roganator/cv-worlds-worst-website',
    ]);
    expect(day.rows.map((r) => r.row)).toEqual(['unscanned-digest', 'unlisted-image', 'not-running']);
  });

  it('carries the scan’s own counts beside its totals, all public, and refuses totals without them', () => {
    const [factory] = DAY.repositories;
    expect((view(DAY) as typeof DAY).repositories[0].totals).toEqual(factory.totals);
    const { noFix: _, ...without } = factory.totals;
    expect(schema.safeParse({ ...DAY, repositories: [{ ...factory, totals: without }] }).success).toBe(false);
    expect(
      schema.safeParse({ ...DAY, repositories: [{ ...factory, totals: { ...factory.totals, overdue: -1 } }] }).success,
    ).toBe(false);
  });

  it('carries every open finding by severity when the scan counted them, public, and reads a day without', () => {
    const [factory, app] = DAY.repositories;
    expect(factory.totals.open).toBeDefined();
    // Every open finding has a fix or none, so the sample's figures agree with each other.
    const sum = Object.values(factory.totals.open as Record<string, number>).reduce((a, b) => a + b, 0);
    expect(sum).toBe(factory.totals.fixed + factory.totals.noFix);
    expect(app.totals.open).toBeUndefined();
    const day = schema.parse(DAY);
    expect(day.repositories[0]?.totals?.open).toEqual(factory.totals.open);
    expect(day.repositories[1]?.totals).not.toHaveProperty('open');
    expect((view(DAY) as typeof DAY).repositories[0].totals.open).toEqual(factory.totals.open);
    const negative = { ...factory.totals, open: { ...factory.totals.open, high: -1 } };
    expect(schema.safeParse({ ...DAY, repositories: [{ ...factory, totals: negative }] }).success).toBe(false);
    const { unknown: _, ...partial } = factory.totals.open;
    const short = { ...factory.totals, open: partial };
    expect(schema.safeParse({ ...DAY, repositories: [{ ...factory, totals: short }] }).success).toBe(false);
  });

  it('reads a version 1 day as it was, with no open count by severity', () => {
    const { open: _, ...before } = DAY.repositories[0].totals;
    const day = { ...DAY, repositories: [{ ...DAY.repositories[0], totals: before }, DAY.repositories[1]] };
    const v1 = v4(day);
    const read = upcast({ type: 'patching.read', version: 1, payload: v1 });
    expect(read.ok && read.event.payload).toEqual(asRead(day));
    expect(schema.safeParse(asRead(day)).success).toBe(true);
  });

  it('reads a version 2 day’s `approval` lane as the worker’s, its moves and its count', () => {
    const [factory, app] = v4(DAY).repositories as typeof DAY.repositories;
    const held = { ...factory.moves[0], lane: 'approval' };
    const lanes = { ...factory.totals.lanes, worker: factory.totals.lanes.worker - 1, approval: 1 };
    const v2 = {
      ...v4(DAY),
      repositories: [
        { ...factory, moves: [held, ...factory.moves.slice(1)], totals: { ...factory.totals, lanes } },
        app,
      ],
    };
    expect(schema.safeParse(v2).success).toBe(false);
    const read = upcast({ type: 'patching.read', version: 2, payload: v2 });
    expect(read.ok && read.event.payload).toEqual(asRead(DAY));
    // A day whose scan wrote no totals has none to count.
    const none = { ...v4(DAY), repositories: [{ ...factory, totals: null, judged: null, moves: [] }, app] };
    const kept = upcast({ type: 'patching.read', version: 2, payload: none });
    expect(kept.ok && kept.event.payload).toEqual({
      ...none,
      repositories: none.repositories.map((r: Record<string, unknown>) => ({ ...r, waiting: [], pulls: [] })),
    });
  });

  it('reads a version 3 day’s `dependabot` lane as the worker’s, and leaves out the pull request each named', () => {
    const [factory, app] = v4(DAY).repositories as typeof DAY.repositories;
    const theirs = { ...factory.moves[2], lane: 'dependabot', pullRequest: { number: 77, version: '1.0.1' } };
    const lanes = { ...factory.totals.lanes, worker: factory.totals.lanes.worker - 1, dependabot: 1 };
    const named = { ...factory.moves[0], pullRequest: { number: 78, version: '2.0.1' } };
    const v3 = {
      ...v4(DAY),
      repositories: [
        { ...factory, moves: [named, factory.moves[1], theirs], totals: { ...factory.totals, lanes } },
        { ...app, totals: { ...app.totals, lanes: { ...app.totals.lanes, dependabot: 0 } } },
      ],
    };
    expect(schema.safeParse(v3).success).toBe(false);
    const read = upcast({ type: 'patching.read', version: 3, payload: v3 });
    expect(read.ok && read.event.payload).toEqual(asRead(DAY));
  });

  it('reads a version 4 day as having no pins that wait, no pull requests and no time read', () => {
    const read = upcast({ type: 'patching.read', version: 4, payload: v4(DAY) });
    expect(read.ok && read.event.payload).toEqual(asRead(DAY));
    expect(schema.safeParse(v4(DAY)).success).toBe(false);
  });

  it('carries the pins that wait and each pull request and issue, in the factory’s own words alone', () => {
    const day = schema.parse(DAY);
    expect(day.read).toBe(DAY.read);
    expect(day.repositories[0]?.waiting[0]?.why).toBe('content');
    expect(day.repositories[0]?.pulls.map((p) => p.hold ?? p.issue ?? p.state)).toEqual([
      'checks-spent',
      'reverted',
      'merged',
    ]);
    const [factory] = DAY.repositories;
    const pull = factory.pulls[0];
    const refuse = (each: unknown) =>
      schema.safeParse({ ...DAY, repositories: [{ ...factory, pulls: [each] }, DAY.repositories[1]] }).success;
    // Nothing but the factory's own fields: a title, Dependabot's text or a log has nowhere to go.
    expect(refuse({ ...pull, title: 'Bump x' })).toBe(false);
    expect(refuse({ ...pull, checks: { ...pull.checks, log: 'npm ERR!' } })).toBe(false);
    // An issue says why, and only an issue; a refusal's kind only for one the step refused.
    expect(refuse({ ...factory.pulls[1], issue: undefined })).toBe(false);
    expect(refuse({ ...pull, issue: 'reverted' })).toBe(false);
    expect(refuse({ ...factory.pulls[1], refusal: 'young' })).toBe(false);
    expect(refuse({ ...factory.pulls[1], issue: 'refused', refusal: 'resolved' })).toBe(true);
    // Settled exactly when merged or closed, and only an open one waits; a number but where the view withholds it.
    expect(refuse({ ...factory.pulls[2], settled: undefined })).toBe(false);
    expect(refuse({ ...factory.pulls[2], hold: 'level' })).toBe(false);
    expect(refuse({ ...pull, number: undefined })).toBe(false);
    expect(refuse({ ...pull, hold: 'auto-merge' })).toBe(false);
  });

  it('withholds what a lockfile’s move waits for, and its number, while it waits on Martin', () => {
    const pulls = (view(DAY) as typeof DAY).repositories[0].pulls;
    // An image's pull request is public as GitHub shows it.
    expect(pulls[0]).toEqual(DAY.repositories[0].pulls[0]);
    // The issue of a lockfile's move undone on main carries its package: what it is and where it stands, nothing more.
    expect(pulls[1]).toEqual({
      kind: 'issue',
      moves: [{ name: 'a package in `pnpm-lock.yaml`', lockfile: true }],
      opened: '2026-10-05T00:00:00Z',
      state: 'open',
      withheld: true,
    });
    expect(schema.safeParse(view(DAY)).success).toBe(true);
    const as = (pull: object) => {
      const day = { ...DAY, repositories: [{ ...DAY.repositories[0], pulls: [pull] }, DAY.repositories[1]] };
      return (view(day) as typeof DAY).repositories[0].pulls[0];
    };
    const lockfile = DAY.repositories[0].pulls[1];
    // Moving by itself, it says where it stands, but never its number, which GitHub's diff would name the package by,
    // nor its times past the day, nor a failed check's name.
    const moving = as({ ...lockfile, kind: 'pin', issue: undefined, rule: 'move', queued: true });
    expect(moving).not.toHaveProperty('number');
    expect(moving).toMatchObject({ state: 'open', rule: 'move', queued: true, withheld: true });
    expect(moving.opened).toBe('2026-10-05T00:00:00Z');
    expect(moving.moves).toEqual([{ name: 'a package in `pnpm-lock.yaml`', lockfile: true }]);
    // Dependabot's open pull request for it, with no hold, is withheld the same: its title names the package.
    expect(as({ ...lockfile, kind: 'dependabot', issue: undefined })).not.toHaveProperty('number');
    // One recorded without its package is still a lockfile's: the move says so.
    const unnamed = { ...lockfile, moves: [{ name: 'a package in `pnpm-lock.yaml`', lockfile: true }] };
    expect(as(unnamed)).not.toHaveProperty('number');
    // Closed without a merge, it is withheld still: the package may be as vulnerable as before.
    const closed = as({ ...lockfile, kind: 'pin', issue: undefined, state: 'closed', settled: '2026-10-06T07:31:12Z' });
    expect(closed).toEqual({
      kind: 'pin',
      moves: [{ name: 'a package in `pnpm-lock.yaml`', lockfile: true }],
      state: 'closed',
      opened: '2026-10-05T00:00:00Z',
      settled: '2026-10-06T00:00:00Z',
      withheld: true,
    });
    // Refused by the scan's pin step for a kind that asks nothing of Martin, its issue does not wait on him, and a
    // visitor is not told it does: that it was refused and the kind, and nothing else. Every field is named here.
    for (const refusal of ASKS_NOTHING) {
      const refused = as({ ...lockfile, number: 1214, issue: 'refused', refusal, opened: '2026-10-05T04:42:00Z' });
      expect(refused, refusal).toEqual({
        kind: 'issue',
        moves: [{ name: 'a package in `pnpm-lock.yaml`', lockfile: true }],
        opened: '2026-10-05T00:00:00Z',
        state: 'open',
        issue: 'refused',
        refusal,
        withheld: true,
      });
      // Twice changes nothing, and the store takes it.
      expect(as(refused), refusal).toEqual(refused);
    }
    // Of any other kind it waits on him, and says nothing of what for; so does one closed, whatever its kind.
    for (const refusal of PIN_REFUSALS.filter((kind) => !asksNothing(kind))) {
      const waits = as({ ...lockfile, issue: 'refused', refusal });
      expect(Object.keys(waits).sort(), refusal).toEqual(['kind', 'moves', 'opened', 'state', 'withheld']);
    }
    const ended = as({
      ...lockfile,
      issue: 'refused',
      refusal: 'unanswered',
      state: 'closed',
      settled: '2026-10-06T07:31:12Z',
    });
    expect(Object.keys(ended).sort()).toEqual(['kind', 'moves', 'opened', 'settled', 'state', 'withheld']);
    // Merged, its fix is on main: public whole but for its package.
    const merged = as({ ...lockfile, kind: 'pin', issue: undefined, state: 'merged', settled: '2026-10-06T07:31:12Z' });
    expect(merged.number).toBe(1352);
    expect(merged.moves).toEqual([{ name: 'a package in `pnpm-lock.yaml`', lockfile: true }]);
    // A package only on a lockfile's move.
    const named = { ...DAY.repositories[0].pulls[0], moves: [{ name: 'x', lockfile: false, package: 'y' }] };
    expect(
      schema.safeParse({ ...DAY, repositories: [{ ...DAY.repositories[0], pulls: [named] }, DAY.repositories[1]] })
        .success,
    ).toBe(false);
    // Applying the view twice changes nothing.
    expect(view(view(DAY))).toEqual(view(DAY));
  });

  it('refuses a repository twice, a package on a move that is not a lockfile’s, and rows with no comparison', () => {
    const [factory] = DAY.repositories;
    expect(schema.safeParse({ ...DAY, repositories: [factory, factory] }).success).toBe(false);
    const image = { ...factory.moves[0], package: factory.moves[2].package };
    expect(schema.safeParse({ ...DAY, repositories: [{ ...factory, moves: [image] }] }).success).toBe(false);
    expect(schema.safeParse({ ...DAY, compared: false }).success).toBe(false);
    expect(schema.safeParse({ ...DAY, compared: false, rows: [] }).success).toBe(true);
    const pullRequestRun = { ...factory, run: { ...factory.run, event: 'pull_request' } };
    expect(schema.safeParse({ ...DAY, repositories: [pullRequestRun] }).success).toBe(false);
  });

  it('takes a lockfile move’s mark, reads a day stored without one, and never shows it', () => {
    const [factory, app] = DAY.repositories;
    const marked = (mark: string) => {
      const moves = factory.moves.map((m: { package?: object }) =>
        m.package ? { ...m, package: { ...m.package, mark } } : m,
      );
      return { ...DAY, repositories: [{ ...factory, moves }, app] };
    };
    expect(schema.safeParse(DAY).success).toBe(true);
    expect(schema.safeParse(marked('3f9a1c0b7e2d')).success).toBe(true);
    expect(schema.safeParse(marked('example-parser')).success).toBe(false);
    expect(view(marked('3f9a1c0b7e2d'))).toEqual(view(DAY));
  });

  it('never shows a lockfile move’s package', () => {
    const lockfile = (payload: unknown) =>
      (payload as typeof DAY).repositories[0].moves.find((m: { lockfile: boolean }) => m.lockfile);
    expect(lockfile(DAY).package.name).toBe('example-parser');
    expect(lockfile(view(DAY))).not.toHaveProperty('package');
    expect(lockfile(view(DAY)).name).toBe('a package in `pnpm-lock.yaml`');
    // Everything else is as the scan's log has it.
    expect(view(DAY).rows).toEqual(DAY.rows);
    expect((view(DAY) as typeof DAY).repositories[1]).toEqual(DAY.repositories[1]);
  });

  it('never shows that a lockfile’s pin waits, as `moves.json` does not', () => {
    const [factory, app] = DAY.repositories;
    const [image] = factory.waiting;
    const lockfile = {
      name: 'a package in `pnpm-lock.yaml`',
      pins: [{ file: 'pnpm-lock.yaml', line: 1 }],
      from: '',
      lockfile: true,
      why: 'content',
      until: '2026-10-08T00:00:00Z',
      clears: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
      deadline: '2026-10-08T00:00:00Z',
    };
    const day = { ...DAY, repositories: [{ ...factory, waiting: [image, lockfile] }, app] };
    expect(schema.parse(day).repositories[0]?.waiting).toHaveLength(2);
    // Its counts, its day and its deadline would say a vulnerable package waits, and when it moves.
    const shown = view(day) as typeof DAY;
    expect(shown.repositories[0].waiting).toEqual([image]);
    expect(schema.safeParse(shown).success).toBe(true);
    expect(view(shown)).toEqual(shown);
    // Only a lockfile's is marked, and only as one.
    expect(
      schema.safeParse({ ...day, repositories: [{ ...factory, waiting: [{ ...image, lockfile: false }] }, app] })
        .success,
    ).toBe(false);
  });
});
