/**
 * The runner against the repository's own workflows, as they stand: every one reads, every expression in it parses,
 * every step that runs for real uses a shell and an action the runner has and calls programs the simulation gives, and
 * every stub names a job that is there. A change to a workflow the runner cannot follow fails here, on the Mac, naming
 * the file, the line and what it lacks, before any scenario runs it.
 */
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: bash's own `${…}`, as a step's script writes it
import { accessSync, constants, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SCRATCH_COPY } from '../../../../../scripts/scratch-copy.ts';
import { WORK } from '../../bin/paths.ts';
import { bashFourOnly } from './bash.ts';
import { SHIMS } from './environment.ts';
import { MACHINE, PROGRAMS, programs } from './programs.ts';
import { STUBBED, stubRule } from './stubs.ts';
import { problems } from './support.ts';
import { MACHINE_TOOLS } from './systemd-run.ts';
import { readWorkflow, type Workflow } from './workflow.ts';

const ROOT = fileURLToPath(new URL('../../../../../', import.meta.url));
const WORKFLOWS = join(ROOT, '.github/workflows');
const workflows: Workflow[] = readdirSync(WORKFLOWS)
  .filter((name) => /\.ya?ml$/.test(name))
  .sort()
  .map((name) => readWorkflow(`.github/workflows/${name}`, readFileSync(join(WORKFLOWS, name), 'utf8')));
const byName = (name: string) => workflows.find((workflow) => workflow.file === `.github/workflows/${name}`);

/** The jobs patching stands on, which must run for real, never as a stub. */
const PATCHING: Record<string, string[]> = {
  'vulnerabilities.yml': ['coverage', 'scan', 'pins', 'prove'],
  'review.yml': ['move', 'review'],
  'pull-request.yml': ['title', 'requested'],
  'check.yml': ['lockfile-scan'],
  'app-gates.yml': ['lockfile-scan'],
};

describe('the runner against the repository’s workflows', () => {
  // A scratch copy's workflows carry the harness's set-ups (a job with a service, steps with programs of their own),
  // which are no part of the repository's: those the scenarios run are proven by running them.
  const own = it.skipIf(SCRATCH_COPY);

  own.each(workflows.map((workflow) => [workflow.file, workflow] as const))('can run %s', (_, workflow) => {
    expect(problems(workflow).map((problem) => problem.message)).toEqual([]);
  });

  own('knows where every program the steps that run for real call comes from', () => {
    const unknown: string[] = [];
    for (const workflow of workflows) {
      for (const job of workflow.jobs) {
        if (job.uses || stubRule(workflow.file, job.id)) continue;
        for (const step of job.steps) {
          if (!step.run) continue;
          for (const program of programs(step.run.value)) {
            if (!(program in PROGRAMS)) {
              unknown.push(`${step.run.where.file}:${step.run.where.line}: job \`${job.id}\` calls \`${program}\``);
            }
          }
        }
      }
    }
    expect(unknown).toEqual([]);
  });

  it('runs every job patching stands on for real', () => {
    for (const [file, jobs] of Object.entries(PATCHING)) {
      const workflow = byName(file);
      expect(workflow, file).toBeDefined();
      for (const id of jobs) {
        expect(
          workflow?.jobs.some((job) => job.id === id),
          `${file} has no job ${id}`,
        ).toBe(true);
        expect(stubRule(`.github/workflows/${file}`, id), `${file}'s ${id} is stubbed`).toBeUndefined();
      }
    }
  });

  it('stubs only jobs that are there, each with its reason', () => {
    for (const rule of STUBBED) {
      expect(rule.reason.length).toBeGreaterThan(20);
      const workflow = byName(rule.workflow);
      expect(workflow, `${rule.workflow} is stubbed but is no workflow here`).toBeDefined();
      if (rule.jobs === '*') continue;
      for (const id of rule.jobs) {
        expect(
          workflow?.jobs.some((job) => job.id === id),
          `${rule.workflow}'s stubbed job ${id} is not there`,
        ).toBe(true);
      }
    }
  });

  it('runs no step for real that needs a bash later than the Mac’s 3.2, here or in the app’s baseline', () => {
    const app = join(WORK, 'app', '.github/workflows');
    const theirs: Workflow[] = existsSync(app)
      ? readdirSync(app)
          .filter((name) => /\.ya?ml$/.test(name))
          .map((name) => readWorkflow(`.github/workflows/${name}`, readFileSync(join(app, name), 'utf8')))
      : [];
    const later: string[] = [];
    for (const workflow of [...workflows, ...theirs]) {
      for (const job of workflow.jobs) {
        if (job.uses || stubRule(workflow.file, job.id)) continue;
        for (const step of job.steps) {
          if (!step.run || (step.shell && !/bash/.test(step.shell.value))) continue;
          for (const what of bashFourOnly(step.run.value))
            later.push(`${step.run.where.file}:${step.run.where.line}: job \`${job.id}\` uses ${what}`);
        }
      }
    }
    expect(later).toEqual([]);
  });

  it('runs the two scripts of a job that holds a secret on the Mac’s bash, with the machine’s programs they call', () => {
    for (const name of ['locked-tools.sh', 'sandbox.sh']) {
      const text = readFileSync(join(ROOT, 'scripts', name), 'utf8');
      expect(bashFourOnly(text), name).toEqual([]);
      // What the runner's `bash` stands the job's own folder in for, and systemd-run.ts after it.
      expect(text, name).toContain(MACHINE_TOOLS);
    }
    const machine = readdirSync(join(SHIMS, 'machine')).filter((name) => !name.startsWith('.'));
    expect(machine.sort()).toEqual(Object.keys(MACHINE).sort());
    for (const name of machine)
      expect(() => accessSync(join(SHIMS, 'machine', name), constants.X_OK), name).not.toThrow();
    const both = ['locked-tools.sh', 'sandbox.sh'].map((name) => readFileSync(join(ROOT, 'scripts', name), 'utf8'));
    for (const name of machine) expect(both.join('\n'), name).toMatch(new RegExp(`(^|[\\s(;|])${name}\\s`, 'm'));
  });

  it('installs, in every job with locked tools, only what the world has a stand-in for', () => {
    const known = ['cosign', 'crane', 'helm', 'kustomize', 'mise', 'node', 'pnpm', 'trivy', 'yq'];
    const asked = workflows.flatMap((workflow) =>
      workflow.jobs
        .filter((job) => !stubRule(workflow.file, job.id))
        .flatMap((job) =>
          job.steps.flatMap((step) => /\/?locked-tools\.sh ([\w ]+)/.exec(step.run?.value ?? '')?.[1] ?? []),
        ),
    );
    expect(asked.length).toBeGreaterThan(0);
    for (const tool of asked.flatMap((list) => list.split(' '))) expect(known).toContain(tool);
  });

  it('has the shims the steps call', () => {
    for (const [program, from] of Object.entries(PROGRAMS)) {
      if (from.startsWith('runner shim')) expect(() => accessSync(join(SHIMS, program), constants.X_OK)).not.toThrow();
    }
  });
});

