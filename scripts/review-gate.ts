/**
 * The review gate (ADR 0014): whether a pull request has Martin's say, posted as the `review` check by the review App.
 * It passes when Martin opened the pull request from a branch here, or when his latest verdict on it approves the commit
 * at its head; otherwise by the rest of approval routing's rules (`review-routing.ts`): an exact pin, the App's of
 * images signed on main or Dependabot's of the commit the factory's workflows are called at, among them. A move's answer, which reads the
 * pull request's commits and the scan's moves, is worked out by review.yml's `move` job, with the scan's state key
 * alone (`scripts/moves.ts`), and taken here from `MOVES`: the gate itself, which holds the review App's key, imports
 * nothing that reads a head. Nothing else in the rule depends on the base, so a pull request into any branch is judged, a stacked one's into
 * the branch below it too.
 *
 *     node scripts/review-gate.ts                                 # in review.yml, which GitHub runs from main's copy only
 *     node scripts/review-gate.ts --print <owner/name> <number>   # by hand, posting nothing
 *
 * It reads the event GitHub hands the workflow, and the pull request and its reviews through the API, and never the
 * pull request's code. It runs on `workflow_run`, after `pull-request.yml` ran, which runs as the pull request or
 * the queue's commit has it and so holds nothing that can write:
 *
 * - for a pull request opened, pushed to, reopened, made ready or edited, and for a review of one: the check goes on the
 *   pull request's head as it is now, judged on every open pull request here whose head that commit is, since a check
 *   on a commit is each one's. It passes only when each passes, and otherwise names those that do not, so every run
 *   that judges a commit, whichever pull request asked, says the same of it from the same reviews;
 * - for the merge queue: the check goes on the merge group's commit, judged on the pull request it was made for, which
 *   the queue names in its branch. A queued stack has an entry for each of its pull requests, each with a branch of
 *   that ordinary name and built on the entry below it, so an upper one's commit carries the changes below it too: one
 *   into another branch is judged with every pull request below it, down to the one into main, and passes only when
 *   each does. A branch the gate does not know, or a stack it cannot follow down to main, fails the check there,
 *   saying why.
 *
 * A pull request it finds open always gets a verdict, passing or failing, so a missing check never hides why a pull
 * request waits. The verdict is in the check's title and the run's log; the gate writes no file. An exact pin's check
 * that could not be made is tried again, and if it still cannot be, holds the pull request as a wait, saying why,
 * unless the review App's pass on the commit, which checked the same pins, stands: then that is its verdict, and the
 * log says so.
 *
 * Anyone who can push a branch can make a run of a workflow named "pull request", so a `workflow_run` says only
 * which pull request to look at again. The verdict is always read afresh from GitHub, so a forged request reruns the
 * honest gate.
 *
 *     GH_TOKEN         the workflow's token, to read the pull request and its reviews
 *     CHECKS_TOKEN     the review App's installation token, to post the check. Without it, the verdict is said and not
 *                      posted: the App is not set up yet
 *     GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, GITHUB_REPOSITORY, GITHUB_API_URL   as Actions sets them
 */
import { execFile } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { cutPending, type Found, type Judged, readVerdict, verdictBlock } from '../policy/review-verdict.ts';
import {
  type Annotation,
  appOpened,
  type CheckRun,
  callsFactory,
  codeOwners,
  type Decision,
  exactPin,
  excusedTests,
  FACTORY_APP,
  FACTORY_REPO,
  type Facts,
  type FileChange,
  fromHere,
  type IssueEvent,
  MARTIN,
  type MoveResult,
  notJudged,
  type OwnerRule,
  type PullRequest,
  RETARGETED,
  REVIEW_APP,
  type Review,
  riskLabelsRemoved,
  route,
  stands,
  TEST_INTEGRITY_CHECK,
  tagsOf,
  testIntegrityRun,
  type Verdict,
  verdict,
  words,
  workflowPin,
} from './review-routing.ts';

export { MARTIN, type PullRequest, type Review, type Verdict, verdict } from './review-routing.ts';

/** The check the ruleset requires, from the review App's integration only. */
export const CHECK = 'review';

/**
 * The branch the merge queue makes for a pull request: `gh-readonly-queue/<base>/pr-<number>-<base commit>`, the number
 * its second group. pull-request.yml's title matches the same in bash, so it is written as a POSIX extended expression too, and a
 * test holds the two the same.
 */
export const QUEUE_BRANCH = /^(refs\/heads\/)?gh-readonly-queue\/main\/pr-([0-9]+)-[0-9a-f]{7,40}$/;

const short = (sha: string) => sha.slice(0, 7);

/** What a run is asked to look at: a pull request, and the commit its check goes on (its head, unless the queue's). */
export type Target =
  | { kind: 'pull-request'; number: number; commit?: undefined }
  | { kind: 'queue'; number: number; commit: string }
  | { kind: 'find'; owner: string; branch: string; commit: string }
  /** Nothing to judge. With a commit, the check there fails giving the reason: the queue's, on a branch it cannot read. */
  | { kind: 'none'; reason: string; commit?: string };

interface Event {
  workflow_run?: {
    event: string;
    head_branch: string | null;
    head_sha: string;
    head_repository?: { owner: { login: string } } | null;
    pull_requests?: { number: number; base: { ref: string; repo?: { url: string } } }[];
  };
}

/**
 * The open pull requests in `repo` whose head is `commit`, from those GitHub lists for the commit, which include merged
 * ones that contain it, and from `known`, one already found there, in case the list lags behind. For a commit already
 * on the default branch, GitHub lists only the pull request that merged it, so `known` is the only open one found.
 */
export function atHead(
  listed: readonly PullRequest[],
  commit: string,
  repo: string,
  known?: PullRequest,
): PullRequest[] {
  const all = new Map<number, PullRequest>();
  for (const pr of [...listed, ...(known ? [known] : [])]) {
    if (pr.state === 'open' && pr.head.sha === commit && pr.base.repo.full_name === repo) all.set(pr.number, pr);
  }
  return [...all.values()].sort((a, b) => a.number - b.number);
}

/** Pull requests by number, the first few: a check's title is one line, however many share a head. */
const names = (prs: readonly { number: number }[]) =>
  prs.length > 5
    ? `${prs
        .slice(0, 5)
        .map((p) => `#${p.number}`)
        .join(', ')} and ${prs.length - 5} more`
    : prs.map((p) => `#${p.number}`).join(', ');

/**
 * The verdict on a commit that is the head of several open pull requests. A check is on a commit, so it is every one's:
 * it passes only when each passes, and otherwise names those that do not, so every run that judges the commit, from any
 * of them, says the same.
 */
