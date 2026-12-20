/**
 * Test 1, Postgres's image, end to end, with nobody touching anything: the baseline's push starts the scan with no
 * state, the next scan lists Postgres's move, the GitHub worker's pin watch opens the App's pull request, its checks and
 * the review gate run (`pull-request.yml` and `review.yml` for real, the code's checks stubbed green), the worker
 * queues it at Guarded, the merge queue merges it, the cluster deploys it and the next scan no longer reports the
 * finding. Judged by the core, as the harness judges it.
 */
import { factoryScenario } from './scenario.ts';

factoryScenario('passes test 1: the Postgres image moved, merged by the worker, deployed and cleared', ['1']);
