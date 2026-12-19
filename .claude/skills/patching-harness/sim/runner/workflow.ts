/**
 * A workflow file, read as GitHub reads it: its triggers, its jobs and their steps, each value kept with the line it is
 * on, so anything the runner cannot do is named by file and line. Every key GitHub's workflow syntax has is known here;
 * a key it does not have fails the read, as GitHub fails the file. A key GitHub has and the runner does not do (a job's
 * `container`, its `services`) is read, kept as `unsupported`, and refused only when the job's steps would run: a job
 * the runner stubs never needs it.
 */
import { isMap, isScalar, isSeq, LineCounter, type Node, parseDocument } from 'yaml';
import { type Where, WorkflowError } from './errors.ts';

/** A value of the file and where it is. */
export interface Located<T> {
  value: T;
  where: Where;
}

export type Permission = 'read' | 'write' | 'none';
/** `read-all`, `write-all`, or a scope for each permission; `{}` is none at all. */
export type Permissions = 'read-all' | 'write-all' | Record<string, Permission>;

export interface Concurrency {
  group: Located<string>;
  /** A boolean, or an expression that gives one. */
  cancelInProgress: Located<boolean | string>;
}

/** One event's entry under `on:`: its filters, as the file writes them. */
export interface Trigger {
  name: string;
  types?: string[] | undefined;
  branches?: string[] | undefined;
  branchesIgnore?: string[] | undefined;
  tags?: string[] | undefined;
  tagsIgnore?: string[] | undefined;
  paths?: string[] | undefined;
  pathsIgnore?: string[] | undefined;
  /** `workflow_run`'s workflows, by name. */
  workflows?: string[] | undefined;
  /** `schedule`'s crons. */
  crons?: string[] | undefined;
  /** `workflow_call`'s and `workflow_dispatch`'s inputs. */
  inputs?: Record<string, InputDeclaration> | undefined;
  /** `workflow_call`'s secrets. */
  secrets?: Record<string, { required: boolean }> | undefined;
  /** `workflow_call`'s outputs, each an expression over `jobs`. */
  outputs?: Record<string, Located<string>> | undefined;
  where: Where;
}

export interface InputDeclaration {
  type: 'string' | 'boolean' | 'number' | 'choice' | 'environment';
  required: boolean;
  default?: unknown | undefined;
  where: Where;
}

export interface Step {
  /** Its place in the job, from 0. */
  index: number;
  id?: string | undefined;
  name?: Located<string> | undefined;
  if?: Located<string> | undefined;
  run?: Located<string> | undefined;
  uses?: Located<string> | undefined;
  with: Record<string, Located<string>>;
  env: Record<string, Located<string>>;
  shell?: Located<string> | undefined;
  workingDirectory?: Located<string> | undefined;
  continueOnError?: Located<boolean | string> | undefined;
  timeoutMinutes?: Located<number | string> | undefined;
  where: Where;
}

export interface Strategy {
  matrix: Located<unknown>;
  failFast: Located<boolean | string> | undefined;
  maxParallel: Located<number | string> | undefined;
}

export interface Job {
  id: string;
  name?: Located<string> | undefined;
  needs: string[];
  if?: Located<string> | undefined;
  runsOn?: Located<unknown> | undefined;
  permissions?: Permissions | undefined;
  environment?: Located<string> | undefined;
  concurrency?: Concurrency | undefined;
  outputs: Record<string, Located<string>>;
  env: Record<string, Located<string>>;
  defaults: Defaults;
  timeoutMinutes?: Located<number | string> | undefined;
  continueOnError?: Located<boolean | string> | undefined;
  strategy?: Strategy | undefined;
  steps: Step[];
  /** A reusable workflow the job calls: `owner/repo/.github/workflows/x.yml@ref`, or `./.github/workflows/x.yml`. */
  uses?: Located<string> | undefined;
  /** The called workflow's inputs, each as the file writes it (an expression's value may be any type). */
  with: Record<string, Located<unknown>>;
  secrets?: 'inherit' | Record<string, Located<string>> | undefined;
  /** Keys GitHub has that the runner does not do, refused when the job's steps would run. */
  unsupported: Located<string>[];
  where: Where;
}

export interface Defaults {
  shell?: Located<string> | undefined;
  workingDirectory?: Located<string> | undefined;
}

