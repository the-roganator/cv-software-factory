/**
 * The tests the harness reads by a script of its own rather than by a campaign (../TESTS.md): batch D's phases in
 * `confirm.sh`, `stale-issue.sh`, `reopened.sh`, `unanswered.sh` and `young.ts`'s readings. They have no entry in the catalogue
 * (`catalogue.ts`), whose verdict a campaign reads, so they are listed here, each with the script that runs it on the
 * real thing, the scenario that runs it in the simulation, and the rules both judge it by: one core, so the two do not
 * drift. Where a script decides in bash, its rule is ported to the module named, which the simulation calls; the
 * script keeps its own words until it calls the module too.
 */
import type { Proof } from './catalogue.ts';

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
    script: "confirm.sh's batch D, with `harness.ts waits`",
    scenario: 'factory-D.test.ts',
    rules: 'core/phases.ts, which `harness.ts waits` calls',
    proof: 'both',
    simulated:
      "the dependency sense's day (`harness.ts days --stopped`) is the harness's alone, as the simulation runs the sense only beside the app's workers",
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
    id: '33',
    title: "a verified move's newer target opens a ticket of its own",
    script: 'reopened.sh, after 33a',
    scenario: 'app-33.test.ts',
    rules: "sim/scenarios/reopened.ts, the script's reads and words written again",
    proof: 'both',
    simulated:
      "the line's planner, reviewer and describer answer as the simulation cans them, and its store starts new",
  },
  {
    id: '34',
    title: 'a verified move put back opens the same ticket again',
    script: 'reopened.sh, after 33',
    scenario: 'app-33.test.ts',
    rules: "sim/scenarios/reopened.ts, the script's reads and words written again",
    proof: 'both',
    simulated:
      "the line's planner, reviewer and describer answer as the simulation cans them, and its store starts new",
  },
  {
    // Martin's words (20 Dec): the scan keeps no record of a package's release that waits, so 35 is no move of the
    // package that day, no pull request of the App's carrying it, the pin in the baseline's lockfile, and npm answered
    // the scan for every pin.
    id: '35',
    title: 'a routine update younger than the wait is no move and no pull request',
    script: '`young.ts held`',
    scenario: 'young-35.test.ts',
    rules: "bin/young.ts's pick and `heldVerdict`",
    proof: 'both',
    simulated:
      "the release's age is the recording's at the simulation's clock, not a real release of the day, so it gives a verdict on any day",
  },
  {
    id: '36',
    title: 'a routine update beside an entry younger than the wait',
    script: "`young.ts locked`, after 15's run",
    scenario: 'young-36.test.ts',
    rules: "bin/young.ts's pick and `lockedVerdict`, and the catalogue's 15",
    proof: 'both',
    simulated:
      "the entry's age is the recording's at a clock started on the day the harness's own 36 ran, not a real release of the day, so it gives a verdict on any day",
  },
  {
    id: '40',
    title: 'a registry that did not answer the pin step',
    script: 'unanswered.sh',
    scenario: 'factory-40.test.ts',
    rules: 'core/unanswered.ts',
    proof: 'both',
    simulated:
      "the silence is the world's, GitHub's API giving no answer for k3d's releases while each scan's pins job runs, not the copy's staged step and its variable",
  },
];
