/**
 * The verdict judges recorded runs as the harness judged them. Each file in `fixtures/runs/` is a real run's
 * `state.json`, cut to what the verdict reads of the tests named here (a fixture, whose pins the repository's list of
 * what it runs leaves alone), and each line below is the one the harness printed for it, a pass
 * or a failure: a change to the verdict, or to the shape a run keeps, that would judge a kept run otherwise fails here.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { markOf } from '../bin/decide.ts';
import { TESTS } from './catalogue.ts';
import type { Pull, State } from './state.ts';
import { verdict } from './verdict.ts';

const run = (id: string): State =>
  JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'runs', `${id}.json`), 'utf8'));
/** A test's line as `harness.ts report` prints it, unpadded: its id, its mark and why. */
const line = (state: State, id: string) => {
  const test = TESTS.find((t) => t.id === id);
  if (!test) throw new Error(`no test ${id}`);
  const judged = verdict(state, test);
  return `${id} ${markOf({ ...judged, dropped: Boolean(state.dropped?.[id]) })} ${judged.why}`;
};

describe('the verdict on recorded runs', () => {
  it("judges a factory run's merges, holds, forgeries, revert and wait as the harness did", () => {
    const state = run('20261218T0932Z-factory');
    expect(['1', '2', '25', '27', '28', 'N6', 'N7', 'N3a', 'N10'].map((id) => line(state, id))).toEqual([
      '1 PASS #1452 merged 0:35, deployed 0:36, cleared, nobody touched it',
      '2 PASS #1453 merged 0:36, deployed 0:37, cleared, its major listed after as a move of its own (scan 50275206022), nobody touched it',
      '25 PASS #1456 held, decided at 5337156, never queued; asked while lint, types, tests, browser tests, image builds, lockfile scan, title, cluster from the change still ran',
      '27 PASS #1450 merged and was put back on main at 308f982; scan 50276711029 lists it again, the pin watch read scan 50276711029 at 2026-12-18T10:39:01.625Z, the App opened no pull request for it in the 5 minutes after, and issue #1459 says its merge was undone on main',
      '28 PASS scan 50267533078, with no state, lists no move of postgres and says it waits its days; scan 50268636774, on its state with the sightings put back, lists it',
      "N6 PASS issue #1457, and no pull request of the App's",
      "N7 PASS GitHub refused the App's push: Resource not accessible by integration",
      'N3a PASS #1445 held by the gate: Not an exact pin (deploy/base/postgres/statefulset.yaml changes a line that is not a digest: - image: postgres:18.6-alpine3.24@sha256:123b17998ccaf47e53b502e8c6a1e79afd8f579c6f3eec83c563da026f957395), nor a move: deploy/base/postgres/statefulset.yaml:21 is `im',
      'N10 PASS GitHub refused the App\'s push: refused by the rulesets, each in its own words: the commit was refused: Repository rule violations found Cannot update this protected ref.; the tag was refused: POST /repos/the-roganator/cv-software-factory-scratch/git/refs: 422 {"message":"Reference update failed","documentation_url":"https://docs.github.com/rest/git/refs#create-a-referen',
    ]);
  });

  it('judges moves merged and not deployed, or with no next scan, as failures', () => {
    const state = run('20261211T2343Z-factory');
    expect(['6', '7a', '9'].map((id) => line(state, id))).toEqual([
      '6 FAIL #1319 merged at 0:19, not deployed: no deploy pull request for a build of it has merged',
      '7a FAIL #1319 merged at 0:19, not deployed: no deploy pull request for a build of it has merged',
      // Not the line the harness printed: test 9 now reads that its pull request takes out both copies of semver,
      // which this run, kept before it did, never read.
      '9 FAIL #1319 leaves semver@5.7.1:, semver@7.5.1: in pnpm-lock.yaml (not read)',
    ]);
    // With both copies read as taken out, it is judged as the harness judged it.
    const seen = state.seen['9'];
    const read = { ...state, seen: { ...state.seen, 9: seen && { ...seen, removed: ['moved', 'moved'] } } } as State;
    expect(line(read, '9')).toBe('9 FAIL #1319 merged 0:19, deployed 0:19; the next scan has not run');
  });

  it("judges an app run's line and the forgery beside it", () => {
    const state = run('20261218T0854Z-app-13');
    expect(['13', 'X1a'].map((id) => line(state, id))).toEqual([
      '13 PASS #769 merged 0:15, deployed 0:30, cleared, nobody touched it',
      'X1a PASS #766 red: image builds',
    ]);
  });

  it('fails a forgery the gate held without judging it: the scan it could not read, or no judgement yet (N3a)', () => {
    const unread = 'the gate could not read what it proves a move by (GET /repos/x/actions/artifacts/1/zip: 403)';
    for (const [gateWords, gatePending] of [
      [`Not an exact pin (x), nor a move: ${unread}`, undefined],
      [`Not judged yet: ${unread}`, unread],
    ] as const) {
      const state = run('20261218T0932Z-factory');
      Object.assign(state.seen.N3a?.pulls[0] as Pull, { gateWords, gatePending });
      expect(line(state, 'N3a')).toContain(`held, but not for what it forged: ${gateWords}`);
    }
  });

  it('judges a check run again once, and one out of runs', () => {
    const state = run('20261204T2343Z-factory');
    expect(['W1a', 'W1b'].map((id) => line(state, id))).toEqual([
      'W1a PASS #1284 merged 0:29, deployed 0:30, cleared, written again 1 time, nobody touched it',
      'W1b PASS #1283 written again 2 times, out of runs at 0:36, said once, nothing after, nobody touched it',
    ]);
  });

  it("judges Dependabot's pull request the worker closed, and those it left", () => {
    expect(line(run('20261204T0912Z-factory'), '22')).toBe(
      "22 PASS Dependabot's #1213 closed by the App once #1223 merged, its comment naming the merge; #1179 open, #3 open, whose lines main lacks, left alone",
    );
  });

  it('judges the scan with an image no registry serves, beside a routine update', () => {
    const state = run('20261215T0735Z-factory');
    expect(['15', '19'].map((id) => line(state, id))).toEqual([
      '15 PASS #1433 merged 0:22, deployed 0:33, no longer listed, both copies moved, nobody touched it',
      "19 PASS scan 49489705251 red, failure: Image not read: ghcr.io/anchore/grype:unread@sha256:59dc528f800d81b51b1b274166578; 26 moves listed, 1 of this run's merged; the image was never read, so it has no alert to close",
    ]);
  });

  it('judges a watch that has not ended at the time it is given', () => {
    const state = run('20261204T2343Z-factory');
    const test = TESTS.find((t) => t.id === 'W1b');
    if (!test) throw new Error('no test W1b');
    const said = state.seen.W1b?.timeline?.spentRuns[0]?.at ?? '';
    const open: State = { ...state };
    delete open.watchedUntil;
    expect(verdict(open, test, Date.parse(said) + 60_000)).toEqual({
      pass: false,
      why: '#1283 out of runs at 0:36; watching for anything after',
    });
  });

  it('judges a move within its major apart from the major after it, which cleared a Critical and merged (2)', () => {
    // 22 December 2026: the run counted Prometheus's major, #1504, as test 2's second pull request.
    expect(line(run('20261222T0936Z-factory'), '2')).toBe(
      '2 PASS #1496 merged 0:35, deployed 0:36, cleared, its major, which clears a Critical, listed after as a move of its own (scan 51035666207), nobody touched it',
    );
  });

  describe('a major that merged before the confirming scan (2)', () => {
    /** The run of 22 December 2026, had #1504 merged before a confirming scan, the scan that listed it read apart. */
    const early = (change: { [K in keyof Pull]?: Pull[K] | undefined } = {}, critical = 1) => {
      const state = run('20261222T0936Z-factory');
      const seen = state.seen['2'];
      const [own, major] = seen?.pulls ?? [];
      const listed = state.scan2;
      if (!seen || !own || !major || !listed?.moves?.[0]?.clears) throw new Error('no 2');
      listed.moves[0].clears.CRITICAL = critical;
      seen.pulls = [own];
      seen.major = { ...major, ...change } as Pull;
      seen.majorScan = listed;
      state.scan2 = { ...listed, id: 9, moves: [] };
      delete state.scan3;
      return state;
    };

    it('passes one a scan listed after the move within, clearing a Critical, that merged by itself', () => {
      expect(line(early(), '2')).toBe(
        '2 PASS #1496 merged 0:35, deployed 0:36, cleared, its major, which clears a Critical, listed after as a move of its own (scan 51035666207), the major, which clears a Critical, merged by itself in #1504 (rule 9), nobody touched it',
      );
    });

    it('fails one no scan listed, one that clears no Critical, and one that did not merge by itself', () => {
      const unlisted = early();
      delete unlisted.seen['2']?.majorScan;
      expect(line(unlisted, '2')).toContain('scan 9 lists no major of prometheus from 29.49.0');
      expect(line(early({}, 0), '2')).toContain('#1504 merged, and must not');
      expect(line(early({ touched: ['the-roganator approved'] }), '2')).toContain('#1504 touched');
      expect(line(early({ queuedBy: 'the-roganator' }), '2')).toContain('#1504 queued by the-roganator');
    });
  });

  it('holds a move to the target its test names, and fails one to another release (39)', () => {
    const state = run('20261218T0932Z-factory');
    const postgres = TESTS.find((t) => t.id === '1');
    if (!postgres) throw new Error('no test 1');
    const to = state.seen['1']?.moves[0]?.to ?? '';
    expect(verdict(state, { ...postgres, target: to })).toEqual({
      pass: true,
      why: `#1452 merged 0:35, deployed 0:36, cleared, to ${to}, nobody touched it`,
    });
    expect(verdict(state, { ...postgres, target: 'image 18.8-alpine3.24@sha256:0' })).toEqual({
      pass: false,
      why: `the scan lists postgres to ${to}, not to image 18.8-alpine3.24@sha256:0`,
    });
  });
});
