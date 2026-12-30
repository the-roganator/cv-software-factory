import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  DEPENDABOT_ACTIONS_PREFIX,
  FACTORY_PREFIX,
  PIN_NEXT_PREFIX,
  PIN_PREFIX,
  RED_TEAM_PREFIX,
} from '../apps/factory/src/github/branches.ts';
import { DEPLOYS, scratchBranch } from '../apps/factory/src/github/deploy-targets.ts';
import { REFUSAL_BRANCH } from '../apps/factory/src/github/refusal.ts';
import { branchFor } from '../apps/factory/src/line/agents/coder.ts';
import { APP_SLUG } from '../apps/factory/src/line/gates.ts';
import { REVIEW_CHECK as REVIEWER_CHECK } from '../apps/factory/src/line/review.ts';
import { SMOKE_BRANCH } from '../apps/factory/src/runners/smoke.ts';
import {
  APPS,
  AUTOMATION_BRANCHES,
  BRANCH_WRITERS,
  branches,
  branchPolicies,
  bypassesUsed,
  CODE_SCANNING,
  DRIFT_CHECK_ENVIRONMENT,
  ENVIRONMENTS,
  environment,
  environmentProblems,
  FORK_RUN_APPROVAL,
  forkApprovalProblems,
  GITHUB_ACTIONS,
  inOrderOf,
  KEY_BRANCH,
  MARTIN,
  MERGE_QUEUE,
  matches,
  PLATFORM_CHECK,
  REPOSITORIES,
  RETIRED,
  REVIEW_APP,
  REVIEW_ENVIRONMENT,
  reportLines,
  rules,
  rulesetProblems,
  rulesets,
  SCAN_STATE_ENVIRONMENT,
  tagMain,
} from './github-settings.ts';
import { QUEUE_BRANCH } from './review-gate.ts';
import { MARTIN as ROUTED_MARTIN } from './review-routing.ts';

const [checks] = Object.values(REPOSITORIES) as [string[]];
/** The parameters of one rule of a ruleset. */
const parametersOf = (ruleset: ReturnType<typeof rules>, type: string) =>
  (ruleset.rules.find((r) => r.type === type) as { parameters: Record<string, unknown> }).parameters;
const parameters = (type: string) => parametersOf(rules(checks), type);

