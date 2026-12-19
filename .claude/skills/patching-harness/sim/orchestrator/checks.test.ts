import { existsSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { REPOSITORIES } from '../../../../../scripts/github-settings.ts';
import { WORK } from '../../bin/paths.ts';
import { Checks, STUBBED, stubbedWorkflows } from './checks.ts';
import { VirtualClock } from './clock.ts';
import { EventLoop } from './loop.ts';
import { FakeGitHub } from './testing/fake-github.ts';

const ROOT = new URL('../../../../../', import.meta.url).pathname;
const APP_CLONE = `${WORK}/app/`;
const FACTORY = 'the-roganator/cv-software-factory-scratch';
const APP = 'the-roganator/cv-worlds-worst-website-scratch';
const MINUTE = 60_000;

/** A workflow's name, the events it runs on, and every job's name, as GitHub names a called workflow's `<job> / <its job>`. */
function workflowOf(path: string) {
  const workflow = parse(readFileSync(path, 'utf8'));
  return {
    name: workflow.name as string,
    on: Object.keys(workflow.on),
    jobs: workflow.jobs as Record<string, { name?: string; uses?: string }>,
  };
}

describe('the stubbed workflows', () => {
  it("are the factory's, with the names, triggers and jobs its files have", () => {
    for (const stub of STUBBED.filter((w) => w.side === 'factory')) {
      const { name, on, jobs } = workflowOf(`${ROOT}${stub.path}`);
      expect(name).toBe(stub.name);
      expect(on.sort()).toEqual([...stub.on].sort());
      const names = Object.values(jobs).map((j) => j.name);
      for (const check of stub.checks) expect(names).toContain(check.name);
    }
    expect(stubbedWorkflows('factory')).toEqual(['.github/workflows/check.yml', '.github/workflows/platform.yml']);
  });

  it.skipIf(!existsSync(APP_CLONE))("are the app's, as its baseline's files have them", () => {
    for (const stub of STUBBED.filter((w) => w.side === 'app')) {
      const { name, on, jobs } = workflowOf(`${APP_CLONE}${stub.path}`);
      expect(name).toBe(stub.name);
      expect(on.sort()).toEqual([...stub.on].sort());
      for (const check of stub.checks) {
        const [caller, called] = check.name.split(' / ');
        if (called) {
          const gates = parse(readFileSync(`${ROOT}.github/workflows/app-gates.yml`, 'utf8')).jobs;
          expect(Object.keys(jobs)).toContain(caller);
          expect(Object.values(gates).map((j) => (j as { name: string }).name)).toContain(called);
        } else expect(Object.values(jobs).map((j) => j.name)).toContain(check.name);
      }
    }
  });

  it('post every required check of each repository but the title, which the runner runs, and the gate', () => {
    const [factoryRequired, appRequired] = Object.values(REPOSITORIES) as [string[], string[]];
    const posted = (side: 'factory' | 'app') =>
      STUBBED.filter((w) => w.side === side).flatMap((w) => w.checks.map((c) => c.name));
    expect(factoryRequired.filter((c) => c !== 'title').sort()).toEqual(posted('factory').sort());
    expect(appRequired.filter((c) => c !== 'pull request / title').sort()).toEqual(posted('app').sort());
  });
});

describe("a scenario's verdicts", () => {
  let github: FakeGitHub;
  afterEach(() => github?.dispose());

  function setUp() {
    github = new FakeGitHub();
    const loop = new EventLoop(new VirtualClock('2026-12-19T00:00:00Z'));
    const checks = new Checks({ github, loop, repos: { factory: FACTORY, app: APP } });
    checks.start();
    return { loop, checks };
  }
  const opened = (repo: string, number: number, sha: string, action = 'opened', branch = 'factory/pin/x') =>
    github.emit({
      name: 'pull_request',
      repo,
      payload: {
        action,
        number,
        pull_request: { number, head: { sha, ref: branch }, title: 'chore(pin): move x', user: { login: 'app[bot]' } },
      },
    });
  const queued = (repo: string, number: number, sha: string) =>
    github.emit({
      name: 'merge_group',
      repo,
      payload: {
        action: 'checks_requested',
        merge_group: { head_sha: sha, head_ref: `refs/heads/gh-readonly-queue/main/pr-${number}-${'a'.repeat(40)}` },
      },
    });
  const at = (sha: string, check: string) =>
    github.checks.filter((c) => c.sha === sha && c.name === check && c.status === 'completed').map((c) => c.conclusion);

  it("passes every check by default, a virtual while after the event, and ends each workflow's run", async () => {
    const { loop, checks } = setUp();
    opened(FACTORY, 1, 'a1');
    expect(github.checks.filter((c) => c.status === 'in_progress').map((c) => c.name)).toEqual([
      'lint, types, tests',
      'browser tests',
      'image builds',
      'lockfile scan',
      'cluster from the change',
    ]);
    await loop.advance(8 * MINUTE);
    expect(at('a1', 'image builds')).toEqual(['success']);
    expect(at('a1', 'lint, types, tests')).toEqual([]);
    await loop.advance(20 * MINUTE);
    expect(checks.posted.filter((p) => p.sha === 'a1')).toHaveLength(5);
    expect(github.runs.map((r) => [r.name, r.conclusion])).toEqual([
      ['check', 'success'],
      ['platform', 'success'],
    ]);
    expect(github.events.filter((e) => e.name === 'workflow_run')).toHaveLength(2);
  });

  it("runs the app's checks and gates, whose run's end starts its review gate", async () => {
    const { loop } = setUp();
    opened(APP, 2, 'b1', 'opened', 'factory/ticket/x');
    await loop.advance(30 * MINUTE);
    expect(github.runs.map((r) => r.name)).toEqual(['check', 'gates']);
    expect(at('b1', 'gates / journeys')).toEqual(['success']);
    expect(github.checks.some((c) => c.sha === 'b1' && c.name === 'browser tests')).toBe(false);
  });

  it('fails a red-once check the first time it runs for a pull request, and passes it at every head after', async () => {
    const { loop, checks } = setUp();
    checks.set({ repo: FACTORY, check: 'browser tests', verdict: 'red-once' });
    opened(FACTORY, 1, 'a1');
    await loop.advance(30 * MINUTE);
    opened(FACTORY, 1, 'a2', 'synchronize');
    await loop.advance(30 * MINUTE);
    queued(FACTORY, 1, 'q1');
    await loop.advance(30 * MINUTE);
    expect([at('a1', 'browser tests'), at('a2', 'browser tests'), at('q1', 'browser tests')]).toEqual([
      ['failure'],
      ['success'],
      ['success'],
    ]);
    expect(at('a1', 'lint, types, tests')).toEqual(['success']);
    expect(github.runs.filter((r) => r.headSha === 'a1').map((r) => r.conclusion)).toEqual(['failure', 'success']);
  });

  it('fails a red-always check at every head, and only for the pull requests it matches', async () => {
    const { loop, checks } = setUp();
    checks.set({ repo: FACTORY, check: 'lint, types, tests', when: (p) => p.number === 1, verdict: 'red-always' });
    opened(FACTORY, 1, 'a1');
    opened(FACTORY, 2, 'b1');
    await loop.advance(30 * MINUTE);
    opened(FACTORY, 1, 'a2', 'synchronize');
    await loop.advance(30 * MINUTE);
    expect([at('a1', 'lint, types, tests'), at('a2', 'lint, types, tests'), at('b1', 'lint, types, tests')]).toEqual([
      ['failure'],
      ['failure'],
      ['success'],
    ]);
  });

  it('fails a red-first-in-queue check the first time the merge queue tests it, and only then', async () => {
    const { loop, checks } = setUp();
    checks.set({ repo: APP, check: 'gates / journeys', verdict: 'red-first-in-queue' });
    opened(APP, 3, 'c1');
    await loop.advance(30 * MINUTE);
    queued(APP, 3, 'q1');
    await loop.advance(30 * MINUTE);
    queued(APP, 3, 'q2');
    await loop.advance(30 * MINUTE);
    expect([at('c1', 'gates / journeys'), at('q1', 'gates / journeys'), at('q2', 'gates / journeys')]).toEqual([
      ['success'],
      ['failure'],
      ['success'],
    ]);
    checks.clear();
  });

  it('posts nothing for a repository it does not stand for, or an event no stubbed workflow runs on', async () => {
    const { loop } = setUp();
    opened('the-roganator/other', 1, 'x1');
    opened(FACTORY, 1, 'x2', 'closed');
    github.emit({ name: 'push', repo: FACTORY, payload: { ref: 'refs/heads/main', after: 'x3' } });
    await loop.advance(30 * MINUTE);
    expect(github.checks).toEqual([]);
  });
});
