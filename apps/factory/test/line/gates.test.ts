import { GATE_ANNOTATION_CHARS, MAX_GATE_ANNOTATIONS, type PayloadOf } from '@software-factory/events';
import { validate } from '@software-factory/events/schemas';
import { describe, expect, it } from 'vitest';
import { countsNote } from '../../src/gates/counts.ts';
import type { CheckRun, PullRequestState } from '../../src/github/reads.ts';
import { APP_SLUG, asEvent, type Draft, gateEvents, gateRecord, REVIEW_GATE_CHECK } from '../../src/line/gates.ts';
import { decide, type Facts } from '../../src/line/machine.ts';
import { fold, type LineEvent } from '../../src/line/state.ts';

const SHA = 'a'.repeat(40);
const MERGED = 'c'.repeat(40);

const pr = (change: Partial<PullRequestState> = {}): PullRequestState => ({
  number: 12,
  state: 'open',
  merged: false,
  mergeCommit: null,
  mergedBy: null,
  head: { ref: 'factory/1001-search', sha: SHA },
  base: { ref: 'main', sha: MERGED },
  draft: true,
  nodeId: 'PR_12',
  ...change,
});

const run = (id: number, name: string, conclusion: string | null, app = 'github-actions'): CheckRun => ({
  id,
  name,
  status: conclusion ? 'completed' : 'in_progress',
  conclusion,
  app,
  startedAt: '2026-10-05T10:00:00Z',
  completedAt: conclusion ? '2026-10-05T10:02:00Z' : null,
  title: conclusion === 'failure' ? 'Two tests fail' : null,
});

const nothing = gateRecord([]);

