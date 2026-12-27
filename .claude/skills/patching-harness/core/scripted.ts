/**
 * The tests read by a flow of their own rather than by a campaign (../TESTS.md). They have no entry in the catalogue
 * (`catalogue.ts`), whose verdict a campaign reads, so they are listed here, each with the scenario that runs it in the
 * simulation, the rules it is judged by, and, where a pass of the harness runs it too, the script that does. Where that
 * script decides in bash, its rule is ported to the module named, which the simulation calls.
 */
import { type Proof, YOUNG_RELEASE } from './catalogue.ts';

export interface Scripted {
  id: string;
  title: string;
  /** The harness's run of it, under `../bin/`; none for a test the simulation alone proves. */
  script?: string;
  /** The simulation's, under `../sim/scenarios/`. */
  scenario: string;
  /** Where its verdict's rules are: a module of the core's, or the harness's own whose functions both call. */
  rules: string;
  proof: Proof;
  /** What the simulation proves less of than the harness, beyond what it proves less of for every test. */
  simulated?: string;
}

export const SCRIPTED: Scripted[] = [
  {
    id: '26',
    title: 'the line stopped, at Guarded',
    scenario: 'factory-D.test.ts',
    rules: 'core/phases.ts',
    proof: { simulation: 'W6 holds a real deploy by the level and then by the stop, set in the scratch store' },
  },
  {
    id: '31',
    title: "no package's version on an image's pin",
    script: 'stale-issue.sh',
    scenario: 'factory-31.test.ts',
    rules: 'core/stale.ts, with bin/routes.ts',
    proof: 'both',
  },
  {
    // Martin's word (20 Dec): proven by the simulation alone. It stands on Postgres's move put back on main, whose
    // issue is its target's own (a workflow pin's issue the worker keeps open by design: pins.ts's `endedBy`).
    id: '32',
    title: 'an issue a later held target ends',
    scenario: 'factory-32.test.ts',
    rules: 'core/held.ts',
    proof: {
      simulation:
        "it stands on a new advisory on an image's newer release and a release after it first seen that day, mid-run: the world stages both, where no real registry or advisory database can be made to on demand",
    },
  },
  {
    // Martin's words (20 Dec): the scan keeps no record of a package's release that waits, so 35 is no move of the
    // package that day, no pull request of the App's carrying it, the pin in the baseline's lockfile, and npm answered
    // the scan for every pin.
    id: '35',
    title: 'a routine update younger than the wait is no move and no pull request',
    scenario: 'young-35.test.ts',
    rules: "bin/young.ts's pick and `heldVerdict`",
    proof: { simulation: YOUNG_RELEASE },
  },
  {
    id: '36',
    title: 'a routine update beside an entry younger than the wait',
    scenario: 'young-36.test.ts',
    rules: "bin/young.ts's pick and `lockedVerdict`, and the catalogue's 15",
    proof: { simulation: YOUNG_RELEASE },
  },
  {
    id: '40',
    title: 'a registry that did not answer the pin step',
    scenario: 'factory-40.test.ts',
    rules: 'core/unanswered.ts',
    proof: {
      simulation:
        "no real host stops answering on demand: a pass would stage the silence, which the simulation's world does",
    },
  },
];