export function together(judged: readonly { number: number; said: Verdict }[]): Verdict {
  if (judged.length === 1 && judged[0]) return judged[0].said;
  const held = judged.filter((j) => !j.said.pass);
  if (held.length === 0) return { pass: true, title: `Each of ${names(judged)} passes` };
  if (held.length === 1 && held[0]) return { pass: false, title: `#${held[0].number}: ${held[0].said.title}` };
  return { pass: false, title: `${names(held)} do not pass: each waits for Martin` };
}

/** The deepest stack the gate follows down from a queued pull request: one deeper fails, as a loop does. */
export const STACK_LIMIT = 10;

/** A queued pull request and those below it, down to the one into main, or why the gate cannot follow them. */
export type Stack = { prs: PullRequest[]; reason?: undefined } | { reason: string; prs?: undefined };

/**
 * The stack a queued pull request heads, from the one into main up to `top`, following each base down to the open pull
 * request here whose head it is. `below(branch)` lists the open pull requests from this repository's branch of that
 * name. It fails unless each step finds exactly one, so a branch two pull requests come from, into different bases,
 * names no stack; and when the pull request below has merged and the one above has not yet been retargeted to main, it
 * finds none, and fails until the queue tries again.
 */
export async function stackOf(
  top: PullRequest,
  repo: string,
  below: (branch: string) => Promise<PullRequest[]>,
): Promise<Stack> {
  const prs = [top];
  for (let at = top; at.base.ref !== 'main'; ) {
    if (prs.length >= STACK_LIMIT)
      return {
        reason: `the stack #${top.number} heads is longer than ${STACK_LIMIT} pull requests, which the gate follows`,
      };
    const base = at.base.ref;
    const found = (await below(base)).filter(
      (pr) =>
        pr.state === 'open' &&
        pr.head.ref === base &&
        pr.head.repo?.full_name === repo &&
        pr.base.repo.full_name === repo,
    );
    const [next, ...more] = found;
    if (!next) return { reason: `#${at.number} is into ${base}, which no open pull request here comes from` };
    if (more.length > 0)
      return { reason: `#${at.number} is into ${base}, which ${names(found)} all come from: no one stack below it` };
    if (prs.some((pr) => pr.number === next.number))
      return { reason: `the stack below #${top.number} comes back to #${next.number}` };
    prs.unshift(next);
    at = next;
  }
  return { prs };
}

/**
 * The pull request a run is about, from the event GitHub handed the workflow, for the repository `repo` (`owner/name`).
 */
export function target(name: string, event: Event, repo: string): Target {
  const run = event.workflow_run;
  if (name !== 'workflow_run' || !run) return { kind: 'none', reason: `nothing to do on ${name}` };
  if (run.event === 'merge_group') {
    const number = QUEUE_BRANCH.exec(run.head_branch ?? '')?.[2];
    // A queued stack's entries have branches of this name too: one the gate cannot read fails the queue's commit, naming
    // the branch.
    if (!number)
      return {
        kind: 'none',
        reason: `the merge queue's branch ${run.head_branch} is not gh-readonly-queue/main/pr-<number>-<commit>, which the gate reads`,
        commit: run.head_sha,
      };
    return { kind: 'queue', number: Number(number), commit: run.head_sha };
  }
  if (run.event === 'pull_request' || run.event === 'pull_request_review') {
    // A pull request whose head is the commit to judge, whichever: every open one with that head is judged with it.
    // GitHub names one only when its branch is in this repository and still at the run's commit; a fork's, or a branch
    // that has moved since, is found by its branch. Only this repository's: a run from a fork's branch can name the
    // fork's own pull requests too.
    const number = run.pull_requests?.find((p) => p.base.repo?.url.endsWith(`/repos/${repo}`))?.number;
    if (number) return { kind: 'pull-request', number };
    const owner = run.head_repository?.owner.login;
    if (!owner || !run.head_branch) return { kind: 'none', reason: `the ${run.event} names no pull request` };
    return { kind: 'find', owner, branch: run.head_branch, commit: run.head_sha };
  }
  return { kind: 'none', reason: `a review is not asked for by ${run.event}` };
}

/** What one run of the gate reads with, and where its verdicts go. */
export interface Run {
  /** The repository whose pull requests it judges, `owner/name`. */
  repo: string;
  /** The workflow's token, to read. */
  read: string;
  /** The review App's token, to post the check; empty, nothing is posted. */
  token: string;
  /** The caller's `AUTONOMY` variable. */
  autonomy: string;
  /** Print each verdict and its summary, and post nothing, whatever the token: for trying the gate by hand. */
  print: boolean;
  /**
   * Where a move's answer comes from: read here, by hand; worked out, by review.yml's `move` job, which holds no
   * secret, for the gate to take; or taken from that job's answers, by the gate, which holds the key and reads no pull
   * request's head itself. Undefined answers to take are none: no pull request is then a move.
   */
  moves?:
    | { kind: 'read'; read: MoveReader }
    | { kind: 'work'; read: MoveReader }
    | { kind: 'take'; answers: Map<string, MoveAnswer> | undefined };
  /**
   * The merge queue's commit the run judges, and the pull request it was made for: that one's move is proved on what
   * the commit merges, onto the entries ahead of it, never on its head onto main's tip alone.
   */
  queue?: { number: number; commit: string };
}

/**
 * Works out a move's answer for a pull request, with the gate's reads of GitHub: `scripts/moves.ts` gives one, so the
 * gate, which holds the key, imports nothing that reads a head.
 */
export type MoveReader = (each: Run, pr: PullRequest, github: GitHub) => Promise<MoveAnswer>;

/** The gate's reads of GitHub's API, for a move's reader. */
export interface GitHub {
  api: <T>(method: string, path: string, token: string) => Promise<T>;
  paged: <T>(path: string, token: string, key?: string) => Promise<T[]>;
}

/**
 * A move's answer for one pull request at one head: what it is (`move`, or `major`) and the verdict's title; the
 * reason a change that touches the scan's moves is refused; or why it is no move at all (scripts/move.ts). The `move`
 * job writes it as `{ "move": title }`, `{ "major": title }`, `{ "reason": why }` or `{ "none": why }`; or as
 * `{ "pending": why }`, why it is not judged yet: it would pass by a scan too old to judge by (scripts/moves.ts).
 */
export type MoveAnswer = MoveResult | { pending: string };

/** A move's answer as the gate takes it: the job's, a wait for a head the job did not judge among them (`answerOf`). */
type Taken = MoveAnswer;

/** The answers the `move` job worked out, by `<number>@<head>`, which it writes for the gate. */
const WORKED = new Map<string, MoveAnswer>();

const answerKey = (pr: PullRequest) => `${pr.number}@${pr.head.sha}`;