describe('the ruleset on main (ADR 0014)', () => {
  it('requires the cluster check here, a job platform.yml runs on every pull request and on the queue’s commit', () => {
    expect(REPOSITORIES['the-roganator/cv-software-factory']).toContain(PLATFORM_CHECK);
    expect(REPOSITORIES['the-roganator/cv-worlds-worst-website']).not.toContain(PLATFORM_CHECK);
    const workflow = parse(readFileSync('.github/workflows/platform.yml', 'utf-8')) as {
      on: Record<string, unknown>;
      jobs: Record<string, { name?: string; if?: string }>;
    };
    expect(Object.keys(workflow.on)).toEqual(expect.arrayContaining(['pull_request', 'merge_group']));
    expect(Object.values(workflow.jobs).filter((job) => job.name === PLATFORM_CHECK)).toHaveLength(1);
  });

  it('lets nobody bypass the checks, signatures, history or queue', () => {
    for (const checks of Object.values(REPOSITORIES)) expect(rules(checks).bypass_actors).toEqual([]);
  });

  it('requires review from the review App alone, and every other check from GitHub Actions', () => {
    for (const checks of Object.values(REPOSITORIES)) {
      const required = parametersOf(rules(checks), 'required_status_checks').required_status_checks as {
        context: string;
        integration_id: number;
      }[];
      expect(required.filter((c) => c.context === 'review')).toEqual([
        { context: 'review', integration_id: REVIEW_APP },
      ]);
      expect(required.filter((c) => c.context !== 'review').map((c) => c.context)).toEqual(checks);
      expect(required.filter((c) => c.context !== 'review').every((c) => c.integration_id === 15368)).toBe(true);
    }
    expect(REVIEW_APP).toBe(5470762);
  });

  it('requires the lockfile scan in both repositories, as each reports it', () => {
    expect(REPOSITORIES['the-roganator/cv-software-factory']).toContain('lockfile scan');
    expect(REPOSITORIES['the-roganator/cv-worlds-worst-website']).toContain('gates / lockfile scan');
  });

  it("requires of the app's gates only jobs app-gates.yml names, as its gates job reports them", () => {
    const workflow = parse(readFileSync('.github/workflows/app-gates.yml', 'utf8')) as {
      jobs: Record<string, { name?: string }>;
    };
    const jobs = Object.values(workflow.jobs).map((job) => job.name);
    const gates = (REPOSITORIES['the-roganator/cv-worlds-worst-website'] ?? [])
      .filter((check) => check.startsWith('gates / '))
      .map((check) => check.slice('gates / '.length));
    expect(gates).toEqual(['journeys', 'test integrity', 'dependency review', 'image scan', 'lockfile scan']);
    for (const gate of gates) expect(jobs).toContain(gate);
  });

  it('merges through the queue, squashed, with no rule that a branch be up to date and no GitHub review rule', () => {
    expect(parameters('merge_queue')).toEqual(MERGE_QUEUE);
    expect(MERGE_QUEUE).toMatchObject({ merge_method: 'SQUASH', grouping_strategy: 'ALLGREEN' });
    expect(parameters('required_status_checks')).toMatchObject({ strict_required_status_checks_policy: false });
    expect(parameters('pull_request')).toMatchObject({
      required_approving_review_count: 0,
      require_code_owner_review: false,
      allowed_merge_methods: ['squash'],
    });
    expect(RETIRED).toEqual(['main: review']);
  });

  it("holds a merge in both repositories for CodeQL's analysis, and its new medium or higher security alerts or errors", () => {
    for (const checks of Object.values(REPOSITORIES)) {
      expect(parametersOf(rules(checks), 'code_scanning')).toEqual({
        code_scanning_tools: [
          { tool: 'CodeQL', security_alerts_threshold: 'medium_or_higher', alerts_threshold: 'errors' },
        ],
      });
    }
    expect(CODE_SCANNING).toEqual({
      tool: 'CodeQL',
      security_alerts_threshold: 'medium_or_higher',
      alerts_threshold: 'errors',
    });
  });

  it('takes the rules in any order GitHub sends them, and still sees one added elsewhere', () => {
    for (const checks of Object.values(REPOSITORIES)) {
      const wanted = rules(checks);
      const reversed = {
        ...structuredClone(wanted),
        bypass_actors: [],
        rules: structuredClone(wanted.rules).reverse(),
      };
      expect(rulesetProblems(reversed, wanted)).toEqual({ problems: [], unseen: [] });
      const added = { ...reversed, rules: [{ type: 'creation' }, ...reversed.rules] };
      expect(rulesetProblems(added, wanted).problems).toEqual(['ruleset "main" differs from this script\'s']);
      expect((inOrderOf(added, wanted.rules) as typeof wanted).rules.at(-1)).toEqual({ type: 'creation' });
    }
  });

  it('sees the code scanning rule missing, loosened, or given another tool as drift, in both repositories', () => {
    for (const checks of Object.values(REPOSITORIES)) codeScanningDrift(rules(checks));
  });

  function codeScanningDrift(wanted: ReturnType<typeof rules>) {
    const live = () => ({ ...structuredClone(wanted), bypass_actors: [] });
    expect(rulesetProblems(live(), wanted).problems).toEqual([]);
    const without = live();
    without.rules = without.rules.filter((r) => r.type !== 'code_scanning');
    expect(rulesetProblems(without, wanted).problems).toEqual(['ruleset "main" differs from this script\'s']);
    for (const change of [
      { security_alerts_threshold: 'high_or_higher' },
      { alerts_threshold: 'none' },
      { tool: 'Scorecard' },
    ]) {
      const loosened = live();
      const tools = parametersOf(loosened, 'code_scanning').code_scanning_tools as Record<string, string>[];
      Object.assign(tools[0] as Record<string, string>, change);
      expect(rulesetProblems(loosened, wanted).problems, JSON.stringify(change)).toEqual([
        'ruleset "main" differs from this script\'s',
      ]);
    }
    const another = live();
    (parametersOf(another, 'code_scanning').code_scanning_tools as unknown[]).push({ ...CODE_SCANNING, tool: 'Other' });
    expect(rulesetProblems(another, wanted).problems).toHaveLength(1);
  }

  it('lets no model decide a merge: no required check is the reviewer agent’s, or posted by the factory’s App', () => {
    expect(GITHUB_ACTIONS).toBe(15368);
    expect(APPS.factory.slug).toBe(APP_SLUG);
    for (const checks of Object.values(REPOSITORIES)) {
      const required = parametersOf(rules(checks), 'required_status_checks').required_status_checks as {
        context: string;
        integration_id: number;
      }[];
      expect(required.map((c) => c.context)).not.toContain(REVIEWER_CHECK);
      // Pinned to the app that must post it, so the factory's App's check run of the same name never stands in.
      for (const { integration_id } of required) {
        expect([GITHUB_ACTIONS, REVIEW_APP]).toContain(integration_id);
        expect(integration_id).not.toBe(APPS.factory.id);
      }
    }
  });

  it('sees drift: a bypass actor added in the browser, or a setting changed', () => {
    const wanted = rules(checks);
    const live = { ...wanted, id: 7, bypass_actors: [...wanted.bypass_actors], rules: structuredClone(wanted.rules) };
    expect(matches(live, wanted)).toBe(true);
    live.bypass_actors.push({ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'pull_request' } as never);
    expect(matches(live, wanted)).toBe(false);
    const changed = structuredClone(wanted);
    parametersOf(changed, 'required_status_checks').strict_required_status_checks_policy = true;
    expect(matches(changed, wanted)).toBe(false);
  });
});