describe('the gates, as events', () => {
  it('start with the required checks, and record each as it finishes', () => {
    const drafts = gateEvents(
      pr(),
      [run(1, 'test', 'success'), run(2, 'journeys', null)],
      ['test', 'journeys', 'lint'],
      nothing,
    );
    expect(drafts.map((d) => d.type)).toEqual(['gates.started', 'gate.finished']);
    expect(drafts[0]?.payload).toEqual({ pullRequest: 12, commit: SHA, checks: ['test', 'journeys', 'lint'] });
    expect(drafts[1]?.payload).toEqual({
      pullRequest: 12,
      commit: SHA,
      check: 'test',
      conclusion: 'success',
      required: true,
      durationMs: 120_000,
    });
  });

  it('take a run GitHub left in progress with its conclusion set as finished, as its check suite does', () => {
    const stuck = { ...run(2, 'pull request / title', 'success'), status: 'in_progress' };
    const drafts = gateEvents(pr(), [run(1, 'test', 'success'), stuck], ['test', 'pull request / title'], nothing);
    expect(drafts.map((d) => d.type)).toEqual(['gates.started', 'gate.finished', 'gate.finished', 'gates.finished']);
    expect(drafts[2]?.payload).toMatchObject({ check: 'pull request / title', conclusion: 'success' });
  });

  it('read a pull request as unmerged again once the work went back to Plan for one of its own', () => {
    const merged = { type: 'pull-request.merged', payload: { commit: SHA } };
    expect(gateRecord([merged]).merged).toBe(true);
    expect(gateRecord([merged, { type: 'work.returned', payload: { from: 'verify', to: 'plan' } }]).merged).toBe(false);
    expect(gateRecord([merged, { type: 'work.returned', payload: { from: 'review', to: 'build' } }]).merged).toBe(true);
  });

  it('finish when every required check and every other one has finished, failing on a required failure', () => {
    const record = gateRecord([
      { type: 'gates.started', payload: { commit: SHA } },
      { type: 'gate.finished', payload: { commit: SHA, check: 'test' } },
    ]);
    const runs = [run(1, 'test', 'success'), run(3, 'journeys', 'failure'), run(4, 'tests first', 'failure')];
    const drafts = gateEvents(pr(), runs, ['test', 'journeys', 'lint'], record);
    // Lint, required, has not started: not done yet.
    expect(drafts.map((d) => d.type)).toEqual(['gate.finished', 'gate.finished']);
    const done = gateEvents(pr(), [...runs, run(5, 'lint', 'success')], ['test', 'journeys', 'lint'], record);
    expect(done.at(-1)).toMatchObject({
      type: 'gates.finished',
      payload: { conclusion: 'failed', failed: ['journeys'], passed: 2 },
    });
    expect(done.find((d) => d.type === 'gate.finished' && d.payload.check === 'tests first')?.payload).toMatchObject({
      required: false,
      conclusion: 'failure',
      summary: 'Two tests fail',
    });
  });

  it('record what a failed check said was wrong, cut to fit, and nothing for one that named nothing or passed', () => {
    const said = { path: 'test/app.test.ts', message: '"files > keeps nothing of the other files" was deleted' };
    const many = Array.from({ length: 14 }, (_, i) => ({
      path: `test/${i}.test.ts`,
      message: `"case ${i}" was deleted`,
    }));
    const runs = [
      { ...run(1, 'test integrity', 'failure'), annotations: [said] },
      { ...run(2, 'types', 'failure'), annotations: [] },
      { ...run(3, 'lint', 'failure'), annotations: [{ path: 'src/a.ts', message: 'x'.repeat(400) }, ...many] },
      // GitHub keeps a passing run's notices: they say nothing of a failure.
      { ...run(4, 'test', 'success'), annotations: [said] },
    ];
    const drafts = gateEvents(pr(), runs, ['test integrity', 'types', 'lint', 'test'], nothing);
    const finished = (check: string) =>
      drafts.find((d) => d.type === 'gate.finished' && d.payload.check === check)?.payload as
        | PayloadOf<'gate.finished'>
        | undefined;
    expect(finished('test integrity')?.annotations).toEqual([said]);
    expect(finished('types')).not.toHaveProperty('annotations');
    expect(finished('test')).not.toHaveProperty('annotations');
    const lint = finished('lint')?.annotations ?? [];
    expect(lint).toHaveLength(MAX_GATE_ANNOTATIONS);
    expect(lint[0]?.message).toHaveLength(GATE_ANNOTATION_CHARS);
    expect(lint[0]?.message.endsWith('…')).toBe(true);
    expect(lint[1]).not.toHaveProperty('cut');
    // Each is a valid event, as the store will take it.
    for (const draft of drafts)
      expect(validate(asEvent('1015', draft, '2026-11-02T06:50:49.000Z'))).toEqual({ ok: true });
    // The same runs again say nothing new: what a check said is recorded with it, once.
    const record = gateRecord(drafts.map(({ type, payload }) => ({ type, payload })));
    expect(gateEvents(pr(), runs, ['test integrity', 'types', 'lint', 'test'], record)).toEqual([]);
  });

  it('record what a scan counted from its own notice on GitHub Actions’ run alone, and nothing that does not parse', () => {
    const counts = {
      before: { critical: 0, high: 2, medium: 5, low: 11, unknown: 1 },
      after: { critical: 0, high: 0, medium: 3, low: 9, unknown: 0 },
    };
    const note = countsNote('image scan', counts);
    const lockfile = countsNote('lockfile scan', counts);
    const runs: CheckRun[] = [
      // Counted whatever the scan concluded: a failed scan's counts are what it saw.
      { ...run(1, 'gates / image scan', 'failure'), notices: [note], annotations: [] },
      { ...run(2, 'gates / lockfile scan', 'success'), notices: [lockfile.replace('high 2', 'high lots')] },
      // A check that is no scan, with a scan's notice on it, counts nothing.
      { ...run(3, 'gates / tests', 'success'), notices: [note] },
      // Another app's run of a scan's name is not GitHub Actions': its notice is not taken.
      { ...run(4, 'image scan', 'success', 'some-other-app'), notices: [countsNote('image scan', counts)] },
      // Nor does another app's later run of the same name hide Actions' own counts.
      { ...run(5, 'gates / image scan', 'success', 'some-other-app') },
    ];
    const required = ['gates / image scan', 'gates / lockfile scan', 'gates / tests'];
    const drafts = gateEvents(pr(), runs, required, nothing);
    const finished = (check: string) =>
      drafts.find((d) => d.type === 'gate.finished' && d.payload.check === check)?.payload as
        | PayloadOf<'gate.finished'>
        | undefined;
    expect(finished('gates / image scan')?.findings).toEqual(counts);
    expect(finished('gates / lockfile scan')).not.toHaveProperty('findings');
    expect(finished('gates / tests')).not.toHaveProperty('findings');
    // Another app's run of a scan's name is not recorded at all: the scan is Actions' run, conclusion and counts alike.
    expect(finished('image scan')).toBeUndefined();
    expect(drafts.filter((d) => d.type === 'gate.finished' && d.payload.check === 'gates / image scan')).toHaveLength(
      1,
    );
    expect(finished('gates / image scan')?.conclusion).toBe('failure');
    for (const draft of drafts)
      expect(validate(asEvent('1015', draft, '2026-11-11T04:00:00.000Z'))).toEqual({ ok: true });
  });

  it('mark a path cut to fit what an event records, as a push marks one', () => {
    const long = `test/${'deep/'.repeat(50)}app.test.ts`;
    const drafts = gateEvents(
      pr(),
      [{ ...run(1, 'test integrity', 'failure'), annotations: [{ path: long, message: 'x' }] }],
      ['test integrity'],
      nothing,
    );
    const finished = drafts.find((d) => d.type === 'gate.finished')?.payload as PayloadOf<'gate.finished'>;
    expect(finished.annotations?.[0]).toMatchObject({ cut: true, message: 'x' });
    expect(finished.annotations?.[0]?.path).toHaveLength(200);
    for (const draft of drafts)
      expect(validate(asEvent('1015', draft, '2026-11-02T06:50:49.000Z'))).toEqual({ ok: true });
  });

  it('take a check run again by its latest run, and leave out the factory’s own', () => {
    const runs = [run(1, 'test', 'failure'), run(2, 'test', 'success'), run(3, 'factory review', null, APP_SLUG)];
    const drafts = gateEvents(pr(), runs, ['test'], nothing);
    expect(drafts.at(-1)).toMatchObject({ type: 'gates.finished', payload: { conclusion: 'passed', failed: [] } });
    expect(drafts[0]?.payload).toMatchObject({ checks: ['test'] });
  });

  it('record a check that failed and was run again on the same commit once it passes, and the round with it', () => {
    const required = ['test', 'lint'];
    const said: Draft[] = [];
    const read = (runs: CheckRun[]) => {
      const drafts = gateEvents(pr(), runs, required, gateRecord(said));
      said.push(...drafts);
      return drafts;
    };
    const first = [run(1, 'test', 'failure'), run(2, 'lint', 'success')];
    expect(read(first).at(-1)).toMatchObject({ type: 'gates.finished', payload: { conclusion: 'failed' } });
    expect(read(first)).toEqual([]);
    // Run again, by a person or by GitHub: the round that failed stands while it runs.
    expect(read([...first, run(3, 'test', null)])).toEqual([]);
    const again = read([...first, run(3, 'test', 'success')]);
    expect(again.map((d) => [d.type, (d.payload as { conclusion: string }).conclusion])).toEqual([
      ['gate.finished', 'success'],
      ['gates.finished', 'passed'],
    ]);
    expect(again.at(-1)).toMatchObject({
      summary: 'All 2 required checks passed on PR #12',
      payload: { commit: SHA, passed: 2, failed: [] },
    });
    for (const draft of again)
      expect(validate(asEvent('1015', draft, '2026-11-25T09:00:00.000Z'))).toEqual({ ok: true });
    // Said once: the same runs again say nothing, and nor does a run that fails as the one before it did.
    expect(read([...first, run(3, 'test', 'success')])).toEqual([]);
    const failing = gateRecord(said.slice(0, 4));
    expect(gateEvents(pr(), [...first, run(3, 'test', 'failure')], required, failing)).toEqual([]);
  });

  describe('with the line’s machine, on one commit', () => {
    const facts: Facts = { issue: 3, failures: 0, failure: null };
    /** A work item whose pull request #12 the coder pushed, and what the line reads of its checks, appended to it. */
    const pushedWork = () => {
      const events: LineEvent[] = [
        {
          type: 'ticket.opened',
          payload: {
            title: 'Server errors on /search',
            category: 'errors',
            severity: 'broken',
            fingerprint: { route: '/search', class: 'server-error' },
            traces: [],
          },
        },
        {
          type: 'spec.written',
          payload: {
            outcome: 'Search answers every query.',
            criteria: [{ given: 'a query', when: 'it is searched', expect: 'it lists matches', from: 'the ticket' }],
            scope: ['src/search.ts', 'test/'],
            risks: [],
            rollout: 'Ships as it is.',
          },
        },
        {
          type: 'pull-request.pushed',
          payload: {
            number: 12,
            title: 'fix(search): escape the query',
            branch: 'factory/1001-search',
            attempt: 1,
            testsFirst: true,
            files: [{ path: 'src/search.ts', added: 1, removed: 1 }],
            whole: [{ path: 'src/search.ts', added: 1, removed: 1 }],
          },
        },
      ];
      const read = (runs: CheckRun[], state = pr()) => {
        const drafts = gateEvents(state, runs, ['test'], gateRecord(events));
        events.push(...(drafts as LineEvent[]));
        return drafts.map((d) => d.type);
      };
      return { events, read };
    };
    const FAILED = [run(1, 'test', 'failure')];
    const PASSED = [run(1, 'test', 'success')];
    const FAILED_AGAIN = [...PASSED, run(2, 'test', 'failure')];
    const approved: LineEvent[] = [
      { type: 'review.submitted', payload: { pullRequest: 12, verdict: 'approved', note: 'Fine.', findings: [] } },
      { type: 'work-item.summarised', payload: { title: 'Search answers', description: 'Fixed.', story: 'Fixed.' } },
    ];
    const back = { do: 'return', from: 'gates', to: 'build', failed: ['test'] };

    it('send a change on to review when the check that sent it back is run again to green', () => {
      const { events, read } = pushedWork();
      read(FAILED);
      expect(decide(events, facts).next).toMatchObject(back);
      events.push({ type: 'work.returned', payload: { from: 'gates', to: 'build', reason: 'The gates failed: test' } });
      expect(decide(events, facts).next).toMatchObject({ do: 'step', agent: 'coder' });
      // The branch does not move: the check is run again on the commit that failed, and passes there.
      read([...FAILED, run(2, 'test', 'success')]);
      expect(decide(events, facts).next).toMatchObject({ do: 'step', agent: 'reviewer' });
    });

    it('send a change at review back when a check that passed is run again and fails', () => {
      const { events, read } = pushedWork();
      read(PASSED);
      expect(decide(events, facts).next).toMatchObject({ do: 'step', agent: 'reviewer' });
      // Still running, the round that passed stands.
      expect(read([...PASSED, run(2, 'test', null)])).toEqual([]);
      expect(read(FAILED_AGAIN)).toEqual(['gate.finished', 'gates.finished']);
      expect(events.at(-1)).toMatchObject({ payload: { commit: SHA, conclusion: 'failed', failed: ['test'] } });
      expect(decide(events, facts).next).toMatchObject(back);
      expect(read(FAILED_AGAIN)).toEqual([]);
      // Reviewed and written up, the same: nothing is held for a merge GitHub would refuse.
      const reviewed = pushedWork();
      reviewed.read(PASSED);
      reviewed.events.push(...approved);
      expect(decide(reviewed.events, facts).next).toMatchObject({ do: 'hold', hold: { cause: 'merge' } });
      reviewed.read(FAILED_AGAIN);
      expect(decide(reviewed.events, facts).next).toMatchObject(back);
    });

    it('end the hold for Martin’s merge, and send the change back, when a check that passed fails run again', () => {
      const { events, read } = pushedWork();
      read(PASSED);
      events.push(...approved, {
        type: 'hold.started',
        payload: { stage: 'review', kind: 'approval', cause: 'merge', reason: 'Waits for Martin to merge it' },
      });
      expect(decide(events, facts).next).toEqual({ do: 'wait', for: 'martin' });
      read(FAILED_AGAIN);
      expect(fold(events).hold).toBeUndefined();
      expect(decide(events, facts).next).toMatchObject(back);
    });

    it('leave a change in the merge queue to the queue, and judge its head again once the queue takes it out', () => {
      const { events, read } = pushedWork();
      read(PASSED);
      events.push(...approved, {
        type: 'pull-request.enqueued',
        payload: { number: 12, commit: SHA, rule: 'low-risk', position: 1 },
      });
      const queued = { stage: 'review', next: { do: 'wait', for: 'queue' } };
      expect(decide(events, facts)).toEqual(queued);
      // The queue tests its own commit: a check run again on the head it holds changes nothing the line acts on.
      expect(read(FAILED_AGAIN)).toEqual([]);
      expect(decide(events, facts)).toEqual(queued);
      // A late word on an older commit leaves it in the queue.
      const out = { number: 12, reason: 'failed_checks', failed: ['test'] };
      events.push({ type: 'pull-request.dequeued', payload: { ...out, commit: MERGED } });
      expect(read(FAILED_AGAIN)).toEqual([]);
      // Taken out, the head's checks are the line's again: the failure is recorded, and the work goes back.
      events.push({ type: 'pull-request.dequeued', payload: { ...out, commit: SHA } });
      expect(read(FAILED_AGAIN)).toEqual(['gate.finished', 'gates.finished']);
      expect(decide(events, facts).next).toMatchObject(back);
    });

    it('record what the head’s checks last did with the merge, which carries the change on whatever they said', () => {
      const { events, read } = pushedWork();
      read(PASSED);
      events.push(...approved, {
        type: 'pull-request.enqueued',
        payload: { number: 12, commit: SHA, rule: 'low-risk', position: 1 },
      });
      const merged = pr({
        state: 'closed',
        merged: true,
        mergeCommit: MERGED,
        mergedBy: 'mrogan-software-factory[bot]',
      });
      expect(read(FAILED_AGAIN, merged)).toEqual(['gate.finished', 'gates.finished', 'pull-request.merged']);
      const { stage, next } = decide(events, facts);
      expect(fold(events).merged).toBe(true);
      expect(stage).not.toBe('build');
      expect(next.do).not.toBe('return');
      // Merged, nothing more is read of it.
      expect(read([...FAILED_AGAIN, run(3, 'test', 'success')], merged)).toEqual([]);
    });
  });

  it('leave out the review gate’s check, required or not: it waits for Martin, who looks once the gates are done', () => {
    const runs = [run(1, 'test', 'success'), run(2, REVIEW_GATE_CHECK, 'failure', 'review-app')];
    const drafts = gateEvents(pr(), runs, ['test', REVIEW_GATE_CHECK], nothing);
    expect(drafts[0]?.payload).toMatchObject({ checks: ['test'] });
    expect(drafts.map((d) => d.type)).toEqual(['gates.started', 'gate.finished', 'gates.finished']);
    expect(drafts.at(-1)).toMatchObject({ payload: { conclusion: 'passed', failed: [], passed: 1 } });
    // Not posted yet, as before the review App is set up: nothing waits for it either.
    expect(gateEvents(pr(), [runs[0] as CheckRun], ['test', REVIEW_GATE_CHECK], nothing).at(-1)).toMatchObject({
      type: 'gates.finished',
      payload: { conclusion: 'passed' },
    });
    // A job of GitHub Actions' by that name is not the review App's, and counts as any check does.
    const job = gateEvents(pr(), [run(1, 'test', 'success'), run(2, REVIEW_GATE_CHECK, 'failure')], ['test'], nothing);
    expect(job.at(-1)).toMatchObject({ payload: { conclusion: 'passed', passed: 1 } });
    expect(job.filter((d) => d.type === 'gate.finished').map((d) => d.payload.check)).toContain(REVIEW_GATE_CHECK);
  });

  it('append nothing they have already said, and nothing before a check has started', () => {
    expect(gateEvents(pr(), [], ['test'], nothing)).toEqual([]);
    const record = gateRecord([
      { type: 'gates.started', payload: { commit: SHA } },
      { type: 'gate.finished', payload: { commit: SHA, check: 'test' } },
      { type: 'gates.finished', payload: { commit: SHA } },
    ]);
    expect(gateEvents(pr(), [run(1, 'test', 'success')], ['test'], record)).toEqual([]);
  });

  it('know a check by the name they recorded, so one named past 80 characters is recorded once', () => {
    const long = `journeys / ${'a'.repeat(90)}`;
    const first = gateEvents(pr(), [run(1, long, 'success')], [long], nothing);
    const finished = first.filter((d) => d.type === 'gate.finished');
    expect(finished.map((d) => (d.payload as { check: string }).check)).toEqual([long.slice(0, 80)]);
    const record = gateRecord(first.map(({ type, payload }) => ({ type, payload })));
    expect(gateEvents(pr(), [run(1, long, 'success')], [long], record)).toEqual([]);
  });

  it('record Martin’s merge, and close a work item whose pull request closed unmerged', () => {
    expect(
      gateEvents(pr({ state: 'closed', merged: true, mergeCommit: MERGED, mergedBy: 'mrogan' }), [], [], nothing),
    ).toEqual([
      {
        type: 'pull-request.merged',
        actor: 'martin',
        summary: 'Martin merged PR #12',
        payload: { number: 12, commit: MERGED, by: 'martin' },
      },
    ]);
    expect(gateEvents(pr({ state: 'closed' }), [], [], nothing)[0]).toMatchObject({
      type: 'work-item.closed',
      payload: { outcome: 'no-change' },
    });
    const merged = gateRecord([{ type: 'pull-request.merged', payload: {} }]);
    expect(gateEvents(pr({ state: 'closed', merged: true, mergeCommit: MERGED }), [], [], merged)).toEqual([]);
  });

  it('record, with a merge, what the gates on the merged commit did since the last read, before it', () => {
    const record = gateRecord([
      { type: 'gates.started', payload: { commit: SHA } },
      { type: 'gate.finished', payload: { commit: SHA, check: 'test' } },
    ]);
    const merged = pr({ state: 'closed', merged: true, mergeCommit: MERGED, mergedBy: 'mrogan' });
    const runs = [run(1, 'test', 'success'), run(2, 'journeys', 'success')];
    const drafts = gateEvents(merged, runs, ['test', 'journeys'], record);
    expect(drafts.map((d) => d.type)).toEqual(['gate.finished', 'gates.finished', 'pull-request.merged']);
    expect(drafts[0]?.payload).toMatchObject({ commit: SHA, check: 'journeys' });
    expect(drafts[1]?.payload).toMatchObject({ commit: SHA, conclusion: 'passed', passed: 2 });
    // Recorded, the merge ends what the pull request has to say.
    const after = gateRecord([
      ...drafts.map((d) => ({ type: d.type, payload: d.payload })),
      { type: 'gates.started', payload: { commit: SHA } },
      { type: 'gate.finished', payload: { commit: SHA, check: 'test' } },
    ]);
    expect(gateEvents(merged, runs, ['test', 'journeys'], after)).toEqual([]);
  });

  it('finish a round at a merge once its required checks have, whatever else still runs', () => {
    const merged = pr({ state: 'closed', merged: true, mergeCommit: MERGED, mergedBy: 'mrogan' });
    const runs = [run(1, 'test', 'success'), run(2, 'tests first', null)];
    expect(gateEvents(merged, runs, ['test'], nothing).map((d) => d.type)).toEqual([
      'gates.started',
      'gate.finished',
      'gates.finished',
      'pull-request.merged',
    ]);
    // Open, the same round waits for every check.
    expect(gateEvents(pr(), runs, ['test'], nothing).map((d) => d.type)).toEqual(['gates.started', 'gate.finished']);
  });

  it('finish a round at a merge on the checks that have finished, with none required or one still running', () => {
    const merged = pr({ state: 'closed', merged: true, mergeCommit: MERGED, mergedBy: 'mrogan' });
    const runs = [run(1, 'test', 'success'), run(2, 'tests first', null)];
    // No check required: the one still running is left out, as nothing reads it after the merge.
    const none = gateEvents(merged, runs, [], nothing);
    expect(none.map((d) => d.type)).toEqual([
      'gates.started',
      'gate.finished',
      'gates.finished',
      'pull-request.merged',
    ]);
    expect(none[2]?.payload).toMatchObject({ conclusion: 'passed', passed: 1, failed: [] });
    expect(none[2]?.summary).toBe('PR #12 merged before tests first finished');
    // A required check still running, as when the admin bypassed the ruleset to merge: the round ends all the same.
    const bypassed = gateEvents(merged, runs, ['test', 'tests first'], nothing);
    expect(bypassed.map((d) => d.type)).toEqual([
      'gates.started',
      'gate.finished',
      'gates.finished',
      'pull-request.merged',
    ]);
    expect(bypassed[2]?.payload).toMatchObject({ conclusion: 'passed', failed: [] });
    // Open, both wait for every check.
    expect(gateEvents(pr(), runs, [], nothing).map((d) => d.type)).toEqual(['gates.started', 'gate.finished']);
  });

  it('wait for the merge commit when GitHub says a pull request merged before it names one', () => {
    expect(gateEvents(pr({ state: 'closed', merged: true, mergeCommit: null }), [], [], nothing)).toEqual([]);
  });

  it('close a work item whose pull request closed unmerged as verified while a cleared look stands on its hold', () => {
    const cleared = {
      for: 'release' as const,
      outcome: 'cleared' as const,
      sense: 'probe' as const,
      check: 'search answers',
      release: '6d8f9c7b54-3',
      version: 'd728dbe',
      against: 'c0ffee0',
      carried: ['1033'],
    };
    expect(gateEvents(pr({ state: 'closed' }), [], [], nothing, { look: cleared, by: 'martin' })).toEqual([
      {
        type: 'work-item.closed',
        actor: 'martin',
        summary: 'PR #12 was closed unmerged, its signal cleared: verified',
        payload: {
          outcome: 'verified',
          reason:
            'The probe’s check “search answers” passed twice in a row on d728dbe, a release that carried work item #1033, not this one’s fix',
        },
      },
    ]);
    // The line's own close, caught after a crash, is the factory's.
    expect(gateEvents(pr({ state: 'closed' }), [], [], nothing, { look: cleared, by: 'factory' })[0]?.actor).toBe(
      'factory',
    );
    // A merge is a merge, whatever cleared.
    expect(
      gateEvents(pr({ state: 'closed', merged: true, mergeCommit: MERGED }), [], [], nothing, {
        look: cleared,
        by: 'martin',
      })[0],
    ).toMatchObject({ type: 'pull-request.merged' });
  });
});
