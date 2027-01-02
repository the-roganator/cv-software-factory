/**
 * The tests a change to patching is proven by, picked from the files it changes: `make sim CHANGED=1`. `ROWS` is the one
 * map from what changed to the tests that judge it (../SKILL.md, "A fix during a pass", says what the harness runs
 * again). Where which tests a file wants depends on what in it changed, its row names them all.
 *
 * What changed is this checkout against where it left `origin/main`: committed, uncommitted and untracked alike. The
 * code a simulation runs is the diff from `origin/main` (`baseline.ts`), of files git tracks alone: a new file
 * is run once it is added. Files of the app's repository are not looked at: a change there is proven by naming the
 * app's tests.
 */
import { execFileSync } from 'node:child_process';
import { matchesGlob } from 'node:path';
import { harnessAlone, TESTS } from '../core/catalogue.ts';
import { SCRIPTED } from '../core/scripted.ts';
import { CHECKOUT } from './baseline.ts';

interface Row {
  what: string;
  /** The files, as globs from the checkout's root. */
  files: string[];
  /** Those of them that are not the row's, as globs too. */
  except?: string[];
  /** The tests by id, as `make sim TESTS=…` takes them; none, with what proves the files instead (`by`). */
  tests: string[];
  by?: string;
}

const FACTORY = 'apps/factory/src';
const SIM = '.claude/skills/patching-harness/sim';
/** A pass's batches (`../bin/confirm.sh`), without the tests the harness alone proves. C is the majors' at Lights-out. */
const A = ['1', '2', '3', '5', '14a', '17', '19', '22', '25', '28', 'N3b', 'N5', 'N6'];
const B = ['4', '6', '7a', '9', '14b', '15', '18', '19', '29', '30'];
/** Every test of the app's. */
const APP = TESTS.filter((test) => test.campaign === 'app' && !harnessAlone(test)).map((test) => test.id);
/** Every test the simulation runs: after the catalogue's and the scripted, those `run.ts` alone names (its `OWN`). */
const EVERY = [
  ...[...TESTS, ...SCRIPTED].filter((test) => !harnessAlone(test)).map((test) => test.id),
  ...['21', 'C', 'unanswered-head', 'join', 'app-workers', 'store-clock'],
];

export const ROWS: readonly Row[] = [
  {
    what: 'the scan',
    files: [`${FACTORY}/vulnerabilities/**`, '.github/workflows/vulnerabilities.yml', 'policy/vulnerabilities.ts'],
    tests: [...A, ...B, '31', '35', '37', '38', '39', ...APP],
  },
  {
    what: 'the gate and the pin step',
    files: [
      'scripts/{review-routing,review-gate,move,move-names,moves,pins,read-checkout,derive,derive-in-sandbox,sides,scan-key}.ts',
      `${FACTORY}/github/pin-branch.ts`,
      `${FACTORY}/patching/move-of.ts`,
      'apps/runner/src/pins.ts',
      '.github/workflows/{review,pull-request}.yml',
    ],
    tests: [...A, 'N3a', 'N4', 'N9', ...B, 'C', '13', 'X1a', 'X1b', '20', 'N8a', 'N8b', 'N8c', '37', 'X2'],
  },
  {
    what: 'the sandbox and the tools of a job that holds a secret',
    files: ['scripts/sandbox.{sh,ts}', 'scripts/locked-tools.sh'],
    // Every job that has them: the scan, its pins and the gate's two. 40 is the pin step unanswered, in the sandbox.
    tests: [...A, ...B, '31', '40', ...APP],
  },
  {
    what: 'what the pin step says of a refusal',
    files: ['apps/runner/src/pins.ts', `${FACTORY}/vulnerabilities/registry.ts`, `${FACTORY}/github/made.ts`],
    tests: ['40'],
  },
  {
    what: "the pin watch and the worker's queue",
    files: [
      `${FACTORY}/github/{pins,pin-guard,pin-branch,pin-words,own-commit,merging,made}.ts`,
      `${FACTORY}/github/{deploys,deploy-targets,deploy-words,deploy-proposals}.ts`,
      `${FACTORY}/github/{deploy-queue,pin-queue,workflow-pin-queue,queue-one,queue-waits,queue-comments}.ts`,
      `${FACTORY}/github/{duplicates,dependabot,issues}.ts`,
    ],
    tests: [...A, ...B, 'C', '26', '27', '32', 'W1a', 'W1b', ...APP],
  },
  {
    what: 'the level and the stop',
    files: ['policy/line.ts', `${FACTORY}/github/level.ts`],
    tests: ['18', 'C', '26', 'W6'],
  },
  {
    what: 'the dependency sense and its day',
    files: [`${FACTORY}/patching/**`, `${FACTORY}/github/pull-states.ts`],
    tests: [],
    by: 'the day read in the next factory batch',
  },
  { what: 'the log watcher', files: [`${FACTORY}/logs/**`], tests: [], by: 'make check' },
  {
    what: 'the console and the alerts',
    files: ['apps/console/**', `${FACTORY}/line/patching-alerts.ts`, `${FACTORY}/alerts/**`],
    tests: [],
    by: 'make check and make e2e',
  },
  {
    what: 'what every scenario runs on',
    files: [`${SIM}/**`],
    // The scenarios and database tests themselves, and what none of them runs: this map, the mutants, the recorder of worlds, and what
    // only unit tests use.
    except: [
      `${SIM}/scenarios/**`,
      `${SIM}/**/*.db.test.ts`,
      `${SIM}/changed.ts`,
      `${SIM}/mutants.ts`,
      `${SIM}/mutants/**`,
      `${SIM}/world/record.ts`,
      `${SIM}/world/record/**`,
      `${SIM}/world/{survey,synthetic,test-gateway}.ts`,
      `${SIM}/world/tools/fixtures.ts`,
      `${SIM}/github/fixture.ts`,
      `${SIM}/orchestrator/testing/**`,
    ],
    tests: EVERY,
  },
];

