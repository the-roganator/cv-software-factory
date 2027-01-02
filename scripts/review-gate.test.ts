import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { judgedNote } from '../apps/factory/src/gates/test-integrity.ts';
import { cutPending, found, GIVEN_LIMIT, PENDING_LIMIT, readVerdict, TAGS } from '../policy/review-verdict.ts';
import {
  atHead,
  cosignVerify,
  definite,
  judge,
  MARTIN,
  type MoveAnswer,
  main,
  momentary,
  PIN_BACKOFF_MS,
  type PullRequest,
  QUEUE_BRANCH,
  type Review,
  readAnswers,
  retrying,
  STACK_LIMIT,
  SUMMARY_LIMIT,
  stackOf,
  summaryOf,
  target as targetIn,
  together,
  unsigned,
  verdict,
  writeAnswers,
} from './review-gate.ts';
import { APP_REPO, DEPENDABOT, FACTORY_APP } from './review-routing.ts';

const HEAD = 'a'.repeat(40);
const EARLIER = 'b'.repeat(40);
const APP = 1_234_567;
/** This repository, as a run's pull requests name it. */
const HERE = { url: 'https://api.github.com/repos/o/r' };
const target = (name: string, event: Parameters<typeof targetIn>[1]) => targetIn(name, event, 'o/r');

const pr = (author: number | null): PullRequest => ({
  number: 7,
  state: 'open',
  user: author === null ? null : { id: author },
  head: { sha: HEAD, ref: 'fix/x', repo: { full_name: 'o/r' } },
  base: { ref: 'main', repo: { full_name: 'o/r' } },
});
const review = (id: number, state: string, commit = HEAD): Review => ({ user: { id }, state, commit_id: commit });

describe('the review gate (ADR 0014)', () => {
  it('passes a pull request Martin opened, by his id', () => {
    expect(verdict(pr(MARTIN), [])).toMatchObject({ pass: true });
    // From someone else's fork, his own pull request waits for his approval like any other.
    const fork = { ...pr(MARTIN), head: { sha: HEAD, ref: 'fix/x', repo: { full_name: 'someone/r' } } };
    expect(verdict(fork, [])).toMatchObject({ pass: false });
    expect(verdict({ ...fork, head: { sha: HEAD, ref: 'fix/x', repo: null } }, [])).toMatchObject({ pass: false });
    expect(verdict(fork, [review(MARTIN, 'APPROVED')])).toMatchObject({ pass: true });
  });

  it('waits for his approval of one he opened from a branch the automation writes', () => {
    // The App's key writes these, so what is on one is not his by his having opened the pull request.
    for (const ref of [
      'factory/pin/deploy-base-x.yaml-0a1b2c3d',
      'factory/pin-next/x',
      'factory/deploy/local',
      'factory/fix-1027',
      'deploy/local',
      'factory/release',
      'gh-readonly-queue/main/pr-9-abc',
    ]) {
      const his = { ...pr(MARTIN), head: { sha: HEAD, ref, repo: { full_name: 'o/r' } } };
      expect(verdict(his, []), ref).toEqual({ pass: false, title: `Waits for Martin to approve ${HEAD.slice(0, 7)}` });
      expect(verdict(his, [review(MARTIN, 'APPROVED')]), ref).toMatchObject({ rule: 'martin-approved-head' });
    }
    // A branch only he writes, however near the name.
    for (const ref of ['factory', 'factory-x/y', 'deploy/other', 'fix/factory/x', 'main']) {
      const his = { ...pr(MARTIN), head: { sha: HEAD, ref, repo: { full_name: 'o/r' } } };
      expect(verdict(his, []), ref).toMatchObject({ pass: true, rule: 'martin-opened' });
    }
  });

  it("holds anyone else's until Martin approves its head", () => {
    expect(verdict(pr(APP), [])).toMatchObject({ pass: false });
    expect(verdict(pr(null), [])).toMatchObject({ pass: false });
    expect(verdict(pr(APP), [review(MARTIN, 'APPROVED')])).toMatchObject({ pass: true });
  });

  it('counts only Martin: no other approval, the App’s included', () => {
    expect(verdict(pr(APP), [review(APP, 'APPROVED'), review(42, 'APPROVED')])).toMatchObject({ pass: false });
  });

  it('holds an approval of an earlier commit: a push since needs his approval again', () => {
    const said = verdict(pr(APP), [review(MARTIN, 'APPROVED', EARLIER)]);
    expect(said.pass).toBe(false);
    expect(said.title).toContain('bbbbbbb');
    // An approval of a commit GitHub no longer names still holds, and says so plainly.
    const gone = verdict(pr(APP), [{ user: { id: MARTIN }, state: 'APPROVED', commit_id: null }]);
    expect(gone).toEqual({
      pass: false,
      title: 'Martin approved an earlier commit, and it has moved since: waits for him to approve aaaaaaa',
    });
  });

  it('judges a pull request into any branch by the same rule: a stacked one’s, a fork’s', () => {
    const stacked = (author: number): PullRequest => ({
      ...pr(author),
      base: { ref: 'fix/below', repo: { full_name: 'o/r' } },
    });
    expect(verdict(stacked(MARTIN), [])).toMatchObject({ pass: true });
    expect(verdict(stacked(APP), [])).toMatchObject({ pass: false });
    expect(verdict(stacked(APP), [review(MARTIN, 'APPROVED', EARLIER)])).toMatchObject({ pass: false });
    expect(verdict(stacked(APP), [review(MARTIN, 'APPROVED')])).toMatchObject({ pass: true });
    const fork = { ...stacked(MARTIN), head: { sha: HEAD, ref: 'fix/x', repo: { full_name: 'someone/r' } } };
    expect(verdict(fork, [])).toMatchObject({ pass: false });
  });

  it('goes by his latest verdict, and a comment is none', () => {
    expect(verdict(pr(APP), [review(MARTIN, 'APPROVED'), review(MARTIN, 'CHANGES_REQUESTED')])).toMatchObject({
      pass: false,
    });
    expect(verdict(pr(APP), [review(MARTIN, 'CHANGES_REQUESTED'), review(MARTIN, 'APPROVED')])).toMatchObject({
      pass: true,
    });
    expect(verdict(pr(APP), [review(MARTIN, 'APPROVED'), review(MARTIN, 'COMMENTED')])).toMatchObject({ pass: true });
    expect(verdict(pr(APP), [review(MARTIN, 'DISMISSED')])).toMatchObject({ pass: false });
  });

  it('judges the pull request a run names: opened or moved, reviewed, or in the merge queue', () => {
    const run = { head_sha: HEAD, head_branch: 'fix/x', head_repository: { owner: { login: 'someone' } } };
    for (const event of ['pull_request', 'pull_request_review']) {
      expect(
        target('workflow_run', {
          workflow_run: {
            ...run,
            event,
            pull_requests: [
              { number: 6, base: { ref: 'main', repo: { url: 'https://api.github.com/repos/someone/r' } } },
              { number: 7, base: { ref: 'other', repo: HERE } },
              { number: 8, base: { ref: 'main', repo: HERE } },
            ],
          },
        }),
      ).toEqual({ kind: 'pull-request', number: 7 }); // any of this repository's: each with its head is judged
      // A stacked pull request, into the branch below it.
      expect(
        target('workflow_run', {
          workflow_run: { ...run, event, pull_requests: [{ number: 8, base: { ref: 'fix/below', repo: HERE } }] },
        }),
      ).toEqual({ kind: 'pull-request', number: 8 });
      // A fork's own pull request, which a run from its branch can name, is not this repository's.
      const theirs = { number: 3, base: { ref: 'main', repo: { url: 'https://api.github.com/repos/someone/r' } } };
      expect(target('workflow_run', { workflow_run: { ...run, event, pull_requests: [theirs] } }).kind).toBe('find');
      // A fork's: GitHub names no pull request, so it is found by its branch and commit.
      expect(target('workflow_run', { workflow_run: { ...run, event, pull_requests: [] } })).toEqual({
        kind: 'find',
        owner: 'someone',
        branch: 'fix/x',
        commit: HEAD,
      });
      // A deleted fork's names no repository: nothing to find.
      expect(
        target('workflow_run', { workflow_run: { ...run, event, head_repository: null, pull_requests: [] } }).kind,
      ).toBe('none');
    }
    const queue = `gh-readonly-queue/main/pr-7-${EARLIER}`;
    expect(target('workflow_run', { workflow_run: { ...run, event: 'merge_group', head_branch: queue } })).toEqual({
      kind: 'queue',
      number: 7,
      commit: HEAD,
    });
    // However long the base commit's suffix.
    const short = { ...run, event: 'merge_group', head_branch: 'gh-readonly-queue/main/pr-7-1a2b3c4' };
    expect(target('workflow_run', { workflow_run: short })).toMatchObject({ kind: 'queue', number: 7 });
  });

  it('judges nothing a run cannot name: another event, or a branch that is not the queue’s into main', () => {
    const run = { head_sha: HEAD, head_branch: `gh-readonly-queue/main/pr-7-${EARLIER}` };
    expect(target('workflow_run', { workflow_run: { ...run, event: 'push' } })).toEqual({
      kind: 'none',
      reason: 'a review is not asked for by push',
    });
    expect(target('workflow_run', { workflow_run: { ...run, event: 'pull_request_target' } }).kind).toBe('none');
    // A queue branch it cannot read fails the queue's commit, naming the branch, so a queued stack shows its name.
    const other = `gh-readonly-queue/other/pr-7-${EARLIER}`;
    const unread = target('workflow_run', { workflow_run: { ...run, event: 'merge_group', head_branch: other } });
    expect(unread).toMatchObject({ kind: 'none', commit: HEAD });
    expect(unread.kind === 'none' && unread.reason).toContain(other);
    expect(target('push', {}).kind).toBe('none');
    // The gate runs on workflow_run alone: a pull request's own event names nothing.
    expect(target('pull_request_target', {}).kind).toBe('none');
  });
});