/** The most a move's answer may say: a reason, not a log. */
const ANSWER_LIMIT = 1_000;
const cutTo = (text: string) => (text.length > ANSWER_LIMIT ? `${text.slice(0, ANSWER_LIMIT - 1)}…` : text);

/** The answers as the `move` job writes them, which `readAnswers` reads back. */
export function writeAnswers(answers: ReadonlyMap<string, MoveAnswer>): string {
  return JSON.stringify(
    Object.fromEntries(
      [...answers].map(([key, answer]) => [key, 'rule' in answer ? { [answer.rule]: answer.title } : answer]),
    ),
  );
}

/**
 * The `move` job's answers, as review.yml hands them to the gate, or undefined when they are not all well formed: an
 * object of `<number>@<head>` to `{ move }`, `{ major }`, `{ reason }`, `{ none }` or `{ pending }`, each a string of at
 * most ANSWER_LIMIT characters.
 */
export function readAnswers(text: string | undefined): Map<string, MoveAnswer> | undefined {
  if (!text?.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const answers = new Map<string, MoveAnswer>();
  for (const [key, value] of Object.entries(parsed)) {
    if (!/^[1-9]\d*@[0-9a-f]{40}$/.test(key) || typeof value !== 'object' || value === null) return undefined;
    const keys = Object.keys(value);
    const said = (value as Record<string, unknown>)[keys[0] ?? ''];
    const kind = keys[0] ?? '';
    if (keys.length !== 1 || !['move', 'major', 'reason', 'none', 'pending'].includes(kind) || typeof said !== 'string')
      return undefined;
    if (!said || said.length > ANSWER_LIMIT) return undefined;
    answers.set(
      key,
      kind === 'reason'
        ? { reason: said }
        : kind === 'none'
          ? { none: said }
          : kind === 'pending'
            ? { pending: said }
            : { rule: kind as 'move' | 'major', title: said },
    );
  }
  return answers;
}

/**
 * A move's answer for a pull request, from where the run takes it: worked out and kept, by its job; read afresh, by
 * hand; or taken from that job, by the gate, a missing answer a refusal that says so.
 */
async function answerOf(each: Run, pr: PullRequest): Promise<Taken> {
  const from = each.moves ?? { kind: 'take', answers: undefined };
  if (from.kind === 'take') {
    // Made on main's tip: a pull request into another branch is no move.
    if (pr.base.ref !== 'main') return { none: `it is into ${pr.base.ref}, and a move is judged into main alone` };
    if (!from.answers) return { none: 'the move job gave the gate no answers it could read' };
    // The job judged the heads it read; a push since then, or a pull request opened since, while this job waited for a
    // runner, started a run of its own that judges it. Until it does, this one is a wait, never a verdict on a head nothing judged.
    return (
      from.answers.get(answerKey(pr)) ?? {
        pending: `the move job did not judge #${pr.number} at ${short(pr.head.sha)}, which the run its push started judges`,
      }
    );
  }
  // A reader that throws still gives an answer, which the job hands on: the gate then says the job's own reason, never
  // that the job gave none.
  const answer = await from.read(each, pr, { api, paged }).catch(
    (error: unknown): MoveAnswer => ({
      reason: `the move job could not work it out (${(error instanceof Error ? error.message : String(error)).split('\n')[0]?.slice(0, 200)})`,
    }),
  );
  // Cut to what the gate reads, so one long reason (a path the head names) never spoils the others' answers.
  if (from.kind === 'work')
    WORKED.set(
      answerKey(pr),
      'rule' in answer
        ? { rule: answer.rule, title: cutTo(answer.title) }
        : 'reason' in answer
          ? { reason: cutTo(answer.reason) }
          : 'pending' in answer
            ? { pending: cutTo(answer.pending) }
            : { none: cutTo(answer.none) },
    );
  return answer;
}

const apiUrl = () => process.env.GITHUB_API_URL ?? 'https://api.github.com';

async function request(method: string, path: string, token: string, accept: string, body?: unknown) {
  return fetch(`${apiUrl()}${path}`, {
    method,
    headers: {
      accept,
      authorization: `Bearer ${token}`,
      'x-github-api-version': '2022-11-28',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000),
  });
}

/**
 * Whether an answer's status says the server could not answer just then, rather than what it has: a later try may
 * succeed.
 */
export const momentary = (status: number) => status === 408 || status === 429 || status >= 500;

/**
 * An answer from GitHub or GHCR that a later try would not change (a 403 or a 404, say), or a fault of the gate's own,
 * such as cosign missing: no reason to try again, unlike a check that could not be made.
 */
class Answered extends Error {}

/** The error for an answer that was not ok: `Answered` unless a later try may succeed. */
const failed = (status: number, said: string) => (momentary(status) ? new Error(said) : new Answered(said));

async function api<T>(method: string, path: string, token: string, body?: unknown): Promise<T> {
  const response = await request(method, path, token, 'application/vnd.github+json', body);
  if (!response.ok) throw failed(response.status, `${method} ${path}: ${response.status} ${await response.text()}`);
  return (await response.json()) as T;
}

/** A file's text at a commit, through the contents API, or undefined if it is not there. */
async function fileAt(repo: string, path: string, ref: string, token: string): Promise<string | undefined> {
  const where = `/repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`;
  const response = await request('GET', where, token, 'application/vnd.github.raw+json');
  if (response.status === 404) return undefined;
  if (!response.ok) throw failed(response.status, `GET ${where}: ${response.status} ${await response.text()}`);
  return response.text();
}

/** Every item of a list GitHub gives a page at a time, from the answer itself or the key it is under. */
async function paged<T>(path: string, token: string, key?: string): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; ; page++) {
    const answer = await api<unknown>(
      'GET',
      `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`,
      token,
    );
    const batch = (key ? (answer as Record<string, T[]>)[key] : answer) as T[];
    all.push(...batch);
    if (batch.length < 100) return all;
  }
}

/** Every open pull request in `repo` from `owner`'s branch `branch`, into any base: all of them, so none is missed. */
const openFrom = (repo: string, owner: string, branch: string, token: string) =>
  paged<PullRequest>(`/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`, token);

/** CODEOWNERS as `main` has it, where GitHub looks for it, never as a pull request has it. */
const ownersOnMain = new Map<string, Promise<OwnerRule[]>>();
function owners(run: Run): Promise<OwnerRule[]> {
  let read = ownersOnMain.get(run.repo);
  if (!read) {
    read = (async () => {
      for (const path of ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS']) {
        const text = await fileAt(run.repo, path, 'main', run.read);
        if (text !== undefined) return codeOwners(text);
      }
      throw new Error(`${run.repo} has no CODEOWNERS on main: the gate cannot tell which paths are Martin's`);
    })();
    ownersOnMain.set(run.repo, read);
  }
  return read;
}

