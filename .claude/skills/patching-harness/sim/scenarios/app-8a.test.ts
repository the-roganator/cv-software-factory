/**
 * Test 8a, `@grpc/grpc-js` in the app's lockfile, moved by the App, with 24 beside it: the devcontainer's base, a move
 * nobody can make, an issue of the worker's in the app's repository from the same scan. As confirm.sh runs them, but
 * that GitHub drops the first request each of the app's move jobs makes (review.yml's `move`), as a connection the
 * other side closed: the job tries again, and its pull request merges only if the answers it hands the gate are those
 * of a try that judged it.
 */
import type { Joined } from '../join.ts';
import { SCRATCH } from '../orchestrator/product.ts';
import { appScenario } from './scenario.ts';

/** Drops the first request of each of the app's move jobs, by its run's token, while that job runs. */
function droppingMoveJobs(joined: Joined): void {
  const running = new Set<number>();
  joined.github.onJob((job) => {
    if (job.repo !== SCRATCH.app || !/(^|\/ )move$/.test(job.name)) return;
    if (job.status === 'in_progress') running.add(job.runId);
    else running.delete(job.runId);
  });
  joined.github.dropWhere((_, caller) => caller.kind === 'job' && running.delete(caller.runId));
}

appScenario('passes test 8a, and 24 beside it, each move job’s first request dropped', '8a', {
  with: ['24'],
  fault: droppingMoveJobs,
});