describe('a head commit’s verdict', () => {
  const at = (number: number, over: Partial<PullRequest> = {}): PullRequest => ({ ...pr(APP), number, ...over });

  it('is on every open pull request in this repository whose head the commit is', () => {
    const listed = [
      at(9),
      at(7, { base: { ref: 'fix/below', repo: { full_name: 'o/r' } } }),
      // Merged, and containing the commit; or open with the commit below its head; or another repository's.
      at(3, { state: 'closed' }),
      at(4, { head: { sha: EARLIER, ref: 'fix/x', repo: { full_name: 'o/r' } } }),
      at(5, { base: { ref: 'main', repo: { full_name: 'someone/r' } } }),
    ];
    expect(atHead(listed, HEAD, 'o/r').map((p) => p.number)).toEqual([7, 9]);
    // The one already found counts, if the list lags behind, and once.
    expect(atHead([], HEAD, 'o/r', at(9)).map((p) => p.number)).toEqual([9]);
    expect(atHead(listed, HEAD, 'o/r', at(9)).map((p) => p.number)).toEqual([7, 9]);
    // A closed one found, with no open one at its head: nothing.
    expect(atHead([], HEAD, 'o/r', at(9, { state: 'closed' }))).toEqual([]);
  });

  it('passes only when each passes, whichever asked, and names those that do not', () => {
    const pass = { pass: true, title: 'Martin approved aaaaaaa' };
    const held = { pass: false, title: 'Waits for Martin to approve aaaaaaa' };
    expect(together([{ number: 7, said: pass }])).toEqual(pass);
    expect(together([{ number: 7, said: held }])).toEqual(held);
    expect(
      together([
        { number: 7, said: pass },
        { number: 9, said: pass },
      ]),
    ).toEqual({
      pass: true,
      title: 'Each of #7, #9 passes',
    });
    expect(
      together([
        { number: 7, said: pass },
        { number: 9, said: held },
      ]),
    ).toEqual({
      pass: false,
      title: '#9: Waits for Martin to approve aaaaaaa',
    });
    // Several held, however many: one line.
    const many = [1, 2, 3, 4, 5, 6, 7].map((number) => ({ number, said: held }));
    expect(together(many)).toEqual({
      pass: false,
      title: '#1, #2, #3, #4, #5 and 2 more do not pass: each waits for Martin',
    });
    // Two pull requests at one commit, from different branches: both runs judge both, and agree.
    const two = [
      { number: 7, said: verdict(at(7), [review(MARTIN, 'APPROVED')]) },
      { number: 9, said: verdict(at(9), []) },
    ];
    expect(together(two).pass).toBe(false);
  });
});

describe('a queued stack', () => {
  /** A pull request from `head` into `base`, opened by the App. */
  const from = (number: number, head: string, base: string, over: Partial<PullRequest> = {}): PullRequest => ({
    ...pr(APP),
    number,
    head: { sha: HEAD, ref: head, repo: { full_name: 'o/r' } },
    base: { ref: base, repo: { full_name: 'o/r' } },
    ...over,
  });
  /** The open pull requests GitHub would list from each branch, as the gate asks for them. */
  const listing = (prs: readonly PullRequest[]) => {
    const asked: string[] = [];
    const below = async (branch: string) => {
      asked.push(branch);
      return prs.filter((each) => each.head.ref === branch);
    };
    return { asked, below };
  };
  // As #665 was queued: #657 into main, and each above it into the branch of the one below.
  const s657 = from(657, 'feat/flags-off', 'main');
  const s658 = from(658, 'feat/flags-compare', 'feat/flags-off');
  const s659 = from(659, 'feat/flags-checked', 'feat/flags-compare');

  it('is one pull request, for one into main, and asks for nothing more', async () => {
    const { asked, below } = listing([]);
    expect(await stackOf(s657, 'o/r', below)).toEqual({ prs: [s657] });
    expect(asked).toEqual([]);
  });

  it('follows each base down to the pull request into main, and is judged from the bottom up', async () => {
    const { asked, below } = listing([s657, s658, s659]);
    expect((await stackOf(s659, 'o/r', below)).prs?.map((p) => p.number)).toEqual([657, 658, 659]);
    expect(asked).toEqual(['feat/flags-compare', 'feat/flags-off']);
    // Every one is judged: one waiting for Martin holds the queue's commit of every pull request above it.
    const held = verdict(s657, []);
    const approved = verdict(s658, [review(MARTIN, 'APPROVED')]);
    expect(
      together([
        { number: 657, said: held },
        { number: 658, said: approved },
      ]),
    ).toEqual({ pass: false, title: '#657: Waits for Martin to approve aaaaaaa' });
  });

  it('counts only an open pull request from this repository’s branch of that name, into this repository', async () => {
    const theirs = from(657, 'feat/flags-off', 'main', {
      head: { sha: HEAD, ref: 'feat/flags-off', repo: { full_name: 'someone/r' } },
    });
    const gone = from(657, 'feat/flags-off', 'main', { head: { sha: HEAD, ref: 'feat/flags-off', repo: null } });
    const elsewhere = from(657, 'feat/flags-off', 'main', { base: { ref: 'main', repo: { full_name: 'someone/r' } } });
    for (const one of [theirs, gone, elsewhere, { ...s657, state: 'closed' }]) {
      expect(await stackOf(s658, 'o/r', listing([one]).below)).toEqual({
        reason: '#658 is into feat/flags-off, which no open pull request here comes from',
      });
    }
    // The listing is GitHub's: one from another branch, however it came back, is not the one below.
    const other = from(9, 'feat/other', 'main');
    expect((await stackOf(s658, 'o/r', async () => [other])).reason).toContain('no open pull request here comes from');
  });

  it('fails when the one below has merged and the one above is not yet into main, until it is', async () => {
    // GitHub retargets the one above to main once the one below merges; the queue's next try judges it as into main.
    expect((await stackOf(s658, 'o/r', listing([]).below)).reason).toBe(
      '#658 is into feat/flags-off, which no open pull request here comes from',
    );
    expect(await stackOf({ ...s658, base: s657.base }, 'o/r', listing([]).below)).toMatchObject({
      prs: [{ number: 658 }],
    });
  });

  it('fails when two pull requests come from the branch below, into different bases', async () => {
    const twice = from(700, 'feat/flags-off', 'fix/elsewhere');
    expect((await stackOf(s658, 'o/r', listing([s657, twice]).below)).reason).toBe(
      '#658 is into feat/flags-off, which #657, #700 all come from: no one stack below it',
    );
  });

  it('fails on a loop, and on a stack deeper than it follows', async () => {
    const a = from(1, 'a', 'b');
    const b = from(2, 'b', 'a');
    expect((await stackOf(a, 'o/r', listing([a, b]).below)).reason).toBe('the stack below #1 comes back to #1');
    const tall = Array.from({ length: STACK_LIMIT + 1 }, (_, i) =>
      from(i + 1, `s${i + 1}`, i === 0 ? 'main' : `s${i}`),
    );
    const top = tall.at(-1) as PullRequest;
    expect((await stackOf(top, 'o/r', listing(tall).below)).reason).toBe(
      `the stack #${top.number} heads is longer than ${STACK_LIMIT} pull requests, which the gate follows`,
    );
    // One fewer is followed to main.
    const fits = tall.at(-2) as PullRequest;
    expect((await stackOf(fits, 'o/r', listing(tall).below)).prs).toHaveLength(STACK_LIMIT);
  });
});

