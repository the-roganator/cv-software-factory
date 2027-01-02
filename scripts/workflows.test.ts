import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { syftPin } from '../apps/factory/src/vulnerabilities/graph.ts';
import { inventory } from '../apps/factory/src/vulnerabilities/inventory.ts';
import { waitDays } from '../policy/vulnerabilities.ts';
import { ENVIRONMENTS, KEY_BRANCH, SCAN_STATE_ENVIRONMENT } from './github-settings.ts';

/**
 * Every workflow, as GitHub reads it (spec 6, guardrails 1 and 2): none runs a pull request's code where a secret is,
 * none runs on a machine of its own, and only two hold an App's key, each from an environment only main may use, and
 * each checking out nothing but main's own files. A third holds the key the scan seals its state with (ADR 0026), in
 * the jobs of it no pull request reaches, from an environment only main may use, and gives it to the steps that open and
 * seal the state alone. Where the scan's key or the review App's is, every tool runs in scripts/sandbox.sh's sandbox.
 */
const DIR = '.github/workflows';

/** The GitHub-hosted runners the jobs run on. Anything else, a self-hosted runner above all, is refused. */
const HOSTED = ['ubuntu-24.04', 'ubuntu-24.04-arm'];

/** The workflows that hold a secret, and what starts each: nothing a pull request can start. */
const WITH_A_SECRET: Record<string, string[]> = {
  'drift-check.yml': ['schedule', 'workflow_dispatch'],
  'review.yml': ['workflow_run', 'workflow_call'],
};

/** The scan, whose `scan` job holds the key its state is sealed with: a pull request starts its other jobs alone. */
const SCAN = 'vulnerabilities.yml';
const SCAN_JOB = 'scan';
/** The scan's job that makes the factory's moves no pin's line writes, after the scan, with the same key. */
const PINS_JOB = 'pins';
/** The scan's job that proves it on a pull request, with no key, as the scan runs. */
const PROVE_JOB = 'prove';

/**
 * The files each of those checks out, and copilot-held-runs.yml, whose token may delete runs: the toolchain's pins and
 * its one script.
 */
const CHECKED_OUT: Record<string, string[]> = {
  'drift-check.yml': [
    'mise.toml',
    'mise.lock',
    'apps/factory/src/repositories.ts',
    'policy/branches.ts',
    'policy/repositories.ts',
    'scripts/github-settings.ts',
  ],
  'review.yml': [
    'mise.toml',
    'mise.lock',
    'scripts/review-gate.ts',
    'scripts/review-routing.ts',
    'apps/factory/src/repositories.ts',
    'policy/branches.ts',
    'policy/repositories.ts',
    'policy/review-verdict.ts',
    'policy/reviews.ts',
    'scripts/locked-tools.sh',
    'scripts/sandbox.sh',
    'scripts/sandbox.ts',
  ],
  'copilot-held-runs.yml': ['mise.toml', 'mise.lock', 'scripts/copilot-held-runs.ts'],
};

/** review.yml's job that works out the gate's moves (scripts/moves.ts), with no secret: it reads main whole. */
const MOVE_JOB = 'move';

interface Step {
  id?: string;
  name?: string;
  uses?: string;
  'timeout-minutes'?: number;
  env?: Record<string, unknown>;
  run?: string;
  with?: Record<string, unknown>;
}
interface Job {
  needs?: string | string[];
  outputs?: Record<string, string>;
  'runs-on'?: unknown;
  if?: string;
  permissions?: unknown;
  env?: Record<string, unknown>;
  name?: string;
  uses?: string;
  environment?: string | { name: string };
  secrets?: unknown;
  steps?: Step[];
}
interface Workflow {
  on: string | string[] | Record<string, unknown>;
  permissions?: unknown;
  env?: Record<string, unknown>;
  jobs: Record<string, Job>;
}

const read = (file: string) => parse(readFileSync(`${DIR}/${file}`, 'utf-8')) as Workflow;
const files = readdirSync(DIR).filter((f) => /\.ya?ml$/.test(f));
const workflows = files.map((file) => ({ file, workflow: read(file) }));

/** What starts a workflow, by event name, however `on:` is written. */
const triggers = ({ on }: Workflow) => (typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys(on));

/**
 * The runner labels a job's `runs-on` may name: a label, or an expression that chooses between quoted labels by a
 * matrix's value (`matrix.arch == 'arm64' && 'ubuntu-24.04-arm' || 'ubuntu-24.04'`), every one of which must be
 * hosted. Any other expression could name a runner from an input or a variable, and a list or a group is a self-hosted
 * runner's way: neither names a label here.
 */
