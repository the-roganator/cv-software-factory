/**
 * The runner, as the rest of the simulation uses it: `new Runner({ github, world, clock, root, stubs })`, `start()`,
 * `handle(event)` for each event the fake GitHub says, `run(id)` for what a run did, and `stop()`. What it stubs and
 * why is `STUBBED`; what it cannot do it throws as a `WorkflowError`, naming the file and the line.
 */
export { macTools } from './environment.ts';
export { type Where, WorkflowError } from './errors.ts';
export {
  type Conclusion,
  type JobDetail,
  type RunDetail,
  Runner,
  type RunnerOptions,
  type StepDetail,
  type Strands,
} from './runner.ts';
export { STUBBED, type StubbedJob, type StubRule, type Stubs, type StubVerdict } from './stubs.ts';