export interface Workflow {
  /** The file as the repository names it: `.github/workflows/x.yml`. */
  file: string;
  name: string;
  runName?: Located<string> | undefined;
  on: Map<string, Trigger>;
  permissions?: Permissions | undefined;
  env: Record<string, Located<string>>;
  defaults: Defaults;
  concurrency?: Concurrency | undefined;
  jobs: Job[];
}

/** Every event GitHub can start a workflow on: one not named here fails the read, as GitHub fails the file. */
const EVENTS = new Set([
  'branch_protection_rule',
  'check_run',
  'check_suite',
  'create',
  'delete',
  'deployment',
  'deployment_status',
  'discussion',
  'discussion_comment',
  'fork',
  'gollum',
  'image_version',
  'issue_comment',
  'issues',
  'label',
  'merge_group',
  'milestone',
  'page_build',
  'public',
  'pull_request',
  'pull_request_review',
  'pull_request_review_comment',
  'pull_request_target',
  'push',
  'registry_package',
  'release',
  'repository_dispatch',
  'schedule',
  'status',
  'watch',
  'workflow_call',
  'workflow_dispatch',
  'workflow_run',
]);

const WORKFLOW_KEYS = new Set(['name', 'run-name', 'on', 'permissions', 'env', 'defaults', 'concurrency', 'jobs']);
const JOB_KEYS = new Set([
  'name',
  'needs',
  'if',
  'runs-on',
  'permissions',
  'environment',
  'concurrency',
  'outputs',
  'env',
  'defaults',
  'timeout-minutes',
  'continue-on-error',
  'strategy',
  'steps',
  'uses',
  'with',
  'secrets',
  'container',
  'services',
  'snapshot',
]);
/** What GitHub's syntax has and the runner does not do: refused when the job's steps would run. */
const JOB_KEYS_UNSUPPORTED = new Set(['container', 'services', 'snapshot']);
const STEP_KEYS = new Set([
  'id',
  'name',
  'if',
  'run',
  'uses',
  'with',
  'env',
  'shell',
  'working-directory',
  'continue-on-error',
  'timeout-minutes',
]);
const TRIGGER_KEYS = new Set([
  'types',
  'branches',
  'branches-ignore',
  'tags',
  'tags-ignore',
  'paths',
  'paths-ignore',
  'workflows',
  'inputs',
  'secrets',
  'outputs',
]);
const PERMISSIONS = new Set([
  'actions',
  'attestations',
  'checks',
  'contents',
  'deployments',
  'discussions',
  'id-token',
  'issues',
  'models',
  'packages',
  'pages',
  'pull-requests',
  'repository-projects',
  'security-events',
  'statuses',
]);

