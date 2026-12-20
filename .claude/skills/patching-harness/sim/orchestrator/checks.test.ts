import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { REPOSITORIES } from '../../../../../scripts/github-settings.ts';
import { WORK } from '../../bin/paths.ts';
import type { GitHubEvent } from '../ports.ts';
import { stubRule } from '../runner/stubs.ts';
import {
  APP_CHECK_MS,
  baseInQueue,
  CHECK_MS,
  Checks,
  checkMs,
  IMAGE_CHECK_MS,
  type QueueRun,
  standsOnBase,
} from './checks.ts';

const ROOT = new URL('../../../../../', import.meta.url).pathname;
const APP_CLONE = join(WORK, 'app');
const FACTORY = 'the-roganator/cv-software-factory-scratch';
const APP = 'the-roganator/cv-worlds-worst-website-scratch';

interface Job {
  name?: string;
  uses?: string;
}
/** Each workflow of a checkout that runs on a pull request, with its jobs. */
function pullRequestWorkflows(dir: string): { file: string; jobs: Record<string, Job> }[] {
  const folder = join(dir, '.github/workflows');
  return readdirSync(folder)
    .filter((f) => /\.ya?ml$/.test(f))
    .map((f) => ({ file: f, workflow: parse(readFileSync(join(folder, f), 'utf8')) }))
    .filter(({ workflow }) => 'pull_request' in (workflow.on ?? {}))
    .map(({ file, workflow }) => ({ file, jobs: workflow.jobs as Record<string, Job> }));
}

/**
 * Every check a repository's pull request gets, by its name, with the job that posts it: `<workflow file> <job>`, a
 * called workflow's (the factory's, read here) as GitHub names it, `<caller's name> / <its job's name>`.
 */
function postedBy(dir: string): Map<string, string[]> {
  const posted = new Map<string, string[]>();
  const add = (name: string, by: string) => posted.set(name, [...(posted.get(name) ?? []), by]);
  for (const { file, jobs } of pullRequestWorkflows(dir)) {
    for (const [id, job] of Object.entries(jobs)) {
      const name = job.name ?? id;
      const called = /\.github\/workflows\/([^@]+)@/.exec(job.uses ?? '')?.[1];
      if (!called) {
        add(name, `${file} ${id}`);
        continue;
      }
      const inner = parse(readFileSync(join(ROOT, '.github/workflows', called), 'utf8')).jobs as Record<string, Job>;
      for (const [innerId, innerJob] of Object.entries(inner))
        add(`${name} / ${innerJob.name ?? innerId}`, `${called} ${innerId}`);
    }
  }
  return posted;
}

describe('the required checks', () => {
  /** Each required check but the gate's: posted by one job, which the runner either runs or stubs. */
  const once = (dir: string, required: string[]) => {
    const posted = postedBy(dir);
    for (const check of required) {
      const by = posted.get(check) ?? [];
      expect(by, `${check}: posted by ${by.join(', ') || 'no job'}`).toHaveLength(1);
    }
    return required.map((check) => {
      const [file = '', job = ''] = (posted.get(check)?.[0] ?? '').split(' ');
      return [check, stubRule(file, job) ? 'stubbed' : 'run'];
    });
  };

  it("are each posted once in the factory's copy, by the one job that posts it on GitHub", () => {
    const [factoryRequired] = Object.values(REPOSITORIES) as [string[], string[]];
    expect(Object.fromEntries(once(ROOT, factoryRequired))).toEqual({
      'lint, types, tests': 'stubbed',
      'browser tests': 'stubbed',
      'image builds': 'stubbed',
      'lockfile scan': 'run',
      title: 'run',
      'cluster from the change': 'stubbed',
    });
  });

  it.skipIf(!existsSync(APP_CLONE))("are each posted once in the app's copy, its gates called from the factory", () => {
    const [, appRequired] = Object.values(REPOSITORIES) as [string[], string[]];
    expect(Object.fromEntries(once(APP_CLONE, appRequired))).toEqual({
      'lint, types, tests': 'stubbed',
      'image builds': 'stubbed',
      'pull request / title': 'run',
      'gates / journeys': 'stubbed',
      'gates / test integrity': 'stubbed',
      'gates / dependency review': 'stubbed',
      'gates / image scan': 'stubbed',
      'gates / lockfile scan': 'run',
    });
  });
});

