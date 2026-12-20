/**
 * Tests W1a and W1b, a batch of their own as the harness runs them, never beside 2 or 3: the factory copy's title check
 * red on purpose by the repository variables the catalogue gives (`staged/factory/15-checks-red-on-purpose.patch`),
 * set as Martin before the run, as `confirm.sh` sets them. Prometheus's move is red once, run again by the worker, and
 * then merges and deploys (W1a); the otel-collector's is red every time, run three times and no more, said once to be
 * out of runs, and never merged, watched for W1b's long watch. Judged by the core, as the harness judges them (TESTS.md,
 * W1a and W1b).
 */
import { factoryScenario } from './scenario.ts';

factoryScenario('passes tests W1a and W1b: a check red once is run again, one red always is given up', ['W1a', 'W1b']);
