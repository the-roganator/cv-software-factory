import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const workflow = readFileSync('.github/workflows/app-gates.yml', 'utf-8');
/** The base the jobs compare with, which their `Find the base` step sets. */
const BASE = `\${{ env.BASE_SHA }}`;
/** The step that sets it, from base.sh. */
const FIND = `\n      - name: Find the base
        env:
          PR_HEAD_SHA: \${{ github.event.pull_request.head.sha }}
          MERGE_GROUP_BASE_SHA: \${{ github.event.merge_group.base_sha }}
        run: |
          base=$(factory/apps/factory/src/gates/base.sh change)
          echo "Comparing with $base"
          echo "BASE_SHA=$base" >> "$GITHUB_ENV"
`;
/** Where a job first runs the change's code, or builds it: BASE_SHA is read before, so nothing the change runs sets it. */
const RUNS_CHANGE = /context: change|docker run|pnpm |vitest/;
/** Each job's text, by its id. */
const jobs = Object.fromEntries(
  workflow
    .slice(workflow.indexOf('\njobs:\n') + '\njobs:\n'.length)
    .split(/\n(?= {2}[\w-]+:\n)/)
    .map((job) => [job.match(/^ {2}([\w-]+):/)?.[1] ?? '', job]),
);

describe("the app's gates (ADR 0014)", () => {
  it('run a change only on pull_request or merge_group, and refuse anything else first', () => {
    expect(Object.keys(jobs).sort()).toEqual([
      'dependency-review',
      'image-scan',
      'journeys',
      'lockfile-scan',
      'test-integrity',
      'tests-changed',
      'tests-first',
    ]);
    for (const job of Object.values(jobs)) {
      const steps = job.slice(job.indexOf('\n    steps:\n'));
      expect(steps).toMatch(
        /^\n {4}steps:\n(?: {6}#.*\n)+ {6}- name: Refuse a privileged context\n {8}run: \|\n {10}if \[ "\$GITHUB_EVENT_NAME" != pull_request \] && \[ "\$GITHUB_EVENT_NAME" != merge_group \]; then\n/,
      );
    }
  });

  it('compare with the base a pull request would merge into now, or in the merge queue the group’s (#960)', () => {
    // Not the event's `pull_request.base.sha`, which GitHub leaves where the base was when the pull request opened.
    expect(workflow).not.toMatch(/pull_request\.base\.sha/);
    // BASE_SHA is set only by each job's Find the base step, never as a workflow's or a job's `env:`.
    expect(workflow).not.toMatch(/^ +BASE_SHA:/m);
    expect(workflow.match(/GITHUB_ENV/g)).toHaveLength(workflow.split(FIND).length - 1);
    const withBase = Object.entries(jobs).filter(([, job]) => job.includes('env.BASE_SHA'));
    expect(withBase.map(([id]) => id)).toEqual([
      'journeys',
      'test-integrity',
      'tests-changed',
      'tests-first',
      'image-scan',
      'lockfile-scan',
    ]);
    // Every job that checks out a base reads it there.
    for (const [id, job] of Object.entries(jobs)) {
      if (/ {10}path: base\n/.test(job)) expect(withBase.map(([with_]) => with_)).toContain(id);
    }
    for (const [, job] of withBase) {
      const change = job.search(/\n {10}path: change\n {10}fetch-depth: 2\n/);
      const factory = job.indexOf('\n          path: factory\n');
      const find = job.indexOf(FIND);
      const base = job.search(/\n {10}ref: \$\{\{ env\.BASE_SHA \}\}\n {10}path: base\n/);
      expect([change, factory, find, base].every((at) => at > 0)).toBe(true);
      expect(change < factory && factory < find && find < base).toBe(true);
      expect(job.split(FIND)).toHaveLength(2);
      // Every read of it is after the step, and before the change's code runs.
      const reads = [...job.matchAll(/env\.BASE_SHA/g)].map((read) => read.index);
      const runs = job.search(RUNS_CHANGE);
      for (const read of reads) {
        expect(read).toBeGreaterThan(find);
        if (runs >= 0) expect(read).toBeLessThan(runs);
      }
      // The script is in the job's sparse checkout of this repository.
      expect(job.slice(factory, find)).toMatch(
        /^ {10}sparse-checkout: (?:\|\n(?: {12}.*\n)*? {12})?apps\/factory\/src\/gates\/(?:base\.sh)?$/m,
      );
    }
    expect(jobs.journeys).toContain(`build-args: GIT_COMMIT=${BASE}`);
    // Dependency review takes its base and head from the event, and compares from where the change left the base.
    expect(jobs['dependency-review']).not.toMatch(/base-ref|head-ref/);
    // Nothing reads the pull request's event alone, which a merge group does not carry: test integrity is given both.
    // Only its notice of what it judged, which the review gate reads on the pull request's run, takes the base's name
    // from the pull request's event alone: in the merge queue it writes none.
    // Each job's base step is given both, and must be: base.sh reads the one its event carries.
    const both = ['github.event.pull_request', 'github.event.merge_group'];
    expect(workflow.match(/github\.event\.\w+/g)).toEqual([
      ...both,
      ...both,
      'github.event.pull_request',
      'github.event.merge_group',
      'github.event.pull_request',
      ...both,
      ...both,
      ...both,
      ...both,
    ]);
    expect(jobs['test-integrity']).toMatch(
      /^ {10}PR_NUMBER: \$\{\{ github\.event\.pull_request\.number \}\}\n {10}MERGE_GROUP_HEAD_REF: \$\{\{ github\.event\.merge_group\.head_ref \}\}\n(?: {10}#.*\n)* {10}PR_BASE_REF: \$\{\{ github\.event\.pull_request\.base\.ref \}\}$/m,
    );
  });

  it('hold a read-only token and no secret, which test integrity alone may read pull requests with', () => {
    expect(workflow).toMatch(/^permissions:\n {2}contents: read\n\n/m);
    const granted = Object.entries(jobs).filter(([, job]) => /^ {4}permissions:/m.test(job));
    expect(granted.map(([id]) => id)).toEqual(['test-integrity']);
    expect(jobs['test-integrity']).toMatch(
      /^ {4}permissions:\n {6}contents: read\n {6}pull-requests: read\n {4}steps:/m,
    );
    // Test integrity's, for the description, and dependency review's, for GitHub's advisory database: a job that checks
    // out none of the change.
    const withToken = Object.entries(jobs).filter(([, job]) => /github\.token/.test(job));
    expect(withToken.map(([id]) => id)).toEqual(['test-integrity', 'dependency-review']);
    expect(workflow.match(/github\.token/g)).toHaveLength(2);
    expect(jobs['dependency-review']).not.toMatch(/path: change|context: change/);
    expect(workflow).not.toMatch(/secrets\./);
  });
});

describe("the gates' builds of the app's image", () => {
  it('read the layers the app’s signed build cached, under its scope, and write none', () => {
    const caching = workflow
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => !line.startsWith('#') && /type=gha|cache-to/.test(line));
    // Two builds in each of the two jobs that build: the base and the change. The app's build.yml alone writes the
    // scope, on main, so no gate's build names a cache to write.
    expect(caching).toEqual(Array.from({ length: 4 }, () => 'cache-from: type=gha,scope=build'));
  });
});

describe('tests first, for a change that adds or changes no test', () => {
  it('is skipped on the word of `tests changed` alone, and runs when that read failed', () => {
    expect(jobs['tests-first']).toContain('\n    needs: tests-changed\n');
    expect(jobs['tests-first']).toContain(
      `if: \${{ !cancelled() && !inputs.skip && github.event_name != 'merge_group' && (needs.tests-changed.result != 'success' || needs.tests-changed.outputs.tests != 'false') }}`,
    );
    // The read is tests first's own, of the same trees.
    expect(jobs['tests-changed']).toContain('node factory/apps/factory/src/gates/tests-first.ts prepare base change');
  });

  it('is read by a job whose name nothing takes for tests first, which the console finds by its name', () => {
    const name = /^ {4}name: (.+)$/m.exec(jobs['tests-changed'] ?? '')?.[1];
    expect(name).toBe('tests changed');
    // apps/console/web/src/projection/fixing.ts, `isTestsFirst`.
    expect(/tests[ -]first$/i.test(`gates / ${name}`)).toBe(false);
    expect(/tests[ -]first$/i.test('gates / tests first')).toBe(true);
  });
});
