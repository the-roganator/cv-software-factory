/**
 * What GitHub works out of an event before it starts anything: the ref and the commit its workflows run at (whose
 * workflow files are read), the commit their checks are posted on, who acted, and the files it changes; and whether a
 * workflow's `on:` starts on it, with its types and its branch, tag, path and workflow filters.
 *
 * A pull request's workflows run on its merge commit, `refs/pull/<n>/merge`, as GitHub's do: one with no merge commit
 * (a conflict) starts nothing, as GitHub runs no `pull_request` workflow on it. A `schedule` and a `workflow_run` run on
 * the default branch's tip, a `merge_group` on the queue's commit, a `workflow_dispatch` on the ref it names. A push
 * whose head commit says `[skip ci]`, or another of GitHub's words for it, starts nothing (`skipsWorkflows`).
 */
import { type GitHubEvent, skipsWorkflows } from '../ports.ts';
import { passes, pathsPass } from './filters.ts';
import type { Bare } from './git.ts';
import type { Trigger, Workflow } from './workflow.ts';

/** An event, with what every workflow it starts shares. */
export interface Occasion {
  event: GitHubEvent;
  /** The payload's `action`, where it has one. */
  action: string | undefined;
  defaultBranch: string;
  /** `GITHUB_REF`. */
  ref: string;
  /** `GITHUB_SHA`: the commit the workflow files are read at, and checked out by default. */
  sha: string;
  /** The commit the run's checks are posted on, and the run's `head_sha`. */
  headSha: string;
  /** The run's `head_branch`. */
  headBranch: string;
  /** `GITHUB_HEAD_REF` and `GITHUB_BASE_REF`: a pull request's branches, empty for anything else. */
  headRef: string;
  baseRef: string;
  actor: string;
  /** The files the event changes, for a `paths` filter; undefined where GitHub cannot list them. */
  changed: string[] | undefined;
}

/** Why an event starts nothing at all, when it does not. */
export interface Nothing {
  nothing: string;
}