describe('who may bypass a live ruleset', () => {
  const wanted = rules(checks);
  const bypasser = { actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' };

  it('passes when the list is there and empty', () => {
    expect(rulesetProblems({ ...structuredClone(wanted), id: 7, bypass_actors: [] }, wanted)).toEqual({
      problems: [],
      unseen: [],
    });
  });

  it('fails when the list is there and names anyone, whoever read it', () => {
    const live = { ...structuredClone(wanted), bypass_actors: [bypasser] };
    expect(rulesetProblems(live, wanted)).toEqual({ problems: ['ruleset "main" lets someone bypass it'], unseen: [] });
    // A list GitHub sends as something other than a list is not an empty one.
    expect(rulesetProblems({ ...structuredClone(wanted), bypass_actors: null }, wanted).problems).toEqual([
      'ruleset "main" lets someone bypass it',
    ]);
  });

  it('is unseen, never read as nobody, when GitHub leaves it out, and only then: the rest is still compared', () => {
    const { bypass_actors: _, ...live } = structuredClone(wanted);
    const { problems, unseen } = rulesetProblems(live, wanted);
    expect(problems).toEqual([]);
    expect(unseen).toHaveLength(1);
    expect(unseen[0]).toMatch(/cannot see who may bypass it/);
    expect(unseen[0]).toMatch(/make guardrails/);
    parametersOf(live as typeof wanted, 'pull_request').allowed_merge_methods = ['merge'];
    expect(rulesetProblems(live, wanted)).toEqual({ problems: ['ruleset "main" differs from this script\'s'], unseen });
  });
});

describe('the bypasses used, from the rulesets’ record of pushes', () => {
  const suite = {
    actor_name: 'mrogan',
    ref: 'refs/heads/main',
    after_sha: '22bcfa0c64f8702b2f2ae4a2443103589be54707',
    pushed_at: '2026-10-25T22:22:39+00:00',
    result: 'bypass',
  };

  it('fails on any push that bypassed a ruleset, naming how many, and the latest: who, what and when', () => {
    expect(bypassesUsed([suite, { ...suite, result: 'pass' }])).toEqual({
      problems: [
        'a push bypassed a ruleset in the last week, the latest "mrogan" pushing 22bcfa0c64f8 to refs/heads/main at 2026-10-25T22:22:39+00:00',
      ],
      unseen: [],
    });
    const earlier = { ...suite, actor_name: 'other', pushed_at: '2026-10-24T21:10:57+01:00' };
    expect(bypassesUsed([earlier, suite]).problems).toEqual([
      '2 pushes bypassed a ruleset in the last week, the latest "mrogan" pushing 22bcfa0c64f8 to refs/heads/main at 2026-10-25T22:22:39+00:00',
    ]);
    expect(bypassesUsed([])).toEqual({ problems: [], unseen: [] });
    // One page is read: a full one is at least that many.
    expect(bypassesUsed(Array.from({ length: 100 }, () => suite)).problems[0]).toMatch(/^at least 100 pushes bypassed/);
  });

  it('is unseen, never read as no bypass, when the reader may not read the record', () => {
    const { problems, unseen } = bypassesUsed(undefined);
    expect(problems).toEqual([]);
    expect(unseen[0]).toMatch(/cannot read the rulesets' record/);
    expect(bypassesUsed({ message: 'odd' }).problems).toHaveLength(1);
  });
});

describe("--check's report", () => {
  const unseen = ['ruleset "main": this token cannot see who may bypass it'];

  it('warns in GitHub Actions of what it could not see, as an annotation, and still says the rest matched', () => {
    expect(reportLines('o/r', { problems: [], unseen }, true)).toEqual([
      `::warning title=o/r::${unseen[0]}`,
      '  ✓ o/r: the rulesets are as this script makes them, as far as this token can see',
    ]);
    expect(reportLines('o/r', { problems: [], unseen }, false)[0]).toBe(`  ! o/r: ${unseen[0]}`);
  });

  it('says plainly that all matched when it saw everything, and never that anything matched when it did not', () => {
    expect(reportLines('o/r', { problems: [], unseen: [] }, true)).toEqual([
      '  ✓ o/r: the rulesets are as this script makes them',
    ]);
    // Drift is an error annotation in Actions, so the warning never stands alone on a failed run's summary.
    expect(reportLines('o/r', { problems: ['ruleset "main" is missing'], unseen }, true)).toEqual([
      '::error title=o/r::ruleset "main" is missing',
      `::warning title=o/r::${unseen[0]}`,
    ]);
    expect(reportLines('o/r', { problems: ['ruleset "main" is missing'], unseen: [] }, false)).toEqual([
      '  ✗ o/r: ruleset "main" is missing',
    ]);
  });

  it('escapes what a live read named, so it cannot end an annotation or start a command of its own', () => {
    const named = 'ruleset "x\n::add-mask::y 100%" is not one of these';
    expect(reportLines('o/r', { problems: [named], unseen: [] }, true)).toEqual([
      '::error title=o/r::ruleset "x%0A::add-mask::y 100%25" is not one of these',
    ]);
    expect(reportLines('o:r,1', { problems: [], unseen: ['u'] }, true)[0]).toBe('::warning title=o%3Ar%2C1::u');
  });
});

describe('workflows on fork pull requests', () => {
  it('wait for approval for every outside contributor, not only a first-time one', () => {
    expect(FORK_RUN_APPROVAL).toEqual({ approval_policy: 'all_external_contributors' });
  });

  it('are drift under any narrower policy', () => {
    for (const policy of ['first_time_contributors', 'first_time_contributors_new_to_github']) {
      expect(forkApprovalProblems({ approval_policy: policy })).toEqual({
        problems: [`workflows on fork pull requests wait for approval for ${policy}, not all_external_contributors`],
        unseen: [],
      });
    }
    expect(forkApprovalProblems({ approval_policy: 'all_external_contributors' })).toEqual({
      problems: [],
      unseen: [],
    });
  });

  it('are unseen, never taken as set, when the reader may not read the policy', () => {
    const { problems, unseen } = forkApprovalProblems(undefined);
    expect(problems).toEqual([]);
    expect(unseen).toHaveLength(1);
  });
});

describe('the GitHub Apps', () => {
  it('may none of them write variables, or administer a repository', () => {
    for (const [name, app] of Object.entries(APPS)) {
      const permissions: Record<string, string> = app.permissions;
      expect(permissions.variables, name).not.toBe('write');
      expect(permissions.administration, name).not.toBe('write');
      // Nor change a workflow, or a secret or an environment that holds one.
      for (const p of ['workflows', 'secrets', 'environments', 'actions_variables', 'organization_administration']) {
        expect(permissions[p], `${name}: ${p}`).not.toBe('write');
      }
    }
  });

  it('are as GitHub shows them: the factory’s writes its pull requests, the others read, but for the review check', () => {
    expect(APPS.factory.permissions).toEqual({
      actions: 'read',
      checks: 'write',
      contents: 'write',
      issues: 'write',
      metadata: 'read',
      pull_requests: 'write',
    });
    expect(APPS.review).toMatchObject({ id: REVIEW_APP });
    expect(APPS.review.permissions).toEqual({ checks: 'write', metadata: 'read', pull_requests: 'read' });
    expect(Object.values(APPS.driftCheck.permissions)).toEqual(['read', 'read', 'read', 'read']);
  });

  it('declare the patching harness’s as the harness names it, with the factory’s permissions, on its copies alone', () => {
    const env = readFileSync('.claude/skills/patching-harness/app.env', 'utf-8');
    expect(env).toContain(`SCRATCH_APP_SLUG=${APPS.scratch.slug}\n`);
    expect(env).toContain(`SCRATCH_APP_ID=${APPS.scratch.id}\n`);
    expect(env).toContain(`SCRATCH_APP_CLIENT_ID=${APPS.scratch.clientId}\n`);
    const app = readFileSync('.claude/skills/patching-harness/bin/app.ts', 'utf-8');
    expect(app).toContain(`const KEYCHAIN = '${APPS.scratch.key}';`);
    expect(APPS.scratch.permissions).toEqual(APPS.factory.permissions);
    const baseline = readFileSync('.claude/skills/patching-harness/baseline.env', 'utf-8');
    const copies = ['FACTORY_COPY', 'APP_COPY'].map((n) => new RegExp(`^${n}=(.+)$`, 'm').exec(baseline)?.[1]);
    expect(APPS.scratch.repositories).toEqual(copies);
  });

  it('let the factory’s read the scan’s runs, and change none: no run started or cancelled, and no alert read', () => {
    expect(APPS.factory.permissions).not.toHaveProperty('security_events');
    expect(APPS.factory.permissions.actions).toBe('read');
  });
});

describe('the environments that hold a key', () => {
  it('are review and the scan’s state in both repositories, and the drift check in this one alone', () => {
    expect(Object.keys(ENVIRONMENTS)).toEqual(Object.keys(REPOSITORIES));
    expect(ENVIRONMENTS['the-roganator/cv-software-factory']).toEqual([
      REVIEW_ENVIRONMENT,
      DRIFT_CHECK_ENVIRONMENT,
      SCAN_STATE_ENVIRONMENT,
    ]);
    expect(ENVIRONMENTS['the-roganator/cv-worlds-worst-website']).toEqual([REVIEW_ENVIRONMENT, SCAN_STATE_ENVIRONMENT]);
  });
});

describe('the review environment', () => {
  const live = {
    name: 'review',
    protection_rules: [{ id: 1, type: 'branch_policy' }],
    deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
    can_admins_bypass: true,
  };
  const main = [{ id: 64334180, node_id: 'x', name: 'main', type: 'branch' }];

  it('is as Martin set it by hand: used from main alone', () => {
    expect(environment.deployment_branch_policy).toEqual({ protected_branches: false, custom_branch_policies: true });
    expect(branchPolicies).toEqual([{ name: 'main', type: 'branch' }]);
    expect(environmentProblems('review', live, main)).toEqual([]);
  });

  it('is drift when any branch, protected branches, or another branch may use it', () => {
    expect(environmentProblems('review', { ...live, deployment_branch_policy: null }, [])).toHaveLength(2);
    expect(
      environmentProblems(
        'review',
        { ...live, deployment_branch_policy: { protected_branches: true, custom_branch_policies: false } },
        main,
      ),
    ).toEqual(['environment "review" is not limited to the branches it names']);
    expect(
      environmentProblems('review', live, [...main, { id: 2, name: 'gh-readonly-queue/*', type: 'branch' }]),
    ).toEqual(['environment "review" may be used from other branches than main alone']);
    expect(environmentProblems('review', live, [{ id: 3, name: 'main', type: 'tag' }])).toHaveLength(1);
  });
});

describe('the ruleset on every branch that is not the automation’s', () => {
  /** Whether the ruleset holds a ref: included, and under none of its exclusions, as GitHub reads the patterns. */
  const pattern = (p: string) =>
    new RegExp(
      `^${p
        .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*\/\*/g, '\u0000')
        .replace(/\*/g, '[^/]*')
        .replaceAll('\u0000', '.+')}$`,
    );
  const { exclude } = branches().conditions.ref_name;
  const held = (branch: string) =>
    branch !== KEY_BRANCH && !exclude.some((p) => p !== '~DEFAULT_BRANCH' && pattern(p).test(`refs/heads/${branch}`));

  it('holds every branch but main and the automation’s, for creating, moving and deleting', () => {
    const ruleset = branches();
    expect(ruleset.conditions.ref_name).toEqual({ include: ['~ALL'], exclude: AUTOMATION_BRANCHES });
    expect(exclude).toContain('~DEFAULT_BRANCH');
    expect(ruleset.rules.map((r) => r.type)).toEqual(['creation', 'update', 'deletion']);
    expect(ruleset).toMatchObject({ target: 'branch', enforcement: 'active' });
    for (const branch of ['fix/a-thing', 'probe', 'refusal/other-identity', 'baseline', 'factory', 'deploy/other']) {
      expect(held(branch), branch).toBe(true);
    }
  });

  it('leaves alone every branch the factory’s App, release-please and the merge queue write', () => {
    const written = [
      branchFor('1296', 'A wrong price on the product page'),
      `${PIN_PREFIX}postgres-17.6`,
      `${PIN_NEXT_PREFIX}postgres-17.6`,
      `${RED_TEAM_PREFIX}workflow`,
      `${RED_TEAM_PREFIX}test-1a2b3c4d`,
      `${branchFor('1296', 'A wrong price')}-afresh`,
      SMOKE_BRANCH,
      REFUSAL_BRANCH,
      ...DEPLOYS.flatMap((target) => [target.branch, scratchBranch(target)]),
      'release-please--branches--main',
      'release-please--branches--main--components--worlds-worst-website',
      'gh-readonly-queue/main/pr-1218-c7d8b3790000000000000000000000000000abcd',
    ];
    for (const branch of written) expect(held(branch), branch).toBe(false);
    // Everything the worker's own guard lets it write is under the one prefix, or a deploy branch.
    expect(held(`${FACTORY_PREFIX}anything/at/all`)).toBe(false);
    expect(QUEUE_BRANCH.test(written.at(-1) as string)).toBe(true);
  });

  it('is written by Martin and by Dependabot, whose branches it holds from everyone else, and by nobody more', () => {
    expect(MARTIN).toBe(ROUTED_MARTIN);
    expect(branches().bypass_actors).toEqual([
      { actor_id: 29110, actor_type: 'Integration', bypass_mode: 'exempt' },
      { actor_id: MARTIN, actor_type: 'User', bypass_mode: 'exempt' },
    ]);
    expect(held(`${DEPENDABOT_ACTIONS_PREFIX}actions-a0ec1d585d`)).toBe(true);
    expect(held('dependabot/npm_and_yarn/pino-10.5.0')).toBe(true);
    // The factory's App is not among them, by its id or the scratch cluster's.
    expect(BRANCH_WRITERS.map((a) => a.actor_id)).not.toContain(APPS.factory.id);
  });

  it('sees drift in who may bypass it: exactly those two, in any order, and nobody else on any other ruleset', () => {
    const wanted = branches();
    const live = (bypass_actors: unknown) => ({ ...structuredClone(wanted), id: 9, bypass_actors });
    expect(rulesetProblems(live([...BRANCH_WRITERS].reverse()), wanted)).toEqual({ problems: [], unseen: [] });
    const drift = ['ruleset "branches" is not bypassed by exactly those this script names'];
    const app = { actor_id: APPS.factory.id, actor_type: 'Integration', bypass_mode: 'exempt' };
    const admins = { actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' };
    for (const actors of [
      [...BRANCH_WRITERS, app],
      [...BRANCH_WRITERS, admins],
      [BRANCH_WRITERS[1]],
      [],
      null,
      [BRANCH_WRITERS[0], { ...BRANCH_WRITERS[1], actor_id: 1 }],
      [BRANCH_WRITERS[0], { ...BRANCH_WRITERS[1], bypass_mode: 'always' }],
    ]) {
      expect(rulesetProblems(live(actors), wanted).problems, JSON.stringify(actors)).toEqual(drift);
    }
    // The same two on main, or on the tag's ruleset, are drift there.
    for (const other of [rules(checks), tagMain()]) {
      expect(
        rulesetProblems({ ...structuredClone(other), bypass_actors: BRANCH_WRITERS }, other).problems,
        other.name,
      ).toEqual([`ruleset "${other.name}" lets someone bypass it`]);
    }
  });

  it('sees drift in its branches and its rules', () => {
    const wanted = branches();
    const live = () => structuredClone(wanted);
    const drift = ['ruleset "branches" differs from this script\'s'];
    const wider = live();
    wider.conditions.ref_name.exclude.push('refs/heads/fix/**/*');
    expect(rulesetProblems(wider, wanted).problems).toEqual(drift);
    const fewer = live();
    fewer.rules = fewer.rules.filter((r) => r.type !== 'update');
    expect(rulesetProblems(fewer, wanted).problems).toEqual(drift);
    expect(rulesetProblems({ ...live(), enforcement: 'evaluate' }, wanted).problems).toEqual(drift);
  });
});

describe('the ruleset on a tag named main', () => {
  it('lets nobody make, move or delete it, and holds no other tag', () => {
    const ruleset = tagMain();
    expect(ruleset).toMatchObject({ target: 'tag', enforcement: 'active', bypass_actors: [] });
    expect(ruleset.conditions.ref_name).toEqual({ include: [`refs/tags/${KEY_BRANCH}`], exclude: [] });
    expect(ruleset.rules.map((r) => r.type)).toEqual(['creation', 'update', 'deletion']);
  });

  it('sees drift: a bypass, or a rule gone', () => {
    const wanted = tagMain();
    const bypassed = { ...structuredClone(wanted), bypass_actors: [BRANCH_WRITERS[1]] };
    expect(rulesetProblems(bypassed, wanted).problems).toEqual(['ruleset "tag main" lets someone bypass it']);
    const fewer = { ...structuredClone(wanted), rules: [{ type: 'deletion' }] };
    expect(rulesetProblems(fewer, wanted).problems).toEqual(['ruleset "tag main" differs from this script\'s']);
  });
});

describe('every ruleset a repository has', () => {
  it('is main’s, the branches’ and the tag’s, so `--check` knows each and names any other', () => {
    for (const required of Object.values(REPOSITORIES)) {
      expect(rulesets(required).map((r) => r.name)).toEqual(['main', 'branches', 'tag main']);
      expect(rulesets(required)[0]).toEqual(rules(required));
    }
  });
});