/** Reads a workflow file. `file` is the path the repository gives it, which every error names. */
export function readWorkflow(file: string, text: string): Workflow {
  const lines = new LineCounter();
  const document = parseDocument(text, { lineCounter: lines, uniqueKeys: true });
  const at = (node: Node | null | undefined): Where => ({
    file,
    line: node?.range ? lines.linePos(node.range[0]).line : 1,
  });
  if (document.errors.length > 0) {
    const error = document.errors[0] as (typeof document.errors)[number];
    throw new WorkflowError({ file, line: error.linePos?.[0].line ?? 1 }, `not YAML GitHub reads: ${error.message}`);
  }
  const root = document.contents;
  if (!isMap(root)) throw new WorkflowError(at(root), 'a workflow is a mapping');

  const fail = (node: Node | null | undefined, message: string): never => {
    throw new WorkflowError(at(node), message);
  };
  /** The pairs of a mapping, by key, each key checked against the ones this place may have. */
  const entries = (node: Node | null | undefined, allowed: Set<string> | undefined, what: string) => {
    if (!isMap(node)) return fail(node, `${what} is a mapping`);
    const out = new Map<string, { key: Node; value: Node | null }>();
    for (const pair of node.items) {
      const key = pair.key as Node;
      if (!isScalar(key)) fail(key, `${what} has a key that is not a name`);
      const name = String((key as { value: unknown }).value);
      if (allowed && !allowed.has(name)) fail(key, `${what} has \`${name}\`, which GitHub's workflow syntax does not`);
      out.set(name, { key, value: pair.value as Node | null });
    }
    return out;
  };
  const scalar = (node: Node | null | undefined, what: string): string | number | boolean | null => {
    if (node === null || node === undefined) return null;
    if (!isScalar(node)) return fail(node, `${what} is a single value`);
    const value = node.value;
    if (value !== null && typeof value === 'object') return fail(node, `${what} is a single value`);
    return value as string | number | boolean | null;
  };
  const text1 = (node: Node | null | undefined, what: string): Located<string> => {
    const value = scalar(node, what);
    return { value: value === null ? '' : String(value), where: at(node) };
  };
  const strings = (node: Node | null | undefined, what: string): string[] => {
    if (isSeq(node)) return node.items.map((item) => text1(item as Node, what).value);
    return [text1(node, what).value];
  };
  /** A plain value, sequences and mappings included, as JSON would hold it: a matrix, a `with:` of a call. */
  const plain = (node: Node | null | undefined): unknown => (node ? node.toJSON() : null);
  const env = (node: Node | null | undefined, what: string): Record<string, Located<string>> => {
    if (node === null || node === undefined) return {};
    if (isScalar(node)) fail(node, `${what} as one expression is not done by the runner`);
    const out: Record<string, Located<string>> = {};
    for (const [name, { value }] of entries(node, undefined, what)) out[name] = text1(value, `${what}.${name}`);
    return out;
  };
  const boolOrExpression = (node: Node | null | undefined, what: string): Located<boolean | string> => {
    const value = scalar(node, what);
    if (typeof value === 'boolean') return { value, where: at(node) };
    if (typeof value === 'string') return { value, where: at(node) };
    return fail(node, `${what} is true, false or an expression`);
  };
  const numberOrExpression = (node: Node | null | undefined, what: string): Located<number | string> => {
    const value = scalar(node, what);
    if (typeof value === 'number' || typeof value === 'string') return { value, where: at(node) };
    return fail(node, `${what} is a number or an expression`);
  };
  const permissions = (node: Node | null | undefined, what: string): Permissions => {
    if (isScalar(node)) {
      const value = scalar(node, what);
      if (value === 'read-all' || value === 'write-all') return value;
      return fail(node, `${what} is read-all, write-all or a mapping`);
    }
    const out: Record<string, Permission> = {};
    for (const [name, { key, value }] of entries(node, undefined, what)) {
      if (!PERMISSIONS.has(name)) fail(key, `${what} names \`${name}\`, which is no permission GitHub has`);
      const level = scalar(value, `${what}.${name}`);
      if (level !== 'read' && level !== 'write' && level !== 'none')
        fail(value, `${what}.${name} is read, write or none`);
      out[name] = level as Permission;
    }
    return out;
  };
  const concurrency = (node: Node | null | undefined, what: string): Concurrency => {
    if (isScalar(node)) return { group: text1(node, what), cancelInProgress: { value: false, where: at(node) } };
    const map = entries(node, new Set(['group', 'cancel-in-progress']), what);
    const group = map.get('group');
    if (!group) return fail(node, `${what} names no group`);
    const cancel = map.get('cancel-in-progress');
    return {
      group: text1(group.value, `${what}.group`),
      cancelInProgress: cancel
        ? boolOrExpression(cancel.value, `${what}.cancel-in-progress`)
        : { value: false, where: at(node) },
    };
  };
  const defaults = (node: Node | null | undefined, what: string): Defaults => {
    if (node === null || node === undefined) return {};
    const map = entries(node, new Set(['run']), what);
    const run = map.get('run');
    if (!run) return {};
    const runs = entries(run.value, new Set(['shell', 'working-directory']), `${what}.run`);
    const shell = runs.get('shell');
    const directory = runs.get('working-directory');
    return {
      shell: shell ? text1(shell.value, `${what}.run.shell`) : undefined,
      workingDirectory: directory ? text1(directory.value, `${what}.run.working-directory`) : undefined,
    };
  };
  const inputs = (node: Node | null | undefined, what: string): Record<string, InputDeclaration> => {
    const out: Record<string, InputDeclaration> = {};
    if (node === null || node === undefined) return out;
    for (const [name, { key, value }] of entries(node, undefined, what)) {
      const declared = value
        ? entries(value, new Set(['description', 'type', 'required', 'default', 'options']), `${what}.${name}`)
        : new Map();
      const type = declared.get('type') ? scalar(declared.get('type')?.value, `${what}.${name}.type`) : 'string';
      if (!['string', 'boolean', 'number', 'choice', 'environment'].includes(String(type))) {
        fail(key, `${what}.${name} has the type \`${type}\`, which GitHub does not`);
      }
      const required = declared.get('required');
      const fallback = declared.get('default');
      out[name] = {
        type: type as InputDeclaration['type'],
        required: required ? scalar(required.value, `${what}.${name}.required`) === true : false,
        default: fallback ? plain(fallback.value) : undefined,
        where: at(key),
      };
    }
    return out;
  };
  const trigger = (name: string, key: Node, node: Node | null | undefined): Trigger => {
    const where = at(key);
    if (!EVENTS.has(name)) fail(key, `\`on\` names \`${name}\`, which is no event GitHub starts a workflow on`);
    const out: Trigger = { name, where };
    if (name === 'schedule') {
      if (!isSeq(node)) return fail(node ?? key, '`on.schedule` is a list of crons');
      out.crons = node.items.map((item) => {
        const cron = entries(item as Node, new Set(['cron']), '`on.schedule`').get('cron');
        if (!cron) return fail(item as Node, '`on.schedule` has an entry with no cron');
        return text1(cron.value, '`on.schedule.cron`').value;
      });
      return out;
    }
    if (node === null || node === undefined || (isScalar(node) && node.value === null)) return out;
    const map = entries(node, TRIGGER_KEYS, `\`on.${name}\``);
    const list = (key: string) => {
      const entry = map.get(key);
      return entry ? strings(entry.value, `\`on.${name}.${key}\``) : undefined;
    };
    out.types = list('types');
    out.branches = list('branches');
    out.branchesIgnore = list('branches-ignore');
    out.tags = list('tags');
    out.tagsIgnore = list('tags-ignore');
    out.paths = list('paths');
    out.pathsIgnore = list('paths-ignore');
    out.workflows = list('workflows');
    if (map.has('inputs')) out.inputs = inputs(map.get('inputs')?.value, `\`on.${name}.inputs\``);
    if (map.has('secrets')) {
      out.secrets = {};
      const secrets = map.get('secrets')?.value;
      if (secrets) {
        for (const [secret, { value }] of entries(secrets, undefined, `\`on.${name}.secrets\``)) {
          const declared = value
            ? entries(value, new Set(['description', 'required']), `\`on.${name}.secrets.${secret}\``)
            : new Map();
          out.secrets[secret] = { required: scalar(declared.get('required')?.value, 'required') === true };
        }
      }
    }
    if (map.has('outputs')) {
      out.outputs = {};
      const outputs = map.get('outputs')?.value;
      if (outputs) {
        for (const [output, { value }] of entries(outputs, undefined, `\`on.${name}.outputs\``)) {
          const declared = entries(value, new Set(['description', 'value']), `\`on.${name}.outputs.${output}\``);
          const expression = declared.get('value');
          if (!expression) fail(value, `\`on.${name}.outputs.${output}\` has no value`);
          out.outputs[output] = text1(expression?.value, `\`on.${name}.outputs.${output}.value\``);
        }
      }
    }
    return out;
  };
  const triggers = (node: Node | null | undefined): Map<string, Trigger> => {
    const out = new Map<string, Trigger>();
    if (isScalar(node)) {
      const name = String(node.value);
      out.set(name, trigger(name, node, null));
    } else if (isSeq(node)) {
      for (const item of node.items) {
        const name = text1(item as Node, '`on`').value;
        out.set(name, trigger(name, item as Node, null));
      }
    } else {
      for (const [name, { key, value }] of entries(node, undefined, '`on`')) out.set(name, trigger(name, key, value));
    }
    return out;
  };
  const step = (node: Node, index: number, job: string): Step => {
    const what = `job \`${job}\`'s step ${index + 1}`;
    const map = entries(node, STEP_KEYS, what);
    const get = (key: string) => map.get(key)?.value;
    const has = (key: string) => map.has(key);
    if (has('run') === has('uses'))
      fail(node, `${what} has ${has('run') ? 'both `run` and' : 'neither `run` nor'} \`uses\``);
    const withs: Record<string, Located<string>> = {};
    if (get('with')) {
      for (const [name, { value }] of entries(get('with'), undefined, `${what}'s \`with\``)) {
        withs[name] = text1(value, `${what}'s \`with.${name}\``);
      }
    }
    return {
      index,
      id: has('id') ? text1(get('id'), `${what}'s id`).value : undefined,
      name: has('name') ? text1(get('name'), `${what}'s name`) : undefined,
      if: has('if') ? text1(get('if'), `${what}'s if`) : undefined,
      run: has('run') ? text1(get('run'), `${what}'s run`) : undefined,
      uses: has('uses') ? text1(get('uses'), `${what}'s uses`) : undefined,
      with: withs,
      env: env(get('env'), `${what}'s env`),
      shell: has('shell') ? text1(get('shell'), `${what}'s shell`) : undefined,
      workingDirectory: has('working-directory')
        ? text1(get('working-directory'), `${what}'s working-directory`)
        : undefined,
      continueOnError: has('continue-on-error')
        ? boolOrExpression(get('continue-on-error'), `${what}'s continue-on-error`)
        : undefined,
      timeoutMinutes: has('timeout-minutes')
        ? numberOrExpression(get('timeout-minutes'), `${what}'s timeout-minutes`)
        : undefined,
      where: at(node),
    };
  };
  const job = (id: string, key: Node, node: Node | null): Job => {
    const what = `job \`${id}\``;
    const map = entries(node, JOB_KEYS, what);
    const get = (name: string) => map.get(name)?.value;
    const has = (name: string) => map.has(name);
    const uses = has('uses') ? text1(get('uses'), `${what}'s uses`) : undefined;
    if (uses && has('steps')) fail(key, `${what} has both \`uses\` and \`steps\``);
    if (!uses && !has('steps')) fail(key, `${what} has neither \`uses\` nor \`steps\``);
    const steps = get('steps');
    if (has('steps') && !isSeq(steps)) fail(steps, `${what}'s steps are a list`);
    const withs: Record<string, Located<unknown>> = {};
    if (get('with')) {
      for (const [name, { value }] of entries(get('with'), undefined, `${what}'s \`with\``)) {
        withs[name] = { value: plain(value), where: at(value) };
      }
    }
    let secrets: Job['secrets'];
    const secretsNode = get('secrets');
    if (has('secrets')) {
      if (isScalar(secretsNode) && secretsNode.value === 'inherit') secrets = 'inherit';
      else {
        secrets = {};
        for (const [name, { value }] of entries(secretsNode, undefined, `${what}'s secrets`)) {
          secrets[name] = text1(value, `${what}'s secrets.${name}`);
        }
      }
    }
    const outputs: Record<string, Located<string>> = {};
    if (get('outputs')) {
      for (const [name, { value }] of entries(get('outputs'), undefined, `${what}'s outputs`)) {
        outputs[name] = text1(value, `${what}'s outputs.${name}`);
      }
    }
    let strategy: Strategy | undefined;
    if (has('strategy')) {
      const parts = entries(get('strategy'), new Set(['matrix', 'fail-fast', 'max-parallel']), `${what}'s strategy`);
      const matrix = parts.get('matrix');
      if (!matrix) fail(get('strategy'), `${what}'s strategy has no matrix`);
      const failFast = parts.get('fail-fast');
      const maxParallel = parts.get('max-parallel');
      strategy = {
        matrix: { value: plain(matrix?.value), where: at(matrix?.value) },
        failFast: failFast ? boolOrExpression(failFast.value, `${what}'s fail-fast`) : undefined,
        maxParallel: maxParallel ? numberOrExpression(maxParallel.value, `${what}'s max-parallel`) : undefined,
      };
    }
    let environment: Located<string> | undefined;
    if (has('environment')) {
      const node = get('environment');
      if (isMap(node)) {
        const named = entries(node, new Set(['name', 'url', 'deployment']), `${what}'s environment`).get('name');
        if (!named) fail(node, `${what}'s environment has no name`);
        environment = text1(named?.value, `${what}'s environment.name`);
      } else environment = text1(node, `${what}'s environment`);
    }
    return {
      id,
      name: has('name') ? text1(get('name'), `${what}'s name`) : undefined,
      needs: has('needs') ? strings(get('needs'), `${what}'s needs`) : [],
      if: has('if') ? text1(get('if'), `${what}'s if`) : undefined,
      runsOn: has('runs-on') ? { value: plain(get('runs-on')), where: at(get('runs-on')) } : undefined,
      permissions: has('permissions') ? permissions(get('permissions'), `${what}'s permissions`) : undefined,
      environment,
      concurrency: has('concurrency') ? concurrency(get('concurrency'), `${what}'s concurrency`) : undefined,
      outputs,
      env: env(get('env'), `${what}'s env`),
      defaults: defaults(get('defaults'), `${what}'s defaults`),
      timeoutMinutes: has('timeout-minutes')
        ? numberOrExpression(get('timeout-minutes'), `${what}'s timeout-minutes`)
        : undefined,
      continueOnError: has('continue-on-error')
        ? boolOrExpression(get('continue-on-error'), `${what}'s continue-on-error`)
        : undefined,
      strategy,
      steps: isSeq(steps) ? steps.items.map((item, index) => step(item as Node, index, id)) : [],
      uses,
      with: withs,
      secrets,
      unsupported: [...map.entries()]
        .filter(([name]) => JOB_KEYS_UNSUPPORTED.has(name))
        .map(([name, { key }]) => ({ value: name, where: at(key) })),
      where: at(key),
    };
  };

  const top = entries(root, WORKFLOW_KEYS, 'the workflow');
  const on = top.get('on');
  if (!on) fail(root, 'the workflow has no `on`');
  const jobs = top.get('jobs');
  if (!jobs) fail(root, 'the workflow has no `jobs`');
  const workflow: Workflow = {
    file,
    name: top.has('name') ? text1(top.get('name')?.value, '`name`').value : file,
    runName: top.has('run-name') ? text1(top.get('run-name')?.value, '`run-name`') : undefined,
    on: triggers(on?.value),
    permissions: top.has('permissions') ? permissions(top.get('permissions')?.value, '`permissions`') : undefined,
    env: env(top.get('env')?.value, '`env`'),
    defaults: defaults(top.get('defaults')?.value, '`defaults`'),
    concurrency: top.has('concurrency') ? concurrency(top.get('concurrency')?.value, '`concurrency`') : undefined,
    jobs: [...entries(jobs?.value, undefined, '`jobs`')].map(([id, { key, value }]) => job(id, key, value)),
  };
  const ids = new Set(workflow.jobs.map((job) => job.id));
  for (const job of workflow.jobs) {
    for (const need of job.needs) {
      if (!ids.has(need))
        throw new WorkflowError(job.where, `job \`${job.id}\` needs \`${need}\`, which is no job here`);
    }
  }
  cycles(workflow);
  return workflow;
}