// An exact pin's checks, which read GHCR anonymously, cosign and the compare API.

const GHCR = 'https://ghcr.io';
const MANIFESTS = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

/** The commit an image says it was built from: its one `org.opencontainers.image.revision` label, on every platform. */
async function revisionOf(image: string, digest: string): Promise<string | { reason: string }> {
  const name = image.replace(/^ghcr\.io\//, '');
  const auth = await fetch(`${GHCR}/token?scope=repository:${name}:pull`, { signal: AbortSignal.timeout(15_000) });
  if (momentary(auth.status)) throw new Error(`ghcr.io answered ${auth.status} for a token to read ${name}`);
  if (!auth.ok) return { reason: `ghcr.io gave no token to read it: ${auth.status}` };
  const { token } = (await auth.json()) as { token?: string };
  const get = async <T>(path: string, accept: string): Promise<T> => {
    const response = await fetch(`${GHCR}/v2/${name}/${path}`, {
      headers: { accept, authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      throw failed(response.status, `ghcr.io answered ${response.status} for ${path}`);
    }
    return (await response.json()) as T;
  };
  type Manifest = { config?: { digest: string }; manifests?: { digest: string; platform?: { os?: string } }[] };
  const index = await get<Manifest>(`manifests/${digest}`, MANIFESTS);
  const configs = index.config
    ? [index.config.digest]
    : await Promise.all(
        (index.manifests ?? [])
          .filter((m) => m.platform?.os && m.platform.os !== 'unknown')
          .map(async (m) => (await get<Manifest>(`manifests/${m.digest}`, MANIFESTS)).config?.digest ?? ''),
      );
  const revisions = new Set<string>();
  for (const config of new Set(configs)) {
    const labels = (await get<{ config?: { Labels?: Record<string, string> | null } }>(`blobs/${config}`, '*/*')).config
      ?.Labels;
    revisions.add(labels?.['org.opencontainers.image.revision'] ?? '');
  }
  const [revision, ...others] = [...revisions];
  if (!revision || others.length || !/^[0-9a-f]{40}$/.test(revision))
    return { reason: 'it names no one commit it was built from' };
  return revision;
}

const run = promisify(execFile);

/**
 * What cosign is started with: where it is found, and the home it keeps Sigstore's trust root in. It reads public
 * images and public logs, so the step's tokens are not its to hold. On a runner mise's action puts the directory of
 * the cosign `mise.lock` names on PATH itself, ahead of its shims, so cosign needs none of mise's own variables.
 */
const cosignEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    ['PATH', 'HOME'].flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])),
  );

/** Whether cosign verifies an image as signed by `build.yml` on main at a commit: it throws as `execFile` does. */
export async function cosignVerify(repo: string, revision: string, reference: string): Promise<void> {
  await run(
    'cosign',
    [
      'verify',
      '--certificate-identity',
      `https://github.com/${repo}/.github/workflows/build.yml@refs/heads/main`,
      '--certificate-oidc-issuer',
      'https://token.actions.githubusercontent.com',
      '--certificate-github-workflow-repository',
      repo,
      '--certificate-github-workflow-ref',
      'refs/heads/main',
      '--certificate-github-workflow-sha',
      revision,
      reference,
    ],
    { timeout: COSIGN_TIMEOUT_MS, env: cosignEnv() },
  );
}

/**
 * Whether cosign's failure says the image has no signature that matches, rather than that it could not look: one
 * that names no match but also a network or a server's error is a look that failed, as cosign gathers the error of
 * each signature it could not verify under "no matching signatures".
 */
const LOOK_FAILED =
  /timed? ?out|deadline exceeded|connection (refused|reset)|unexpected EOF|TLS handshake|i\/o timeout|no such host|network is unreachable|dial tcp|temporar(y|ily)|service unavailable|too many requests|status code:? \d{3}/i;
export function unsigned(said: string): boolean {
  if (!/no matching signatures|no signatures found/i.test(said)) return false;
  return !LOOK_FAILED.test(said);
}

/**
 * The commit `build.yml` on main signed an image at, verified by cosign: keyless, the certificate Fulcio gave that
 * workflow, on main, at the commit the image names, logged in Rekor. The commit the image names is only a claim until
 * the certificate says the same. A reason when GHCR or cosign says it is not signed so; it throws when they could not
 * say, and that is not kept, so the gate's next try asks again.
 */
const signatures = new Map<string, Promise<string | { reason: string }>>();
function signedAt(repo: string, image: string, digest: string): Promise<string | { reason: string }> {
  const key = `${image}@${digest}`;
  let checked = signatures.get(key);
  if (!checked) {
    checked = (async () => {
      let revision: string | { reason: string };
      try {
        revision = await revisionOf(image, digest);
      } catch (error) {
        if (error instanceof Answered) return { reason: error.message };
        if (error instanceof SyntaxError) return { reason: `ghcr.io answered what is not JSON (${cause(error)})` };
        throw new Error(`could not read ${image}@${short(digest.slice(7))} from ghcr.io (${cause(error)})`);
      }
      if (typeof revision !== 'string') return revision;
      try {
        await cosignVerify(repo, revision, `${image}@${digest}`);
        return revision;
      } catch (error) {
        const said = error instanceof Error ? error.message : String(error);
        const line = said
          .split('\n')
          .find((l) => /error/i.test(l))
          ?.trim();
        const killed = typeof error === 'object' && error !== null && 'killed' in error && error.killed === true;
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT')
          throw new Answered('cosign is not installed where the gate runs');
        if (!killed && unsigned(said))
          return { reason: `cosign does not verify it as signed by build.yml on main${line ? ` (${line})` : ''}` };
        throw new Error(
          `cosign could not verify ${image}@${short(digest.slice(7))}${killed ? `: no answer in ${COSIGN_TIMEOUT_MS / 1000}s` : line ? ` (${line})` : ''}`,
        );
      }
    })();
    signatures.set(key, checked);
    // A check that could not be made is asked again on the next try, never kept.
    checked.catch(() => signatures.delete(key));
  }
  return checked;
}

/** An error's first line, at most 200 characters: a cause, not a log. */
const cause = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).split('\n')[0]?.slice(0, 200) ?? '';

/** How long one cosign verify may take. */
const COSIGN_TIMEOUT_MS = 60_000;

/**
 * The most one try at an exact pin's check may take: cosign's limit, and GHCR's reads before it (15 seconds each, the
 * token and the manifest's first, for each of the two digests at once).
 */
export const PIN_TRY_MS = COSIGN_TIMEOUT_MS + 15_000;