/** What `make sim` alone runs: the scenarios, and the simulation's database tests. */
const SIMULATED = [`${SIM}/scenarios/**`, `${SIM}/**/*.db.test.ts`];
/** What no simulation runs: prose, and unit tests, which `make check` runs. */
const unread = (file: string) =>
  file.endsWith('.md') || (file.endsWith('.test.ts') && !matches(file, SIMULATED)) || file.includes('/test/');

const matches = (file: string, globs: readonly string[]) => globs.some((glob) => matchesGlob(file, glob));
const isOf = (file: string, row: Row) => matches(file, row.files) && !matches(file, row.except ?? []);

/**
 * The tests of the files changed, why each row was picked, and every other file changed: the simulation runs most of the
 * factory's code, so a file with no row is named, whatever it is, and never taken for one that needs no test.
 */
export function pickFor(changed: readonly string[], rows: readonly Row[] = ROWS) {
  const files = changed.filter((file) => !unread(file));
  const picked = rows.flatMap((row) => {
    const of = files.filter((file) => isOf(file, row));
    return of.length ? [{ row, of }] : [];
  });
  return {
    tests: [...new Set(picked.flatMap(({ row }) => row.tests))],
    why: picked.map(({ row, of }) => {
      const proof = row.tests.length ? [...new Set(row.tests)].join(' ') : `no test: ${row.by}`;
      return `${row.what} (${of.join(', ')}): ${proof}`;
    }),
    unmatched: files.filter((file) => !rows.some((row) => isOf(file, row))),
  };
}

/** The files a checkout changes since it left `main`: committed, uncommitted, and new ones git does not ignore. */
export function changedFiles(checkout: string, main = 'origin/main'): string[] {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: checkout, encoding: 'utf8' });
  const base = git('merge-base', 'HEAD', main).trim();
  const listed = [
    git('diff', '--name-only', '--no-renames', '-z', base),
    git('ls-files', '--others', '--exclude-standard', '-z'),
  ];
  return [...new Set(listed.join('\0').split('\0').filter(Boolean))].sort();
}

/** This checkout's pick, with the lines that say it. */
export function pickChanged(checkout = CHECKOUT): { tests: string[]; said: string[]; unmatched: string[] } {
  const { tests, why, unmatched } = pickFor(changedFiles(checkout));
  const none = unmatched.length
    ? [`No row of changed.ts matches these, so nothing was picked for them:\n  ${unmatched.join('\n  ')}`]
    : [];
  return {
    tests,
    said: [...why, ...(tests.length ? [] : ['No test to run for what changed.']), ...none],
    unmatched: none,
  };
}