/** Refuses a cycle among the jobs' `needs`, as GitHub does. */
function cycles(workflow: Workflow) {
  const byId = new Map(workflow.jobs.map((job) => [job.id, job]));
  const done = new Set<string>();
  const visit = (id: string, path: string[]) => {
    if (path.includes(id)) {
      const job = byId.get(id) as Job;
      throw new WorkflowError(job.where, `jobs need each other in a cycle: ${[...path, id].join(' → ')}`);
    }
    if (done.has(id)) return;
    for (const need of byId.get(id)?.needs ?? []) visit(need, [...path, id]);
    done.add(id);
  };
  for (const job of workflow.jobs) visit(job.id, []);
}

/** The jobs every one of a job's needs leads back to: its ancestors, for the status functions. */
export function ancestors(workflow: Workflow, id: string): Set<string> {
  const byId = new Map(workflow.jobs.map((job) => [job.id, job]));
  const out = new Set<string>();
  const visit = (current: string) => {
    for (const need of byId.get(current)?.needs ?? []) {
      if (!out.has(need)) {
        out.add(need);
        visit(need);
      }
    }
  };
  visit(id);
  return out;
}

/** Each permission a token is given, from what a workflow and its job write: a job's own wins over its workflow's. */
export function scopes(permissions: Permissions | undefined): Record<string, Permission> {
  // GitHub's restricted default, which a repository of the-roganator's has: what a workflow that names none is given.
  if (permissions === undefined) return { contents: 'read', packages: 'read', metadata: 'read' };
  if (permissions === 'read-all' || permissions === 'write-all') {
    const level = permissions === 'read-all' ? 'read' : 'write';
    return Object.fromEntries([...PERMISSIONS, 'metadata'].map((name) => [name, level])) as Record<string, Permission>;
  }
  return { metadata: 'read', ...permissions };
}

/** What a called workflow's job may have: no more than its caller gave the job that calls it. */
export function narrowed(
  caller: Record<string, Permission>,
  called: Record<string, Permission>,
): Record<string, Permission> {
  const rank = { none: 0, read: 1, write: 2 } as const;
  const out: Record<string, Permission> = {};
  for (const name of new Set([...Object.keys(caller), ...Object.keys(called)])) {
    const a = caller[name] ?? 'none';
    const b = called[name] ?? 'none';
    out[name] = rank[a] <= rank[b] ? a : b;
  }
  return out;
}