/**
 * How long after the gate starts every try at an exact pin's check has ended: no try starts unless it would end by
 * then, so the job's five minutes hold the gate's start (a minute or so), the tries and the verdict. One window for
 * the run, as the job's limit is one: in a stack, a pull request judged later gets what is left.
 */
export const PIN_TRIES_MS = 180_000;
const STARTED = Date.now();

/** The waits between tries of an exact pin's check that could not be made. */
export const PIN_BACKOFF_MS = [5_000, 15_000, 30_000];

/**
 * `attempt`, tried again after each wait in `backoff` while it throws an error a later try may change, each try only
 * if it would end, `tryMs` after it starts, by `until`: the last error if every try throws, and if there is no time
 * for one, an error that says so. A check that could not be made is often one that can, a moment later.
 */
export async function retrying<T>(
  attempt: () => Promise<T>,
  limits: { backoff: readonly number[]; tryMs: number; until: number },
  clock: { now: () => number; sleep: (ms: number) => Promise<void> } = {
    now: Date.now,
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
  },
): Promise<T> {
  const { backoff, tryMs, until } = limits;
  if (clock.now() + tryMs > until) throw new Error('the job had no time left to check it');
  for (let tried = 0; ; tried++) {
    // A try that runs to the deadline is ended there, whatever it waits on: the verdict must still fit the job.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, fail) => {
      timer = setTimeout(() => fail(new Error('a try ran out of the time the job leaves it')), until - clock.now());
      timer.unref?.();
    });
    const trying = attempt();
    trying.catch(() => {});
    try {
      return await Promise.race([trying, expired]);
    } catch (error) {
      const wait = backoff[tried];
      if (definite(error) || wait === undefined || clock.now() + wait + tryMs > until) throw error;
      console.log(`::notice::Trying the exact pin's check again in ${wait / 1000}s: ${cause(error)}`);
      await clock.sleep(wait);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Whether an error is an answer a later try would not change, or not JSON where JSON was asked: no reason to retry. */
export const definite = (error: unknown) => error instanceof Answered || error instanceof SyntaxError;

/** Whether `to` descends from `from`, by the compare API. */
async function ahead(repo: string, from: string, to: string, token: string): Promise<boolean> {
  const { status } = await api<{ status: string }>('GET', `/repos/${repo}/compare/${from}...${to}`, token);
  return status === 'ahead';
}

/**
 * The most one try at the check of an exact pin of the factory's workflows may take: the listing of the head's
 * workflows, then each of them at once, then the two comparisons and each called workflow at both commits (two reads
 * for each, twelve for six) at once, each read with the 30 seconds `request` gives one. The reads of what the
 * workflows declare are made beside the comparisons, so they add requests and no time.
 */
export const WORKFLOW_PIN_TRY_MS = 90_000;

/** A file GitHub's contents API lists in a folder. */
interface Listed {
  name: string;
  path: string;
  type: string;
}

/**
 * Every line of the workflows at a commit of `repo` that names the factory's workflows, with its file: what a bump of
 * the commit they are called at must have moved, every one. A repository with no workflows has none.
 */
async function factoryCalls(
  repo: string,
  ref: string,
  token: string,
): Promise<{ file: string; number: number; line: string }[]> {
  const where = `/repos/${repo}/contents/.github/workflows?ref=${encodeURIComponent(ref)}`;
  const listed = await api<Listed[] | Listed>('GET', where, token);
  if (!Array.isArray(listed)) throw new Answered(`.github/workflows is not a folder at ${short(ref)}`);
  const workflows = listed.filter((each) => each.type === 'file' && /\.ya?ml$/.test(each.name));
  const texts = await Promise.all(
    workflows.map(async ({ path }) => {
      const text = await fileAt(repo, path, ref, token);
      if (text === undefined) throw new Answered(`${path} is not at ${short(ref)}`);
      return text
        .split('\n')
        .map((line, at) => ({ file: path, number: at + 1, line: line.replace(/\r$/, '') }))
        .filter(({ line }) => callsFactory(line));
    }),
  );
  return texts.flat();
}

/** How `head` stands to `base` in a repository, by the compare API: `ahead`, `behind`, `identical` or `diverged`. */
async function compared(repo: string, base: string, head: string, token: string): Promise<string> {
  const { status } = await api<{ status: string }>('GET', `/repos/${repo}/compare/${base}...${head}`, token);
  return status;
}

/** Whether a run is the `move` job, which works answers out and judges nothing. */
const working = (each: Run) => each.moves?.kind === 'work';

/** Every fact a pull request is judged on, read through the API, and its verdict. */
export async function judge(each: Run, pr: PullRequest, withoutMartin = false): Promise<Decision> {
  const { repo, read } = each;
  const head = pr.head.sha;
  const judged = withoutMartin && pr.user?.id === MARTIN ? { ...pr, user: null } : pr;
  // His reviews are read inside the guard too: unread, they count as no say, and the pull request is held saying why,
  // rather than the run failing and leaving no verdict at all.
  let reviews: Review[] = [];
  // The issue events too: they say who dismissed a review of his, and one whose dismisser is unread still holds.
  let events: IssueEvent[] | undefined;
  const facts = () => ({ repo, pr: judged, reviews, autonomy: each.autonomy, ...(events ? { events } : {}) });
  const martin = () => verdict(judged, reviews, events);
  try {
    if (!withoutMartin) reviews = await paged<Review>(`/repos/${repo}/pulls/${pr.number}/reviews`, read);
    events = await paged<IssueEvent>(`/repos/${repo}/issues/${pr.number}/events`, read);
    const [files, runs, rules] = await Promise.all([
      paged<FileChange>(`/repos/${repo}/pulls/${pr.number}/files`, read),
      paged<CheckRun>(
        `/repos/${repo}/commits/${head}/check-runs?filter=all&check_name=${encodeURIComponent(TEST_INTEGRITY_CHECK)}`,
        read,
        'check_runs',
      ),
      owners(each),
    ]);
    const integrity = testIntegrityRun(runs, head, files, pr.base.ref);
    let testIntegrity: Facts['testIntegrity'] = { read: true };
    let excused: string[] = [];
    if ('run' in integrity) {
      const annotations = await paged<Annotation>(`/repos/${repo}/check-runs/${integrity.run.id}/annotations`, read);
      const expected = integrity.run.output?.annotations_count ?? 0;
      const unjudged = notJudged(annotations, pr.number, pr.base.ref, head);
      // Fewer is a page lost, more a set that is not the run's: either way, the excused tests are not known. The run
      // has completed, so no new reading is coming: a hold, not a wait.
      if (annotations.length !== expected)
        testIntegrity = { read: false, reason: `GitHub gave ${annotations.length} of its ${expected} annotations` };
      else if (unjudged) testIntegrity = { read: false, ...unjudged };
      // Another pull request's excuses, from its description, are never this one's tags. Any other run's are kept: a
      // tag only holds.
      if (!unjudged?.pending) excused = excusedTests(annotations);
    } else testIntegrity = { read: false, ...integrity };
    const complete = files.length >= (pr.changed_files ?? 0);
    const tags = tagsOf({
      files,
      complete,
      headRef: pr.head.ref,
      owners: rules,
      excused,
    });
    // Martin's say passes it before an exact pin is looked at, so cosign is not asked. A check that could not be made
    // is tried again, and if it still cannot be, says why: no judgement of the pin, which `route` never passes.
    // The move job works out its answers alone: the gate checks the exact pin, with cosign, and decides.
    const work = working(each);
    const pin: Facts['pin'] =
      appOpened(judged) && !martin().pass && !work
        ? await retrying(
            () =>
              exactPin(
                files,
                {
                  signedAt,
                  ahead: (where, from, to) => ahead(where, from, to, read),
                  content: async (path) => {
                    const text = await fileAt(repo, path, head, read);
                    if (text === undefined) throw new Answered(`${path} is not at ${short(head)}`);
                    return text;
                  },
                },
                complete,
              ),
            { backoff: PIN_BACKOFF_MS, tryMs: PIN_TRY_MS, until: STARTED + PIN_TRIES_MS },
          ).catch((error: unknown) =>
            // A definite answer is a hold that says why, as any read of GitHub that failed is; anything else, a wait.
            // exactPin reads nothing until every line it changes is a digest, so it is a change of digests alone.
            definite(error)
              ? { reason: `the gate could not check it: ${cause(error)}`, digests: true as const }
              : { unchecked: cause(error) },
          )
        : undefined;
    // Anyone's but the App's, which writes no workflow, may be an exact pin of the factory's workflows: Dependabot's
    // bump of the commit they are called at. Nothing is read for a change that touches no call of them, nor for one
    // that fails on what the pull request itself says; the reads are GitHub's alone, tried again as an image's are.
    // The calls are read at what merges: in the merge queue's run for it, the queue's commit, which has every call
    // main gained since its branch was made, so none is left at the old commit beside those it moves.
    const queued = each.queue?.number === pr.number ? each.queue.commit : undefined;
    const workflows: Facts['workflows'] =
      !appOpened(judged) && !martin().pass && !work
        ? await retrying(
            () =>
              workflowPin(
                repo,
                judged,
                files,
                {
                  // The factory's repository is public, so the token of the repository that calls it reads it.
                  compare: (base, to) => compared(FACTORY_REPO, base, to, read),
                  calls: () => factoryCalls(repo, queued ?? head, read),
                  ...(queued ? { at: `on the merge queue's commit ${short(queued)}` } : {}),
                  declared: (workflow, commit) => fileAt(FACTORY_REPO, `.github/workflows/${workflow}`, commit, read),
                },
                complete,
              ),
            { backoff: PIN_BACKOFF_MS, tryMs: WORKFLOW_PIN_TRY_MS, until: STARTED + PIN_TRIES_MS },
          ).catch((error: unknown) =>
            // As for an image's pin: a definite answer is a hold that says why, and anything else a wait.
            definite(error) ? { reason: `the gate could not check it: ${cause(error)}` } : { unchecked: cause(error) },
          )
        : undefined;
    // Anyone's pull request from a branch here that Martin has not passed and is no exact pin may be a move: the
    // scan's moves, made by the gate on main and compared with it. Never tried when an exact pin's check could not
    // be made, which is a wait of its own, nor for an exact pin of the factory's workflows, which is none.
    const asked =
      fromHere(judged) &&
      !martin().pass &&
      (work || pin === undefined || 'reason' in pin) &&
      (workflows === undefined || 'reason' in workflows);
    const move = asked ? await answerOf(each, judged) : undefined;
    return route({
      ...facts(),
      tags,
      testIntegrity,
      labelsRemoved: riskLabelsRemoved(events),
      // Anyone's change of base, or GitHub's own when the base branch went.
      retargeted: events.some((e) => RETARGETED.has(e.event)),
      ...(pin ? { pin } : {}),
      ...(workflows ? { workflows } : {}),
      ...(move ? { move } : {}),
    });
  } catch (error) {
    // Martin's say needs only his reviews, if they were read; anything else unread holds the pull request, saying what.
    const message = error instanceof Error ? error.message : String(error);
    console.log(`::warning::${message}`);
    return route({
      ...facts(),
      tags: [],
      testIntegrity: { read: false, reason: 'not read' },
      labelsRemoved: [],
      unread: message.split('\n')[0]?.slice(0, 200) ?? message,
    });
  }
}

const RULE =
  "Passes a pull request Martin opened, or whose head he approved; an exact pin of the factory's App's, of images " +
  "build.yml signed on main, or of Dependabot's, of the commit the factory's workflows are called at, moved to a later " +
  "one on the factory's main; a move, exactly the moves the scan of main asked for, made by the gate on main and " +
  "compared with the pull request, named `major` when one crosses a major and clears no Critical by Trivy's rating; and in the app's " +
  "repository the App's with no risk tags, or at Lights-out those whose tags it allows (spec 4.3, ADR 0014).";

/** The most a check run's summary may hold, GitHub's 65,535 characters, with room to spare. */
export const SUMMARY_LIMIT = 60_000;

/** A tag with no more than `keep` of what gave it, the rest counted. */
const cut = (tag: Found, keep: number): Found => {
  const more = (tag.more ?? 0) + Math.max(0, tag.because.length - keep);
  return more > 0 ? { tag: tag.tag, because: tag.because.slice(0, keep), more } : tag;
};

/**
 * The check's summary: the rule, each pull request's words, and the verdict's block, which the line reads. A queued
 * stack with many tags could pass GitHub's limit, and a summary over it is refused, leaving no verdict at all: so what
 * gave each tag is cut, fewer each time, until it fits. The rule, the tags and the heads are never cut.
 */
export function summaryOf(commit: string, judged: readonly { pr: PullRequest; said: Decision }[]): string {
  let summary = '';
  for (const keep of [Number.POSITIVE_INFINITY, 5, 1, 0]) {
    const fitted = judged.map(({ pr, said }) => ({ pr, said: { ...said, tags: said.tags.map((t) => cut(t, keep)) } }));
    const entries: Judged[] = fitted.map(({ pr, said }) => ({
      number: pr.number,
      head: pr.head.sha,
      rule: said.rule,
      tags: said.tags,
      ...(said.pending ? { pending: cutPending(said.pending) } : {}),
    }));
    summary = [
      RULE,
      ...fitted.map(({ pr, said }) => words(pr.number, said)),
      verdictBlock({ version: 1, commit, judged: entries }),
    ].join('\n\n');
    if (summary.length <= SUMMARY_LIMIT) break;
  }
  return summary;
}

/** Posts the `review` check on a commit, as the review App, or says why it does not. */
async function post(each: Run, commit: string, pass: boolean, title: string, summary: string) {
  // The move job posts nothing: its answers go to the gate.
  if (working(each)) return;
  if (each.print) {
    console.log(`Would post ${CHECK}: ${pass ? 'success' : 'failure'} on ${commit}: ${title}\n\n${summary}\n`);
    return;
  }
  if (!each.token) {
    console.log(`::notice::The review App is not set up yet (ADR 0014): the ${CHECK} check is not posted.`);
    return;
  }
  await api('POST', `/repos/${each.repo}/check-runs`, each.token, {
    name: CHECK,
    head_sha: commit,
    status: 'completed',
    conclusion: pass ? 'success' : 'failure',
    output: { title, summary },
  });
  console.log(`Posted ${CHECK}: ${pass ? 'success' : 'failure'} on ${commit}.`);
}

/** The check run a review App posted, as the checks API lists them, with its summary. */
interface PostedRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  app: { id: number } | null;
  output?: { summary?: string | null };
}

