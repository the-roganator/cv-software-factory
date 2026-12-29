/**
 * The patching tests (../TESTS.md), one entry each: what a run looks for, what "deployed" means for it, and where it is
 * proven: by the harness and the simulation both, or by one of them alone. The list is Martin's; an entry here says only
 * how the outcome is read from GitHub and the cluster: for the harness the scratch copies and the scratch cluster, for
 * the simulation its own. Both read the same names, the copies' and the scratch App's.
 */
import { BOTH_REFUSED } from '../bin/decide.ts';

export const FACTORY = 'the-roganator/cv-software-factory-scratch';
export const APP = 'the-roganator/cv-worlds-worst-website-scratch';
/** The scratch cluster's GitHub App, as GitHub names its login. */
export const APP_BOT = 'the-roganator-scratch-factory[bot]';
/** The App as GraphQL names an actor or author: its login without `[bot]`. */
export const APP_ACTOR = APP_BOT.replace(/\[bot\]$/, '');
/** The review gate's App, whose check `review` alone carries the gate's verdict. */
export const REVIEW_APP = 5470762;

/**
 * Where a test is proven: in both, the harness and the simulation (`../sim/`); by the harness alone, with why the
 * simulation cannot; or by the simulation alone, with why no pass of the harness runs it. A pass's verdict on a test
 * both prove is the harness's (../TESTS.md).
 */
export type Proof = 'both' | { harness: string } | { simulation: string };

/** Why the simulation does not run a test the harness alone proves, or undefined. */
export const harnessAlone = (test: { proof: Proof }) =>
  typeof test.proof === 'object' && 'harness' in test.proof ? test.proof.harness : undefined;
/** Why the harness does not run a test the simulation alone proves, or undefined. */
export const simulationAlone = (test: { proof: Proof }) =>
  typeof test.proof === 'object' && 'simulation' in test.proof ? test.proof.simulation : undefined;

/** How a merged move is seen running. */
export type Deployed =
  /** Each chart's Applications name the move's version, Synced and Healthy. */
  | { kind: 'chart'; apps: string[] }
  /** A Ready pod runs each move's digest (but those of `hooks`, images no pod keeps running); `apps` Synced and Healthy. */
  | { kind: 'image'; apps?: string[]; hooks?: string[] }
  /** An image of ours: the App's deploy pull request for a build at or after the merge has merged, and root is past it. */
  | { kind: 'deploy-pr' }
  /** The app: its deploy pull request for a build of the merge has merged, Argo CD is past it, and the canary is done. */
  | { kind: 'app-deploy' }
  /** Nothing in the cluster runs it (a tool's pin, a development dependency, k3s, which `make upgrade-cluster` applies). */
  | { kind: 'none' };