function labels(runsOn: unknown): string[] | undefined {
  if (typeof runsOn !== 'string') return undefined;
  const inside = runsOn.match(/^\$\{\{(.*)\}\}$/s)?.[1];
  if (inside === undefined) return [runsOn];
  const choices = inside.replace(/matrix\.\w+\s*==\s*'[^']*'/g, '');
  if (choices.replace(/'[^']*'|&&|\|\||[()\s]/g, '') !== '') return undefined;
  const quoted = [...choices.matchAll(/'([^']*)'/g)].map((m) => m[1] ?? '');
  return quoted.length ? quoted : undefined;
}

/**
 * The secrets a job names in its expressions, the workflow's env included, and whether it hands them on to a workflow
 * it calls. One read other than by name (`secrets['X']`, `toJSON(secrets)`) is `(not by name)`.
 */
function secretsOf(workflow: Workflow, job: Job): { names: string[]; passed: boolean } {
  const text = JSON.stringify([workflow.env ?? {}, { ...job, secrets: undefined }]);
  const expressions = [...text.matchAll(/\$\{\{(.*?)\}\}/gs)].map((m) => m[1] ?? '');
  const names = expressions.flatMap((e) =>
    [...e.matchAll(/\bsecrets\b(\.(\w+))?/g)].map((m) => m[2] ?? '(not by name)'),
  );
  return { names: [...new Set(names)], passed: job.secrets !== undefined };
}

/** An Actions expression, as a workflow writes one. */
const expression = (inside: string) => `\${{ ${inside} }}`;

/** The tools a step installs with scripts/locked-tools.sh, which runs none of them; none for any other step. */
const lockedTools = (step: Step) =>
  /^(?:factory\/)?scripts\/locked-tools\.sh ([a-z ]+)$/.exec((step.run ?? '').trim())?.[1]?.split(' ');

/** The steps of a job that run a package manager, which is how a dependency is installed. */
const installs = (job: Job) =>
  (job.steps ?? [])
    .filter((step) => !lockedTools(step))
    .map((step) => step.run ?? '')
    .filter((run) => /\b(pnpm|npm|npx|yarn|corepack)\b/.test(run));

const environmentOf = (job: Job) => (typeof job.environment === 'string' ? job.environment : job.environment?.name);

describe('codeql.yml', () => {
  const { file, workflow } = workflows.find((w) => w.file === 'codeql.yml') ?? {};
  it("analyses each pull request, not the merge queue's commit, which the queue does not wait for", () => {
    expect(file).toBe('codeql.yml');
    expect(triggers(workflow as Workflow)).toEqual(expect.arrayContaining(['pull_request', 'push', 'workflow_call']));
    expect(triggers(workflow as Workflow)).not.toContain('merge_group');
  });
  it("keeps one category per language, whatever started the run, so each analysis is compared with its language's", () => {
    const steps = (workflow as Workflow).jobs.analyze?.steps ?? [];
    const analyze = steps.find((step) => step.uses?.startsWith('github/codeql-action/analyze@'));
    expect(analyze?.with).toEqual({ category: `/language:${expression('matrix.language')}` });
  });
});

describe("flagd's pin, in check.yml", () => {
  const FLAGD = "Check flagd's FeatureFlag definition is the one its release builds against";
  const DEPLOYMENT = 'deploy/base/flagd/flagd.yaml';
  const DEFINITION = 'deploy/base/flagd/featureflag-definition.yaml';

  it('checks, on every pull request and the queue’s commit but a release’s, that the vendored definition is the API flagd builds against', () => {
    // flagd moves as any pin: this step is what fails a move to a release built against another operator API.
    const workflow = read('check.yml');
    expect(triggers(workflow)).toEqual(expect.arrayContaining(['pull_request', 'merge_group']));
    const [job] = Object.values(workflow.jobs).filter((each) => each.steps?.some((step) => step.name === FLAGD));
    // In the image builds, which skip only a release, as a release changes no pin.
    expect(job?.if).toBe(
      expression("!cancelled() && needs.kind.outputs.kind != 'release' && needs.kind.outputs.tested != 'tested'"),
    );
    const step = job?.steps?.find((each) => each.name === FLAGD);
    expect(step).toMatchObject({ env: { GH_TOKEN: expression('github.token') } });
    expect(step).not.toHaveProperty('if');
    for (const read of [DEPLOYMENT, DEFINITION, 'flagd/go.mod', 'open-feature-operator/api'])
      expect(step?.run).toContain(read);
    // What it reads of each: one pin of flagd's image by its version, and the API version the definition names.
    expect(
      readFileSync(DEPLOYMENT, 'utf8').match(/ghcr\.io\/open-feature\/flagd:v\d+\.\d+\.\d+/g)?.length,
    ).toBeGreaterThan(0);
    expect(readFileSync(DEFINITION, 'utf8')).toMatch(/^#.* at api\/v\d+\.\d+\.\d+/m);
  });
});

describe('every workflow', () => {
  it('is read: each file parses, and has triggers and jobs', () => {
    expect(files.length).toBeGreaterThan(5);
    for (const { file, workflow } of workflows) {
      expect(triggers(workflow).length, file).toBeGreaterThan(0);
      expect(Object.keys(workflow.jobs ?? {}).length, file).toBeGreaterThan(0);
    }
  });

  it('gives every upload, download and code scanning step a limit of its own, short of its job’s', () => {
    // Each is a call to GitHub's own services, which have stopped answering mid-call; without a limit of its own, a
    // step that hangs holds its job to the job's whole limit, two hours in the scan's.
    const outside = /^(actions\/(upload|download)-artifact|github\/codeql-action\/[\w-]+)@/;
    const unlimited: string[] = [];
    for (const { file, workflow } of workflows)
      for (const [id, job] of Object.entries(workflow.jobs))
        for (const step of job.steps ?? [])
          if (outside.test(step.uses ?? '') && !(Number(step['timeout-minutes']) > 0))
            unlimited.push(`${file} ${id}: ${step.name ?? step.uses}`);
    expect(unlimited).toEqual([]);
  });

  it('saves no toolchain cache from a job that holds an environment’s secrets', () => {
    // A cache saved on main is read by every later run. A job given a secret runs tools after its toolchain is
    // installed, so it reads the cache and leaves the saving to caches.yml, whose job runs mise's action alone.
    const saving = workflows.flatMap(({ file, workflow }) =>
      Object.entries(workflow.jobs)
        .filter(([, job]) => job.environment !== undefined)
        .flatMap(([id, job]) =>
          (job.steps ?? [])
            .filter((step) => step.uses?.startsWith('jdx/mise-action@') && step.with?.cache_save !== false)
            .map(() => `${file} ${id}`),
        ),
    );
    expect(saving).toEqual([]);
    const held = workflows.flatMap(({ workflow }) => Object.values(workflow.jobs).filter((job) => job.environment));
    expect(held.length).toBeGreaterThan(3);
  });

  it('runs no tool as the runner’s user where the scan’s key or the review App’s is, nor where the scan is proved', () => {
    // The runner's user has sudo, so a tool run as it can read every secret of the job from its processes' memory.
    const fenced: [string, string, string[]][] = [
      ['review.yml', MOVE_JOB, ['node', 'pnpm', 'mise']],
      ['review.yml', 'review', ['node', 'cosign']],
      [SCAN, SCAN_JOB, ['node', 'kustomize', 'helm', 'yq', 'cosign', 'crane', 'trivy']],
      [SCAN, PINS_JOB, ['node', 'pnpm', 'mise']],
      [SCAN, PROVE_JOB, ['node', 'kustomize', 'helm', 'yq', 'cosign', 'crane', 'trivy']],
    ];
    for (const [file, id, tools] of fenced) {
      const at = `${file} ${id}`;
      const steps = read(file).jobs[id]?.steps ?? [];
      const uses = steps.map((step) => step.uses ?? '');
      expect(uses.join('\n'), at).not.toContain('jdx/mise-action@');
      const installed = steps.flatMap((step) => lockedTools(step) ?? []);
      expect(installed, at).toEqual(tools);
      // Each tool but Node by name, and git and Docker, in no command of a step's own. Node runs this repository's code.
      const named = new RegExp(`(^|[\\s;&|(])(${[...tools.slice(1), 'git', 'docker', 'tar'].join('|')})\\s`, 'm');
      for (const step of steps.filter((each) => !lockedTools(each))) {
        const run = step.run ?? '';
        expect(run, `${at}: ${step.name}`).not.toMatch(named);
        // The two scripts that start tools of their own are in the sandbox whole.
        if (/\bscan\.ts|\bdeadlines\.ts" "\$RUNNER_TEMP/.test(run))
          expect(run, `${at}: ${step.name}`).toMatch(/factory\/scripts\/sandbox\.sh [\s\S]+ -- \\\n\s+node /);
      }
    }
  });

  it('hands mise’s action no token, wherever it installs the toolchain: mise.lock holds every download', () => {
    // The action takes the job's token by default, for GitHub's API. A locked install asks the API nothing, as each
    // tool's entry in mise.lock holds its download and checksum for the runners' platforms, so every use passes none.
    const uses = workflows.flatMap(({ file, workflow }) =>
      Object.entries(workflow.jobs).flatMap(([id, job]) =>
        (job.steps ?? [])
          .filter((step) => step.uses?.startsWith('jdx/mise-action@'))
          .map((step) => ({ at: `${file} ${id}`, token: step.with?.github_token, options: step.with })),
      ),
    );
    // Every use is a step this reads: none is written where the parse above would miss it.
    const written = files.reduce(
      (n, file) => n + readFileSync(`${DIR}/${file}`, 'utf-8').split('jdx/mise-action@').length - 1,
      0,
    );
    expect(uses.length).toBeGreaterThan(0);
    expect(uses.length).toBe(written);
    for (const { at, token, options } of uses) {
      expect(token, at).toBe('');
      expect(Object.keys(options ?? {}), at).not.toContain('persist_github_token');
    }
    // And mise.lock holds a download and a checksum of every tool for both kinds of runner.
    const lock = readFileSync('mise.lock', 'utf-8');
    const tools = [...lock.matchAll(/^\[\[tools\.([\w-]+)\]\]$/gm)].map((m) => m[1] ?? '');
    expect(tools.length).toBeGreaterThan(5);
    for (const tool of tools)
      for (const platform of ['linux-x64', 'linux-arm64']) {
        const entry =
          new RegExp(`^\\[tools\\.${tool}\\."platforms\\.${platform}"\\]\\n((?:.+\\n)+)`, 'm').exec(lock)?.[1] ?? '';
        expect(entry, `${tool} ${platform}`).toMatch(/^checksum = "sha256:[0-9a-f]{64}"$/m);
        expect(entry, `${tool} ${platform}`).toMatch(/^url = "https:\/\/[^"]+"$/m);
      }
    // Nothing asks mise to check a download's provenance at install, which would ask GitHub's API.
    expect(readFileSync('mise.toml', 'utf-8')).not.toMatch(
      /locked_verify_provenance|github_attestations|slsa|paranoid/,
    );
  });

  it('never runs on pull_request_target, which runs with secrets on a pull request’s behalf', () => {
    for (const { file, workflow } of workflows) expect(triggers(workflow), file).not.toContain('pull_request_target');
  });

  it('runs every job on a GitHub-hosted runner the test names, or calls a workflow that does', () => {
    for (const { file, workflow } of workflows) {
      for (const [id, job] of Object.entries(workflow.jobs)) {
        if (job['runs-on'] === undefined) {
          // A call to a workflow of this repository's, which is one of these, each read here in its turn.
          expect(job.uses ?? '', `${file}: ${id}`).toMatch(/^\.\/\.github\/workflows\/[\w-]+\.ya?ml$/);
          continue;
        }
        const named = labels(job['runs-on']);
        expect(named, `${file}: ${id}`).toBeDefined();
        for (const label of named ?? []) expect(HOSTED, `${file}: ${id}`).toContain(label);
      }
    }
  });

  it('holds a secret only in drift-check.yml and review.yml, started by nothing a pull request starts, and the scan', () => {
    const holding = workflows.filter(({ workflow }) =>
      Object.values(workflow.jobs).some((job) => {
        const { names, passed } = secretsOf(workflow, job);
        return names.length > 0 || passed;
      }),
    );
    expect(holding.map(({ file }) => file).sort()).toEqual([...Object.keys(WITH_A_SECRET), SCAN].sort());
    for (const { file, workflow } of holding) {
      // The scan's own test, below, holds its key to the one job a pull request never reaches.
      if (file !== SCAN) expect(triggers(workflow).sort(), file).toEqual([...(WITH_A_SECRET[file] ?? [])].sort());
      expect(workflow.env, file).toBeUndefined();
    }
  });

  it('holds each secret in a job that uses its environment, which only main may use, and only that one’s key', () => {
    const environments = ENVIRONMENTS['the-roganator/cv-software-factory'] ?? [];
    for (const file of [...Object.keys(WITH_A_SECRET), SCAN]) {
      const workflow = read(file);
      for (const [id, job] of Object.entries(workflow.jobs)) {
        const { names, passed } = secretsOf(workflow, job);
        expect(passed, `${file}: ${id}`).toBe(false);
        if (!names.length) continue;
        const environment = environments.find((e) => e.name === environmentOf(job));
        // github-settings.ts limits each of these to main (KEY_BRANCH), and --check fails if one is not.
        expect(environment, `${file}: ${id}`).toBeDefined();
        expect(KEY_BRANCH).toBe('main');
        expect(names, `${file}: ${id}`).toEqual([environment?.key]);
      }
    }
  });

  it('gives the scan’s key to the two jobs no pull request reaches, and in the scan to the two steps that open and seal the state', () => {
    const workflow = read(SCAN);
    const keyed = [SCAN_JOB, PINS_JOB];
    for (const [id, job] of Object.entries(workflow.jobs)) {
      const holds = secretsOf(workflow, job).names.length > 0;
      expect(holds, id).toBe(keyed.includes(id));
      expect(environmentOf(job), id).toBe(keyed.includes(id) ? SCAN_STATE_ENVIRONMENT.name : undefined);
    }
    // A repository that calls the scan passes the key by name, from its own environment: GitHub gives a called job no
    // secret its caller does not pass, so the workflow declares that one, not required, and no other.
    const called = (workflow.on as { workflow_call?: { secrets?: unknown } }).workflow_call;
    expect(called?.secrets).toEqual({
      [SCAN_STATE_ENVIRONMENT.key]: { description: expect.any(String), required: false },
    });
    const job = workflow.jobs[SCAN_JOB] as Job;
    // A pull request's run skips the job, its first step refuses any event but the default branch's, and GitHub gives
    // the environment's secrets to no ref but main (github-settings.ts), whatever a branch's copy of this file says.
    expect(job.if).toBe(expression("github.event_name != 'pull_request'"));
    expect(job.steps?.[0]?.name).toBe('Refuse a privileged context');
    expect(job.steps?.[0]?.run).toContain('The scan runs only on a push to the default branch');
    expect(job.env).toBeUndefined();
    const steps = job.steps ?? [];
    const given = steps.filter((step) => JSON.stringify(step).includes('secrets.'));
    // Each runs one script of this repository's, from the sparse copy at the workflow's commit, which starts no tool;
    // the scanned repository's checkout is data, and no step runs a file of it.
    expect(given.map((step) => step.run?.trim())).toEqual([
      'node factory/apps/factory/src/vulnerabilities/keep-state.ts last "$DEFAULT_BRANCH" "$RUNNER_TEMP/last.json"',
      'node factory/apps/factory/src/vulnerabilities/keep-state.ts seal "$RUNNER_TEMP/scan/next.json" \\\n  "$RUNNER_TEMP/state.sealed"',
    ]);
    for (const step of given) {
      expect(step.uses).toBeUndefined();
      expect(step.env?.[SCAN_STATE_ENVIRONMENT.key]).toBe(expression(`secrets.${SCAN_STATE_ENVIRONMENT.key}`));
    }
    // The state is opened before any tool has run, and sealed once the sandbox that wrote it has ended, to a file no
    // sandbox could write. The plain states are never uploaded.
    const at = (name: string) => steps.findIndex((step) => step.name === name);
    expect(steps.indexOf(given[0] as Step)).toBeLessThan(at('Scan'));
    expect(steps.indexOf(given[1] as Step)).toBe(at('Deadlines and moves') + 1);
    expect(steps[at('Scan')]?.run).not.toContain('last.json');
    expect(steps[at('Deadlines and moves')]?.run).toContain('--read "$RUNNER_TEMP/last.json"');
    const uploaded = steps.filter((step) => step.uses?.startsWith('actions/upload-artifact@'));
    expect(uploaded.map((step) => step.with?.path)).toEqual([
      `${expression('runner.temp')}/scan/moves.json`,
      `${expression('runner.temp')}/state.sealed`,
    ]);
    const own = steps.find((step) => step.uses?.startsWith('actions/checkout@') && step.with?.path === 'factory');
    expect(own?.with?.ref).toBe(expression('job.workflow_sha'));
    expect(own?.with?.repository).toBe(expression('job.workflow_repository'));
    expect(own?.with?.['sparse-checkout-cone-mode']).toBe(false);
    for (const step of steps) {
      if (step.uses?.startsWith('actions/checkout@')) expect(step.with?.['persist-credentials'], step.name).toBe(false);
      const runs = lockedTools(step) ? '' : (step.run ?? '');
      for (const [, script] of runs.matchAll(/\bnode\s+(?:"\$GITHUB_WORKSPACE\/)?(\S+)/g))
        expect(script, step.name).toMatch(/^factory\/apps\/factory\/src\/vulnerabilities\//);
      expect(step.run ?? '', step.name).not.toMatch(/(^|[\s;&|(])(\.\/)?scanned\/\S*(\s|$)/m);
    }
  });

  it('uploads, keeps and says nothing unless the state was sealed, but for the layers’ cache', () => {
    // The results and the verdict are written before the state is sealed. A step with no word of a run's status in its
    // condition runs only if every step before it succeeded; each word here would run it after one that failed.
    const steps = (read(SCAN).jobs[SCAN_JOB]?.steps ?? []) as (Step & { if?: string; 'continue-on-error'?: unknown })[];
    const sealed = steps.findIndex((step) => step.name === 'Seal the state');
    expect(sealed).toBeGreaterThan(-1);
    expect(steps[sealed]?.if).toBe(expression("steps.scan.outputs.sarif == 'true'"));
    for (const step of steps) expect(step['continue-on-error'], step.name).toBeUndefined();
    const whatever = steps.filter((step) => /\b(always|cancelled|failure)\s*\(/.test(step.if ?? ''));
    expect(whatever.map((step) => step.with?.path)).toEqual([`${expression('runner.temp')}/trivy/fanal`]);
    expect(whatever[0]?.uses).toMatch(/^actions\/cache\/save@/);
    // Each upload, and the word to the pins job that there is a state, comes after it.
    const before = JSON.stringify(steps.slice(0, sealed));
    expect(before).not.toMatch(/upload-artifact|upload-sarif|kept=true|--verdict/);
  });

  it('makes the moves with the scan’s key in one step, after the scan, in either repository, with main’s code', () => {
    const workflow = read(SCAN);
    const job = workflow.jobs[PINS_JOB] as Job & { needs?: unknown };
    expect(job.needs).toBe(SCAN_JOB);
    // No pull request's run reaches it, and it runs once the scan kept its moves and state: in the app too, whose line
    // and gate make its moves from what it seals.
    expect(job.if).toContain("github.event_name != 'pull_request'");
    expect(job.if).toContain("needs.scan.outputs.kept == 'true'");
    expect(job.if).not.toContain('github.repository');
    expect(job.permissions).toEqual({ contents: 'read' });
    const steps = job.steps ?? [];
    expect(steps[0]?.name).toBe('Refuse a privileged context');
    expect(steps[0]?.run).toContain('The scan runs only on a push to the default branch');
    const given = steps.filter((step) => JSON.stringify(step).includes('secrets.'));
    expect(given).toHaveLength(1);
    expect(given[0]?.env?.[SCAN_STATE_ENVIRONMENT.key]).toBe(expression(`secrets.${SCAN_STATE_ENVIRONMENT.key}`));
    expect(given[0]?.run?.trim()).toMatch(/^node scripts\/pins\.ts /);
    // This repository's code at the workflow's commit; the scanned checkout is data, and no step runs a file of it.
    const own = steps.find((step) => step.uses?.startsWith('actions/checkout@') && step.with?.path === 'factory');
    expect(own?.with?.ref).toBe(expression('job.workflow_sha'));
    expect(own?.with?.repository).toBe(expression('job.workflow_repository'));
    for (const step of steps) {
      if (step.uses?.startsWith('actions/checkout@')) expect(step.with?.['persist-credentials'], step.name).toBe(false);
      expect(step.run ?? '', step.name).not.toMatch(/(^|[\s;&|(])(\.\/)?scanned\/\S*(\s|$)/m);
    }
    expect(
      steps
        .filter((step) => !lockedTools(step))
        .map((step) => step.run)
        .filter(Boolean)
        .slice(1),
    ).toEqual([expect.stringMatching(/^node scripts\/pins\.ts /)]);
    expect(installs(job)).toEqual([]);
  });

  it('checks out nothing but main’s own files where an App’s key or a write to Actions is: a sparse copy at its commit', () => {
    // Every workflow that holds a secret is here, so a new one with no list of its own fails.
    for (const file of Object.keys(WITH_A_SECRET)) expect(Object.keys(CHECKED_OUT), file).toContain(file);
    for (const file of Object.keys(CHECKED_OUT)) {
      // review.yml's move job holds no secret and reads main whole: the test below holds it to that.
      const steps = Object.entries(read(file).jobs)
        .filter(([id]) => !(file === 'review.yml' && id === MOVE_JOB))
        .flatMap(([, job]) => job.steps ?? []);
      const checkouts = steps.filter((s) => s.uses?.startsWith('actions/checkout@'));
      expect(checkouts, file).toHaveLength(1);
      const options = checkouts[0]?.with ?? {};
      expect(options.ref, file).toBe(expression('job.workflow_sha'));
      expect([undefined, expression('job.workflow_repository')], file).toContain(options.repository);
      expect(options['persist-credentials'], file).toBe(false);
      expect(
        String(options['sparse-checkout'] ?? '')
          .trim()
          .split('\n'),
        file,
      ).toEqual(CHECKED_OUT[file]);
      expect(options['sparse-checkout-cone-mode'], file).toBe(false);
      // Nor fetches anything else in a step of its own, or reads a pull request's head.
      for (const step of steps) {
        expect(step.run ?? '', file).not.toMatch(/\bgit\b|\bgh (pr|repo) (checkout|clone)\b/);
      }
      expect(readFileSync(`${DIR}/${file}`, 'utf-8'), file).not.toMatch(
        /head_sha|\.head\.(sha|ref)|pull_request\.head/,
      );
    }
  });

  it("works out the gate's moves in a job of review.yml's own, with the scan's key alone, nothing to write and main's code", () => {
    const workflow = read('review.yml');
    const job = workflow.jobs[MOVE_JOB] as Job;
    // The scan's state key, from the environment only main may use, to the one step that reads the moves; no other.
    expect(secretsOf(workflow, job)).toEqual({ names: [SCAN_STATE_ENVIRONMENT.key], passed: false });
    expect(environmentOf(job)).toBe(SCAN_STATE_ENVIRONMENT.name);
    const holding = (job.steps ?? []).filter((step) => JSON.stringify(step).includes('secrets.'));
    expect(holding.map((step) => step.run)).toEqual(['node scripts/moves.ts --moves']);
    const called = (workflow.on as { workflow_call?: { secrets?: Record<string, unknown> } }).workflow_call;
    expect(called?.secrets?.[SCAN_STATE_ENVIRONMENT.key]).toEqual({ description: expect.any(String), required: false });
    // actions: read, for the scan's moves, an artifact of vulnerabilities.yml's run: a read, as the others are.
    expect(job.permissions).toEqual({ contents: 'read', 'pull-requests': 'read', actions: 'read' });
    // In both repositories, whoever opened the pull request.
    expect(job.if).toBeUndefined();
    const checkouts = (job.steps ?? []).filter((s) => s.uses?.startsWith('actions/checkout@'));
    expect(checkouts).toHaveLength(1);
    expect(checkouts[0]?.with).toEqual({
      repository: expression('job.workflow_repository'),
      ref: expression('job.workflow_sha'),
      'persist-credentials': false,
    });
    const own = (job.steps ?? []).filter((s) => s.run && !lockedTools(s));
    expect(own.map((s) => s.run)).toEqual(['node scripts/moves.ts --moves']);
    expect(installs(job)).toEqual([]);
    // The gate, which holds the key, takes its answers and reads no head itself; it runs whatever the job did.
    const review = workflow.jobs.review as Job & { needs?: unknown };
    expect(review.needs).toEqual([MOVE_JOB]);
    expect(review.if).toBe(expression('!cancelled()'));
    const judge = (review.steps ?? []).find((s) => s.run === 'node scripts/review-gate.ts') as Step & {
      env?: Record<string, unknown>;
    };
    expect(judge.env?.MOVES).toBe(expression(`needs.${MOVE_JOB}.outputs.answers`));
    for (const step of job.steps ?? []) expect(step.run ?? '').not.toMatch(/\bgit\b|CHECKS_TOKEN/);
  });

  it('gives the token no more than a read of the contents in the drift check, whose reads are the App’s', () => {
    const workflow = read('drift-check.yml');
    expect(workflow.permissions).toEqual({});
    expect(Object.keys(workflow.jobs)).toEqual(['drift-check']);
    expect(Object.values(workflow.jobs).map((job) => job.permissions)).toEqual([{ contents: 'read' }]);
  });

  it('lets only copilot-held-runs.yml write Actions, which can delete any run', () => {
    const writes = (permissions: unknown) =>
      permissions === 'write-all' ||
      (typeof permissions === 'object' && permissions !== null && 'actions' in permissions
        ? (permissions as { actions: unknown }).actions === 'write'
        : false);
    const writing = workflows.filter(
      ({ workflow }) => writes(workflow.permissions) || Object.values(workflow.jobs).some((j) => writes(j.permissions)),
    );
    expect(writing.map(({ file }) => file)).toEqual(['copilot-held-runs.yml']);
  });

  it('runs copilot-held-runs.yml on main alone, from nothing a pull request starts, its token able to do no more', () => {
    const workflow = read('copilot-held-runs.yml');
    expect(triggers(workflow).sort()).toEqual(['schedule', 'workflow_dispatch']);
    expect(workflow.permissions).toEqual({});
    expect(workflow.env).toBeUndefined();
    const jobs = Object.values(workflow.jobs);
    expect(jobs).toHaveLength(1);
    // Deleting a run needs Actions write; the checkout, a read of this public repository's contents.
    expect(jobs[0]?.permissions).toEqual({ actions: 'write', contents: 'read' });
    expect(jobs[0]?.if).toBe("github.ref == 'refs/heads/main'");
    const runs = (jobs[0]?.steps ?? []).filter((step) => step.run !== undefined).map((step) => step.run);
    expect(runs).toEqual(['node scripts/copilot-held-runs.ts']);
    // The token, which may delete any run, goes to the script and to GitHub's own checkout, which needs it to fetch:
    // no third-party action is handed it, mise's included.
    const steps = jobs[0]?.steps ?? [];
    const handed = steps.filter((step) => JSON.stringify(step).includes('github.token'));
    expect(handed.map((step) => step.run)).toEqual(['node scripts/copilot-held-runs.ts']);
    const mise = steps.find((step) => step.uses?.startsWith('jdx/mise-action@'));
    expect(mise?.with?.github_token).toBe('');
  });
});

describe('reading a workflow', () => {
  it('finds the labels a runs-on names, and none in a list or a group', () => {
    expect(labels('ubuntu-24.04')).toEqual(['ubuntu-24.04']);
    expect(labels(expression("matrix.arch == 'arm64' && 'ubuntu-24.04-arm' || 'ubuntu-24.04'"))).toEqual([
      'ubuntu-24.04-arm',
      'ubuntu-24.04',
    ]);
    expect(labels(expression("matrix.arch == 'arm64' && 'self-hosted' || 'ubuntu-24.04'"))).toContain('self-hosted');
    expect(labels(expression('matrix.runner'))).toBeUndefined();
    expect(labels(expression("matrix.runner || 'ubuntu-24.04'"))).toBeUndefined();
    expect(labels(expression("'ubuntu-24.04' || inputs.runner"))).toBeUndefined();
    expect(labels(['self-hosted', 'linux'])).toBeUndefined();
    expect(labels({ group: 'ours' })).toBeUndefined();
  });

  it('finds every way a job names a secret: in a step, its env, the workflow’s env, or handed to a call', () => {
    const job = (body: Partial<Job>): Job => ({ 'runs-on': 'ubuntu-24.04', ...body });
    const workflow: Workflow = { on: 'push', jobs: {} };
    expect(secretsOf(workflow, job({ steps: [{ run: `echo ${expression('secrets.A')}` }] })).names).toEqual(['A']);
    expect(secretsOf({ ...workflow, env: { B: expression('secrets.B') } }, job({})).names).toEqual(['B']);
    expect(secretsOf(workflow, job({ env: { C: expression("secrets['C']") } })).names).toEqual(['(not by name)']);
    expect(secretsOf(workflow, job({ env: { D: expression('toJSON(secrets)') } })).names).toEqual(['(not by name)']);
    expect(secretsOf(workflow, job({ steps: [{ name: 'Keep the secrets.txt', run: 'true' }] })).names).toEqual([]);
    expect(secretsOf(workflow, job({ uses: './x.yml', secrets: 'inherit' })).passed).toBe(true);
    expect(secretsOf(workflow, job({ steps: [{ run: `echo ${expression('github.token')}` }] }))).toEqual({
      names: [],
      passed: false,
    });
    expect(triggers({ on: ['push', 'pull_request_target'], jobs: {} })).toContain('pull_request_target');
  });
});

/**
 * Trivy is one image everywhere, pinned by version and digest in one file, which the scan lists and the App moves: every job that runs
 * it reads that file from this repository at the workflow's own commit, never from a change's checkout or the app's,
 * so no pull request chooses its own scanner, and the gates and the daily scan cannot drift apart. A job in a workflow
 * that runs on this repository's pull requests and merge queue alone reads it from the base instead (the lockfile gate
 * in check.yml, whose own commit is the change's).
 */
const TRIVY_PIN = 'deploy/images/trivy/Dockerfile';
const BASE = expression('github.event.pull_request.base.sha || github.event.merge_group.base_sha');
/** check.yml's step that checks a scanner's pin is signed by its publisher (scripts/scanner-signatures.test.ts). */
const SIGNATURES = "Check the scanners it moves to were signed by their publishers' release workflows";

/** A workflow as written, without the step of that name: its lines from `- name:` to the next no deeper than it. */
function withoutStep(text: string, name: string) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  if (start < 0) return text;
  const depth = (line: string) => line.length - line.trimStart().length;
  const after = lines.findIndex(
    (line, i) => i > start && line.trim() !== '' && depth(line) <= depth(lines[start] ?? ''),
  );
  return [...lines.slice(0, start), ...lines.slice(after < 0 ? lines.length : after)].join('\n');
}

/** The Trivy image a Dockerfile pins, if it pins exactly one, by version and digest, and nothing else. */
function trivyPin(dockerfile: string) {
  const froms = dockerfile.split('\n').filter((line) => /^\s*FROM\s/i.test(line));
  if (froms.length !== 1) return undefined;
  return /^FROM (ghcr\.io\/aquasecurity\/trivy:\d+\.\d+\.\d+@sha256:[0-9a-f]{64})$/.exec(froms[0] ?? '')?.[1];
}

/**
 * Dependabot proposes only what the daily scan does not list: the scan lists every other pin when it is behind, and
 * the App makes the move once its release has waited (`waitDays`). A pin both proposed would arrive twice, and
 * Dependabot's the sooner.
 */
describe('Dependabot', () => {
  interface Update {
    'package-ecosystem': string;
    directory?: string;
    directories?: string[];
    cooldown?: { 'default-days'?: number; 'semver-major-days'?: number };
  }
  const config = parse(readFileSync('.github/dependabot.yml', 'utf-8')) as Record<string, unknown> & {
    updates: Update[];
  };

  it('keeps Dependabot to what the scan does not list: the actions and the dev container', () => {
    expect(config.updates.map((update) => [update['package-ecosystem'], update.directory])).toEqual([
      ['github-actions', '/'],
      ['docker', '/.devcontainer'],
      ['devcontainers', '/'],
    ]);
    expect(config['multi-ecosystem-groups']).toBeUndefined();
  });

  it('waits at least as long as any release does, a major no differently', () => {
    for (const update of config.updates) {
      expect(update.cooldown?.['default-days'], update['package-ecosystem']).toBeGreaterThanOrEqual(waitDays);
      expect(update.cooldown?.['semver-major-days'], update['package-ecosystem']).toBeUndefined();
    }
  });
});

describe("Trivy's pin", () => {
  it('is one image, by version and digest, in its own file', () => {
    expect(trivyPin(readFileSync(TRIVY_PIN, 'utf-8'))).toMatch(/^ghcr\.io\/aquasecurity\/trivy:/);
  });

  it('is on the scan’s list, which moves it, in a file outside .github/, where no pull request of the App’s writes', () => {
    const listed = inventory('.').items.filter((item) => item.image?.startsWith('ghcr.io/aquasecurity/trivy:'));
    expect(listed.map((item) => item.file)).toEqual([TRIVY_PIN]);
    expect(TRIVY_PIN.startsWith('.github/')).toBe(false);
  });

  it('refuses a FROM without a version, without a digest, of another image, or beside another', () => {
    const digest = `sha256:${'a'.repeat(64)}`;
    expect(trivyPin(`FROM ghcr.io/aquasecurity/trivy:0.74.0@${digest}\n`)).toBeDefined();
    expect(trivyPin(`FROM ghcr.io/aquasecurity/trivy@${digest}\n`)).toBeUndefined();
    expect(trivyPin('FROM ghcr.io/aquasecurity/trivy:0.74.0\n')).toBeUndefined();
    expect(trivyPin(`FROM docker.io/aquasec/trivy:0.74.0@${digest}\n`)).toBeUndefined();
    expect(trivyPin(`FROM ghcr.io/aquasecurity/trivy:0.74.0@${digest} AS scanner\n`)).toBeUndefined();
    expect(
      trivyPin(`FROM ghcr.io/aquasecurity/trivy:0.74.0@${digest}\nFROM ghcr.io/aquasecurity/trivy:0.73.0@${digest}\n`),
    ).toBeUndefined();
  });

  it("names Trivy, outside its pin, only in check.yml's check of its signature, and only its image and signer", () => {
    const named = workflows.flatMap(({ file, workflow }) =>
      Object.values(workflow.jobs).flatMap((job) =>
        (job.steps ?? []).filter((step) => step.name === SIGNATURES).map((step) => ({ file, step })),
      ),
    );
    expect(named.map(({ file }) => file)).toEqual(['check.yml']);
    // Every line that names Trivy, its comments' and its messages' aside: the image it matches, and the signer.
    const lines = (named[0]?.step.run ?? '')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => !line.startsWith('#') && !line.startsWith('echo') && /trivy/i.test(line));
    expect(lines).toEqual([
      'ghcr.io/aquasecurity/trivy)',
      'identity="https://github.com/aquasecurity/trivy/.github/workflows/reusable-release.yaml@refs/tags/v$version" ;;',
    ]);
  });

  it('is the only Trivy any workflow names, and each job that runs it reads it from its own commit', () => {
    let readers = 0;
    for (const { file, workflow } of workflows) {
      // check.yml's check of the scanners' signatures names Trivy's image and signer, and runs no Trivy: the one step
      // that may, left out of the file as written, from its name to the next line no deeper than it.
      const text = withoutStep(readFileSync(`${DIR}/${file}`, 'utf-8'), SIGNATURES);
      expect(text, file).not.toMatch(/aquasecurity\/trivy|aquasec\/trivy/);
      // Every Trivy pin a workflow names is the one file.
      for (const [path] of text.matchAll(/[\w./-]*trivy[\w./-]*Dockerfile/gi)) {
        const named = path.replace(/^(?:[\w.-]*\/)*?(?:base|factory)\//, '');
        expect(named, file).toBe(TRIVY_PIN);
      }
      for (const [name, job] of Object.entries(workflow.jobs)) {
        const steps = job.steps ?? [];
        const runs = steps
          .filter((step) => step.name !== SIGNATURES)
          .map((step) => step.run ?? '')
          .join('\n');
        if (!/trivy/i.test(runs) && !JSON.stringify(job.env ?? {}).match(/trivy/i)) continue;
        readers++;
        // The pin, read from a checkout of this repository at the workflow's own commit, by its path there, or at the
        // base's, in a workflow that runs on pull requests and the merge queue alone, which no other repository can call.
        const onChangesAlone = triggers(workflow).every((t) => t === 'pull_request' || t === 'merge_group');
        const own = steps.find(
          (step) =>
            step.uses?.startsWith('actions/checkout@') &&
            ((step.with?.repository === expression('job.workflow_repository') &&
              step.with?.ref === expression('job.workflow_sha')) ||
              (onChangesAlone && step.with?.repository === undefined && step.with?.ref === BASE)) &&
            String(step.with?.['sparse-checkout'] ?? '')
              .split('\n')
              .includes(TRIVY_PIN),
        );
        expect(own, `${file} ${name}`).toBeDefined();
        expect(runs, `${file} ${name}`).toContain(`${String(own?.with?.path)}/${TRIVY_PIN}`);
      }
    }
    expect(readers).toBeGreaterThan(0);
  });
});

/**
 * The daily scan (vulnerabilities.yml): every job that writes refuses any event but a push to the default branch, the
 * schedule or a run by hand there, and the proving run, which runs on a pull request, can write nothing at all.
 */
describe('vulnerabilities.yml', () => {
  const workflow = read('vulnerabilities.yml');
  const jobs = workflow.jobs;

  /** A job's first step, its refusal, run as the runner would, with the event and ref given. */
  function refuses(
    job: string,
    event: string,
    ref: string,
    defaultBranch = 'main',
    head = 'the-roganator/cv-software-factory',
  ) {
    const step = jobs[job]?.steps?.[0];
    expect(step?.name, job).toBe('Refuse a privileged context');
    try {
      execFileSync('bash', ['-e', '-c', step?.run ?? 'exit 1'], {
        env: {
          PATH: process.env.PATH,
          GITHUB_EVENT_NAME: event,
          GITHUB_REF: ref,
          DEFAULT_BRANCH: defaultBranch,
          HEAD_REPOSITORY: head,
          REPOSITORY: 'the-roganator/cv-software-factory',
        },
        stdio: 'pipe',
      });
      return false;
    } catch {
      return true;
    }
  }

  it('gives no job more than it needs, and the proving run no write of any kind', () => {
    expect(workflow.permissions).toEqual({});
    expect(jobs.coverage?.permissions).toEqual({ contents: 'read' });
    // The scan reads the last run's state, an artifact (`actions: read`), and no job may write Actions.
    expect(jobs.scan?.permissions).toEqual({
      actions: 'read',
      contents: 'read',
      packages: 'read',
      'security-events': 'write',
    });
    // The proving run reads the alerts, for the deadlines' counts, and writes nothing.
    expect(jobs.prove?.permissions).toEqual({ contents: 'read', packages: 'read', 'security-events': 'read' });
    expect(jobs.scan?.if).toBe(expression("github.event_name != 'pull_request'"));
    // Only a pull request's `none`, from the step that reads what it changes, skips it: no answer runs it.
    expect(jobs.prove?.if).toBe(
      expression("github.event_name == 'pull_request' && needs.coverage.outputs.proof != 'none'"),
    );
    // Only the scan uploads, and only from the default branch's push, the schedule or a run by hand.
    const uploads = Object.entries(jobs).flatMap(([id, job]) =>
      (job.steps ?? []).filter((step) => step.uses?.includes('upload-sarif')).map(() => id),
    );
    expect(uploads).toEqual(['scan', 'scan', 'scan']);
    const steps = jobs.scan?.steps ?? [];
    const upload = steps.findIndex((step) => step.uses?.includes('upload-sarif'));
    expect(steps[upload - 1]?.name).toMatch(/^Refuse to upload/);
    // The state is uploaded before the results, and fails the run when there is none: no upload is without its state.
    const state = steps.findIndex((step) => step.uses?.includes('upload-artifact') && step.with?.name === 'state');
    expect(state).toBeGreaterThan(-1);
    expect(state).toBeLessThan(upload);
    expect(steps[state]?.with?.['if-no-files-found']).toBe('error');
    expect((jobs.prove?.steps ?? []).some((step) => step.with?.name === 'state')).toBe(false);
  });

  it('refuses, in each job that writes, any event but a push to the default branch, the schedule or a run by hand', () => {
    expect(refuses('scan', 'schedule', 'refs/heads/main')).toBe(false);
    expect(refuses('scan', 'push', 'refs/heads/main')).toBe(false);
    expect(refuses('scan', 'workflow_dispatch', 'refs/heads/main')).toBe(false);
    expect(refuses('scan', 'push', 'refs/heads/feat/x')).toBe(true);
    expect(refuses('scan', 'workflow_dispatch', 'refs/heads/feat/x')).toBe(true);
    expect(refuses('scan', 'push', 'refs/heads/main', '')).toBe(true);
    for (const event of ['pull_request', 'pull_request_target', 'merge_group', 'workflow_run', 'issue_comment'])
      expect(refuses('scan', event, 'refs/heads/main'), event).toBe(true);
  });

  it('refuses a fork’s pull request in the proving run, whose token would read the alerts', () => {
    expect(refuses('prove', 'pull_request', 'refs/pull/1/merge', 'main', 'someone/cv-software-factory')).toBe(true);
    expect(refuses('prove', 'pull_request', 'refs/pull/1/merge', 'main', '')).toBe(true);
    expect(refuses('prove', 'pull_request', 'refs/pull/1/merge')).toBe(false);
    expect((jobs.prove?.steps?.[0] as { env?: unknown } | undefined)?.env).toEqual({
      HEAD_REPOSITORY: expression('github.event.pull_request.head.repo.full_name'),
      REPOSITORY: expression('github.repository'),
    });
  });

  it('runs the proving run on a pull request alone, and coverage, which writes nothing, on either', () => {
    expect(refuses('prove', 'pull_request', 'refs/pull/1/merge')).toBe(false);
    for (const event of ['push', 'schedule', 'workflow_dispatch', 'merge_group'])
      expect(refuses('prove', event, 'refs/heads/main'), event).toBe(true);
    for (const event of ['schedule', 'push', 'workflow_dispatch', 'pull_request'])
      expect(refuses('coverage', event, 'refs/heads/main'), event).toBe(false);
    for (const event of ['pull_request_target', 'merge_group', 'workflow_run'])
      expect(refuses('coverage', event, 'refs/heads/main'), event).toBe(true);
  });

  it('judges what fixes each finding before the upload, fails on its verdict after, and fails a proving run on none', () => {
    const steps = jobs.scan?.steps ?? [];
    const at = (name: string) => steps.findIndex((step) => step.name === name);
    const upload = steps.findIndex((step) => step.uses?.includes('upload-sarif'));
    const moves = steps.findIndex((step) => step.uses?.includes('upload-artifact'));
    // Each message ends with its fix before the upload, so no alert loses its day; a source not read uploads nothing.
    expect(at('Deadlines and moves')).toBeGreaterThan(at('Scan'));
    expect(at('Deadlines and moves')).toBeLessThan(upload);
    expect(steps[at('Deadlines and moves')]?.run).toContain('--write --last');
    expect(moves).toBeGreaterThan(at('Deadlines and moves'));
    expect(steps[moves]?.with?.name).toBe('moves');
    // The verdict fails the run after the upload and the exceptions, so each new finding's alert exists.
    expect(at('Deadlines')).toBeGreaterThan(at('Hold the alerts to the policy'));
    expect(at('Hold the alerts to the policy')).toBeGreaterThan(upload);
    // The alerts are held once this run's own last upload has an analysis in every category.
    expect(steps[at('Hold the alerts to the policy')]?.env?.SARIF_ID).toBe(
      expression('steps.upload-3.outputs.sarif-id || steps.upload-2.outputs.sarif-id || steps.upload.outputs.sarif-id'),
    );
    expect(steps[at('Deadlines')]?.run).toMatch(/sandbox\.sh --log [\s\S]*deadlines\.ts" --verdict/);
    const proving = jobs.prove?.steps ?? [];
    const judged = proving.find((step) => step.name === 'Deadlines and moves, failing on none');
    expect(judged?.run).toContain('--prove');
    expect(proving.at(-1)?.with?.name).toBe('moves');
  });

  it('copies from the sandbox’s files the one output and the summary, and no output when the scan fails', () => {
    const copies = (jobs.scan?.steps ?? []).find((step) => step.id === 'scan')?.run ?? '';
    const work = mkdtempSync(join(tmpdir(), 'scan-outputs-'));
    /** The step, run with a sandbox that leaves `outputs` and ends as told. */
    const copied = (outputs: string | undefined, status = 0) => {
      const temp = join(work, 'temp');
      const workspace = join(work, 'workspace');
      for (const dir of [temp, workspace]) rmSync(dir, { recursive: true, force: true });
      mkdirSync(join(workspace, 'factory/scripts'), { recursive: true });
      const leaves = outputs === undefined ? '' : `printf '${outputs}' > "$RUNNER_TEMP/scan/outputs"\n`;
      writeFileSync(
        join(workspace, 'factory/scripts/sandbox.sh'),
        `#!/bin/bash\n${leaves}echo told > "$RUNNER_TEMP/scan/summary.md"\nexit ${status}\n`,
        { mode: 0o755 },
      );
      const output = join(workspace, 'output');
      const summary = join(workspace, 'summary');
      const ended = spawnSync('bash', ['-e', '-c', copies], {
        cwd: workspace,
        env: {
          PATH: process.env.PATH,
          RUNNER_TEMP: temp,
          DOCKER_CONFIG: temp,
          GITHUB_WORKSPACE: workspace,
          GITHUB_REPOSITORY: 'x/y',
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: summary,
        },
      }).status;
      expect(readFileSync(summary, 'utf-8')).toBe('told\n');
      expect(existsSync(join(temp, 'scan/summary.md'))).toBe(false);
      return { ended, output: existsSync(output) ? readFileSync(output, 'utf-8') : '' };
    };
    try {
      expect(copied('sarif=true\\n')).toEqual({ ended: 0, output: 'sarif=true\n' });
      expect(copied('kept=true\\nsarif=true\\nsarif=false\\n')).toEqual({ ended: 0, output: 'sarif=true\n' });
      expect(copied('sarif=true and more\\n')).toEqual({ ended: 0, output: '' });
      expect(copied(undefined)).toEqual({ ended: 0, output: '' });
      expect(copied('sarif=true\\n', 3)).toEqual({ ended: 3, output: '' });
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('uploads the same results again, at most twice, each only on the error the step before it read', () => {
    const steps = (jobs.scan?.steps ?? []) as ((typeof jobs)[string]['steps'] & object)[number][];
    const first = steps.findIndex((step) => step.id === 'upload');
    const from = steps.slice(first, first + 6);
    expect(from.map((step) => step.id ?? step.name)).toEqual([
      'upload',
      'again',
      'upload-2',
      'again-2',
      'upload-3',
      'Hold the alerts to the policy',
    ]);
    for (const [upload, check, before] of [
      [2, 1, 'upload'],
      [4, 3, 'upload-2'],
    ] as const) {
      expect(from[upload]).toEqual({
        ...from[0],
        id: from[upload]?.id,
        if: expression(`steps.${from[check]?.id}.outputs.again == 'true'`),
      });
      expect(from[check]?.run).toBe('node factory/apps/factory/src/vulnerabilities/upload-again.ts');
      expect(from[check]?.env?.SARIF_ID).toBe(expression(`steps.${before}.outputs.sarif-id`));
    }
  });

  it('proves itself only on a change to the scan or the graph, against the base, as data', () => {
    const on = workflow.on as Record<string, { paths?: string[] } | null>;
    expect(on.pull_request?.paths).toEqual([
      '.github/workflows/vulnerabilities.yml',
      'apps/factory/src/repositories.ts',
      'apps/factory/src/vulnerabilities/**',
      'apps/factory/src/gates/**',
      'deploy/images/syft/**',
      'deploy/images/trivy/**',
      'mise.toml',
      'mise.lock',
      'policy/repositories.ts',
      'scripts/locked-tools.sh',
      'scripts/sandbox.sh',
    ]);
    const scanned = jobs.prove?.steps?.find((step) => step.with?.path === 'scanned');
    // The base branch as it is now, not as it was at the pull request's last push, read once by coverage and the same
    // commit for both.
    const covered = jobs.coverage?.steps?.find((step) => step.with?.path === 'scanned');
    expect(covered?.with?.ref).toBe(expression('github.event.pull_request.base.ref || github.sha'));
    expect(scanned?.with?.ref).toBe(expression('needs.coverage.outputs.base'));
    expect((jobs.prove as { needs?: unknown } | undefined)?.needs).toBe('coverage');
  });

  it('asks whether a pull request changes what the proof runs, of this repository’s own files alone', () => {
    const steps = jobs.coverage?.steps ?? [];
    const ours = expression("github.event_name == 'pull_request' && github.repository == job.workflow_repository");
    const asks = steps.findIndex((step) => step.id === 'proof');
    expect((steps[asks] as { if?: string } | undefined)?.if).toBe(ours);
    expect(steps[asks]?.run).toContain('proof=$(scripts/check-kind.sh scan)');
    expect(steps[asks - 1]?.with).toEqual({ path: 'change', 'fetch-depth': 2, 'persist-credentials': false });
    expect(jobs.coverage?.outputs?.proof).toBe(expression('steps.proof.outputs.proof'));
    // The tools whose pins it compares are those the proof's jobs install, and the pnpm coverage lists with. Trivy's pin
    // is a file of its own, any change to which the proof runs on.
    const compared = /^SCAN_TOOLS='(.+)'$/m.exec(readFileSync('scripts/check-kind.sh', 'utf-8'))?.[1] ?? '[]';
    const installed = [jobs.coverage, jobs.prove].flatMap((job) =>
      (job?.steps ?? []).flatMap((step) => lockedTools(step) ?? String(step.with?.install_args ?? '').split(' ')),
    );
    expect(installed).toContain('trivy');
    const locked = installed.filter((tool) => tool && tool !== 'trivy');
    expect(new Set(JSON.parse(compared))).toEqual(new Set([...locked, 'pnpm']));
  });

  it('cancels a pull request’s older proof on a newer push, and no other run', () => {
    expect((workflow as { concurrency?: unknown }).concurrency).toEqual({
      group: `vulnerabilities-${expression("github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || github.run_id")}`,
      'cancel-in-progress': expression("github.event_name == 'pull_request'"),
    });
  });

  it('proves itself on a change to anything its scan reads: every module scan.ts imports', () => {
    const paths = (workflow.on as Record<string, { paths?: string[] } | null>).pull_request?.paths ?? [];
    const watched = (file: string) =>
      paths.some((p) => (p.endsWith('/**') ? file.startsWith(p.slice(0, -2)) : file === p));
    for (const file of importClosure('apps/factory/src/vulnerabilities/scan.ts'))
      if (!file.startsWith('policy/')) expect(watched(file), file).toBe(true);
  });
});

/**
 * The dependency graph (vulnerabilities.yml's `graph` and `graph-proof`): the job that submits holds `contents: write`
 * and nothing else, and refuses any event but a push to the default branch; the proof, on a pull request, can write
 * nothing. It runs Syft's image by digest from its one pin, whose version build.yml's sbom job reads to make SBOMs with.
 */
describe('the dependency graph, in vulnerabilities.yml', () => {
  const workflow = read('vulnerabilities.yml');
  const jobs = workflow.jobs;
  const GRAPH = ['graph', 'graph-proof'];
  const SYFT_PIN = 'deploy/images/syft/Dockerfile';

  function refuses(job: string, event: string, ref: string, defaultBranch = 'main') {
    const step = jobs[job]?.steps?.[0];
    expect(step?.name, job).toBe('Refuse a privileged context');
    try {
      execFileSync('bash', ['-e', '-c', step?.run ?? 'exit 1'], {
        env: { PATH: process.env.PATH, GITHUB_EVENT_NAME: event, GITHUB_REF: ref, DEFAULT_BRANCH: defaultBranch },
        stdio: 'pipe',
      });
      return false;
    } catch {
      return true;
    }
  }

  it('gives the submission contents: write alone, and the proof read alone', () => {
    expect(workflow.permissions).toEqual({});
    expect(jobs.graph?.permissions).toEqual({ contents: 'write' });
    expect(jobs['graph-proof']?.permissions).toEqual({ contents: 'read' });
    expect(jobs.graph?.if).toBe(expression("github.event_name == 'push'"));
    expect(jobs['graph-proof']?.if).toBe(expression("github.event_name == 'pull_request'"));
    // Neither needs the scan's jobs, nor shares the scan's concurrency group.
    for (const id of GRAPH) expect((jobs[id] as { needs?: unknown } | undefined)?.needs, id).toBeUndefined();
    expect((jobs.graph as { concurrency?: unknown } | undefined)?.concurrency).toEqual({
      group: `dependency-graph-${expression('github.repository')}`,
      'cancel-in-progress': false,
    });
    // Only the submission submits, and every checkout keeps no credentials.
    for (const [id, job] of Object.entries(jobs)) {
      const runs = (job.steps ?? []).map((step) => step.run ?? '').join('\n');
      expect(runs.includes('dependency-graph/snapshots'), id).toBe(id === 'graph');
      for (const step of (job.steps ?? []).filter((step) => step.uses?.startsWith('actions/checkout@')))
        expect(step.with?.['persist-credentials'], id).toBe(false);
    }
  });

  it('submits on a push to the default branch alone, and proves on a pull request alone', () => {
    expect(refuses('graph', 'push', 'refs/heads/main')).toBe(false);
    expect(refuses('graph', 'push', 'refs/heads/feat/x')).toBe(true);
    expect(refuses('graph', 'push', 'refs/heads/main', '')).toBe(true);
    for (const event of ['schedule', 'workflow_dispatch', 'pull_request', 'pull_request_target', 'merge_group'])
      expect(refuses('graph', event, 'refs/heads/main'), event).toBe(true);
    expect(refuses('graph-proof', 'pull_request', 'refs/pull/1/merge')).toBe(false);
    for (const event of ['push', 'schedule', 'workflow_dispatch', 'merge_group'])
      expect(refuses('graph-proof', event, 'refs/heads/main'), event).toBe(true);
  });

  it('proves itself against the base, as data', () => {
    const scanned = jobs['graph-proof']?.steps?.find((step) => step.with?.path === 'scanned');
    expect(scanned?.with?.ref).toBe(expression('github.event.pull_request.base.sha'));
    expect(jobs['graph-proof']?.steps?.some((step) => (step.run ?? '').includes('--prove'))).toBe(true);
  });

  it('runs Syft by digest from its one pin, as build.yml attests with it, and reads it from its own commit', () => {
    expect(syftPin(readFileSync(SYFT_PIN, 'utf-8'))).toBeTruthy();
    // build.yml attests with the image the pin names, read from its own commit by a job that holds no OIDC token, and
    // writes none of its own: no workflow names a Syft version, so Dependabot's bump of the pin is the whole change.
    const build = read('build.yml').jobs;
    const reader = build['syft-image'];
    const sign = build.sign;
    expect(reader?.permissions).toEqual({ contents: 'read' });
    expect(reader?.outputs?.image).toBe(expression('steps.pin.outputs.image'));
    const [own, reads, ...rest] = reader?.steps ?? [];
    expect(rest).toEqual([]);
    expect(own?.uses).toMatch(/^actions\/checkout@/);
    expect(own?.with).toEqual({
      repository: expression('job.workflow_repository'),
      ref: expression('job.workflow_sha'),
      path: 'factory',
      'sparse-checkout': SYFT_PIN,
      'sparse-checkout-cone-mode': false,
      'persist-credentials': false,
    });
    expect(reads?.id).toBe('pin');
    expect(reads?.env?.PIN).toBe(`factory/${SYFT_PIN}`);
    // The sbom job checks nothing out, never runs without the image, and runs Syft from it alone: by the pin's digest,
    // with none of the job's environment, nothing fetched by a tag or a release's file.
    const sbom = build.sbom;
    expect(sbom?.needs).toContain('syft-image');
    expect(sbom?.if).toContain("needs.syft-image.result == 'success'");
    expect((sbom?.steps ?? []).filter((step) => step.uses?.startsWith('actions/checkout@'))).toEqual([]);
    const scans = (sbom?.steps ?? []).filter((step) => step.run?.includes(' scan '));
    expect(scans).toHaveLength(1);
    expect(scans[0]?.env?.SYFT_IMAGE).toBe(expression('needs.syft-image.outputs.image'));
    const script = scans[0]?.run ?? '';
    const runs = script.split('\n').filter((line) => /\bdocker run\b/.test(line));
    expect(runs).toHaveLength(1);
    const command = /docker run [\s\S]*?"\$SYFT_IMAGE" "\$@"/.exec(script)?.[0] ?? '';
    for (const flag of ['--pull never', '--read-only', '--cap-drop ALL', '--security-opt no-new-privileges', '--user '])
      expect(command, flag).toContain(flag);
    expect(command).not.toMatch(
      /--env-file|--privileged|-e [A-Z_]*TOKEN|ACTIONS_|docker\.sock|DOCKER_CONFIG|config\.json/,
    );
    // It holds nothing: no permission, so no OIDC token and no write to GHCR, no registry login and no secret. Syft
    // reads each image, which is public, by the digest its push job gave, never a tag.
    expect(sbom?.permissions).toEqual({});
    expect(secretsOf(read('build.yml'), sbom as Job)).toEqual({ names: [], passed: false });
    expect(JSON.stringify(sbom)).not.toMatch(/github\.token|id-token|login-action|cosign/);
    expect(script).toContain('ref="ghcr.io/$GITHUB_REPOSITORY/$NAME@$DIGEST"');
    expect(script).toMatch(/\[\[ "\$DIGEST" =~ \^sha256:\[0-9a-f\]\{64\}\$ \]\] \|\|/);
    expect([...script.matchAll(/"registry:([^"]+)"/g)].map((m) => m[1])).toEqual(['$ref']);
    // The sign job runs no Syft and no other container: it takes the SBOMs the sbom job kept, for its own image, and
    // attests them on the digest they were read at, which is its own.
    expect(sign?.needs).toContain('sbom');
    expect((sign?.steps ?? []).filter((step) => step.uses?.startsWith('actions/checkout@'))).toEqual([]);
    expect(JSON.stringify(sign)).not.toMatch(/syft|docker (run|pull)/i);
    expect(sign?.permissions).toEqual({ packages: 'write', 'id-token': 'write' });
    const kept = (sbom?.steps ?? []).find((step) => step.uses?.startsWith('actions/upload-artifact@'));
    const taken = (sign?.steps ?? []).find((step) => step.uses?.startsWith('actions/download-artifact@'));
    expect(kept?.with).toEqual({
      name: `sbom-${expression('matrix.image')}`,
      path: 'sboms',
      'if-no-files-found': 'error',
      'retention-days': 1,
    });
    expect(taken?.with).toEqual({ name: `sbom-${expression('matrix.image')}`, path: 'sboms' });
    expect((sign?.steps ?? []).indexOf(taken as Step)).toBe(0);
    // Each image's two jobs are for the same image at the same digest, and neither does anything for one not pushed.
    expect((sbom as { strategy?: unknown }).strategy).toEqual((sign as { strategy?: unknown }).strategy);
    expect(sbom?.env).toEqual(sign?.env);
    for (const job of [sbom, sign])
      for (const step of job?.steps ?? []) expect((step as { if?: string }).if).toBe("env.DIGEST != ''");
    expect(script).toContain('echo "$DIGEST" > sboms/digest');
    const signing = (sign?.steps ?? []).find((step) => step.run?.includes('cosign sign'))?.run ?? '';
    expect(signing).toContain('[ "$read_at" = "$DIGEST" ] ||');
    expect(signing.indexOf('[ "$read_at" = "$DIGEST" ] ||')).toBeLessThan(signing.indexOf('retry cosign attest'));
    expect(script).toMatch(/retry docker pull --quiet "\$SYFT_IMAGE"/);
    for (const { file } of workflows)
      expect(readFileSync(`${DIR}/${file}`, 'utf-8'), file).not.toMatch(/download-syft|anchore\/sbom-action/);
    for (const { file } of workflows) {
      const lines = readFileSync(`${DIR}/${file}`, 'utf-8').split('\n');
      expect(
        lines.filter((line) => /syft/i.test(line) && /v?\d+\.\d+\.\d+/.test(line.replace(/#\s*v\d+\.\d+\.\d+$/, ''))),
        file,
      ).toEqual([]);
    }
    // check.yml's check of the scanners' signatures names Syft's image, and runs no Syft: it is left out, as for Trivy.
    for (const { file } of workflows)
      if (file !== 'build.yml')
        expect(withoutStep(readFileSync(`${DIR}/${file}`, 'utf-8'), SIGNATURES), file).not.toMatch(
          /anchore\/syft|download-syft/,
        );
    for (const id of GRAPH) {
      const job = jobs[id];
      const own = (job?.steps ?? []).find((step) => step.with?.ref === expression('job.workflow_sha'));
      expect(String(own?.with?.['sparse-checkout']), id).toContain(SYFT_PIN);
      const runs = (job?.steps ?? []).map((step) => step.run ?? '').join('\n');
      expect(runs, id).toContain(`factory/${SYFT_PIN}`);
    }
  });

  it("gives build.yml's Syft the image its pin names, and fails on any pin but one of Syft's image by version and digest", () => {
    const step = read('build.yml').jobs['syft-image']?.steps?.find((s) => s.id === 'pin');
    const dir = mkdtempSync(join(tmpdir(), 'syft-pin-'));
    const image = (dockerfile: string) => {
      const pin = join(dir, 'Dockerfile');
      const output = join(dir, 'output');
      writeFileSync(pin, dockerfile);
      writeFileSync(output, '');
      try {
        execFileSync('bash', ['-e', '-c', step?.run ?? 'exit 1'], {
          env: { PATH: process.env.PATH, PIN: pin, GITHUB_OUTPUT: output },
          stdio: 'pipe',
        });
      } catch {
        return undefined;
      }
      const read = /^image=(.*)$/m.exec(readFileSync(output, 'utf-8'))?.[1];
      // The dependency graph's reader (graph.ts) takes the same image from any pin this one takes.
      if (read) expect(syftPin(dockerfile)?.[1], dockerfile).toBe(read);
      return read;
    };
    try {
      const pinned = syftPin(readFileSync(SYFT_PIN, 'utf-8'))?.[1];
      expect(image(readFileSync(SYFT_PIN, 'utf-8'))).toBe(pinned);
      const digest = `sha256:${'a'.repeat(64)}`;
      expect(image(`# a comment\nFROM ghcr.io/anchore/syft:v1.57.1@${digest}\n`)).toBe(
        `ghcr.io/anchore/syft:v1.57.1@${digest}`,
      );
      for (const bad of [
        `FROM ghcr.io/anchore/syft:v1.57.1\n`,
        `FROM ghcr.io/anchore/syft@${digest}\n`,
        `FROM ghcr.io/anchore/syft:latest@${digest}\n`,
        `FROM ghcr.io/anchore/syft:1.57.1@${digest}\n`,
        `FROM ghcr.io/evil/syft:v1.57.1@${digest}\n`,
        `FROM ghcr.io/anchore/syft:v1.57.1@${digest} AS x\n`,
        `FROM ghcr.io/anchore/syft:v1.57.1@${digest}\nFROM ghcr.io/anchore/syft:v1.54.0@${digest}\n`,
        `FROM ghcr.io/anchore/syft:v1.57.1-rc1@${digest}\n`,
        `FROM ghcr.io/anchore/syft:v1.57.1@sha256:${'a'.repeat(63)}\n`,
        '',
      ])
        expect(image(bad), bad).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('platform.yml', () => {
  const workflow = read('platform.yml');
  const jobs = workflow.jobs;

  function refuses(job: string, event: string) {
    const step = jobs[job]?.steps?.[0];
    expect(step?.name, job).toBe('Refuse a privileged context');
    try {
      execFileSync('bash', ['-e', '-c', step?.run ?? 'exit 1'], {
        env: { PATH: process.env.PATH, GITHUB_EVENT_NAME: event },
        stdio: 'pipe',
      });
      return false;
    } catch {
      return true;
    }
  }

  it('runs on a pull request and the merge queue’s commit alone, and refuses any other event in each job', () => {
    expect(triggers(workflow).sort()).toEqual(['merge_group', 'pull_request']);
    for (const job of Object.keys(jobs)) {
      for (const event of ['pull_request', 'merge_group']) expect(refuses(job, event), `${job} ${event}`).toBe(false);
      for (const event of [
        'push',
        'pull_request_target',
        'workflow_run',
        'workflow_dispatch',
        'schedule',
        'issue_comment',
      ])
        expect(refuses(job, event), `${job} ${event}`).toBe(true);
    }
  });

  it('gives the cluster a read of the contents alone, and the job that decides a read of the queue’s pull request', () => {
    expect(workflow.permissions).toEqual({});
    expect(Object.keys(jobs).sort()).toEqual(['platform', 'which']);
    expect(jobs.platform?.permissions).toEqual({ contents: 'read' });
    expect(jobs.which?.permissions).toEqual({
      actions: 'read',
      checks: 'read',
      contents: 'read',
      'pull-requests': 'read',
    });
    for (const [id, job] of Object.entries(jobs)) {
      for (const step of (job.steps ?? []).filter((step) => step.uses?.startsWith('actions/checkout@')))
        expect(step.with?.['persist-credentials'], id).toBe(false);
      // No cache but mise's, which saves on main alone (scripts/toolchain.test.ts), where this never runs.
      expect(JSON.stringify(job).includes('actions/cache'), id).toBe(false);
    }
  });

  it('runs the cluster as check-kind.sh says, and makes it with make up at the commit it checks', () => {
    const decide = (jobs.which?.steps ?? []).map((step) => step.run ?? '').join('\n');
    expect(decide).toContain('scripts/check-kind.sh platform');
    expect(jobs.platform?.name).toBe('cluster from the change');
    // Skipped on `none` and `matched` alone: the job deciding failing, or saying anything else, makes the cluster.
    expect(jobs.platform?.if).toBe(
      expression(
        "!cancelled() && (needs.which.result != 'success' || (needs.which.outputs.platform != 'none' && needs.which.outputs.platform != 'matched'))",
      ),
    );
    const steps = jobs.platform?.steps ?? [];
    const make = steps.find((step) => /\bmake up REVISION=/.test(step.run ?? ''));
    expect(make?.run).toContain('make up REVISION="$REVISION" PLATFORM_CHECK=1');
    // Each third-party image from CI's copy where there is one, its own registry where not.
    expect(make?.run).toContain('K3D_REGISTRIES=deploy/k3d/ci-registries.yaml');
    expect((make as { env?: Record<string, string> } | undefined)?.env?.REVISION).toBe(expression('github.sha'));
    const runs = steps.map((step) => step.run ?? '').join('\n');
    // Watched, and stopped at the ceiling or on what waiting will not mend (scripts/platform-watch.test.ts).
    expect(make?.run).toContain('WATCHED=$make scripts/platform-watch.sh');
    expect(runs).toContain('make admission-ready');
    // The end: every pod running and ready, after the records, its findings kept beside the cluster's state.
    const names = steps.map((step) => step.name);
    const pods = steps.find((step) => step.run === 'scripts/platform-pods.sh') as
      | (Step & { env?: Record<string, string> })
      | undefined;
    expect(pods?.name).toBe('Every pod running and ready');
    expect((pods as { if?: string } | undefined)?.if).toBeUndefined();
    expect(pods?.env?.OUT).toBe(`${expression('runner.temp')}/measure/pods`);
    expect(names.indexOf('Every pod running and ready')).toBeGreaterThan(names.indexOf('Take the refusal records'));
    // Where the time went, on every outcome (scripts/platform-timeline.test.ts).
    const timeline = steps.find((step) => step.name === 'Where the time went');
    expect(timeline?.run).toContain('scripts/platform-timeline.sh');
    expect((timeline as { if?: string } | undefined)?.if).toBe(expression('always()'));
    expect(names.indexOf('Where the time went')).toBeGreaterThan(names.indexOf('Every pod running and ready'));
    // What the cluster showed, kept on every outcome but success, cancellation included, but a run the merge queue let
    // go, which the leftover report marks so, or one `Make the cluster`'s own limit stopped, and within a limit of its
    // own.
    const kept = steps.find((step) => step.with?.name === 'cluster');
    expect(kept?.uses).toMatch(/^actions\/upload-artifact@/);
    expect((kept as { if?: string } | undefined)?.if).toBe(
      expression("(failure() || cancelled()) && env.QUEUE_GONE != 'true' && env.PLATFORM_TIMED_OUT != 'true'"),
    );
    expect((kept as { 'timeout-minutes'?: number } | undefined)?.['timeout-minutes']).toBe(5);
    // Why the cluster did not come up, said by the step after it in its name, which GitHub keeps when a runner dies.
    const making = names.indexOf('Make the cluster');
    // A job stopped while the cluster hangs leaves the step too little time for the figures: the step after takes them.
    const stopped = steps[making + 1] as { name?: string; if?: string; run?: string } | undefined;
    expect(stopped?.name).toBe('Why it was stopped');
    // Its own time limit fails `Make the cluster` with no fault said, as a cancel does.
    expect(stopped?.if).toBe(
      expression(
        "(cancelled() || steps.node.outcome == 'failure' || steps.make.outcome == 'failure') && env.PLATFORM_FAULT == ''",
      ),
    );
    expect((stopped as { env?: Record<string, string> } | undefined)?.env?.WHY).toBe(
      expression("(steps.node.outcome == 'failure' || steps.make.outcome == 'failure') && 'timed out' || 'cancelled'"),
    );
    expect(stopped?.run).toContain('[ ! -e "$RUNNER_TEMP/queue-gone" ] || exit 0');
    // Said before the figures, so a step that runs out its own limit still skips the upload.
    const run = stopped?.run ?? '';
    expect(run).toContain(`[ "$WHY" != 'timed out' ] || echo "PLATFORM_TIMED_OUT=true" >> "$GITHUB_ENV"`);
    expect(run.indexOf('PLATFORM_TIMED_OUT=true')).toBeLessThan(run.indexOf('scripts/platform-fault.sh'));
    expect(stopped?.run).toContain('scripts/platform-fault.sh "$WHY" "$RUNNER_TEMP/measure"');
    expect(stopped?.run).toContain('PLATFORM_FAULT=$line');
    const why = steps[making + 2] as { name?: string; if?: string; run?: string } | undefined;
    expect(why?.name).toBe(`Why: ${expression('env.PLATFORM_FAULT')}`);
    expect(why?.if).toBe(expression("(failure() || cancelled()) && env.PLATFORM_FAULT != ''"));
    // A cluster that has not come up fails at the watch's 12-minute ceiling, or at the step's 15 if the watch is stuck
    // too, and the job ends at GitHub's 30 if the runner no longer answers.
    const limited = steps[making] as { id?: string; 'timeout-minutes'?: number } | undefined;
    expect(limited?.id).toBe('make');
    expect(limited?.['timeout-minutes']).toBe(15);
    expect((jobs.platform as { 'timeout-minutes'?: number } | undefined)?.['timeout-minutes']).toBe(30);
    expect(steps[making]?.run).toContain('SYNC_TIMEOUT=12m TIMEOUT=720');
    // Just before it, the node, and Argo CD's images pulled into it, within a limit of their own: a pull that hangs ends
    // there, not at the cluster's fifteen (scripts/platform-pull-first.test.ts). A failure of its own says why, as the
    // cluster's does.
    const node = steps[making - 1] as Step & { 'timeout-minutes'?: number };
    expect(node.id).toBe('node');
    // The limits nest: the script ends within its deadline, with three minutes of the step's left for making the node,
    // so the script, not the step's limit, names the image that did not pull; and the job's limit, which GitHub's
    // service keeps when the runner does not, holds three minutes of set-up, the node's, the cluster's and the
    // figures', so each step's own limit fires first.
    const pullFirst = readFileSync('scripts/platform-pull-first.sh', 'utf-8');
    const deadline = Number(/^deadline=\$\{DEADLINE:-(\d+)\}$/m.exec(pullFirst)?.[1]);
    expect(deadline).toBeGreaterThan(0);
    const limit = (step: unknown) => (step as { 'timeout-minutes'?: number } | undefined)?.['timeout-minutes'] ?? 0;
    expect(deadline + 3 * 60).toBeLessThanOrEqual(limit(node) * 60);
    const figures = steps[making + 1];
    expect(3 + limit(node) + limit(steps[making]) + limit(figures)).toBeLessThanOrEqual(limit(jobs.platform));
    expect(node.run).toContain(
      'make cluster-node K3D_REGISTRIES=deploy/k3d/ci-registries.yaml && scripts/platform-pull-first.sh',
    );
    expect(node.run).toContain('scripts/platform-fault.sh "node $status" "$RUNNER_TEMP/measure"');
    expect(node.run).toContain('echo "PLATFORM_FAULT=$line" >> "$GITHUB_ENV"');
    expect(steps[making]?.run).toContain('fault "make $status"');
    expect(steps[making]?.run).toContain('scripts/platform-fault.sh "$1" "$RUNNER_TEMP/measure"');
    expect(runs).not.toMatch(/get secrets?\b/);
    // Each record the scripts take, with its own script, uploaded beside what the change checks in.
    for (const file of readdirSync('deploy/test').filter((f) => f.endsWith('-refusals.json'))) {
      const name = file.replace(/-refusals\.json$/, '');
      expect(runs, file).toMatch(new RegExp(`\\b${name}\\b`));
    }
    expect(steps.some((step) => step.uses?.startsWith('actions/upload-artifact@'))).toBe(true);
  });

  it('gives make up none of the keys it reads from the Keychain, so the cluster opens and attempts nothing', () => {
    const keychain = [
      ...readFileSync('Makefile', 'utf-8').matchAll(/security find-generic-password -s ([a-z-]+)/g),
    ].map((m) => m[1]);
    expect(new Set(keychain)).toEqual(
      new Set([
        'typesafe-api-key',
        'anthropic-api-key',
        'factory-github-app-key',
        'pushover-app-token',
        'pushover-user-key',
      ]),
    );
    const make = (jobs.platform?.steps ?? []).find((step) => /\bmake up\b/.test(step.run ?? ''))?.run ?? '';
    // The variables make up would read in the Keychain's place, each unset, and none given anywhere in the job.
    const variables = [
      'TYPESAFE_API_KEY',
      'ANTHROPIC_API_KEY',
      'GITHUB_APP_PRIVATE_KEY',
      'PUSHOVER_APP_TOKEN',
      'PUSHOVER_USER_KEY',
    ];
    expect(make).toContain(`unset ${variables.join(' ')}`);
    const job = JSON.stringify(jobs.platform);
    for (const variable of variables) expect(job, variable).not.toMatch(new RegExp(`\\b${variable}=`));
    expect(job).not.toContain('secrets.');
  });
});

/**
 * Every module a file reaches through its relative imports, itself included, as paths from the repository's root: what
 * a sparse checkout that runs it must hold.
 */
function importClosure(start: string): Set<string> {
  const seen = new Set<string>();
  const walk = (file: string) => {
    // A quoted path the pattern takes for an import (a list of workflows, as pin-move-ran.ts keeps) is no module; a
    // module that is not there still fails the read below.
    if (seen.has(file) || !file.endsWith('.ts')) return;
    seen.add(file);
    const source = readFileSync(file, 'utf-8');
    for (const [, path] of source.matchAll(/^\s*(?:import|export)\b[^;]*?(?:from\s+)?'(\.[^']+)';?$/gm))
      walk(new URL(path ?? '', new URL(file, 'file:///r/')).pathname.slice(3));
  };
  walk(start);
  return seen;
}

/**
 * A script a workflow runs from a sparse checkout runs only if every module it imports was checked out beside it: a new
 * import fails here, not on a run of main's (as gates/counts.ts once did in the daily scan, imported through the
 * lockfile gate it reads a lockfile with).
 */
describe('every workflow’s sparse checkouts', () => {
  it('checks out, beside each script it runs with Node from a sparse checkout, every module that script imports', () => {
    const NODE = /\bnode\s+(?:--\S+\s+)*"?(?:\$GITHUB_WORKSPACE\/)?([\w./-]+\.ts)\b/g;
    let scripts = 0;
    for (const { file, workflow } of workflows) {
      for (const [id, job] of Object.entries(workflow.jobs ?? {})) {
        // Each checkout of the job by where it puts the files: '' for the workspace itself.
        const sparse = new Map<string, string[] | undefined>();
        for (const step of job.steps ?? []) {
          if (!step.uses?.startsWith('actions/checkout@')) continue;
          const list = step.with?.['sparse-checkout'];
          sparse.set(
            String(step.with?.path ?? ''),
            list === undefined
              ? undefined
              : String(list)
                  .split('\n')
                  .map((l) => l.trim())
                  .filter(Boolean),
          );
        }
        for (const step of job.steps ?? []) {
          for (const [, ran] of (step.run ?? '').matchAll(NODE)) {
            const at = [...sparse.keys()].find((path) => path && ran?.startsWith(`${path}/`)) ?? '';
            const list = sparse.get(at);
            // A whole checkout holds everything; a script of a checkout this job does not make is another's to hold.
            if (!sparse.has(at) || list === undefined) continue;
            scripts += 1;
            const script = at ? (ran ?? '').slice(at.length + 1) : (ran ?? '');
            const has = (path: string) =>
              list.some((entry) => (entry.endsWith('/') ? path.startsWith(entry) : path === entry));
            for (const module of importClosure(script))
              expect(has(module), `${file} ${id}: ${script} imports ${module}, which is not checked out`).toBe(true);
          }
        }
      }
    }
    // The gates', the daily scan's and the dependency graph's scripts, at least, are read here.
    expect(scripts).toBeGreaterThanOrEqual(10);
  });
});

/**
 * A script that decides by the two repositories' names (apps/factory/src/repositories.ts) reads them from the step's
 * environment: each step that runs one is given both of the caller's variables, so a copy that sets them is told its
 * own two, and the real two, which set neither, read the real names.
 */
describe('the two repositories’ names', () => {
  it('reach each step that runs a script reading them, from the caller’s variables', () => {
    const NODE = /\bnode\s+(?:--\S+\s+)*"?(?:\$GITHUB_WORKSPACE\/)?([\w./-]+\.ts)\b/g;
    const READER = 'apps/factory/src/repositories.ts';
    const ran: string[] = [];
    for (const { file, workflow } of workflows) {
      for (const [id, job] of Object.entries(workflow.jobs ?? {})) {
        for (const step of job.steps ?? []) {
          for (const [, script] of (step.run ?? '').matchAll(NODE)) {
            // A script of a checkout under a path of its own (`factory/…`) is that path's; one of a checkout of
            // another repository's (`scanned/…`, `base/…`) is none of this one's.
            const path = [script ?? '', (script ?? '').replace(/^[\w-]+\//, '')].find((p) => existsSync(p));
            if (!path || !importClosure(path).has(READER)) continue;
            ran.push(`${file} ${id}: ${path}`);
            const env = (step as { env?: Record<string, unknown> }).env ?? {};
            expect(env.FACTORY_REPOSITORY, `${file} ${id}: ${path}`).toBe(expression('vars.FACTORY_REPOSITORY'));
            expect(env.APP_REPOSITORY, `${file} ${id}: ${path}`).toBe(expression('vars.APP_REPOSITORY'));
          }
        }
      }
    }
    // The review gate's three, the daily scan's, the dependency graph's and the drift check's, at least.
    expect(ran.length, ran.join('\n')).toBeGreaterThanOrEqual(10);
  });
});