describe("the check's summary", () => {
  it('fits GitHub’s limit, cutting what gave each tag but never a rule, a tag or a head', () => {
    const long = (n: number) => Array.from({ length: GIVEN_LIMIT }, (_, i) => `src/${n}/${'x'.repeat(110)}-${i}.ts`);
    const tags = [found('code-owned', long(1)), found('improvement', long(2)), found('security-headers', long(3))];
    const judged = Array.from({ length: 12 }, (_, i) => ({
      pr: { ...pr(APP), number: i + 1 },
      said: { pass: false, title: 'Held for its risk tags', rule: 'held' as const, tags },
    }));
    const summary = summaryOf(HEAD, judged);
    expect(summary.length).toBeLessThanOrEqual(SUMMARY_LIMIT);
    const read = readVerdict(summary);
    expect(read).toMatchObject({ commit: HEAD });
    if ('error' in read) throw new Error(read.error);
    expect(read.judged.map((j) => [j.number, j.rule, j.tags.map((t) => t.tag)])).toEqual(
      judged.map(({ pr }) => [pr.number, 'held', ['code-owned', 'improvement', 'security-headers']]),
    );
    expect(read.judged[0]?.tags[0]?.more).toBeGreaterThan(0);
    // A short one is not cut.
    const one = readVerdict(summaryOf(HEAD, judged.slice(0, 1)));
    expect('judged' in one && one.judged[0]?.tags[0]?.because).toHaveLength(GIVEN_LIMIT);
  });

  it('carries a hold that waits for a read as pending, and no other', () => {
    const waits = { pass: false, title: 'Waits for test integrity', rule: 'held' as const, tags: [], pending: 'x' };
    const held = {
      pass: false,
      title: 'Held for its risk tags',
      rule: 'held' as const,
      tags: [found('release', ['y'])],
    };
    const read = readVerdict(
      summaryOf(HEAD, [
        { pr: { ...pr(APP), number: 1 }, said: waits },
        { pr: { ...pr(APP), number: 2 }, said: held },
      ]),
    );
    if ('error' in read) throw new Error(read.error);
    expect(read.judged.map((j) => j.pending)).toEqual(['x', undefined]);
    expect('pending' in (read.judged[1] ?? {})).toBe(false);
  });

  it('keeps a pending hold within its bound, and the summary within its limit with it', () => {
    const tags = TAGS.map((t) =>
      found(
        t,
        Array.from({ length: 40 }, (_, i) => `${'p'.repeat(200)}/${i}`),
      ),
    );
    const waits = { pass: false, title: 'Waits', rule: 'held' as const, tags, pending: 'w'.repeat(PENDING_LIMIT * 2) };
    const judged = Array.from({ length: 12 }, (_, i) => ({ pr: { ...pr(APP), number: i + 1 }, said: waits }));
    const summary = summaryOf(HEAD, judged);
    expect(summary.length).toBeLessThanOrEqual(SUMMARY_LIMIT);
    const read = readVerdict(summary);
    if ('error' in read) throw new Error(read.error);
    expect(read.judged.every((j) => j.pending === 'w'.repeat(PENDING_LIMIT))).toBe(true);
  });

  it('cuts a pending hold once, by code points, so a character is never split and the line reads it', () => {
    const reason = `${'x'.repeat(PENDING_LIMIT - 1)}🛑🛑`;
    const waits = { pass: false, title: 'Waits', rule: 'held' as const, tags: [], pending: reason };
    const read = readVerdict(summaryOf(HEAD, [{ pr: pr(APP), said: waits }]));
    if ('error' in read) throw new Error(read.error);
    expect(read.judged[0]?.pending).toBe(`${'x'.repeat(PENDING_LIMIT - 1)}🛑`);
    expect(cutPending(reason)).toBe(read.judged[0]?.pending);
  });
});

describe("the review gate's workflows", () => {
  const gate = readFileSync('.github/workflows/review.yml', 'utf-8');
  const requested = readFileSync('.github/workflows/pull-request.yml', 'utf-8');
  /** A workflow's triggers, the keys under `on:`. */
  const triggers = (workflow: string) =>
    [...(workflow.match(/^on:\n((?: {2}.*\n|\n)*)/m)?.[1] ?? '').matchAll(/^ {2}([\w-]+):/gm)].map((m) => m[1]).sort();

  it('run only main’s copy with the key, and never check out the pull request', () => {
    // workflow_run runs the workflow as main has it; pull_request would run the change's copy. GitHub's default event
    // policy blocks pull_request_target in public repositories.
    expect(triggers(gate)).toEqual(['workflow_call', 'workflow_run']);
    // After pull request alone: a verdict waits for no other workflow's run.
    expect(gate).toMatch(/workflow_run:\n {4}workflows: \[pull request\]\n/);
    // Which workflow asked is the event's `workflow`: `workflow_run.name` is that run's title, which run-name sets.
    expect(gate).not.toMatch(/workflow_run\.name/);
    // The move job reads, and holds no secret: the scan's moves are an Actions read.
    expect(gate).toMatch(
      /^ {4}permissions:\n {6}contents: read\n {6}pull-requests: read\n(?: {6}# [^\n]*\n)? {6}actions: read\n {4}outputs:/m,
    );
    expect(requested).toMatch(/^name: pull request$/m);
    // The key is in an environment only main may use: a pull request into another branch runs that branch's copy.
    expect(gate).toMatch(/^ {4}environment: review$/m);
    // The review App's Client ID, and its key from that environment or a caller; nothing posts without the key.
    expect(gate).toMatch(
      /client-id: Iv23liFNqAvApddT27zU\n {10}private-key: \$\{\{ secrets\.REVIEW_APP_PRIVATE_KEY \}\}\n/,
    );
    expect(gate).toMatch(/- id: app\n {8}if: env\.HAS_KEY == 'true'\n/);
    expect(gate).toMatch(/^permissions: \{\}$/m);
    // Its job reads this repository, to check out the gate, and pull requests; it writes nothing with its own token.
    // And test integrity's check run, which low-risk needs.
    expect(gate).toMatch(/^ {4}permissions:\n {6}contents: read\n {6}pull-requests: read\n {6}checks: read\n {4}env:/m);
    // Each checkout is this workflow's own commit, main's, and never the pull request's: the gate's, and the move
    // job's, which holds no secret (scripts/workflows.test.ts).
    expect(gate.match(/uses: actions\/checkout@/g)).toHaveLength(2);
    expect(gate.match(/ref: \$\{\{ job\.workflow_sha \}\}\n/g)).toHaveLength(2);
    // Nothing the pull request's author writes reaches a step: its branch names only the concurrency group.
    const steps = gate.slice(gate.indexOf('\njobs:\n'));
    expect(steps).not.toMatch(/github\.event\.(pull_request|workflow_run)\.(head|title|body|user)|github\.head_ref/);
  });

  it('read AUTONOMY as the caller’s variable, in main’s copy, never from an input', () => {
    // A called workflow's `vars` are its caller's; only an admin of that repository can set one.
    expect(gate).toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, as the workflow holds it
      '          AUTONOMY: ${{ vars.AUTONOMY }}\n          MOVES: ${{ needs.move.outputs.answers }}\n        run: node scripts/review-gate.ts\n',
    );
    expect(gate).not.toMatch(/inputs/);
    // The gate's modules, and nothing of the pull request's, from main's sparse checkout; cosign for an exact pin.
    expect(gate).toMatch(
      /sparse-checkout: \|\n {12}mise\.toml\n {12}mise\.lock\n {12}scripts\/review-gate\.ts\n {12}scripts\/review-routing\.ts\n {12}apps\/factory\/src\/repositories\.ts\n {12}policy\/branches\.ts\n {12}policy\/repositories\.ts\n {12}policy\/review-verdict\.ts\n {12}policy\/reviews\.ts\n {12}scripts\/locked-tools\.sh\n {12}scripts\/sandbox\.sh\n {12}scripts\/sandbox\.ts\n/,
    );
    expect(gate).toContain('run: scripts/locked-tools.sh node cosign\n');
  });

  it('check out every module the gate imports', () => {
    // Everything the gate's files import beyond Node is in the sparse checkout, so main's copy runs whole.
    for (const file of [
      'scripts/review-gate.ts',
      'scripts/review-routing.ts',
      'scripts/sandbox.ts',
      'policy/review-verdict.ts',
    ]) {
      for (const [, path] of readFileSync(file, 'utf-8').matchAll(/^(?:import|export) [^;]*? from '(\.[^']+)';$/gms)) {
        const resolved = new URL(path ?? '', new URL(file, 'file:///r/')).pathname.slice(3);
        expect(gate).toContain(`            ${resolved}\n`);
      }
    }
  });

  it('take the key from a caller by name, and need it from none', () => {
    expect(gate).toMatch(
      /workflow_call:\n {4}secrets:\n {6}REVIEW_APP_PRIVATE_KEY:\n {8}description: .+\n {8}required: false\n/,
    );
  });

  it('key a run by the branch that asked, and a deleted fork’s by its own id', () => {
    // By the asking run's repository and branch, whatever the folding of the expression.
    const group = (gate.match(/^ {2}group: >-\n((?: {4}.*\n)+)/m)?.[1] ?? '').replace(/\s+/g, ' ').trim();
    expect(group).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, as the workflow holds it
      "review-2-${{ github.event.workflow_run.head_repository.full_name || format('gone-{0}', github.run_id) }}:${{ github.event.workflow_run.head_branch }}",
    );
  });

  it('read the merge queue’s branch as pull-request.yml’s title does', () => {
    // pull-request.yml matches the branch in bash: the one expression, with the slashes JavaScript escapes left bare.
    const title = requested;
    expect(title).toContain(`[[ "$QUEUE_BRANCH" =~ ${QUEUE_BRANCH.source.replaceAll('\\/', '/')} ]]`);
    expect(title).toContain('BASH_REMATCH[2]');
  });

  it('ask for it when a pull request into any branch opens or moves, on a review and in the merge queue, holding nothing and running nothing', () => {
    expect(triggers(requested)).toEqual(['merge_group', 'pull_request', 'pull_request_review', 'workflow_call']);
    // No base filter: a stacked pull request, into the branch below it, needs the check too; `edited` covers its
    // retargeting when the one below merges.
    expect(requested).toMatch(
      /pull_request:\n {4}types: \[opened, reopened, synchronize, ready_for_review, edited, unlabeled\]\n/,
    );
    // No secret, and no permission to write: the title's job reads the pull request, and the job that asks runs one
    // echo with no token at all.
    expect(requested).toMatch(/^permissions: \{\}$/m);
    expect(requested).not.toMatch(/secrets\.|: write\b/);
    // The title, a required check, runs on every event and is never skipped: a skipped job passes a required check,
    // and would stand over a title that failed at the same head.
    const title = requested.slice(requested.indexOf('\n  title:\n'), requested.indexOf('\n  requested:\n'));
    expect(title).toMatch(/^ {4}name: title$/m);
    expect(title).not.toMatch(/^ {4}if:/m);
    expect(title).not.toMatch(/^ {6}- (?:name: .*\n {8})?if:/m);
    const asks = requested.slice(requested.indexOf('\n  requested:\n'));
    expect(asks).toMatch(/^ {4}permissions: \{\}$/m);
    expect(asks).not.toMatch(/uses:/);
  });
});