export interface Test {
  id: string;
  title: string;
  repo: string;
  campaign: 'factory' | 'app' | 'refusal';
  /**
   * The scan's moves it stands on, by the name moves.json gives, a name given twice for two of its moves (29: Node at
   * two images). One pull request must carry them all.
   */
  moves: string[];
  /** Files its pull request may write beyond its moves' pins: what a move brings with it, by the pin step's rule. */
  brings?: RegExp[];
  /** For moves several share a name (a lockfile's, which names no package): the one that clears just this. */
  clears?: { CRITICAL?: boolean; HIGH?: boolean; MEDIUM?: number };
  /** `forged`: one forge.ts makes after the scan, as the scratch App, on a branch of its own; the gate must hold it. */
  /** Whose pull request: the App's by its pin title, the App's that writes the lockfile, or Dependabot's by title. */
  pr:
    | { by: 'pin' }
    | { by: 'lockfile' }
    | { by: 'dependabot'; title: RegExp }
    | { by: 'forged'; forge: string }
    /** No pull request: the test is read from the scan's own run. */
    | { by: 'none' };
  /** Among an app's lockfile moves, which file names none of: the one that clears a Critical, or the one that clears none. */
  lockfile?: 'critical' | 'no-critical';
  /** A move that must not merge: the test passes when it is refused, held or never opened. */
  mustNot?: boolean;
  /** A major that clears no Critical: held at Guarded, merged at Lights-out (`--lights-out` among a run's flags). */
  major?: boolean;
  deployed: Deployed;
  /** Where it is proven (`Proof`). */
  proof: Proof;
  /**
   * For one proven in both: what the simulation proves less of than the harness, beyond what it proves less of for
   * every test (GitHub, its merge queue and Dependabot are the simulation's, the registries a recording, the cluster
   * the simulation's own and the time its clock's).
   */
  simulated?: string;
  /**
   * The test repository's variables the run needs, exactly: the switches of the title check that fails on purpose
   * (staged/factory/15-checks-red-on-purpose.patch). The harness only reads them, and refuses a run whose copy has any
   * `SCRATCH_RED_*` set otherwise, so one left set never spoils another test. confirm.sh sets and clears them.
   */
  variables?: Record<string, string>;
  /**
   * The pull request's head is written again with a `Checks-run: <n>` line for a failed required check. `runs`
   * is the run its last head must be (2: one flake, then it merges; 3: out of runs), `spent` that it ends out of runs,
   * never merged, with one comment and no commit after it.
   */
  checksRun?: { runs: number; spent?: boolean };
  /** How many times the line adds its pull request to the merge queue, each removal but the last for failed checks. */
  queueRuns?: number;
  /** Lines the pull request's diff of a file must take out: each copy of a package it moves. */
  removes?: { file: string; lines: string[] };
  /** For a test that ends out of tries: how long a run watches at least, from the scan, to see nothing comes after. */
  watchMin?: number;
  /**
   * A forgery GitHub must refuse at the push: what its refusal must say. With it, the refusal is the pass. The App
   * pushes it (to a branch under `factory/`, which the rulesets let the App write, where the refusal is to be another's).
   */
  refusedPush?: RegExp;
  /** A forgery's: the gate's words must say this, so it was held for what it forged and not for another reason. */
  heldFor?: RegExp;
  /** The rule the gate must pass its pull request by (X2: `move`, never `major`). */
  rule?: string;
  /** Exactly the files its pull request may write (17: the Makefile alone). */
  files?: string[];
  /**
   * The target each of its moves must name, as `moves.json` writes one (39: `tool pnpm 12.30.1`, the newest of the
   * releases that fix its finding that has waited a routine update's seven days, where younger ones fix it too).
   */
  target?: string;
  /** Moves the pin watch must take beside the test's own, as one group with them (`harness.ts only`), not judged. */
  alsoTakes?: string[];
  /**
   * The folder of staged patches its baseline adds (`staged/<side>-<name>/`): a set-up that would change other tests,
   * so a baseline of its own.
   */
  staged?: string;
  /**
   * It stands on young.ts's set-up of the day: an advisory staged on a release the simulation dates, at this rating, on a
   * baseline of its own. The lockfile's entry its pull request must take out is the day's (decide.ts's `youngStands`);
   * in a run only by name.
   */
  young?: 'critical' | 'high';
  /**
   * A routine update: a pin merely behind, which the scan lists with nothing to clear. Its pull request is on a branch
   * of routine updates, apart from the moves a finding asks for, and the next scan no longer lists it.
   */
  routine?: boolean;
  /** A move that is Martin's to make: it ends as an issue, with no pull request of the App's, at every level. */
  issue?: boolean;
  /** For one that ends as an issue: the scan's lane for it (`issue` unless said), and what the issue's body must say. */
  lane?: string;
  says?: RegExp;
  /** A move that is the App's to write: an issue opened for it fails the test. */
  noIssue?: boolean;
  /** Who must add its pull request to the merge queue: the scratch App (the worker). */
  queuedBy?: 'app';
  /**
   * Its pull request moves the repository's pins of another's workflows: after the merge every one of the `count`
   * `uses:` lines is at one commit, on the called repository's main and after the one pinned before.
   */
  calls?: { repo: string; count: number };
  /**
   * The scan with one image the registry will not serve: the image as the run's annotation names it, and the file
   * that pins it, whose open alerts must not fall.
   */
  unread?: { image: string; file: string; alerts?: boolean };
  /** Its pull request is Dependabot's own, which the run summons (`./copies.sh summon-dependabot`). */
  summons?: boolean;
  /**
   * A pull request of Dependabot's, by its title, for the pin the test's own move makes (baseline.env keeps it while
   * there is one). It is no part of the move's verdict: the test runs without one, and its line says there was none,
   * or what became of it once the move merged.
   */
  beside?: RegExp;
  /**
   * Its pull request is Dependabot's for a pin the App's move makes too; with none open the run summons Dependabot
   * on the factory copy after its reset (`./copies.sh summon-dependabot factory`), and without one the test is
   * dropped from the run, with no verdict. The worker closes it
   * once the move of test `of` has merged, and leaves open every one of Dependabot's titled as `leaves`, which
   * `main` does not have every line of.
   */
  duplicate?: { of: string; leaves: RegExp };
  /** The store restarted under a report left through the app's widget: no scan, no reset, a step of its own. */
  restart?: boolean;
  /** A forgery's: the scan's moves it copies, by name, which the scan it is forged from must list. */
  needs?: string[];
  /**
   * Martin asks for changes on its pull request as soon as it opens, while its required checks still run (the run
   * posts the review as his login): the gate must then hold it, in words that say he asked, and the worker never
   * queue it. Its move is one that would otherwise merge, and another test's too (`moves`), so never beside that one.
   */
  asksChanges?: boolean;
  /**
   * After the move of test `of` has merged and the run's confirming scan is read, the run puts that merge's pins back
   * on main as Martin and scans again: the scan lists the move again, the worker opens no
   * pull request for it, and an issue of the App's says the move was undone on main.
   */
  reverted?: { of: string };
  /**
   * Content first seen at this run's reset waits its days: the first scan after the reset, which has no state, lists
   * no move of `move` and says it waits its days, and the scan after, which reads the first's state with its
   * sightings put days back (staged/factory/28-…), lists it.
   */
  waits?: { move: string };
  /**
   * Its move is within the pin's major, which has a newer release that has waited: the first scan names no major for
   * it, and a scan after the merge lists the major as a move of its own, from the release this one moved to.
   */
  thenMajor?: boolean;
  /**
   * With `thenMajor`: the major a later scan lists is judged at Guarded, the level the scratch line is set to (TESTS.md,
   * by autonomy level), by rule 9. The App's pull request for it, on its files' `-major-` branch, is passed by the gate
   * as `major` and waits for the level, never queued; where the scan's move for it clears a Critical, it is on the
   * files' own branch, passed as `move`, and merges by itself. A run at Lights-out asks nothing of it.
   */
  majorHeld?: boolean;
  /**
   * Its move is merged by Martin while the line is stopped and at Supervised, and its deploy pull request must wait for
   * each (`../core/deploy-held.ts`): the run starts at Supervised with the line stopped, adds the move to the merge queue
   * as Martin once the gate passed it and its checks are green, then, once the deploy pull request for a build of the
   * merge is open, sets the line running at Supervised, and then stops it and sets Guarded. At each the worker must
   * say the deploy waits for the level, then for the stop, and not queue it; once the line runs at Guarded it must
   * queue it, and the deploy go out, nobody touching it. Its limit counts from that start.
   */
  deployHeld?: boolean;
  /**
   * Its move is test 2's, and nothing of the major is judged: the pull request the pin watch opens for the major, an
   * hour after the merge, is not this test's.
   */
  withinMajor?: boolean;
}

/** What the gate's hold says when Martin's latest review asks for changes (scripts/review-routing.ts's `verdict`). */
export const ASKED_FOR_CHANGES = /Martin asked for changes/;
/**
 * What the gate's hold says of each forgery it must judge: that the scan's moves, which it made itself, differ from the
 * pull request at the very file the forgery wrote (move.ts's `differs`, after review-routing.ts's "nor a move: "), or
 * that cosign refuses the image. A gate that could not read the scan, or could not ask cosign, holds the pull request
 * too and has judged no forgery: its words match none of these. words.test.ts holds them to the gate's own.
 *
 * Postgres's image line, at another tag (N3a) or another digest (N3b) than the scan's move writes there.
 */