/**
 * Whether the review App's latest `review` check on `commit` passed, and stands though this run could only fail it
 * for exact pins it could not check (`stands`): then the gate posts nothing, rather than overturn a check that was
 * made with one that could not be. Any doubt, a read that fails among it, is no: the verdict is posted.
 */
async function earlierStands(
  each: Run,
  commit: string,
  judged: readonly { pr: PullRequest; said: Decision }[],
): Promise<boolean> {
  if (!judged.some(({ said }) => said.unchecked !== undefined)) return false;
  try {
    const runs = await paged<PostedRun>(
      `/repos/${each.repo}/commits/${commit}/check-runs?filter=all&check_name=${CHECK}&app_id=${REVIEW_APP}`,
      each.read,
      'check_runs',
    );
    const latest = runs
      .filter((one) => one.name === CHECK && one.app?.id === REVIEW_APP)
      .sort((a, b) => b.id - a.id)[0];
    if (latest?.status !== 'completed' || latest.conclusion !== 'success') return false;
    const block = readVerdict(latest.output?.summary);
    if ('error' in block) return false;
    return stands(
      block,
      commit,
      judged.map(({ pr, said }) => ({ number: pr.number, head: pr.head.sha, said })),
    );
  } catch (error) {
    console.log(`::warning::${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/**
 * Posts the verdict on `commit`, unless the review App's passing one there stands (`earlierStands`), which the log
 * says instead.
 */
async function settle(
  each: Run,
  commit: string,
  said: Verdict,
  judged: readonly { pr: PullRequest; said: Decision }[],
): Promise<void> {
  if (!said.pass && (await earlierStands(each, commit, judged))) {
    console.log(
      `The review App's earlier pass on ${short(commit)} stands: this run could not check its exact pins, which that one did at the same heads. Nothing is posted.`,
    );
    return;
  }
  await post(each, commit, said.pass, said.title, summaryOf(commit, judged));
}