type Payload = Record<string, unknown>;
const get = (from: unknown, ...path: string[]): unknown => {
  let at = from;
  for (const key of path) at = at && typeof at === 'object' ? (at as Payload)[key] : undefined;
  return at;
};
const text = (from: unknown, ...path: string[]) => {
  const value = get(from, ...path);
  return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';
};
const ZEROS = /^0+$/;
const branchOf = (ref: string) => ref.replace(/^refs\/heads\//, '');

/** Works out an event's ref, commit and changes from its payload and the repository. */
export async function occasion(event: GitHubEvent, bare: Bare): Promise<Occasion | Nothing> {
  const payload = event.payload;
  const defaultBranch = text(payload, 'repository', 'default_branch') || (await bare.defaultBranch());
  const actor = text(payload, 'sender', 'login');
  const action = text(payload, 'action') || undefined;
  const base = { event, action, defaultBranch, actor, headRef: '', baseRef: '', changed: undefined };
  const tip = async () => {
    const sha = await bare.resolve(`refs/heads/${defaultBranch}`);
    if (!sha) return { nothing: `the default branch ${defaultBranch} has no commit` };
    return { ...base, ref: `refs/heads/${defaultBranch}`, sha, headSha: sha, headBranch: defaultBranch };
  };
  switch (event.name) {
    case 'push': {
      const ref = text(payload, 'ref');
      const after = text(payload, 'after');
      const before = text(payload, 'before');
      if (!ref || !after) return { nothing: 'a push names no ref or commit' };
      if (ZEROS.test(after)) return { nothing: `${ref} was deleted` };
      const message = text(payload, 'head_commit', 'message') || ((await bare.message(after)) ?? '');
      if (skipsWorkflows(message)) return { nothing: `its head commit ${after.slice(0, 7)} asks to skip workflows` };
      // A new branch is compared with nothing GitHub can list, so a `paths` filter lets it through.
      const changed = before && !ZEROS.test(before) ? await bare.changed(before, after) : undefined;
      return { ...base, ref, sha: after, headSha: after, headBranch: branchOf(ref), changed };
    }
    case 'pull_request':
    case 'pull_request_review': {
      const number = text(payload, 'pull_request', 'number') || text(payload, 'number');
      const head = text(payload, 'pull_request', 'head', 'sha');
      const baseSha = text(payload, 'pull_request', 'base', 'sha');
      const ref = `refs/pull/${number}/merge`;
      const merge = (await bare.resolve(ref)) ?? (text(payload, 'pull_request', 'merge_commit_sha') || undefined);
      if (!number || !head) return { nothing: 'the event names no pull request' };
      if (!merge || !(await bare.resolve(merge))) {
        return { nothing: `pull request #${number} has no merge commit, as when it conflicts with its base` };
      }
      const changed = baseSha ? await bare.changedSince(baseSha, head) : undefined;
      return {
        ...base,
        ref,
        sha: merge,
        headSha: head,
        headBranch: text(payload, 'pull_request', 'head', 'ref'),
        headRef: text(payload, 'pull_request', 'head', 'ref'),
        baseRef: text(payload, 'pull_request', 'base', 'ref'),
        changed,
      };
    }
    case 'merge_group': {
      const ref = text(payload, 'merge_group', 'head_ref');
      const sha = text(payload, 'merge_group', 'head_sha');
      if (!ref || !sha) return { nothing: 'the merge group names no branch or commit' };
      return { ...base, ref, sha, headSha: sha, headBranch: branchOf(ref) };
    }
    case 'workflow_dispatch': {
      const ref = text(payload, 'ref') || `refs/heads/${defaultBranch}`;
      const sha = await bare.resolve(ref);
      if (!sha) return { nothing: `${ref} has no commit` };
      return { ...base, ref, sha, headSha: sha, headBranch: branchOf(ref) };
    }
    case 'schedule':
    case 'workflow_run':
    case 'issue_comment':
      return tip();
  }
}

/** The `on:` entry an event matches in a workflow, or undefined when the workflow does not start on it. */
export function starts(workflow: Workflow, occasion: Occasion): Trigger | undefined {
  const { event } = occasion;
  const trigger = workflow.on.get(event.name);
  if (!trigger) return undefined;
  const typed = (fallback: string[] | undefined) => {
    const types = trigger.types ?? fallback;
    return !types || (occasion.action !== undefined && types.includes(occasion.action));
  };
  switch (event.name) {
    case 'push': {
      const isTag = occasion.ref.startsWith('refs/tags/');
      const name = occasion.ref.replace(/^refs\/(heads|tags)\//, '');
      const branchFiltered = trigger.branches !== undefined || trigger.branchesIgnore !== undefined;
      const tagFiltered = trigger.tags !== undefined || trigger.tagsIgnore !== undefined;
      if (isTag) {
        if (branchFiltered && !tagFiltered) return undefined;
        if (!passes(name, trigger.tags, trigger.tagsIgnore)) return undefined;
        return trigger;
      }
      if (tagFiltered && !branchFiltered) return undefined;
      if (!passes(name, trigger.branches, trigger.branchesIgnore)) return undefined;
      return pathsPass(occasion.changed, trigger.paths, trigger.pathsIgnore) ? trigger : undefined;
    }
    case 'pull_request': {
      if (!typed(['opened', 'synchronize', 'reopened'])) return undefined;
      if (!passes(occasion.baseRef, trigger.branches, trigger.branchesIgnore)) return undefined;
      return pathsPass(occasion.changed, trigger.paths, trigger.pathsIgnore) ? trigger : undefined;
    }
    case 'pull_request_review':
      return typed(undefined) ? trigger : undefined;
    case 'merge_group':
      return typed(['checks_requested']) ? trigger : undefined;
    case 'workflow_run': {
      if (!typed(undefined)) return undefined;
      const name = text(event.payload, 'workflow_run', 'name') || text(event.payload, 'workflow', 'name');
      if (trigger.workflows && !trigger.workflows.includes(name)) return undefined;
      const branch = text(event.payload, 'workflow_run', 'head_branch');
      return passes(branch, trigger.branches, trigger.branchesIgnore) ? trigger : undefined;
    }
    case 'workflow_dispatch': {
      const named = text(event.payload, 'workflow');
      return !named || named === workflow.file || named.endsWith(`/${workflow.file}`) ? trigger : undefined;
    }
    case 'schedule': {
      const cron = text(event.payload, 'schedule');
      return trigger.crons?.includes(cron) ? trigger : undefined;
    }
    case 'issue_comment':
      return typed(undefined) ? trigger : undefined;
  }
}