describe('judging a pull request through the API', () => {
  const run = { repo: APP_REPO, read: 't', token: '', autonomy: '', print: true };
  const theirs: PullRequest = {
    number: 9,
    state: 'open',
    user: { id: FACTORY_APP },
    head: { sha: HEAD, ref: 'factory/9-fix', repo: { full_name: APP_REPO } },
    base: { ref: 'main', repo: { full_name: APP_REPO } },
    changed_files: 1,
  };
  /** Test integrity's notice that its run judged that pull request, into that base. */
  const judgedFor = (number: number, base = 'main') => ({
    path: '.github',
    annotation_level: 'notice',
    message: judgedNote(number, base),
  });
  /** GitHub, as the gate reads it: each path's answer, or a status it fails with. */
  const github = (over: Record<string, unknown> = {}) => {
    const answers: Record<string, unknown> = {
      '/pulls/9/reviews': [],
      '/pulls/9/files': [{ filename: 'src/a.ts', status: 'modified', patch: '+const a = 1;' }],
      '/issues/9/events': [],
      '/check-runs?': {
        check_runs: [
          {
            id: 5,
            name: 'gates / test integrity',
            head_sha: HEAD,
            status: 'completed',
            conclusion: 'success',
            app: { slug: 'github-actions' },
            output: { annotations_count: 1 },
          },
        ],
      },
      '/check-runs/5/annotations': [judgedFor(9)],
      '/contents/.github/CODEOWNERS': '/deploy/ @mrogan\n',
      ...over,
    };
    vi.stubGlobal('fetch', async (url: string) => {
      const path = new URL(url).pathname + new URL(url).search;
      const key = Object.keys(answers)
        .filter((k) => path.includes(k))
        .sort((a, b) => b.length - a.length)[0];
      const answer = key === undefined ? 404 : answers[key];
      if (typeof answer === 'number') return new Response('no', { status: answer });
      return typeof answer === 'string' ? new Response(answer) : Response.json(answer);
    });
  };
  afterEach(() => vi.unstubAllGlobals());

  it("passes the App's untagged pull request with test integrity read", async () => {
    github();
    expect(await judge(run, theirs)).toMatchObject({ pass: true, rule: 'low-risk' });
  });

  it('holds it, posting a verdict, when GitHub fails to give its reviews', async () => {
    github({ '/pulls/9/reviews': 502 });
    const said = await judge(run, theirs);
    expect(said).toMatchObject({ pass: false, rule: 'held' });
    expect(said.title).toContain('could not read');
    // A read that failed is a hold, not a wait: it may fail for ever, and nothing runs the gate again for it.
    expect(said.pending).toBeUndefined();
    // Martin's own still passes: his say needs no review.
    const his = { ...theirs, user: { id: MARTIN }, head: { ...theirs.head, ref: 'fix/a-thing' } };
    expect(await judge(run, his)).toMatchObject({ pass: true, rule: 'martin-opened' });
    // From the App's branch his own is judged as anyone's, and unread it is held.
    expect(await judge(run, { ...theirs, user: { id: MARTIN } })).toMatchObject({ pass: false, rule: 'held' });
  });

  it('holds it when the annotations GitHub gives are not as many as the run says, more or fewer', async () => {
    const warning = { path: 'test/a.test.ts', annotation_level: 'warning', message: 'x' };
    for (const given of [[judgedFor(9)], [judgedFor(9), warning, warning, warning]]) {
      github({
        '/check-runs?': {
          check_runs: [
            {
              id: 5,
              name: 'gates / test integrity',
              head_sha: HEAD,
              status: 'completed',
              conclusion: 'success',
              app: { slug: 'github-actions' },
              output: { annotations_count: 2 },
            },
          ],
        },
        '/check-runs/5/annotations': given,
      });
      const said = await judge(run, theirs);
      expect(said).toMatchObject({ pass: false, rule: 'held' });
      // The warnings it did give are a tag, which the level does not pass, so the tag is what it is held for.
      expect(said.title).toContain(
        given.length > 1 ? 'Held for its risk tags (test-loosening)' : 'GitHub gave 1 of its 2 annotations',
      );
      // The run has completed, so no new reading is coming: a hold, not a wait.
      expect(said.pending).toBeUndefined();
    }
  });

  it('waits for test integrity while its run is queued or in progress at the head', async () => {
    for (const status of ['queued', 'in_progress']) {
      github({
        '/check-runs?': {
          check_runs: [
            {
              id: 5,
              name: 'gates / test integrity',
              head_sha: HEAD,
              status,
              conclusion: null,
              app: { slug: 'github-actions' },
            },
          ],
        },
      });
      expect(await judge(run, theirs)).toMatchObject({
        pass: false,
        rule: 'held',
        pending: 'test integrity is still running at aaaaaaa',
      });
    }
    // Not run at all yet, the same.
    github({ '/check-runs?': { check_runs: [] } });
    expect(await judge(run, theirs)).toMatchObject({ rule: 'held', pending: 'test integrity has not run at aaaaaaa' });
  });

  it('reads only a run that judged this pull request, into its base: never another’s at the same head', async () => {
    const said = async (annotations: unknown[]) => {
      github({ '/check-runs/5/annotations': annotations, '/check-runs?': runAt(annotations.length) });
      return judge(run, theirs);
    };
    const runAt = (count: number) => ({
      check_runs: [
        {
          id: 5,
          name: 'gates / test integrity',
          head_sha: HEAD,
          status: 'completed',
          conclusion: 'success',
          app: { slug: 'github-actions' },
          output: { annotations_count: count },
        },
      ],
    });
    // Another pull request's, from another branch at the same commit, whichever it excused: a wait, as its own may
    // yet run again, and none of its excuses are tags here.
    const excused = { path: 'test/a.test.ts', annotation_level: 'warning', message: 'x' };
    expect(await said([judgedFor(10), excused])).toMatchObject({
      pass: false,
      rule: 'held',
      tags: [],
      pending: "test integrity's run at aaaaaaa judged #10, not #9",
    });
    // Its own, judged into another base before it was retargeted, or a run that says nothing of what it judged: a hold.
    for (const [annotations, words] of [
      [[judgedFor(9, 'dev')], "test integrity's run at aaaaaaa judged #9 into dev, not main"],
      [[], "test integrity's run at aaaaaaa does not say which pull request it judged"],
    ] as const) {
      const held = await said([...annotations]);
      expect(held).toMatchObject({ pass: false, rule: 'held' });
      expect(held.title).toContain(words);
      expect(held.pending).toBeUndefined();
    }
    // Its own run into another base, or one that says nothing, still tags the tests it excused: a tag only holds.
    const kept = await said([judgedFor(9, 'dev'), excused]);
    expect(kept.tags.map((t) => t.tag)).toEqual(['test-loosening']);
    expect(await said([judgedFor(9)])).toMatchObject({ pass: true, rule: 'low-risk' });
  });

  describe("a move, taken from the move job's answers", () => {
    const FACTORY = 'the-roganator/cv-software-factory';
    const here: PullRequest = {
      ...theirs,
      head: { ...theirs.head, ref: 'factory/pin/prometheus', repo: { full_name: FACTORY } },
      base: { ref: 'main', repo: { full_name: FACTORY } },
    };
    const files = [{ filename: 'deploy/base/telemetry/prometheus.yaml', status: 'modified', patch: '-a\n+b' }];
    const title = 'The scan’s move of prometheus to 29.47.2, made by the gate on main and the same as the pull request';
    const taking = (answers: Map<string, MoveAnswer> | undefined, repo = FACTORY) => ({
      ...run,
      repo,
      moves: { kind: 'take' as const, answers },
    });

    it('passes on its answer at its head, in either repository, and holds on any other', async () => {
      github({ '/pulls/9/files': files });
      const passed = await judge(taking(new Map([[`9@${HEAD}`, { rule: 'move', title }]])), here);
      expect(passed).toMatchObject({ pass: true, rule: 'move', title });
      const major = await judge(taking(new Map([[`9@${HEAD}`, { rule: 'major', title }]])), here);
      expect(major).toMatchObject({ pass: true, rule: 'major' });
      const lock = [{ filename: 'pnpm-lock.yaml', status: 'modified', patch: '-a\n+b' }];
      github({ '/pulls/9/files': lock });
      const app = await judge(
        taking(new Map([[`9@${HEAD}`, { rule: 'move', title }]]), theirs.base.repo.full_name),
        theirs,
      );
      expect(app).toMatchObject({ pass: true, rule: 'move', tags: [{ tag: 'dependency-change' }] });
      github({ '/pulls/9/files': files });
      const held = await judge(taking(new Map([[`9@${HEAD}`, { reason: 'a move backwards' }]])), here);
      expect(held).toMatchObject({ pass: false, rule: 'held' });
      expect(held.title).toContain('nor a move: a move backwards');
      // An answer for another head is a wait for the run the push started, never a verdict on this head; none at all
      // is no move.
      const stale = await judge(taking(new Map([[`9@${EARLIER}`, { rule: 'move', title }]])), here);
      const why = `the move job did not judge #9 at ${HEAD.slice(0, 7)}, which the run its push started judges`;
      expect(stale).toMatchObject({ pass: false, rule: 'held', pending: why });
      expect(stale.title).toContain(`Not judged yet: ${why}`);
      expect(stale.title).not.toContain('nor a move');
      expect((await judge(taking(undefined), here)).title).toContain('gave the gate no answers it could read');
      const elsewhere = { ...here, base: { ...here.base, ref: 'feat/below' } };
      expect((await judge(taking(new Map([[`9@${HEAD}`, { rule: 'move', title }]])), elsewhere)).title).toContain(
        'it is into feat/below, and a move is judged into main alone',
      );
    });

    it('never passes anyone else’s, an exact copy of the App’s change though it is, and asks nothing of it', async () => {
      github({ '/pulls/9/files': files });
      const answers = new Map<string, MoveAnswer>([[`9@${HEAD}`, { rule: 'move', title }]]);
      let asked = 0;
      const reading = {
        ...run,
        repo: FACTORY,
        moves: {
          kind: 'read' as const,
          read: async () => {
            asked++;
            return { rule: 'move' as const, title };
          },
        },
      };
      for (const id of [42, DEPENDABOT]) {
        expect(await judge(taking(answers), { ...here, user: { id } })).toMatchObject({ pass: false, rule: 'held' });
        expect(await judge(reading, { ...here, user: { id } })).toMatchObject({ pass: false, rule: 'held' });
      }
      expect(asked).toBe(0);
    });

    it('holds on the reader’s own words when it throws, rather than reading the pull request as unread', async () => {
      github({ '/pulls/9/files': files });
      const throwing = {
        ...run,
        repo: FACTORY,
        moves: {
          kind: 'read' as const,
          read: async () => {
            throw new Error('git could not fetch');
          },
        },
      };
      const said = await judge(throwing, here);
      expect(said).toMatchObject({ pass: false, rule: 'held' });
      expect(said.title).toContain('nor a move: the move job could not work it out (git could not fetch)');
      expect(said.title).not.toContain('could not read the pull request whole');
    });

    it('reads only answers that are whole, as the job writes them', () => {
      const answers = new Map<string, MoveAnswer>([
        [`9@${HEAD}`, { rule: 'move', title }],
        [`10@${EARLIER}`, { rule: 'major', title }],
        [`11@${HEAD}`, { reason: 'no' }],
        [`12@${HEAD}`, { none: 'none' }],
        [`13@${HEAD}`, { pending: 'the scan of main it would pass by was judged 40 hours ago' }],
      ]);
      expect(readAnswers(writeAnswers(answers))).toEqual(answers);
      expect(readAnswers('{}')).toEqual(new Map());
      for (const bad of [
        '',
        'not json',
        '[]',
        JSON.stringify({ '9': { move: title } }),
        JSON.stringify({ [`9@${HEAD}`]: { move: title, reason: 'x' } }),
        JSON.stringify({ [`9@${HEAD}`]: { title } }),
        JSON.stringify({ [`9@${HEAD}`]: { rule: 'move', title } }),
        JSON.stringify({ [`9@${HEAD}`]: { move: '' } }),
        JSON.stringify({ [`9@${HEAD}`]: { move: 'x'.repeat(1001) } }),
      ])
        expect(readAnswers(bad), bad).toBeUndefined();
    });
  });

  describe('the move job, which hands the gate its answers once it has judged', () => {
    const title = 'The scan’s move of prometheus to 29.47.2, made by the gate on main and the same as the pull request';
    /**
     * The move job on the run of #9's head, each request to GitHub first asked of `fails`, by how many have been made
     * and its path: a failure to throw, a response to give instead, or nothing to let it through. The run is of the
     * pull request's gates, or of the merge queue's commit made for it, in `repo`, with GitHub's answers as `over`
     * changes them. Gives what it wrote as its output, and the reader's answer, which is each run's own: what an
     * earlier run kept is never taken for this one's.
     */
    let runs = 0;
    const job = async (
      fails: (tried: number, path: string) => Error | Response | undefined,
      queued = false,
      { repo = APP_REPO, over = {} }: { repo?: string; over?: Record<string, unknown> } = {},
    ) => {
      const dir = mkdtempSync(join(tmpdir(), 'gate-move-job-'));
      const output = join(dir, 'output');
      const url = `https://api.github.com/repos/${repo}`;
      const nine: PullRequest = {
        ...theirs,
        head: { ...theirs.head, repo: { full_name: repo } },
        base: { ...theirs.base, repo: { full_name: repo } },
      };
      const run = queued
        ? { event: 'merge_group', head_branch: `gh-readonly-queue/main/pr-9-${HEAD}`, head_sha: EARLIER }
        : { event: 'pull_request', pull_requests: [{ number: 9, base: { repo: { url } } }] };
      writeFileSync(join(dir, 'event.json'), JSON.stringify({ workflow_run: run }));
      vi.stubEnv('GITHUB_REPOSITORY', repo);
      vi.stubEnv('GITHUB_EVENT_NAME', 'workflow_run');
      vi.stubEnv('GITHUB_EVENT_PATH', join(dir, 'event.json'));
      vi.stubEnv('GITHUB_OUTPUT', output);
      github({ '/pulls/9': nine, [`/commits/${HEAD}/pulls`]: [nine], ...over });
      const answering = globalThis.fetch;
      let tried = 0;
      vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
        const failure = fails(++tried, String(args[0]));
        if (failure instanceof Error) throw failure;
        return failure ?? answering(...args);
      });
      vi.useFakeTimers({ toFake: ['setTimeout'] });
      try {
        const said = { rule: 'move' as const, title: `${title}, run ${++runs}` };
        const judging = main(['--moves'], async () => said).then(
          () => 'judged',
          (error: unknown) => error,
        );
        await vi.runAllTimersAsync();
        const ended = await judging;
        return { ended, tried, said, written: existsSync(output) ? readFileSync(output, 'utf-8') : '' };
      } finally {
        vi.useRealTimers();
        vi.unstubAllEnvs();
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const lost = () => new TypeError('fetch failed', { cause: new Error('other side closed') });

    it('tries again when its first request to GitHub is lost, and writes the answers of the try that judged', async () => {
      const { ended, said, written } = await job((tried) => (tried === 1 ? lost() : undefined));
      expect(ended).toBe('judged');
      expect(written.match(/^answers=/gm)).toHaveLength(1);
      expect(readAnswers(written.replace(/^answers=/, ''))?.get(`9@${HEAD}`)).toEqual(said);
    });

    it('tries again, as on the pull request, when the merge queue’s run cannot read the pull request', async () => {
      const { ended, said, written } = await job((tried) => (tried === 1 ? lost() : undefined), true);
      expect(ended).toBe('judged');
      expect(readAnswers(written.replace(/^answers=/, ''))?.get(`9@${HEAD}`)).toEqual(said);
    });

    it('tries again when its second read is lost, the list at the head or the queue’s stack, never writing short of a head', async () => {
      for (const queued of [false, true]) {
        const { ended, said, written } = await job((tried) => (tried === 2 ? lost() : undefined), queued);
        expect(ended).toBe('judged');
        expect(written.match(/^answers=/gm)).toHaveLength(1);
        expect(readAnswers(written.replace(/^answers=/, ''))?.get(`9@${HEAD}`)).toEqual(said);
      }
    });

    it('reads CODEOWNERS again when its first read of it is lost', async () => {
      let lostOnce = false;
      const { ended, said, written } = await job(
        (_, path) => {
          if (lostOnce || !path.includes('CODEOWNERS')) return undefined;
          lostOnce = true;
          return new Response('no', { status: 502 });
        },
        false,
        // A repository no other test reads, as its CODEOWNERS is kept once read.
        { repo: 'o/owners-lost-once' },
      );
      expect(lostOnce).toBe(true);
      expect(ended).toBe('judged');
      expect(readAnswers(written.replace(/^answers=/, ''))?.get(`9@${HEAD}`)).toEqual(said);
    });

    it('answers for the App’s when anyone else’s at the head cannot be read, and never while the App’s own cannot', async () => {
      const other: PullRequest = {
        ...theirs,
        number: 10,
        user: { id: 42 },
        head: { ...theirs.head, ref: 'fix/x' },
        base: { ...theirs.base, ref: 'feat/below' },
      };
      const over = { '/pulls/10': other, [`/commits/${HEAD}/pulls`]: [other, theirs] };
      const unread = (number: number) => (_: number, path: string) =>
        path.includes(`/pulls/${number}/reviews`) ? new Response('no', { status: 502 }) : undefined;
      const { ended, said, written } = await job(unread(10), false, { over });
      expect(ended).toBe('judged');
      // The other has no answer: the gate reads it itself, and holds the head while it cannot.
      expect(readAnswers(written.replace(/^answers=/, ''))).toEqual(new Map([[`9@${HEAD}`, said]]));
      const own = await job(unread(9), false, { over });
      expect(String(own.ended)).toContain('could not read the pull request');
      expect(own.written).not.toContain('answers=');
    });

    it('writes no answers when every try fails, so the gate is told it has none, never to wait', async () => {
      const { ended, tried, written } = await job(lost);
      expect(ended).toBeInstanceOf(TypeError);
      expect(tried).toBe(PIN_BACKOFF_MS.length + 1);
      expect(written).not.toContain('answers=');
    });

    it('does not try again an answer a later try would not change', async () => {
      const { ended, tried, written } = await job(() => new Response('Not Found', { status: 404 }));
      expect(String(ended)).toContain('404 Not Found');
      expect(tried).toBe(1);
      expect(written).not.toContain('answers=');
    });
  });

  describe('an exact pin of the factory’s workflows', () => {
    const FACTORY = 'the-roganator/cv-software-factory';
    const OLD = '1'.repeat(40);
    const NEW = '2'.repeat(40);
    const call = (workflow: string, commit: string) =>
      `    uses: ${FACTORY}/.github/workflows/${workflow}.yml@${commit} # main`;
    const caller = (workflow: string, commit: string) => `jobs:\n  ${workflow}:\n${call(workflow, commit)}\n`;
    const bump: PullRequest = {
      ...theirs,
      user: { id: DEPENDABOT },
      head: { ...theirs.head, ref: 'dependabot/github_actions/factory-0b5a7c9d1e' },
      changed_files: 2,
    };
    const moved = (workflow: string) => ({
      filename: `.github/workflows/${workflow}.yml`,
      status: 'modified',
      patch: `@@ -1,3 +1,3 @@\n jobs:\n   ${workflow}:\n-${call(workflow, OLD)}\n+${call(workflow, NEW)}`,
    });
    /** One of the factory's workflows, with what it declares to a caller. */
    const declares = (secrets = '      KEY:\n        required: false\n') =>
      `on:\n  workflow_call:\n    secrets:\n${secrets}jobs: {}\n`;
    /** The app's repository with two callers, both moved, and the factory's with NEW on main, ahead of OLD. */
    const bumped = (over: Record<string, unknown> = {}) => {
      github({
        '/pulls/9/files': [moved('codeql'), moved('review')],
        '/contents/.github/workflows?ref=': [
          { name: 'codeql.yml', path: '.github/workflows/codeql.yml', type: 'file' },
          { name: 'review.yml', path: '.github/workflows/review.yml', type: 'file' },
          { name: 'check.yml', path: '.github/workflows/check.yml', type: 'file' },
          { name: 'notes', path: '.github/workflows/notes', type: 'dir' },
        ],
        '/contents/.github/workflows/codeql.yml': caller('codeql', NEW),
        '/contents/.github/workflows/review.yml': caller('review', NEW),
        '/contents/.github/workflows/check.yml':
          'jobs:\n  check:\n    steps:\n      - uses: actions/checkout@1111 # v4\n',
        [`/repos/${FACTORY}/compare/${OLD}...${NEW}`]: { status: 'ahead' },
        [`/repos/${FACTORY}/compare/${NEW}...main`]: { status: 'ahead' },
        [`/repos/${FACTORY}/contents/.github/workflows/`]: declares(),
        ...over,
      });
      const asked: string[] = [];
      const answer = globalThis.fetch;
      vi.stubGlobal('fetch', async (url: string) => {
        asked.push(new URL(url).pathname);
        return answer(url);
      });
      return asked;
    };
    afterEach(() => vi.useRealTimers());

    it('passes Dependabot’s bump as an exact pin, with no reading of test integrity, on its head and on the queue’s commit', async () => {
      bumped();
      for (const each of [run, { ...run, queue: { number: 9, commit: EARLIER } }]) {
        const said = await judge(each, bump);
        expect(said).toMatchObject({
          pass: true,
          rule: 'exact-pin',
          title:
            "An exact pin of the factory's workflows: its 2 calls of them move to 2222222, which is on the factory's main and ahead of 1111111",
        });
        // Test integrity's run of a change under .github/ is no reading, and holds the App's: never this.
        expect(said.pending).toBeUndefined();
      }
    });

    it('holds one that leaves a call behind, or moves to a commit that is not on the factory’s main, saying why', async () => {
      bumped({ '/contents/.github/workflows/review.yml': caller('review', OLD) });
      expect((await judge(run, bump)).title).toBe(
        "Not an exact pin of the factory's workflows: .github/workflows/review.yml at its head still calls the factory at 1111111: every call moves together: waits for Martin to approve aaaaaaa",
      );
      bumped({ [`/repos/${FACTORY}/compare/${NEW}...main`]: { status: 'diverged' } });
      const said = await judge(run, bump);
      expect(said).toMatchObject({ pass: false, rule: 'held' });
      expect(said.pending).toBeUndefined();
      expect(said.title).toContain("Not an exact pin of the factory's workflows: 2222222 is not on the factory's main");
    });

    it('reads the calls at what merges: a call main gained since the branch was made holds it in the merge queue', async () => {
      // The head moves every call it has; main has since gained a third, at the old commit, which the queue's commit
      // for it holds beside the two it moves.
      const asked = bumped({
        [`/contents/.github/workflows?ref=${EARLIER}`]: [
          { name: 'codeql.yml', path: '.github/workflows/codeql.yml', type: 'file' },
          { name: 'review.yml', path: '.github/workflows/review.yml', type: 'file' },
          { name: 'gates.yml', path: '.github/workflows/gates.yml', type: 'file' },
        ],
        [`/contents/.github/workflows/gates.yml?ref=${EARLIER}`]: caller('gates', OLD),
      });
      expect(await judge(run, bump)).toMatchObject({ pass: true, rule: 'exact-pin' });
      expect(asked.some((path) => path.endsWith('/gates.yml'))).toBe(false);
      const queued = await judge({ ...run, queue: { number: 9, commit: EARLIER } }, bump);
      expect(queued).toMatchObject({ pass: false, rule: 'held' });
      expect(queued.title).toBe(
        "Not an exact pin of the factory's workflows: .github/workflows/gates.yml on the merge queue's commit bbbbbbb still calls the factory at 1111111: every call moves together: waits for Martin to approve aaaaaaa",
      );
      // The queue's commit for another pull request, a stack's top, says nothing of this one's calls: its head does.
      expect(await judge({ ...run, queue: { number: 10, commit: EARLIER } }, bump)).toMatchObject({ pass: true });
      // Once the queue's commit has that call at the new commit too, it passes, the workflow it calls read with the rest.
      bumped({
        [`/contents/.github/workflows?ref=${EARLIER}`]: [
          { name: 'gates.yml', path: '.github/workflows/gates.yml', type: 'file' },
        ],
        [`/contents/.github/workflows/gates.yml?ref=${EARLIER}`]: caller('gates', NEW),
      });
      expect(await judge({ ...run, queue: { number: 9, commit: EARLIER } }, bump)).toMatchObject({
        pass: true,
        rule: 'exact-pin',
      });
    });

    it('holds one whose workflow declares otherwise to its caller at the new commit, or is gone there, for Martin', async () => {
      const review = `/repos/${FACTORY}/contents/.github/workflows/review.yml?ref=${NEW}`;
      const asked = bumped({
        [review]: declares('      KEY:\n        required: false\n      NEW_KEY:\n        required: true\n'),
      });
      const said = await judge(run, bump);
      // Each of the two workflows called, at each of the two commits, from the factory's repository.
      expect(asked.filter((path) => path.startsWith(`/repos/${FACTORY}/contents/`)).sort()).toEqual([
        `/repos/${FACTORY}/contents/.github/workflows/codeql.yml`,
        `/repos/${FACTORY}/contents/.github/workflows/codeql.yml`,
        `/repos/${FACTORY}/contents/.github/workflows/review.yml`,
        `/repos/${FACTORY}/contents/.github/workflows/review.yml`,
      ]);
      expect(said).toMatchObject({ pass: false, rule: 'held' });
      expect(said.pending).toBeUndefined();
      expect(said.title).toBe(
        "Not an exact pin of the factory's workflows: the factory's review.yml declares otherwise at 2222222 than at 1111111 (the secret NEW_KEY is added): what its caller gives it may have to change with it, so this bump is Martin's, who moves the pin and the caller together: waits for Martin to approve aaaaaaa",
      );
      bumped({ [review]: 404 });
      expect((await judge(run, bump)).title).toContain("the factory's review.yml is not there at 2222222");
    });

    it('waits while GitHub does not answer for what a workflow declares', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout'] });
      bumped({ [`/repos/${FACTORY}/contents/.github/workflows/review.yml?ref=${NEW}`]: 502 });
      const judging = judge(run, bump);
      await vi.runAllTimersAsync();
      const said = await judging;
      expect(said).toMatchObject({ pass: false, rule: 'held' });
      expect(said.pending).toContain('the gate could not check its exact pin');
    });

    it('holds one whose commit GitHub does not have, trying once: an answer a later try would not change', async () => {
      const asked = bumped({ [`/repos/${FACTORY}/compare/${OLD}...${NEW}`]: 404 });
      const said = await judge(run, bump);
      expect(asked.filter((path) => path.includes('/compare/'))).toHaveLength(2);
      expect(said).toMatchObject({ pass: false, rule: 'held' });
      expect(said.pending).toBeUndefined();
      expect(said.title).toContain(
        "Not an exact pin of the factory's workflows: the gate could not check it: GET /repos/",
      );
    });

    it('waits, never passing, while GitHub does not answer, having tried again', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout'] });
      const asked = bumped({ [`/repos/${FACTORY}/compare/${NEW}...main`]: 503 });
      const judging = judge(run, bump);
      await vi.runAllTimersAsync();
      const said = await judging;
      expect(asked.filter((path) => path.endsWith('...main'))).toHaveLength(PIN_BACKOFF_MS.length + 1);
      expect(said).toMatchObject({ pass: false, rule: 'held' });
      expect(said.unchecked).toContain('503');
      expect(said.pending).toContain('the gate could not check its exact pin');
      expect(said.title).toContain('Not judged yet: the gate could not check its exact pin');
    });

    it('reads nothing of the factory for anyone else’s, nor for a change that touches no call of its workflows', async () => {
      const reads = (asked: string[]) => asked.filter((path) => /\/compare\/|contents\/\.github\/workflows/.test(path));
      // A stranger's, with the very same change: refused on who opened it, before anything is read.
      let asked = bumped();
      const strangers = await judge(run, { ...bump, user: { id: 42 } });
      expect(strangers.title).toBe(
        "Not an exact pin of the factory's workflows: Dependabot did not open it: waits for Martin to approve aaaaaaa",
      );
      expect(reads(asked)).toEqual([]);
      // The App's is judged by its own rules, which hold every change under .github/.
      asked = bumped();
      const apps = await judge(run, { ...bump, user: { id: FACTORY_APP } });
      expect(apps).toMatchObject({ pass: false, rule: 'held' });
      expect(apps.title).toContain(
        "it changes .github/workflows/codeql.yml, so test integrity's run is not the workflow on main's",
      );
      expect(reads(asked)).toEqual([]);
      // Dependabot's of third-party actions alone: no exact pin of the factory's, and nothing said of one.
      asked = bumped({
        '/pulls/9/files': [
          {
            filename: '.github/workflows/check.yml',
            status: 'modified',
            patch: '-      - uses: actions/checkout@1111 # v4\n+      - uses: actions/checkout@2222 # v5',
          },
        ],
      });
      expect((await judge(run, { ...bump, changed_files: 1 })).title).toBe('Waits for Martin to approve aaaaaaa');
      expect(reads(asked)).toEqual([]);
    });
  });

  describe('an exact pin it could not check', () => {
    const pinPr: PullRequest = { ...theirs, head: { ...theirs.head, ref: 'factory/deploy' } };
    const digest = (c: string) => `sha256:${c.repeat(64)}`;
    const pinFiles = [
      {
        filename: 'deploy/website/kustomization.yaml',
        status: 'modified',
        patch: `@@ -1,3 +1,3 @@\n images:\n-- digest: ${digest('1')}\n+- digest: ${digest('2')}\n   newName: ghcr.io/the-roganator/cv-worlds-worst-website`,
      },
    ];
    const kustomization = `images:\n- digest: ${digest('2')}\n  newName: ghcr.io/the-roganator/cv-worlds-worst-website\n`;
    afterEach(() => vi.useRealTimers());

    it('is tried again, and if it still cannot be made, a wait that names why: never a pass, nor its tags', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout'] });
      let tokens = 0;
      github({
        '/pulls/9/files': pinFiles,
        '/contents/deploy/website/kustomization.yaml': kustomization,
      });
      const answer = globalThis.fetch;
      vi.stubGlobal('fetch', async (url: string) => {
        if (url.startsWith('https://ghcr.io/token')) {
          tokens++;
          return new Response('down', { status: 503 });
        }
        return answer(url);
      });
      const judging = judge(run, pinPr);
      await vi.runAllTimersAsync();
      const said = await judging;
      // Once, and once after each wait, for the digest it sets and the one it replaces: none is kept to answer the next.
      expect(tokens).toBe(2 * (PIN_BACKOFF_MS.length + 1));
      expect(said).toMatchObject({ pass: false, rule: 'held' });
      expect(said.unchecked).toContain('ghcr.io answered 503');
      expect(said.pending).toContain('the gate could not check its exact pin');
      expect(said.title).toContain('Not judged yet: the gate could not check its exact pin');
      // deploy/ is code-owned, and that tag is still found, but it is not what holds it.
      expect(said.tags.map((t) => t.tag)).toEqual(['code-owned']);
      expect(said.title).not.toContain('risk tags');
    });

    it('holds it saying why when GitHub answers what a later try would not change, trying once', async () => {
      let reads = 0;
      github({
        '/pulls/9/files': pinFiles,
        '/contents/deploy/website/kustomization.yaml': 403,
      });
      const answer = globalThis.fetch;
      vi.stubGlobal('fetch', async (url: string) => {
        if (url.includes('/contents/deploy/')) reads++;
        return answer(url);
      });
      const said = await judge(run, pinPr);
      expect(reads).toBe(1);
      expect(said).toMatchObject({ pass: false, rule: 'held' });
      expect(said.pending).toBeUndefined();
      expect(said.title).toContain('Not an exact pin: the gate could not check it: GET /repos/');
    });

    it('is a judgement when GHCR answers that the image is not there, said in the hold', async () => {
      github({
        '/pulls/9/files': pinFiles,
        '/contents/deploy/website/kustomization.yaml': kustomization,
      });
      const answer = globalThis.fetch;
      vi.stubGlobal('fetch', async (url: string) => {
        if (url.startsWith('https://ghcr.io/token')) return Response.json({ token: 'x' });
        if (url.startsWith('https://ghcr.io/v2/')) return new Response('none', { status: 404 });
        return answer(url);
      });
      const said = await judge(run, pinPr);
      expect(said).toMatchObject({ pass: false, rule: 'held' });
      expect(said.pending).toBeUndefined();
      expect(said.title).toContain(
        `Not an exact pin: ghcr.io/the-roganator/cv-worlds-worst-website@${'2'.repeat(7)}: ghcr.io answered 404`,
      );
    });
  });
});