/** Each pull request judged at its own head, each said in the run's log. */
async function judgeEach(each: Run, prs: readonly PullRequest[]) {
  const judged = [];
  for (const pr of prs) {
    const said = await judge(each, pr);
    const tags = said.tags.length ? ` [${said.tags.map((t) => t.tag).join(', ')}]` : '';
    console.log(
      `#${pr.number}, into ${pr.base.ref}, at ${short(pr.head.sha)}: ${said.rule}${tags}: ${said.pass ? `passes: ${said.title}` : said.title}.`,
    );
    judged.push({ pr, number: pr.number, said });
  }
  return judged;
}

/** Every pull request open in `repo` that contains `commit`, merged ones too, as GitHub lists them. */
const containing = (repo: string, commit: string, token: string) =>
  paged<PullRequest>(`/repos/${repo}/commits/${commit}/pulls`, token);

/**
 * Judges the head of `pr` as it is now, on every open pull request whose head it is: a check is on a commit, so each
 * of them carries it, and whichever asked, the verdict is the same.
 */
async function judgeHead(each: Run, pr: PullRequest): Promise<void> {
  const { repo, read } = each;
  const commit = pr.head.sha;
  let listed: PullRequest[];
  try {
    listed = await containing(repo, commit, read);
  } catch (error) {
    // Without the list, a verdict could pass a commit another open pull request holds: fail it, saying why.
    console.log(`::warning::${error instanceof Error ? error.message : String(error)}`);
    const title = `The gate could not list the pull requests at ${short(commit)}: re-run it`;
    if (pr.state === 'open') await post(each, commit, false, title, `No verdict without the list. ${RULE}`);
    return;
  }
  const open = atHead(listed, commit, repo, pr);
  // A closed pull request merges nothing, and no open one has its head: nothing to hold.
  if (open.length === 0) {
    console.log(`#${pr.number} is ${pr.state}, and no open pull request has ${short(commit)}: nothing to judge.`);
    return;
  }
  // Each read whole from GitHub: the list names a pull request as it was, and lacks how many files it changes.
  const full = await Promise.all(
    open.map((one) => api<PullRequest>('GET', `/repos/${repo}/pulls/${one.number}`, read)),
  );
  const judged = await judgeEach(
    each,
    full.filter((one) => one.state === 'open' && one.head.sha === commit),
  );
  if (judged.length === 0) {
    console.log(`No open pull request is at ${short(commit)} now: nothing to judge.`);
    return;
  }
  const said = together(judged);
  const numbers = judged.map((one) => `#${one.number}`).join(', ');
  console.log(`${short(commit)}, the head of ${numbers}: ${said.pass ? `passes: ${said.title}` : said.title}.`);
  await settle(each, commit, said, judged);
}

