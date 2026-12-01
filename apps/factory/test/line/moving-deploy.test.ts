/**
 * A deploy that should be moving by itself (`movingDeploy`, `line/holds.ts`): a work item held for its deploy while
 * nothing of it is Martin's, by what it waits on and since when, which the alert that a deploy has stalled is made
 * from. Never one that waits for him, nor one nothing of the factory's moves on.
 */
import type { PayloadOf } from '@software-factory/events';
import { describe, expect, it } from 'vitest';
import { type Dated, movingDeploy, waitingHold } from '../../src/line/holds.ts';

const START = Date.parse('2026-10-06T09:00:00Z');
const at = (minutes: number) => new Date(START + minutes * 60_000);
const HEAD = 'd'.repeat(40);

const merged = (minutes: number): Dated => ({
  type: 'pull-request.merged',
  payload: { number: 12, commit: 'c'.repeat(40), by: 'factory' } satisfies PayloadOf<'pull-request.merged'>,
  ts: at(minutes),
});
const held = (minutes: number): Dated => ({
  type: 'hold.started',
  payload: { stage: 'release', kind: 'approval', cause: 'deploy', reason: 'Waits for its deploy' },
  ts: at(minutes),
});
const deploy = (
  minutes: number,
  state: PayloadOf<'deploy.changed'>['state'],
  more: Partial<PayloadOf<'deploy.changed'>> = {},
): Dated => ({
  type: 'deploy.changed',
  payload: { pullRequest: 30, commit: HEAD, state, ...more },
  ts: at(minutes),
});
const unsigned = (minutes: number): Dated => ({
  type: 'build.unsigned',
  payload: {
    commit: HEAD,
    image: 'the-roganator/cv-worlds-worst-website',
    digest: `sha256:${'7'.repeat(64)}`,
    signature: 'unsigned',
    reason: 'no signature',
  } satisfies PayloadOf<'build.unsigned'>,
  ts: at(minutes),
});
const signed = (minutes: number): Dated => ({
  type: 'build.signed',
  payload: { commit: HEAD, digest: `sha256:${'7'.repeat(64)}` } satisfies PayloadOf<'build.signed'>,
  ts: at(minutes),
});
const RELEASE = '6d8f9c7b54';
const released = (minutes: number): Dated => ({
  type: 'release.started',
  payload: {
    release: RELEASE,
    version: 'v0.9.4',
    previous: 'v0.9.3',
    commit: HEAD,
    image: { digest: `sha256:${'c'.repeat(64)}`, signed: true, admitted: true },
    watched: true,
    steps: null,
    dryRun: false,
  } satisfies PayloadOf<'release.started'>,
  ts: at(minutes),
});
const rolledBack = (minutes: number): Dated => ({
  type: 'release.rolled-back',
  payload: {
    release: RELEASE,
    version: 'v0.9.4',
    restored: 'v0.9.3',
    weight: 25,
    reason: 'Metric "errors" assessed Failed',
    failed: [{ name: 'errors', phase: 'failed', value: 0.04, limit: 0.01 }],
    dryRun: false,
    by: 'analysis',
  } satisfies PayloadOf<'release.rolled-back'>,
  ts: at(minutes),
});

const moving = (...events: Dated[]) => movingDeploy('7', events);

describe('a deploy that should be moving by itself', () => {
  it('waits on its build from the hold’s start, while no deploy pull request carries it', () => {
    expect(moving(merged(0), held(1))).toEqual({ workItem: '7', waits: 'build', pullRequest: undefined, since: at(1) });
  });

  it('waits on its checks, the merge queue and Argo CD in turn, each from when it came to', () => {
    const events = [merged(0), held(1), deploy(5, 'checking')];
    expect(moving(...events)).toEqual({ workItem: '7', waits: 'checks', pullRequest: 30, since: at(5) });
    events.push(deploy(9, 'queued'));
    expect(moving(...events)).toMatchObject({ waits: 'queue', since: at(9) });
    events.push(deploy(14, 'merged'));
    expect(moving(...events)).toMatchObject({ waits: 'argo-cd', since: at(14) });
  });

  it('waits on its checks at one head: a newer build’s head is a wait of its own, as the pull request is moving', () => {
    const events = [merged(0), held(1), deploy(5, 'checking'), deploy(40, 'checking', { commit: 'e'.repeat(40) })];
    expect(moving(...events)).toMatchObject({ waits: 'checks', since: at(40) });
    // Checks that failed and run again on a newer build are a wait that began again.
    events.push(deploy(45, 'failed', { failed: ['e2e'] }), deploy(50, 'checking', { commit: 'f'.repeat(40) }));
    expect(moving(...events)).toMatchObject({ waits: 'checks', since: at(50) });
  });

  it('is none while the deploy is Martin’s, which his own alert says', () => {
    for (const state of ['passed', 'dequeued'] as const) {
      const events = [merged(0), held(1), deploy(5, state)];
      expect(moving(...events), state).toBeUndefined();
      expect(waitingHold('7', events), state).toMatchObject({ cause: 'deploy', pullRequest: 30 });
    }
  });

  it('is none where nothing of the factory’s moves it on: checks that failed, a pull request closed, a build not signed', () => {
    expect(moving(merged(0), held(1), deploy(5, 'failed', { failed: ['e2e'] }))).toBeUndefined();
    expect(moving(merged(0), held(1), deploy(5, 'closed'))).toBeUndefined();
    expect(moving(merged(0), held(1), unsigned(20))).toBeUndefined();
    // Signed again, it waits on its build as before, from then.
    expect(moving(merged(0), held(1), unsigned(20), signed(30))).toMatchObject({ waits: 'build', since: at(30) });
  });

  it('reads the pull request’s record before its build’s, which the line records beside it', () => {
    // Merged and waiting on Argo CD, while a newer build of main is not signed: it still waits on Argo CD.
    expect(moving(merged(0), held(1), deploy(5, 'merged'), unsigned(9))).toMatchObject({
      waits: 'argo-cd',
      since: at(5),
    });
    // Not signed, then signed and proposed in one pass, the build's record after the deploy's: it waits on its checks.
    expect(moving(merged(0), held(1), unsigned(3), deploy(9, 'checking'), signed(9))).toMatchObject({
      waits: 'checks',
      pullRequest: 30,
    });
    // And one that is Martin's stays his, whatever is recorded of a build after.
    expect(moving(merged(0), held(1), deploy(5, 'passed'), signed(6))).toBeUndefined();
  });

  it('is none after the release that carried it ended, until a deploy pull request carries it again', () => {
    const events = [merged(0), held(1), deploy(5, 'merged'), released(8), rolledBack(12), held(12)];
    // It waits for Martin's retry or another merge's build: the pull request that merged before says nothing now.
    expect(moving(...events)).toBeUndefined();
    events.push(deploy(60, 'queued', { pullRequest: 31, rule: 'exact-pin' }));
    expect(moving(...events)).toEqual({ workItem: '7', waits: 'queue', pullRequest: 31, since: at(60) });
  });

  it('is none once a release carries it, or it is closed', () => {
    expect(moving(merged(0), held(1), deploy(5, 'merged'), released(8))).toBeUndefined();
    const closed: Dated = {
      type: 'work-item.closed',
      payload: { outcome: 'no-change', reason: 'Closed' } satisfies PayloadOf<'work-item.closed'>,
      ts: at(6),
    };
    expect(moving(merged(0), held(1), deploy(5, 'checking'), closed)).toBeUndefined();
  });
});