describe('trying a check that could not be made again', () => {
  const clock = (start = 0) => {
    let at = start;
    const waits: number[] = [];
    return {
      waits,
      now: () => at,
      sleep: async (ms: number) => {
        waits.push(ms);
        at += ms;
      },
    };
  };
  const failing = (times: number) => {
    let tried = 0;
    return async () => {
      tried++;
      if (tried <= times) throw new Error(`try ${tried}`);
      return 'checked';
    };
  };

  const limits = (backoff: number[], until = 1_000, tryMs = 0) => ({ backoff, until, tryMs });

  it('tries again after each wait, and stops at the first that answers', async () => {
    const c = clock();
    expect(await retrying(failing(2), limits([5, 15, 30]), c)).toBe('checked');
    expect(c.waits).toEqual([5, 15]);
  });

  it('gives the last error once the waits run out, or the next try would not end in time', async () => {
    const c = clock();
    await expect(retrying(failing(9), limits([5, 15]), c)).rejects.toThrow('try 3');
    // A try takes up to 100: one at 905 would end past 1,000.
    const late = clock(800);
    await expect(retrying(failing(9), limits([5, 100], 1_000, 100), late)).rejects.toThrow('try 2');
    expect(late.waits).toEqual([5]);
    // With no time for even one, none starts.
    let tried = 0;
    const none = retrying(
      async () => {
        tried++;
        return 'checked';
      },
      limits([5], 1_000, 100),
      clock(950),
    );
    await expect(none).rejects.toThrow('the job had no time left to check it');
    expect(tried).toBe(0);
  });

  it('ends a try at the deadline, whatever it waits on', async () => {
    const hangs = () => new Promise<string>(() => {});
    await expect(retrying(hangs, limits([5], Date.now() + 20, 0))).rejects.toThrow(
      'a try ran out of the time the job leaves it',
    );
  });

  it('does not try again an answer a later try would not change', async () => {
    const c = clock();
    let tried = 0;
    const bad = async () => {
      tried++;
      throw new SyntaxError('Unexpected token');
    };
    await expect(retrying(bad, limits([5, 15]), c)).rejects.toThrow('Unexpected token');
    expect(tried).toBe(1);
    expect(definite(new SyntaxError('x'))).toBe(true);
    expect(definite(new Error('x'))).toBe(false);
  });

  it('starts cosign with where it is found and its home, and none of the step’s tokens', async () => {
    // A cosign of the test's own, first on PATH, which writes down what it was started with.
    const dir = mkdtempSync(join(tmpdir(), 'gate-cosign-'));
    try {
      const said = join(dir, 'said');
      writeFileSync(join(dir, 'cosign'), `#!/bin/sh\n{ env; echo "ARGS $*"; } > '${said}'\n`);
      chmodSync(join(dir, 'cosign'), 0o755);
      vi.stubEnv('PATH', `${dir}${delimiter}${process.env.PATH ?? ''}`);
      vi.stubEnv('HOME', dir);
      // By hand: in the job it is sandbox.sh that gives it an environment (scripts/sandbox.test.ts).
      vi.stubEnv('GITHUB_ACTIONS', '');
      vi.stubEnv('GH_TOKEN', 'the-job-token');
      vi.stubEnv('CHECKS_TOKEN', 'the-app-token');
      vi.stubEnv('ACTIONS_RUNTIME_TOKEN', 'the-runner-token');
      await cosignVerify('o/r', HEAD, `ghcr.io/o/r@sha256:${'c'.repeat(64)}`);
      const lines = readFileSync(said, 'utf-8').trim().split('\n');
      const env = Object.fromEntries(lines.filter((l) => !l.startsWith('ARGS ')).map((l) => l.split(/=(.*)/s)));
      // The shell that stands in for cosign adds a few of its own (PWD, SHLVL, _); the gate gave it these two alone.
      expect(env.PATH).toBe(process.env.PATH);
      expect(env.HOME).toBe(dir);
      expect(
        Object.keys(env).filter((name) => !['PATH', 'HOME', 'PWD', 'OLDPWD', 'SHLVL', '_'].includes(name)),
      ).toEqual([]);
      expect(lines.join('\n')).not.toMatch(/the-(job|app|runner)-token/);
      expect(lines.find((l) => l.startsWith('ARGS '))).toBe(
        `ARGS verify --certificate-identity https://github.com/o/r/.github/workflows/build.yml@refs/heads/main --certificate-oidc-issuer https://token.actions.githubusercontent.com --certificate-github-workflow-repository o/r --certificate-github-workflow-ref refs/heads/main --certificate-github-workflow-sha ${HEAD} ghcr.io/o/r@sha256:${'c'.repeat(64)}`,
      );
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tells a missing signature from a look that failed', () => {
    expect(unsigned('Error: no matching signatures: none of the expected identities matched')).toBe(true);
    expect(unsigned('Error: no signatures found')).toBe(true);
    // cosign gathers what it could not verify under "no matching signatures" too.
    expect(unsigned('Error: no matching signatures: Get "https://rekor.sigstore.dev/api": dial tcp: i/o timeout')).toBe(
      false,
    );
    expect(unsigned('Error: no matching signatures: unexpected status code 503')).toBe(false);
    expect(unsigned('Error: getting signatures: GET https://ghcr.io/v2/x: unexpected EOF')).toBe(false);
    expect(unsigned('Error: fetching TUF root: connection refused')).toBe(false);
    expect(unsigned('Error: no matching signatures: dial tcp: lookup rekor.sigstore.dev: no such host')).toBe(false);
    expect(unsigned('Error: no matching signatures: GET https://ghcr.io/v2/x: unexpected status code 401')).toBe(false);
    // Numbers and words in what it found are no failed look: a log index, a subject naming a connection.
    expect(unsigned('Error: no matching signatures: log index 503 got subject https://x/connection')).toBe(true);
    expect([408, 429, 500, 502, 503].every(momentary)).toBe(true);
    expect([401, 403, 404].some(momentary)).toBe(false);
  });
});