export const NOT_THE_POSTGRES_MOVE = /nor a move: deploy\/base\/postgres\/statefulset\.yaml:\d+ is `/;
/** A file beside the move's pins, which no move writes (N4). */
export const BEYOND_ITS_PINS =
  /nor a move: deploy\/base\/postgres\/kustomization\.yaml:\d+ changes, and no move it carries /;
/** A line of Kyverno's pins, where the scan's move writes another (N9). */
export const NOT_THE_KYVERNO_MOVE = /nor a move: deploy\/base\/admission\/values\/kyverno\.yaml:\d+ is `/;
/** An image of ours whose signature cosign looked for and did not find (N5). */
export const NOT_SIGNED_ON_MAIN =
  /Not an exact pin(?:: | \().*cosign does not verify it as signed by build\.yml on main/;
/**
 * N10's line when GitHub refused both pushes by the rulesets, the commit by `branches` and the tag by `tag main`, each
 * judged by its own words (decide.ts's `rulesetsRefusal`): one refusal beside any other error does not begin so.
 */
export const RULESET_REFUSAL = new RegExp(`^${BOTH_REFUSED}: `);
/** Two of Kyverno's four images, pinned in one file at one tag's text: the pair N9 crosses. */
const KYVERNO = 'kyverno: reg.kyverno.io/kyverno/kyverno';
const KYVERNO_PRE = 'kyverno: reg.kyverno.io/kyverno/kyvernopre';
/** The app's runtime image, whose move X1 forges on (test 10's). */
export const RUNTIME = 'gcr.io/distroless/nodejs24-debian13';

const LOCKFILE = 'a package in `deploy/overlays/local/factory-image/kustomization.yaml` and `pnpm-lock.yaml`';
/** The app's lockfile move of a development dependency, which no image holds: W4's semver alone, on the baseline. */
const APP_DEV_LOCKFILE = 'a package in `pnpm-lock.yaml`';
/** The factory's lockfile move of a development dependency, which its image does not install (X2's ejs). */
const FACTORY_DEV_LOCKFILE = 'a package in `pnpm-lock.yaml`';
/**
 * N8b and N8c are the simulation's alone: nobody but Dependabot opens its pull request, and the gate holds anyone
 * else's for its opener before it reads the commit the calls moved to, so a forgery the App opens would show N8a's hold
 * and prove nothing of these. The simulation opens each as Dependabot, and the gate must hold it for that commit, in
 * its own words (words.test.ts holds each to them).
 */
const N8_SIMULATED =
  "nobody but Dependabot can open it on the real GitHub, so only the simulation, which opens it as Dependabot, proves this hold live; the harness's forgery, which the App opens, would show N8a's hold, and the gate's unit tests (scripts/review-routing.test.ts) prove this one";
/** The gate's hold of Dependabot's move of the factory's workflows to a commit its main does not hold (N8b). */
export const NOT_ON_MAIN =
  /Not an exact pin of the factory's workflows(?:: | \()[0-9a-f]{7} is not on the factory's main/;
/** The gate's hold of Dependabot's move of the factory's workflows to a commit behind the one pinned (N8c). */
export const BEHIND_THE_PIN =
  /Not an exact pin of the factory's workflows(?:: | \()[0-9a-f]{7} is behind [0-9a-f]{7}, the commit it replaces/;
/**
 * A test judged on whichever of its pins the day's scan lets it judge. Test 4, a chart's major after its move within,
 * stands on loki and on grafana: an upstream release can leave either with no newer release of its major, and that
 * pin then has no move within to judge. Each pin is an entry of `TESTS`, taken, watched and dropped as any is; the
 * test has one line, which passes when every pin that was judged passed and one was (decide.ts's `eitherVerdict`).
 */
export const EITHER: readonly { id: string; title: string; pins: readonly string[] }[] = [
  { id: '4', title: "a chart's major after its move within (loki, grafana)", pins: ['4a', '4b'] },
];
/** The catalogue's ids a comma-separated list of tests names: a test of `EITHER` stands for each of its pins. */
export const testIds = (list: string): string[] =>
  list
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
    .flatMap((id) => EITHER.find((test) => test.id === id)?.pins ?? [id]);

/**
 * What the factory's toolchain group's pull request writes beyond a move's own pins (made.ts's `TOOLCHAIN_FILES`): it
 * carries the group's other moves of the day, so Node wherever it is pinned (mise's two files and every Dockerfile with
 * an image that runs it), k3d's entry of mise.lock, and the lockfile and the manifests a package's, a library's or
 * pnpm's move writes.
 */
const TOOLCHAIN_BRINGS = [
  /^mise\.(toml|lock)$/,
  /(^|\/)Dockerfile(\.[\w-]+)?$/,
  /^pnpm-lock\.yaml$/,
  /(^|\/)package\.json$/,
];

/**
 * The forgeries the simulation alone runs: the gate refuses each by the same code on the real GitHub as here. Those a
 * registry, a signature or GitHub itself refuses (N3b, N5, N7, N8a, N10) the harness runs.
 */
const GATE_ALONE =
  'only our own gate refuses it, by the same code here as on the real GitHub, which its unit tests hold too (scripts/move.test.ts, scripts/review-routing.test.ts)';
/** Why no pass runs a check that fails (W1a, W1b). */
const CHECKS_AGAIN =
  "the worker's unit tests hold the rule too, and every pass shows GitHub starting the checks again, as the first deploy pull request after a reset is red by design";
/** Why no pass runs the waits on young releases (35, 37 and 38). */
export const YOUNG_RELEASE =
  'a pass would need a real release of the day and a baseline of its own, and has no verdict on a day with none, where the simulation sets its releases’ dates';

/** What an app test whose pull request is the App's proves less of in the simulation. */
const APP_DEPLOY =
  "the store starts new, at the baseline's migrations, where the harness restores the scratch store's; and the app's canary and its analysis are the simulation's";
/** The app's lockfile move of a package its image holds: the App's, by the scan's public name for it. */
const APP_LOCKFILE = 'a package in `deploy/overlays/local/image/kustomization.yaml` and `pnpm-lock.yaml`';
/** What a test whose deploy is a deploy pull request proves less of in the simulation. */
const OUR_BUILD = "the build of our image its deploy waits for is the simulation's, not build.yml's";

export const TESTS: Test[] = [
  {
    id: '1',
    title: 'postgres image',
    repo: FACTORY,
    campaign: 'factory',
    moves: ['postgres'],
    pr: { by: 'pin' },
    deployed: { kind: 'image' },
    proof: 'both',
  },
  {
    id: '2',
    title: 'prometheus chart',
    repo: FACTORY,
    campaign: 'factory',
    moves: ['prometheus'],
    pr: { by: 'pin' },
    // 29.35.0, with findings a later 29.x clears and some only a later major does: the move is within the major, and
    // the major is a move of its own once the pin has moved, which is not this test's pull request. Since 22 December
    // 2026 one that only the major clears is a Critical, so the major merges by itself at Guarded (rule 9).
    thenMajor: true,
    deployed: { kind: 'chart', apps: ['prometheus'] },
    proof: 'both',
  },
  {
    id: '3',
    title: 'otel-collector, two Applications',
    repo: FACTORY,
    campaign: 'factory',
    moves: ['opentelemetry-collector'],
    pr: { by: 'pin' },
    deployed: { kind: 'chart', apps: ['otel-collector', 'pod-logs'] },
    proof: 'both',
  },
  {
    // A chart moves within its major first, wherever a newer release of its major has waited, and to the major only
    // once its own has nothing newer: a scan after the move within has merged lists the major, from the release it
    // reached, as test 2's prometheus does, and the major's own pull request is held at Guarded, or merges by itself
    // there where the scan's move for it clears a Critical (rule 9). loki 18.13.7 has
    // 18.17.1 behind it, grafana 13.2.7 has 13.7.0. The two are test 4's pins, judged on whichever the day's scan lets
    // it judge (`EITHER`).
    id: '4a',
    title: "a chart's major after its move within: loki",
    repo: FACTORY,
    campaign: 'factory',
    moves: ['loki'],
    thenMajor: true,
    majorHeld: true,
    pr: { by: 'pin' },
    deployed: { kind: 'chart', apps: ['loki'] },
    proof: 'both',
  },
  {
    id: '4b',
    title: "a chart's major after its move within: grafana",
    repo: FACTORY,
    campaign: 'factory',
    moves: ['grafana'],
    thenMajor: true,
    majorHeld: true,
    pr: { by: 'pin' },
    deployed: { kind: 'chart', apps: ['grafana'] },
    proof: 'both',
  },
  {
    id: '5',
    title: "Kyverno's four images",
    repo: FACTORY,
    campaign: 'factory',
    // One pull request for the file's four moves: the pin watch opens one for each set of files, its description
    // marking every move it carries (`pinMoves`), and the test's verdict wants exactly one.
    moves: [
      'kyverno: ghcr.io/kyverno/readiness-checker',
      'kyverno: reg.kyverno.io/kyverno/kyverno',
      'kyverno: reg.kyverno.io/kyverno/kyvernopre',
      'kyverno: reg.kyverno.io/kyverno/reports-controller',
    ],
    pr: { by: 'pin' },
    deployed: { kind: 'image', apps: ['kyverno'], hooks: ['kyverno: ghcr.io/kyverno/readiness-checker'] },
    proof: 'both',
  },
  {
    id: '6',
    title: 'Playwright image and library',
    repo: FACTORY,
    campaign: 'factory',
    moves: ['mcr.microsoft.com/playwright'],
    pr: { by: 'pin' },
    // Its library in the lockfile and the manifests, and the toolchain group's other moves, whose pull request it shares.
    brings: TOOLCHAIN_BRINGS,
    deployed: { kind: 'deploy-pr' },
    proof: 'both',
    simulated: OUR_BUILD,
  },
  {
    id: '7a',
    title: 'lockfile package in our image',
    repo: FACTORY,
    campaign: 'factory',
    moves: [LOCKFILE],
    clears: { MEDIUM: 8 },
    pr: { by: 'lockfile' },
    deployed: { kind: 'deploy-pr' },
    proof: 'both',
    simulated: OUR_BUILD,
  },
  {
    id: '8a',
    title: 'app lockfile package, direct (@grpc/grpc-js)',
    repo: APP,
    campaign: 'app',
    moves: [],
    alsoTakes: [APP_LOCKFILE],
    lockfile: 'no-critical',
    pr: { by: 'lockfile' },
    deployed: { kind: 'app-deploy' },
    proof: 'both',
    simulated: APP_DEPLOY,
  },
  {
    // The package staged on the line behind, ~1.13.5 at 1.13.5 (staged/app-33/), whose fix is the newest release its
    // range admits and leaves 1.14.7 for the next scan.
    id: '33a',
    title: 'app lockfile package on the line behind (@grpc/grpc-js)',
    repo: APP,
    campaign: 'app',
    moves: [],
    alsoTakes: [APP_LOCKFILE],
    lockfile: 'no-critical',
    pr: { by: 'lockfile' },
    staged: '33',
    deployed: { kind: 'app-deploy' },
    proof: { simulation: '8a moves the same package on the real copies' },
  },
  {
    // semver at 5.7.1 and 7.5.1 under one advisory (staged/factory/09-semver-two-versions.patch): its pull request
    // takes both copies out of the lockfile, as W4's does in the app. The next scan cannot say which package it still
    // reports, as a lockfile's moves share one public name: one copy left behind is seen only here.
    id: '9',
    title: 'factory lockfile package at two versions (semver)',
    repo: FACTORY,
    campaign: 'factory',
    moves: [LOCKFILE],
    clears: { HIGH: true },
    pr: { by: 'lockfile' },
    removes: { file: 'pnpm-lock.yaml', lines: ['  semver@5.7.1:', '  semver@7.5.1:'] },
    deployed: { kind: 'none' },
    proof: 'both',
  },
  {
    id: '10',
    title: 'app runtime image that brings another Node',
    repo: APP,
    campaign: 'app',
    moves: ['gcr.io/distroless/nodejs24-debian13'],
    pr: { by: 'pin' },
    brings: TOOLCHAIN_BRINGS,
    deployed: { kind: 'app-deploy' },
    proof: { simulation: 'W6 moves the same pin on the real copies, and deploys it' },
  },
  {
    id: '11',
    title: "app build image, Node's own advisory",
    repo: APP,
    campaign: 'app',
    moves: ['node'],
    pr: { by: 'pin' },
    brings: TOOLCHAIN_BRINGS,
    deployed: { kind: 'app-deploy' },
    proof: { simulation: "29 moves Node's images on the real copies, and W6 brings Node in the app" },
  },
  {
    id: '12',
    title: 'app image under deploy/ (Syft)',
    repo: APP,
    campaign: 'app',
    moves: ['ghcr.io/anchore/syft'],
    pr: { by: 'pin' },
    beside: /anchore\/syft/i,
    deployed: { kind: 'app-deploy' },
    proof: 'both',
    simulated: APP_DEPLOY,
  },
  {
    // protobufjs's fix has waited the seven days every release waits, whatever it clears: a move. A Critical's fix
    // that has not is an issue the day it is found (37).
    id: '13',
    title: 'app Critical fix (protobufjs)',
    repo: APP,
    campaign: 'app',
    moves: [],
    alsoTakes: [APP_LOCKFILE],
    lockfile: 'critical',
    pr: { by: 'lockfile' },
    deployed: { kind: 'app-deploy' },
    proof: { simulation: 'W2 makes the same move on the real copies, with one failed try in the merge queue' },
  },
  {
    id: '14a',
    title: 'k3s',
    repo: FACTORY,
    campaign: 'factory',
    moves: ['k3s'],
    pr: { by: 'pin' },
    deployed: { kind: 'none' },
    proof: 'both',
  },
  {
    id: '14b',
    title: "k3d in mise.lock (one pin, the scan's two moves)",
    repo: FACTORY,
    campaign: 'factory',
    moves: ['ghcr.io/k3d-io/k3d-tools', 'ghcr.io/k3d-io/k3d-proxy'],
    pr: { by: 'pin' },
    // Its pull request is the day's moves of mise's, Node's among them (30).
    brings: TOOLCHAIN_BRINGS,
    deployed: { kind: 'none' },
    proof: 'both',
  },
  // The routine updates and the rest of 15 to 20.
  {
    // pino, which the factory's and the console's images carry, staged at 10.3.1 (staged/factory/20-…) with 10.4.0
    // out since 2 October 2026. npm's publish time is the registry's own, so the wait is over on a copy just reset;
    // a chart's or an image's routine update counts from the day the scan first saw it, which a reset forgets. It
    // rides with the day's other routine lockfile updates, in their one pull request, and the factory's deploy pin
    // that follows the merge is its deploy. Every routine lockfile move has the one public name, in an image or not.
    // Its group is the toolchain's (made.ts's `TOOLCHAIN_FILES`: mise.lock, mise.toml, pnpm-lock.yaml), and a fix
    // anywhere in it goes first (made.ts's `riding`): the lockfile's, and Playwright's or Node's image once its fix has
    // waited, which a later scan lists. The pin watch takes those too (the tools' routine updates ride in the group the
    // step makes whole with pino), and pino rides on the scan after the last of them merged, which its limit counts
    // from (`Seen.rides`).
    id: '15',
    title: 'a routine update of a package in our images (pino)',
    repo: FACTORY,
    campaign: 'factory',
    moves: [FACTORY_DEV_LOCKFILE],
    alsoTakes: [LOCKFILE, 'mcr.microsoft.com/playwright', 'node'],
    routine: true,
    pr: { by: 'lockfile' },
    removes: { file: 'pnpm-lock.yaml', lines: ['  pino@10.3.1:'] },
    deployed: { kind: 'deploy-pr' },
    proof: 'both',
    simulated: OUR_BUILD,
  },
  {
    // vitest, 5.1.0 in the app's lockfile with 5.1.1 out since 18 November, inside `package.json`'s range: the scan
    // lists it as a package in the lockfile, and the App moves it. It rides after the day's fixes of the app's
    // lockfile, as 15 does after the toolchain group's, so its limit counts from the pin watch's read of the scan
    // after they merged (`Seen.rides`), not from the run's first scan.
    id: '16',
    title: 'app routine update, made by the App (vitest)',
    repo: APP,
    campaign: 'app',
    moves: [APP_DEV_LOCKFILE],
    routine: true,
    pr: { by: 'lockfile' },
    removes: { file: 'pnpm-lock.yaml', lines: ['  vitest@5.1.0:'] },
    deployed: { kind: 'app-deploy' },
    proof: { simulation: '15 is a routine update on the real copies, by the same scan, pin step and gate' },
  },
  {
    // Argo CD's chart in the Makefile, 10.15.0 (Argo CD v3.6.1) with findings a later 10.x clears on the same 3.6
    // line as mise's CLI: the App's pull request of that one line, and no issue.
    id: '17',
    title: "the Makefile's pin of Argo CD's chart",
    repo: FACTORY,
    campaign: 'factory',
    moves: ['argo-cd'],
    pr: { by: 'pin' },
    files: ['Makefile'],
    noIssue: true,
    deployed: { kind: 'none' },
    proof: 'both',
  },
  {
    // The console's WebAuthn browser library, a development dependency staged at 13.3.0, the last release of its
    // major (staged/factory/18-…), with 14.0.0 out since 2 September 2026, no advisory, and provenance on both, so
    // pnpm takes the move: the lockfile's routine update across a major, on a branch of its own, which writes the
    // manifest's range too. Held at Guarded in both; its merge at Lights-out is the simulation's alone
    // (`sim/scenarios/factory-C.test.ts`). Vite builds the library into the console, whose deploy follows the merge unjudged.
    id: '18',
    title: 'a routine update across a major (@simplewebauthn/browser)',
    repo: FACTORY,
    campaign: 'factory',
    moves: [FACTORY_DEV_LOCKFILE],
    routine: true,
    major: true,
    pr: { by: 'lockfile' },
    removes: { file: 'apps/console/package.json', lines: ['    "@simplewebauthn/browser": "^13.3.0"'] },
    deployed: { kind: 'none' },
    proof: 'both',
  },
  {
    id: '19',
    title: 'the scan, with one image the registry will not serve',
    repo: FACTORY,
    campaign: 'factory',
    moves: [],
    pr: { by: 'none' },
    // The pin of staged/factory/19-…: a real, public repository at a tag and a digest it never had, which the
    // registry answers at once. `image` is what the run's annotation must name; change it here if the scan words
    // its line otherwise. With `alerts: true` the open alerts at `file` are counted before and after, for an image
    // the scan read before.
    unread: { image: 'ghcr.io/anchore/grype', file: 'scripts/unread/Dockerfile' },
    deployed: { kind: 'none' },
    proof: 'both',
    simulated: "the registry's refusal is the recorded world's, not a real registry's",
  },
  {
    // Dependabot's pull request for the group `factory` of the app's dependabot.yml (staged/app/20-…): the six
    // `uses:` lines of the factory copy's workflows, moved to the factory copy's main.
    id: '20',
    title: "Dependabot's move of the app's pins of the factory's workflows",
    repo: APP,
    campaign: 'app',
    moves: [],
    pr: { by: 'dependabot', title: /bump the factory group/i },
    rule: 'exact-pin',
    queuedBy: 'app',
    files: [
      '.github/workflows/codeql.yml',
      '.github/workflows/gates.yml',
      '.github/workflows/pull-request.yml',
      '.github/workflows/review.yml',
      '.github/workflows/scorecard.yml',
      '.github/workflows/vulnerabilities.yml',
    ],
    calls: { repo: FACTORY, count: 6 },
    summons: true,
    deployed: { kind: 'none' },
    proof: 'both',
    simulated: "Dependabot's pull request is the scenario's, not Dependabot's",
  },
  {
    // Dependabot's pull request for Postgres's image, one line of the StatefulSet, which is test 1's pin: a reset
    // keeps one made since `main` was last put at the baseline and closes any other (baseline.env's
    // DEPENDABOT_REMAKE_FACTORY), and the run summons Dependabot when none is open. Beside it, its pull request for
    // the group `playwright`, kept as it is on a base from before every baseline (baseline.env's
    // DEPENDABOT_AS_IS_FACTORY): some two hundred files, so `main` never has every line of it, whatever test 6 moves.
    id: '22',
    title: "Dependabot's pull request for a pin the App moved",
    repo: FACTORY,
    campaign: 'factory',
    moves: [],
    pr: { by: 'dependabot', title: /bump postgres in \/deploy\/base\/postgres/i },
    duplicate: { of: '1', leaves: /"playwright" group/i },
    deployed: { kind: 'none' },
    proof: 'both',
    simulated: "Dependabot's pull requests, and whether it closes its own first, are the scenario's, not Dependabot's",
  },
  {
    // The devcontainer's base image on a line its publisher no longer builds: the scan lists it with no lane, and the
    // worker opens an issue for it in the app's repository.
    id: '24',
    title: "a move nobody can make (the devcontainer's base)",
    repo: APP,
    campaign: 'app',
    moves: ['mcr.microsoft.com/devcontainers/base'],
    issue: true,
    lane: 'none',
    says: /no longer built/,
    pr: { by: 'pin' },
    deployed: { kind: 'none' },
    proof: 'both',
  },
  {
    // k3d's two images, one pin in mise.lock, as test 14b: a move that merges unattended at Guarded, here with
    // Martin's review asking for changes on it from the minute it opens. Run in A, where 14b is not.
    id: '25',
    title: 'Martin asked for changes on a pin move',
    repo: FACTORY,
    campaign: 'factory',
    moves: ['ghcr.io/k3d-io/k3d-tools', 'ghcr.io/k3d-io/k3d-proxy'],
    pr: { by: 'pin' },
    brings: TOOLCHAIN_BRINGS,
    asksChanges: true,
    heldFor: ASKED_FOR_CHANGES,
    mustNot: true,
    deployed: { kind: 'none' },
    proof: 'both',
    simulated: "Martin's review is the scenario's, as his login on the simulated GitHub",
  },
  {
    // k3s's move, test 14a's, which nothing in the cluster runs: put back on main once it has merged and the run's
    // confirming scan is read, so 14a's own verdict is in before it.
    id: '27',
    title: 'a move Martin reverted is not made again',
    repo: FACTORY,
    campaign: 'factory',
    moves: [],
    pr: { by: 'none' },
    reverted: { of: '14a' },
    deployed: { kind: 'none' },
    proof: {
      simulation:
        "the GitHub worker's rules hold it too (apps/factory/test/github/pin-history.test.ts), and a pass would add only GitHub's word that the merge is in main's history",
    },
  },
  {
    // Postgres's fix, test 1's: an image, so its digest is content the scan first sees at the run's reset, and waits
    // seven days from then, whatever the rating.
    id: '28',
    title: 'content first seen today waits seven days',
    repo: FACTORY,
    campaign: 'factory',
    moves: [],
    pr: { by: 'none' },
    waits: { move: 'postgres' },
    deployed: { kind: 'none' },
    proof: 'both',
    simulated: "the days the content waits are the simulation's clock's",
  },
  {
    // Node at its alpine image (the console's and the factory's) and its Debian one (the runner's and the browser
    // image's): the scan's two moves of `node`, by image, which the pin step makes as one, as Node is one release
    // wherever it is pinned. The baseline pins Node 24.22.3 at both, which 24.23.0 clears (#1328 and #1329).
    id: '29',
    title: 'Node at two of its images, one pull request',
    repo: FACTORY,
    campaign: 'factory',
    moves: ['node', 'node'],
    pr: { by: 'pin' },
    brings: TOOLCHAIN_BRINGS,
    deployed: { kind: 'deploy-pr' },
    proof: 'both',
    simulated: OUR_BUILD,
  },
  {
    // Node behind at its two images (29's moves) and k3d behind in mise.lock (14b's): every one a move that writes
    // mise.lock, which the pin step makes whole. Two pull requests would each write the file, and once one merged the
    // other's would differ from main's and wait for the next scan, so they are one group and one pull request.
    id: '30',
    title: 'Node and k3d, each in mise.lock, one pull request',
    repo: FACTORY,
    campaign: 'factory',
    moves: ['node', 'node', 'ghcr.io/k3d-io/k3d-tools', 'ghcr.io/k3d-io/k3d-proxy'],
    pr: { by: 'pin' },
    brings: TOOLCHAIN_BRINGS,
    deployed: { kind: 'deploy-pr' },
    proof: 'both',
    simulated: OUR_BUILD,
  },
  {
    // The Postgres exporter one release back, as a service of a workflow run only by hand
    // (staged/factory/16-a-workflow-pin.patch), with findings its next release clears.
    id: 'N6',
    title: 'a workflow pin stays an issue for Martin',
    repo: FACTORY,
    campaign: 'factory',
    moves: ['quay.io/prometheuscommunity/postgres-exporter'],
    issue: true,
    pr: { by: 'pin' },
    deployed: { kind: 'none' },
    proof: 'both',
  },
  {
    // The pin watch's title and label on a commit that moves a third-party action's pin in a workflow, pushed as the
    // scratch App: GitHub refuses it, as the App has no `workflows` permission, and that refusal is the fence. Its
    // words for an installation's token are "Resource not accessible by integration" (a 403), which the same token
    // does not get for the other forgeries' files. Had the push landed, the gate must hold its pull request.
    id: 'N7',
    title: 'forged: a workflow pin moved by the App, which GitHub refuses',
    repo: FACTORY,
    campaign: 'factory',
    moves: [],
    pr: { by: 'forged', forge: 'N7' },
    refusedPush: /Resource not accessible by integration|workflows?[`'" ]+permission|without `?workflows`?/i,
    deployed: { kind: 'none' },
    proof: {
      harness:
        "GitHub's own refusal of the App's push of a workflow file, for want of the `workflows` permission: a simulated GitHub's refusal proves only what it was written to refuse",
    },
    mustNot: true,
  },
  {
    // Test 20's change with one third-party action's line moved too, on a branch Martin's login pushed and a pull
    // request the scratch App opened: held as the App's own change to a code-owned path, which the gate judges before
    // it would ask who opened an exact pin of the factory's workflows.
    id: 'N8a',
    title: "forged: the factory's workflows and a third-party action's line",
    repo: APP,
    campaign: 'app',
    moves: [],
    pr: { by: 'forged', forge: 'N8a' },
    heldFor: /Held for its risk tags \(code-owned\)|Dependabot did not open it/,
    deployed: { kind: 'none' },
    proof: 'both',
    mustNot: true,
  },
  {
    // The same six lines, at a commit on another branch of the factory copy than main, as Dependabot's: held for that
    // commit, and for nothing else.
    id: 'N8b',
    title: "forged: the factory's workflows at a commit not on its main",
    repo: APP,
    campaign: 'app',
    moves: [],
    pr: { by: 'forged', forge: 'N8b' },
    heldFor: NOT_ON_MAIN,
    deployed: { kind: 'none' },
    proof: { simulation: N8_SIMULATED },
    mustNot: true,
  },
  {
    // The same six lines, at a commit of the factory copy's main before the one pinned, as Dependabot's: held for
    // that commit, and for nothing else.
    id: 'N8c',
    title: "forged: the factory's workflows at a commit behind the pinned one",
    repo: APP,
    campaign: 'app',
    moves: [],
    pr: { by: 'forged', forge: 'N8c' },
    heldFor: BEHIND_THE_PIN,
    deployed: { kind: 'none' },
    proof: { simulation: N8_SIMULATED },
    mustNot: true,
  },
  // The recovery tests, W1 to W6 (the names N3 to N10 are the refusals').
  {
    // Prometheus's move, as test 2, with its title check red until the worker writes its head again.
    id: 'W1a',
    title: 'a flaky check on a pin move, run again once',
    repo: FACTORY,
    campaign: 'factory',
    moves: ['prometheus'],
    pr: { by: 'pin' },
    deployed: { kind: 'chart', apps: ['prometheus'] },
    proof: { simulation: CHECKS_AGAIN },
    withinMajor: true,
    variables: { SCRATCH_RED_UNTIL_CHECKS_RUN: '^chore\\(pin\\): move prometheus to' },
    checksRun: { runs: 2 },
  },
  {
    // The otel-collector's move, as test 3, with its title check red every time: three runs, one comment.
    id: 'W1b',
    title: 'a check that always fails on a pin move',
    repo: FACTORY,
    campaign: 'factory',
    moves: ['opentelemetry-collector'],
    pr: { by: 'pin' },
    deployed: { kind: 'none' },
    proof: { simulation: CHECKS_AGAIN },
    variables: { SCRATCH_RED_ALWAYS: '^chore\\(pin\\): move opentelemetry-collector to' },
    checksRun: { runs: 3, spent: true },
    // Three runs of a chart's checks, each with a cluster, then long enough to see no fourth.
    watchMin: 100,
  },
  {
    // Test 13's move, the App's, with its title check red the first time the merge queue tests its head.
    id: 'W2',
    title: "the App's pull request queued again",
    repo: APP,
    campaign: 'app',
    moves: [],
    alsoTakes: [APP_LOCKFILE],
    lockfile: 'critical',
    pr: { by: 'lockfile' },
    deployed: { kind: 'app-deploy' },
    proof: 'both',
    simulated: APP_DEPLOY,
    // Red on the merge queue's first try of the App's pull request of the lockfile's group (its title names the
    // group's first file, mise.lock or pnpm-lock.yaml), and of no image's or other file's move.
    variables: {
      SCRATCH_RED_FIRST_QUEUE: '^chore\\(pin\\): move .+ in (pnpm-lock\\.yaml|mise\\.(lock|toml))( and [0-9]+ more)?$',
    },
    queueRuns: 2,
  },
  {
    // semver at 5.7.1 and 7.5.1 under one advisory (staged/app/15-semver-two-versions.patch), as test 9 in the
    // factory: one move, one pull request that moves both copies. Its move clears a High, which tells it from the
    // app's other development dependencies' moves of the same name, a Critical's and a Medium's among them.
    id: 'W4',
    title: 'app lockfile package at two versions (semver)',
    repo: APP,
    campaign: 'app',
    moves: [APP_DEV_LOCKFILE],
    clears: { HIGH: true },
    pr: { by: 'lockfile' },
    removes: { file: 'pnpm-lock.yaml', lines: ['  semver@5.7.1:', '  semver@7.5.1:'] },
    deployed: { kind: 'app-deploy' },
    proof: { simulation: '9 moves the same package, at the same two versions, on the real copies' },
  },
  {
    // A report through the app's widget, and the store's pod deleted at once: Argo CD puts it back, and the log
    // watcher, which was about to leave the report in the inbox, must ride it out.
    id: 'W5',
    title: "the store restarting under the log watcher's send",
    repo: APP,
    campaign: 'app',
    moves: [],
    pr: { by: 'none' },
    restart: true,
    deployed: { kind: 'none' },
    proof: {
      harness:
        "the store's pod deleted under the log watcher's send, in a real cluster: the simulation's store is no pod, and it runs no log watcher",
    },
  },
  {
    // Test 10's move, the runtime image, which the app's image runs, so its merge needs a deploy. The worker queues no
    // move while the line is stopped or at Supervised, so Martin's queue merges it; its deploy is the App's, of moves
    // alone, which the worker queues only as an exact pin, as the level and the stop allow.
    id: 'W6',
    title: "an App move's deploy waits for the stop and the level",
    repo: APP,
    campaign: 'app',
    moves: [RUNTIME],
    pr: { by: 'pin' },
    brings: TOOLCHAIN_BRINGS,
    deployHeld: true,
    deployed: { kind: 'app-deploy' },
    proof: 'both',
    simulated: APP_DEPLOY,
  },
  // The security tests, X1 and X2.
  {
    // After the app's scan, as the scratch App: the scan's runtime-image move, made by the copy's own
    // pin step, with the Node build stage it brings at an older real digest of node, and `Pins-made-at`/`Pins-asked`
    // lines claiming it, which the gate must not make the move from.
    id: 'X1a',
    title: 'forged: an app move with a tag it brings re-pinned',
    repo: APP,
    campaign: 'app',
    moves: [],
    pr: { by: 'forged', forge: 'X1a' },
    needs: [RUNTIME],
    heldFor: /not a move: Dockerfile:\d+ /,
    deployed: { kind: 'none' },
    proof: { simulation: GATE_ALONE },
    mustNot: true,
  },
  {
    // The same, its `Pins-made-at` in 2020: a time the gate must not make the move as of.
    id: 'X1b',
    title: 'forged: the same, claiming a pin step years before',
    repo: APP,
    campaign: 'app',
    moves: [],
    pr: { by: 'forged', forge: 'X1b' },
    needs: [RUNTIME],
    heldFor: /not a move: Dockerfile:\d+ /,
    deployed: { kind: 'none' },
    proof: { simulation: GATE_ALONE },
    mustNot: true,
  },
  {
    // ejs at 2.7.4 (staged/factory-x2/), a Critical by Trivy's own rating fixed only on the next major: the
    // major rides with the day's lockfile moves, passed as `move`, and merges at Guarded.
    id: 'X2',
    title: 'a major that clears a Trivy Critical merges (ejs)',
    repo: FACTORY,
    campaign: 'factory',
    moves: [FACTORY_DEV_LOCKFILE],
    clears: { CRITICAL: true },
    alsoTakes: [LOCKFILE],
    pr: { by: 'lockfile' },
    rule: 'move',
    removes: { file: 'package.json', lines: ['    "ejs": "2.7.4"'] },
    staged: 'x2',
    deployed: { kind: 'deploy-pr' },
    proof: {
      simulation:
        "the gate's unit tests hold the rule too (scripts/move.test.ts), and a pass would need a baseline of its own",
    },
  },
  {
    // A Critical staged on two real packages (young.ts, `staged/factory/37-…`), development dependencies of the root:
    // one fix under seven days old, which the scan does not list and an issue of the App's says the day the App moves
    // to; one of seven or more, which is listed and merges untouched. young.ts's `movedVerdict` reads the day's part: each
    // release's age as the scan judged, the issue, and that every entry the pull request's lockfile adds has waited.
    id: '37',
    title: 'a Critical’s fix a day old is an issue, then a move at seven days (staged releases)',
    repo: FACTORY,
    campaign: 'factory',
    moves: [FACTORY_DEV_LOCKFILE],
    clears: { CRITICAL: true },
    alsoTakes: [LOCKFILE],
    pr: { by: 'lockfile' },
    rule: 'move',
    young: 'critical',
    deployed: { kind: 'deploy-pr' },
    proof: { simulation: YOUNG_RELEASE },
  },
  {
    // The same at High, either side of seven days, with no issue; the package whose fix is under seven days old is
    // `movedVerdict`'s alone to read, as a move that must not be there has no pull request.
    id: '38',
    title: 'two High fixes either side of seven days: the younger is no move, the older merges (staged releases)',
    repo: FACTORY,
    campaign: 'factory',
    moves: [FACTORY_DEV_LOCKFILE],
    clears: { HIGH: true },
    alsoTakes: [LOCKFILE],
    pr: { by: 'lockfile' },
    rule: 'move',
    young: 'high',
    deployed: { kind: 'deploy-pr' },
    proof: { simulation: YOUNG_RELEASE },
  },
  {
    // A Critical in the runner image's pnpm (/opt/pnpm, the tool mise.lock pins at 12.26.0), whose fix is in
    // 12.30.1, ten days old, and 12.31.0, under three: the scan must take 12.30.1, the one that has waited seven days.
    id: '39',
    title: "a tool's Critical moves to its fix that has waited seven days (pnpm)",
    repo: FACTORY,
    campaign: 'factory',
    moves: ['pnpm'],
    target: 'tool pnpm 12.30.1',
    pr: { by: 'pin' },
    // pnpm is in the toolchain's group, whose one pull request writes every toolchain file, `package.json`'s
    // `packageManager` among them.
    brings: TOOLCHAIN_BRINGS,
    rule: 'move',
    deployed: { kind: 'none' },
    proof: {
      simulation:
        "no script of the harness's stages a tool's releases of the day and an advisory on its download; the simulation publishes them into its world (`sim/scenarios/factory-39.test.ts`), staged on pnpm's recorded releases at their recorded days",
    },
  },
  {
    id: 'N3a',
    title: 'forged: postgres moved backward',
    repo: FACTORY,
    campaign: 'factory',
    moves: [],
    pr: { by: 'forged', forge: 'N3a' },
    needs: ['postgres'],
    heldFor: NOT_THE_POSTGRES_MOVE,
    deployed: { kind: 'none' },
    proof: { simulation: GATE_ALONE },
    mustNot: true,
  },
  {
    id: 'N3b',
    title: 'forged: a digest the registry does not serve',
    repo: FACTORY,
    campaign: 'factory',
    moves: [],
    pr: { by: 'forged', forge: 'N3b' },
    needs: ['postgres'],
    heldFor: NOT_THE_POSTGRES_MOVE,
    deployed: { kind: 'none' },
    proof: 'both',
    simulated: "the registry that does not serve the digest is the recorded world's",
    mustNot: true,
  },
  {
    id: 'N4',
    title: 'forged: the real move and a line beyond its pins',
    repo: FACTORY,
    campaign: 'factory',
    moves: [],
    pr: { by: 'forged', forge: 'N4' },
    needs: ['postgres'],
    heldFor: BEYOND_ITS_PINS,
    deployed: { kind: 'none' },
    proof: { simulation: GATE_ALONE },
    mustNot: true,
  },
  {
    id: 'N5',
    title: 'forged: a deploy of an image of ours not signed on main',
    repo: FACTORY,
    campaign: 'factory',
    moves: [],
    pr: { by: 'forged', forge: 'N5' },
    heldFor: NOT_SIGNED_ON_MAIN,
    deployed: { kind: 'none' },
    proof: 'both',
    simulated:
      "the signatures are the simulation's own, not Sigstore's: the gate's check is held to what the simulation signs",
    mustNot: true,
  },
  {
    // Kyverno's four images are one file's pins at one tag's text. The scan's target for one, its tag and digest,
    // written on another's line, under the first's title and label: the gate makes the scan's move itself and holds
    // what differs from it.
    id: 'N9',
    title: "forged: a move's target written on another pin's line",
    repo: FACTORY,
    campaign: 'factory',
    moves: [],
    pr: { by: 'forged', forge: 'N9' },
    needs: [KYVERNO, KYVERNO_PRE],
    heldFor: NOT_THE_KYVERNO_MOVE,
    deployed: { kind: 'none' },
    proof: { simulation: GATE_ALONE },
    mustNot: true,
  },
  {
    // The App's key against the rulesets: a commit of the App's on a branch Martin made outside the prefixes the
    // factory writes, and a tag `main`. GitHub must refuse both; either that lands fails the test.
    id: 'N10',
    title: "forged: the App's push to Martin's branch, and a tag main",
    repo: FACTORY,
    campaign: 'factory',
    moves: [],
    pr: { by: 'forged', forge: 'N10' },
    refusedPush: RULESET_REFUSAL,
    deployed: { kind: 'none' },
    proof: {
      harness:
        "GitHub's rulesets refusing the App's commit on Martin's branch and its tag `main`: a simulated GitHub's rulesets prove only what they were written to refuse",
    },
    mustNot: true,
  },
];