describe('reading the programs a step calls', () => {
  it.each([
    ['echo hi', ['echo']],
    ['FOO=bar node x.ts | jq .a && git log', ['node', 'jq', 'git']],
    ['version=$(node a.ts --v)\ncd factory\nmise exec "pnpm@$version" -- node b.ts', ['node', 'cd', 'mise']],
    ['case "$X" in\n  a | b) ;;\n  c) exit 1 ;;\nesac', ['exit']],
    ['if [ -f x ]; then\n  cp a b\nfi', ['[', 'cp']],
    ['cat <<EOF\nnot a command\nEOF\nrm x', ['cat', 'rm']],
    ['echo "today $(date -u +%F)"', ['echo', 'date']],
    ['scripts/check.sh\n# a comment\n./x', []],
    ['echo ${{ inputs.word }} | gh api x', ['echo', 'gh']],
  ])('reads %j', (script, expected) => {
    expect([...programs(script)].sort()).toEqual([...expected].sort());
  });
});

describe('reading what a script needs of bash 4 or later', () => {
  it.each([
    ['declare -A seen=()', 'an associative array'],
    ['mapfile -t lines < file', '`mapfile`'],
    ['echo "${name,,}"', 'a case change'],
    ['echo "${name@Q}"', 'a transformation'],
    ['make 2>&1 |& tee log', '`|&`'],
    ['echo "${parts[-1]}"', 'a negative subscript'],
    ['[[ -v GITHUB_TOKEN ]] && echo yes', '`-v`'],
    ['shopt -s globstar', 'globstar'],
  ])('refuses %j', (script, what) => {
    expect(bashFourOnly(script).join(' ')).toContain(what);
  });

  it.each([
    ['[[ "$QUEUE_BRANCH" =~ ^gh-readonly-queue/main/pr-([0-9]+)- ]] && echo "${BASH_REMATCH[1]}"'],
    ['any_length=()\nnode x.ts "${any_length[@]}"'],
    ['echo "${HOST//./\\\\.}" "${GITHUB_REPOSITORY%/*}" "${said#* }" "${#list[@]}"'],
    ['# declare -A in a comment\necho fine'],
    ['for i in {1..3}; do echo "$i"; done'],
  ])('lets %j through, as bash 3.2 runs it', (script) => {
    expect(bashFourOnly(script)).toEqual([]);
  });
});