describe('how long a stubbed check takes', () => {
  // The app's checks are named by its copy's workflows, which only a Mac that built the harness's baseline has.
  it.skipIf(!existsSync(APP_CLONE))(
    'names only checks a stubbed job posts, and gives any other stubbed job a minute',
    () => {
      const stubbed = new Set<string>();
      for (const dir of [ROOT, APP_CLONE]) {
        for (const [check, by] of postedBy(dir)) {
          if (by.some((b) => stubRule(b.split(' ')[0] as string, b.split(' ')[1] as string)))
            stubbed.add(check.replace(/ \$\{\{.*$/, '').replace(/ \(.*\)$/, ''));
        }
      }
      for (const check of Object.keys(CHECK_MS)) expect([...stubbed], check).toContain(check);
      expect(checkMs('cluster from the change')).toBe(5 * 60_000);
      expect(checkMs('scorecard')).toBe(60_000);
    },
  );

  it("reads a matrix's job by its check's name, and the images' job by the change's kind", () => {
    expect(checkMs('tests (2/3)')).toBe(checkMs('tests'));
    expect(checkMs({ name: 'console browser (1/4, --project console --shard 1/4)' })).toBe(checkMs('console browser'));
    const kind = (k: string) => ({ kind: { result: 'success', outputs: { kind: k } } });
    expect(checkMs({ name: 'image builds', needs: kind('code') })).toBe(5 * 60_000);
    expect(checkMs({ name: 'image builds', needs: kind('deploy') })).toBe(IMAGE_CHECK_MS);
    expect(checkMs({ name: 'image builds', needs: kind('manifests') })).toBe(IMAGE_CHECK_MS);
  });

  it("gives the factory's deploy pull request its checks in about two minutes, and a pin's in about six", () => {
    // The longest chain of stubbed jobs each kind of change runs, `kind` and `which` taking no virtual time.
    const deploy = Math.max(
      checkMs('static checks') + checkMs('lint, types, tests'),
      checkMs({ name: 'image builds', needs: { kind: { result: 'success', outputs: { kind: 'deploy' } } } }),
    );
    const code = Math.max(
      Math.max(checkMs('static checks'), checkMs('tests')) + checkMs('lint, types, tests'),
      Math.max(checkMs('console browser'), checkMs('senses browser'), checkMs('ZAP scan')) + checkMs('browser tests'),
      checkMs('image builds'),
      checkMs('cluster from the change'),
    );
    expect(deploy / 60_000).toBeLessThanOrEqual(2.5);
    expect(code / 60_000).toBeGreaterThanOrEqual(5);
    expect(code / 60_000).toBeLessThanOrEqual(6);
  });

  it("gives the app's checks the app's own times, the app's required checks alone, by the app's required checks' names alone", () => {
    const required = (Object.values(REPOSITORIES) as string[][]).flat();
    for (const check of Object.keys(APP_CHECK_MS)) {
      expect(required, check).toContain(check);
    }
    expect(checkMs('gates / journeys', 'app')).toBe(3 * 60_000);
    expect(checkMs('scorecard', 'app')).toBe(60_000);
  });
});

describe("a scenario's verdicts", () => {
  const opened = (repo: string, number: number, action = 'opened', branch = 'factory/pin/x'): GitHubEvent => ({
    name: 'pull_request',
    repo,
    payload: {
      action,
      number,
      pull_request: { number, head: { ref: branch }, title: 'chore(pin): move x', user: { login: 'app[bot]' } },
    },
  });
  const queued = (repo: string, number: number): GitHubEvent => ({
    name: 'merge_group',
    repo,
    payload: {
      action: 'checks_requested',
      merge_group: { head_ref: `refs/heads/gh-readonly-queue/main/pr-${number}-${'a'.repeat(40)}` },
    },
  });

  it('passes every check by default', () => {
    const checks = new Checks();
    expect(checks.verdict({ repo: FACTORY, check: 'browser tests', event: opened(FACTORY, 1) })).toBe('success');
    expect(checks.verdict({ repo: APP, check: 'gates / journeys', event: queued(APP, 2) })).toBe('success');
    expect(checks.given.map((g) => [g.check, g.event, g.pull])).toEqual([
      ['browser tests', 'pull_request', 1],
      ['gates / journeys', 'merge_group', 2],
    ]);
  });

  it('fails a red-once check the first time it runs for a pull request, and passes it at every head after', () => {
    const checks = new Checks();
    checks.set({ repo: FACTORY, check: 'browser tests', verdict: 'red-once' });
    const at = (event: GitHubEvent, check = 'browser tests') => checks.verdict({ repo: FACTORY, check, event });
    expect([
      at(opened(FACTORY, 1)),
      at(opened(FACTORY, 1, 'synchronize')),
      at(queued(FACTORY, 1)),
      at(opened(FACTORY, 1), 'lint, types, tests'),
      at(opened(FACTORY, 2)),
    ]).toEqual(['failure', 'success', 'success', 'success', 'failure']);
  });

  it('fails a red-always check at every head, and only for the pull requests it matches', () => {
    const checks = new Checks();
    checks.set({ repo: FACTORY, check: 'lint, types, tests', when: (p) => p.number === 1, verdict: 'red-always' });
    const at = (n: number) => checks.verdict({ repo: FACTORY, check: 'lint, types, tests', event: opened(FACTORY, n) });
    expect([at(1), at(2), at(1)]).toEqual(['failure', 'success', 'failure']);
  });

  it('fails a red-first-in-queue check the first time the merge queue tests it, and only then', () => {
    const checks = new Checks();
    checks.set({ repo: APP, check: 'gates / journeys', verdict: 'red-first-in-queue' });
    const at = (event: GitHubEvent) => checks.verdict({ repo: APP, check: 'gates / journeys', event });
    expect([at(opened(APP, 3)), at(queued(APP, 3)), at(queued(APP, 3))]).toEqual(['success', 'failure', 'success']);
    checks.clear();
    expect(at(queued(APP, 4))).toBe('success');
  });
});

describe("a release's or a deploy's lint, types, tests", () => {
  const kind = (k: string, base = 'b') => ({ kind: { result: 'success', outputs: { kind: k, base } } });
  const queued = (id: number, headSha: string, jobs: QueueRun['jobs'], conclusion?: string): QueueRun => ({
    id,
    workflow: '.github/workflows/check.yml',
    event: 'merge_group',
    headSha,
    conclusion,
    jobs,
  });

  it('stands on its base for a release or a deploy, and on nothing for any other kind or job', () => {
    expect(standsOnBase({ workflow: '.github/workflows/check.yml', job: 'check', needs: kind('deploy') })).toBe('b');
    expect(standsOnBase({ workflow: '.github/workflows/check.yml', job: 'check', needs: kind('release') })).toBe('b');
    expect(
      standsOnBase({ workflow: '.github/workflows/check.yml', job: 'check', needs: kind('code') }),
    ).toBeUndefined();
    expect(
      standsOnBase({ workflow: '.github/workflows/check.yml', job: 'static', needs: kind('deploy') }),
    ).toBeUndefined();
    expect(standsOnBase({ workflow: '.github/workflows/check.yml', job: 'check' })).toBeUndefined();
  });

  it("reads the queue's latest run on the base: none for a base force-pushed to main, running, or how it ended", () => {
    const pull = { ...queued(1, 'b', []), event: 'pull_request' };
    expect(baseInQueue('b', [pull])).toBe('none');
    expect(baseInQueue('b', [queued(2, 'b', [])])).toBe('running');
    expect(baseInQueue('b', [queued(2, 'b', [{ name: 'lint, types, tests', conclusion: 'success' }], 'success')])).toBe(
      'success',
    );
    expect(
      baseInQueue('b', [
        queued(2, 'b', [{ name: 'lint, types, tests', conclusion: 'success' }], 'success'),
        queued(3, 'b', [{ name: 'lint, types, tests', conclusion: 'failure' }], 'failure'),
      ]),
    ).toBe('failure');
    expect(baseInQueue('b', [queued(2, 'b', [], 'cancelled')])).toBe('failure');
    expect(baseInQueue('', [queued(2, '', [])])).toBe('none');
  });
});
