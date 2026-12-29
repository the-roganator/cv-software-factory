/**
 * Tests 1 and 3 with a first head that nothing answers at, which no pass of the harness can make GitHub do: Actions
 * starts no run at Postgres's, and the gate's move job gets no answer to its comparison of the otel-collector's with
 * `main`, on every try, so its verdict is pending. An hour on the worker writes each head again, and both merge and
 * deploy, nobody touching either. Judged by the core, with the hour in the limit.
 */
import { expect } from 'vitest';
import type { Joined } from '../join.ts';
import { SCRATCH } from '../orchestrator/product.ts';
import { factoryScenario } from './scenario.ts';

/** The first head of each pin pull request, by its number, as GitHub first says it. */
const firsts = new Map<number, string>();
/** What each fault did, so a run in which neither was met does not pass for one that got over them. */
const met = { unstarted: 0, unread: 0 };

function unanswered({ github, startNothing }: Joined): void {
  const heads = { silent: '', unread: '' };
  startNothing(({ name, repo, payload }) => {
    if (repo !== SCRATCH.factory || name !== 'pull_request') return false;
    const { number, head, title } = payload.pull_request as { number: number; title: string; head: { sha: string } };
    if (!firsts.has(number)) {
      firsts.set(number, head.sha);
      if (/postgres/.test(title)) heads.silent ||= head.sha;
      if (/opentelemetry-collector/.test(title)) heads.unread ||= head.sha;
    }
    const holds = head.sha === heads.silent;
    if (holds) met.unstarted++;
    return holds;
  });
  const moving = new Set<number>();
  github.onJob((job) => {
    if (job.repo !== SCRATCH.factory || !/(^|\/ )move$/.test(job.name)) return;
    if (job.status === 'in_progress') moving.add(job.runId);
    else moving.delete(job.runId);
  });
  github.dropWhere((request, caller) => {
    const drops =
      caller.kind === 'job' &&
      moving.has(caller.runId) &&
      heads.unread !== '' &&
      request.url.includes('/compare/') &&
      request.url.endsWith(heads.unread);
    if (drops) met.unread++;
    return drops;
  });
}

factoryScenario('passes tests 1 and 3 past a first head nothing answers at', ['1', '3'], {
  fault: unanswered,
  label: 'unanswered-head',
  limitMin: 180,
  after: ({ state }) => {
    expect(met.unstarted).toBeGreaterThan(0);
    expect(met.unread).toBeGreaterThan(1);
    for (const id of ['1', '3'])
      for (const pull of state.seen[id]?.pulls ?? []) expect(pull.head).not.toBe(firsts.get(pull.number));
  },
});