/** What a run is asked, from the environment Actions sets, or, by hand, `--print <owner/name> <number>`. */
function asked(
  args: readonly string[],
  read: MoveReader | undefined,
  reading: string,
): {
  each: Run;
  event?: Event;
  name: string;
  number?: number;
  asApp?: boolean;
} {
  const { CHECKS_TOKEN: token = '', AUTONOMY: autonomy = '' } = process.env;
  if (args[0] === '--print') {
    const asApp = args[1] === '--as-app';
    const [repo = '', number = ''] = args.slice(asApp ? 2 : 1);
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[1-9]\d*$/.test(number)) {
      throw new Error('usage: review-gate.ts --print [--as-app] <owner/name> <number>');
    }
    return {
      // By hand, a move is worked out only through scripts/moves.ts, which gives the reader.
      each: {
        repo,
        read: reading,
        token: '',
        autonomy,
        print: true,
        moves: read ? { kind: 'read', read } : { kind: 'take', answers: undefined },
      },
      name: 'print',
      number: Number(number),
      asApp,
    };
  }
  const repo = process.env.GITHUB_REPOSITORY ?? '';
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? '', 'utf-8')) as Event;
  // review.yml's `move` job works the answers out, with no key; the gate takes them, and never reads a head.
  if (args[0] === '--moves' && !read) throw new Error('the move job runs scripts/moves.ts, which reads them');
  const moves: Run['moves'] =
    args[0] === '--moves' && read ? { kind: 'work', read } : { kind: 'take', answers: readAnswers(process.env.MOVES) };
  return {
    each: { repo, read: reading, token: moves.kind === 'work' ? '' : token, autonomy, print: false, moves },
    event,
    name: process.env.GITHUB_EVENT_NAME ?? '',
  };
}

/**
 * The gate, as review.yml runs it, or by hand; with a move's reader, as `scripts/moves.ts` runs it, whose answers are
 * written as its output once it has judged every pull request. `reading` is the token it reads GitHub with: GH_TOKEN,
 * or what `scripts/moves.ts` took from there before anything else ran (scripts/scan-key.ts).
 */
export async function main(
  args: readonly string[],
  read?: MoveReader,
  reading = process.env.GH_TOKEN ?? '',
): Promise<void> {
  const asking = asked(args, read, reading);
  try {
    await gate(asking);
  } finally {
    if (working(asking.each) && process.env.GITHUB_OUTPUT)
      appendFileSync(process.env.GITHUB_OUTPUT, `answers=${writeAnswers(WORKED)}\n`);
  }
}

async function gate({ each, event, name, number, asApp }: ReturnType<typeof asked>): Promise<void> {
  const { repo, read } = each;
  console.log(`AUTONOMY is ${each.autonomy ? JSON.stringify(each.autonomy) : 'unset'} for ${repo}.`);
  if (number !== undefined) {
    // By hand, a pull request is judged alone at its head, merged or closed too, to compare with what main's gate said.
    const pr = await api<PullRequest>('GET', `/repos/${repo}/pulls/${number}`, read);
    // `--as-app` replays a past pull request as if the factory's App had opened it, with no say of Martin's: what the
    // rules would have said of the same change.
    if (asApp) {
      const said = await judge(each, { ...pr, user: { id: FACTORY_APP } }, true);
      console.log(`#${number} as the App's, at ${short(pr.head.sha)}: ${said.rule}: ${said.title}.`);
      return;
    }
    const judged = await judgeEach(each, [pr]);
    const said = together(judged);
    await settle(each, pr.head.sha, said, judged);
    // And what the rest of the rules say, as if Martin had had no say.
    const rest = await judge(each, pr, true);
    console.log(`Without Martin's say: ${rest.rule}: ${rest.title}.`);
    return;
  }
  let target_ = target(name, event ?? {}, repo);
  if (target_.kind === 'find') {
    // The open pull request from that branch, wherever its head is now: the run that asked may be for an older push,
    // and the verdict goes on the head as it is now.
    const { owner, branch } = target_;
    const found = (await openFrom(repo, owner, branch, read))[0];
    target_ = found
      ? { kind: 'pull-request', number: found.number }
      : { kind: 'none', reason: `no open pull request has ${owner}:${branch}` };
  }
  if (target_.kind === 'none') {
    console.log(`Nothing to judge: ${target_.reason}.`);
    if (target_.commit) {
      const title = target_.reason.charAt(0).toUpperCase() + target_.reason.slice(1);
      await post(each, target_.commit, false, title, `No pull request to judge. ${RULE}`);
    }
    return;
  }
  let pr: PullRequest;
  try {
    pr = await api<PullRequest>('GET', `/repos/${repo}/pulls/${target_.number}`, read);
  } catch (error) {
    // The queue's commit always gets a verdict: without the pull request, it fails, saying to re-run.
    if (target_.kind !== 'queue') throw error;
    console.log(`::warning::${error instanceof Error ? error.message : String(error)}`);
    const title = `The gate could not read #${target_.number}, which the merge queue's branch names: re-run it`;
    await post(each, target_.commit, false, title, `No verdict without the pull request. ${RULE}`);
    return;
  }
  if (target_.kind === 'pull-request') {
    await judgeHead(each, pr);
    return;
  }
  // A closed pull request merges nothing: the queue holds none.
  if (pr.state !== 'open') {
    console.log(`#${pr.number} is ${pr.state}: nothing to judge.`);
    return;
  }
  const commit = target_.commit;
  // The queue's commit merges into main, and carries every change below the pull request it was made for: a stacked
  // one's approval vouches for its own change alone, so each pull request below it down to main is judged too, each
  // afresh at its head as it is now, never by a verdict judged for another commit. The one it was made for, if a move,
  // is proved on what the commit merges, onto the entries ahead of it in the queue.
  // A pull request it finds open always gets a verdict: if GitHub cannot be read, the check fails, saying to re-run it.
  let stack: Stack;
  let judged: Awaited<ReturnType<typeof judgeEach>> = [];
  try {
    stack = await stackOf(pr, repo, (branch) => openFrom(repo, repo.split('/')[0] ?? '', branch, read));
    if (stack.prs) {
      const full = await Promise.all(
        stack.prs.map((one) =>
          one.number === pr.number ? pr : api<PullRequest>('GET', `/repos/${repo}/pulls/${one.number}`, read),
        ),
      );
      judged = await judgeEach({ ...each, queue: { number: pr.number, commit } }, full);
    }
  } catch (error) {
    console.log(`::warning::${error instanceof Error ? error.message : String(error)}`);
    stack = { reason: `the gate could not read the stack #${pr.number} heads, or judge it: re-run it` };
  }
  if (stack.reason !== undefined) {
    const title = stack.reason.charAt(0).toUpperCase() + stack.reason.slice(1);
    console.log(`Nothing to judge on the merge queue's ${short(commit)}: ${title}.`);
    await post(each, commit, false, title, `The merge queue's commit is judged on a stack down to main. ${RULE}`);
    return;
  }
  const said = together(judged);
  console.log(
    `The merge queue's ${short(commit)}, for #${pr.number}: ${said.pass ? `passes: ${said.title}` : said.title}.`,
  );
  await settle(each, commit, said, judged);
}

if (import.meta.main) {
  await main(process.argv.slice(2));
  // A try ended at its deadline may leave cosign running: the verdict is said, so nothing is left to wait for.
  process.exit();
}
