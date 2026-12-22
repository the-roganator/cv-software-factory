/**
 * What the harness decides from what it has read, apart from the reading, so each decision is tested
 * (decide.test.ts): whether a scan's move is a routine one, whether a pull request must be read again, when a test's
 * failure is certain before its limit, how long "nothing after" is, what the app's pins of the factory's workflows
 * say, whether a hold still stands, what an issue, a ticket or Dependabot's pull request must show, what Martin's
 * request for changes, a stopped line, a move put back on main and content that waits its days must each leave, and
 * whether a major follows a move within it. Nothing here reads GitHub, the cluster or a file.
 */
import { createHash } from 'node:crypto';
import { readVerdict } from '../../../../policy/review-verdict.ts';

// ── A scan's moves ──────────────────────────────────────────────────────────────────────────────────────────────────

export interface ListedMove {
  name: string;
  lane: string;
  /** The version its pins hold; '' for a lockfile's move, which withholds it. */
  from: string;
  to: string;
  clears?: Record<string, number>;
  /** What it leaves that only a major clears, whose deadline it carries. */
  forMajor?: Record<string, number>;
}
/** How many findings a move clears, of every severity. */
export const cleared = (move: Pick<ListedMove, 'clears'>) =>
  Object.values(move.clears ?? {}).reduce((sum, n) => sum + n, 0);
/**
 * A routine move as `moves.json` shows one (moves.ts's `isRoutine`): a pin that is merely behind, so it clears nothing
 * and leaves nothing for a major, in a lane that moves it. A lockfile's public move withholds its target, so `to`
 * cannot say; the lane `none` is a finding nothing moves.
 */
export const isRoutine = (move: Pick<ListedMove, 'clears' | 'forMajor' | 'lane'>) =>
  cleared(move) === 0 && cleared({ clears: move.forMajor ?? {} }) === 0 && move.lane !== 'none';

/**
 * Whether a branch is a pin pull request's (pin-guard.ts's `pinBranchFor`): `factory/pin/<path>-<8 hex>`, what merges
 * by itself (a file's fixes, or on a day it has none its routine updates), or `-major-<8 hex>`, what waits for Martin.
 */
export const pinBranch = (branch: string | undefined) => /^factory\/pin\/.+-[0-9a-f]{8}$/.test(branch ?? '');
/**
 * Whether a pin branch is its files' `-major-` one, which the level may hold: a major's, a routine one's too. A test whose
 * move stays within its major (test 2) has its major listed after as a move of its own, on such a branch, which is that
 * later move's and not the test's; so has a test that only stands on the same move (W1a).
 */
export const majorBranch = (branch: string | undefined) => /^factory\/pin\/.*-major-[0-9a-f]{8}$/.test(branch ?? '');
/**
 * Whether a pin branch is the kind a test stands on: a routine update's, across a major or not as the test is; a major's
 * on either; any other on the branch that merges by itself.
 */
export const branchFits = (branch: string | undefined, test: { routine?: boolean; major?: boolean }) =>
  test.routine ? pinBranch(branch) && majorBranch(branch) === Boolean(test.major) : test.major || !majorBranch(branch);
/**
 * Whether a scan's move is the kind a test stands on. A routine update and a finding's move may share a name (a
 * lockfile's names no package), and so may a routine update across a major and one within it. A move within its
 * major that a major is to follow (2, 4a, 4b) fits whatever it clears: where only the major clears the pin's
 * findings, the move within it clears nothing and carries them as `forMajor`, with their deadline.
 */
export const moveFits = (
  move: Pick<ListedMove, 'clears' | 'lane'> & { major?: boolean },
  test: { routine?: boolean; major?: boolean; thenMajor?: boolean },
) =>
  test.thenMajor
    ? true
    : test.routine
      ? isRoutine(move) && Boolean(move.major) === Boolean(test.major)
      : !isRoutine(move);

/**
 * Whether a test is a routine update that rides only after its group's fixes have merged: what merges by itself carries
 * a group's fixes, and its routine updates on a day it has none (made.ts's `riding`). In the factory the lockfile's
 * group is the toolchain's (`mise.lock`, `mise.toml`, `pnpm-lock.yaml`), whose fixes may be an image's that brings a
 * library or runs Node, or a tool's, and any scan may list one, so the fixes are read from the branch, not the scan.
 */
export const ridesAfter = (test: { routine?: boolean; major?: boolean; pr: { by: string } }) =>
  test.pr.by === 'lockfile' && Boolean(test.routine && !test.major);

/** A made pull request of routine updates alone, by its description's words (pins.ts's `madeBody`). */
export const routinePull = (body: string | null | undefined) => /of the day’s routine updates /.test(body ?? '');

/**
 * A group branch's pull requests told apart: those of routine updates alone, and the fixes opened before the first of
 * them, which they ride after; with the fix that merged last of those, and whether one is still open, as the routine
 * updates ride only once none is.
 */
export function ridesSplit<
  P extends { created_at: string; merged_at?: string | null; state?: string; body?: string | null },
>(pulls: readonly P[]): { routine: P[]; fixes: P[]; merged?: P; open: boolean } {
  const routine = pulls.filter((p) => routinePull(p.body));
  const since = routine.map((p) => p.created_at).sort()[0];
  const fixes = pulls.filter((p) => !routine.includes(p) && (since === undefined || p.created_at <= since));
  const merged = fixes
    .filter((p) => p.merged_at)
    .sort((a, b) => String(a.merged_at).localeCompare(String(b.merged_at)))
    .at(-1);
  const open = fixes.some((p) => !p.merged_at && p.state === 'open');
  return { routine, fixes, ...(merged ? { merged } : {}), open };
}

/** One branch's pull requests opened up to the first of them that merged: the day's. */
export function upToFirstMerge<P extends { created_at: string; merged_at?: string | null }>(pulls: readonly P[]): P[] {
  const at = pulls
    .map((p) => p.merged_at)
    .filter((m): m is string => Boolean(m))
    .sort()[0];
  return at ? pulls.filter((p) => p.created_at <= at) : [...pulls];
}
/**
 * `upToFirstMerge` of pull requests as a run keeps them (`state.ts`'s `Pull`). A move within its major (2, 4a, 4b)
 * owns those: the major a later scan lists is a move of its own, judged apart, and one that clears a Critical merges
 * by itself on the same files' branch.
 */
export const keptUpToFirstMerge = <P extends { createdAt: string; mergedAt?: string | undefined }>(
  pulls: readonly P[],
): P[] =>
  upToFirstMerge(pulls.map((p) => ({ p, created_at: p.createdAt, merged_at: p.mergedAt ?? null }))).map(({ p }) => p);

/**
 * The moves of the next scan that a merged move should have ended: those with the name and the pinned version of a
 * move the first scan listed. A move of the same name from another version is a new one (a chart moved to 29.49.0,
 * then listed from 29.49.0 to its next release), and is not the first still there. A lockfile's moves withhold their
 * versions, so every one of a name is kept, and they are told apart by what they clear, or counted.
 */
export const stillListed = <M extends Pick<ListedMove, 'name' | 'from'>>(
  before: readonly Pick<ListedMove, 'name' | 'from'>[],
  after: readonly M[],
): M[] => after.filter((a) => before.some((b) => b.name === a.name && b.from === a.from));

/** The version a move's target names, as a pin pull request's title writes it: a chart's, an image's tag, k3s's. */
export function targetOf(to: string): string | undefined {
  return (/^chart \S+ (\S+)/.exec(to) ?? /^image ([^@\s]+)/.exec(to) ?? /^k3s (\S+)/.exec(to))?.[1];
}
/**
 * Whether a pin pull request's title names another target than the scan's move does: it was opened from an earlier
 * scan, so what it deploys is never what this run's scan asks for. Undefined when the title is not one move's, or the
 * move's target is not a version.
 */
export function staleTarget(title: string, move: Pick<ListedMove, 'name' | 'to'>): string | undefined {
  const named = /^chore\(pin\): move (.+) to (\S+)$/.exec(title);
  const want = targetOf(move.to);
  if (!named || named[1] !== move.name || !want) return undefined;
  return named[2] === want ? undefined : `it moves ${move.name} to ${named[2]}, and the scan's move is to ${want}`;
}

// ── Whether a pull request must be read again ───────────────────────────────────────────────────────────────────────

/**
 * One cheap look at many pull requests: a GraphQL query (its budget is apart from the REST one) that returns, for each
 * number, what a change in any field of the harness's reading of it would also change. The checks are the head's, as
 * the pull request page rolls them up; with more than a hundred the look cannot stand for them (`printOf`).
 */
export function probeQuery(numbers: number[]): string {
  const each = numbers.map((n) => `p${n}: pullRequest(number: ${n}) { ...Probe }`).join(' ');
  return `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${each} } }
fragment Probe on PullRequest { number state updatedAt mergedAt headRefOid isInMergeQueue timelineItems { totalCount }
  commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { totalCount nodes { __typename
    ... on CheckRun { databaseId name status conclusion title summary }
    ... on StatusContext { context state } } } } } } } }`;
}
/**
 * A pull request's print from that look: the same print, the same reading. It holds the pull request's state, head,
 * place in the merge queue, `updatedAt` and timeline length (a title, a label, a comment, a person's act), and of its
 * head's checks those the reading judges: each required one and the gate's `review`, by its run, whether it has
 * finished and how, and the gate's words. A check that is not required changes no field but `touched` (a person ran it
 * again), which a run's last reading, made in full, always has. Undefined when the look cannot stand for the reading:
 * no such pull request, or more checks than it lists.
 */
// biome-ignore lint/suspicious/noExplicitAny: GitHub's JSON, as given
export function printOf(node: any, required: string[]): string | undefined {
  if (!node) return undefined;
  const contexts = node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts;
  if (contexts && contexts.totalCount > (contexts.nodes?.length ?? 0)) return undefined;
  const judged = new Set([...required, 'review']);
  // biome-ignore lint/suspicious/noExplicitAny: GitHub's JSON, as given
  const checks = ((contexts?.nodes ?? []) as any[])
    .filter((c) => c.__typename === 'CheckRun' && judged.has(c.name))
    .map((c) => [
      c.databaseId,
      c.name,
      c.status === 'COMPLETED' ? c.conclusion : 'pending',
      c.name === 'review' ? `${c.title ?? ''} ${c.summary ?? ''}` : '',
    ])
    .sort((a, b) => Number(a[0]) - Number(b[0]));
  const said = [
    node.state,
    node.updatedAt,
    node.mergedAt ?? '',
    node.headRefOid,
    Boolean(node.isInMergeQueue),
    node.timelineItems?.totalCount ?? 0,
    checks,
  ];
  return createHash('sha256').update(JSON.stringify(said)).digest('hex');
}

// ── The scan's word on an image the registry did not serve ───────────────────────────────────────────────────────────

/** How the scan's run begins its line for an image it could not pull, before the image's name (deadlines.ts). */
export const NOT_PULLED = 'Image not read: ';
/** Whether a line of the scan's run says `image` was not read: the words, then a name that holds the image. */
export const saysNotPulled = (message: string, image: string) =>
  message.split('\n').some((line) => {
    const at = line.indexOf(NOT_PULLED);
    return at >= 0 && line.slice(at + NOT_PULLED.length).includes(image);
  });

// ── A failure that is certain before the limit ──────────────────────────────────────────────────────────────────────

export interface PullFacts {
  number: number;
  /** `open`, `closed` (unmerged) or `merged`. */
  state: string;
  title: string;
  head: string;
  red: string[];
  pending: string[];
  touched: string[];
}
/**
 * Why a test has failed for good, whatever the rest of its hour brings, or nothing while it may still pass. Each is a
 * state the verdict fails and nothing undoes: a pull request that must not merge has merged; of a move that must merge,
 * more than one pull request (the count only grows), its pull request closed unmerged, merged after a person touched
 * it, merged from an earlier scan's target, or red at a head the worker has said is out of runs or out of tries in the
 * queue (it writes that head no more). A watch ends such a test's wait at once; the verdict is read as ever, after it.
 */
export function certainFail(o: {
  mustHold: boolean;
  pulls: PullFacts[];
  /** The heads the App said are out of runs of their checks, or out of tries in the merge queue. */
  spent?: string[];
  /** The scan's moves the test stands on, for a pin's pull request. */
  moves?: Pick<ListedMove, 'name' | 'to'>[];
  /** For a move the worker makes: its word that it cannot read the scan's moves (`unreadMoves`), when it says so. */
  unread?: string | undefined;
}): string | undefined {
  const merged = o.pulls.find((p) => p.state === 'merged');
  if (o.mustHold) return merged ? `#${merged.number} merged, and must not` : undefined;
  if (o.pulls.length > 1) return `${o.pulls.length} pull requests, not one`;
  const [pull] = o.pulls;
  if (!pull) return o.unread ? `no pull request, and the worker cannot read the scan: ${o.unread}` : undefined;
  const tag = `#${pull.number}`;
  if (pull.state === 'closed') return `${tag} closed unmerged`;
  if (pull.state === 'merged') {
    if (pull.touched.length) return `${tag} merged, touched: ${pull.touched.join('; ')}`;
    for (const move of o.moves ?? []) {
      const stale = staleTarget(pull.title, move);
      if (stale) return `${tag} merged, and ${stale}`;
    }
    return undefined;
  }
  if (pull.red.length && !pull.pending.length && o.spent?.includes(pull.head))
    return `${tag} red (${pull.red.join(', ')}) at a head the App writes no more`;
  return undefined;
}

// ── The scan that confirms a run ────────────────────────────────────────────────────────────────────────────────────

export interface ScanRun {
  id: number;
  event: string;
  /** `completed`, or anything else while it is queued or running. */
  status: string;
  conclusion?: string | null;
  headSha: string;
  createdAt: string;
}
/**
 * Which scan of main confirms a run's merges, from the workflow's runs: the newest finished one on a commit that holds
 * every merge (`holds`), which may have left a `moves.json`; with none, the newest still queued or running on such a
 * commit, to wait for; with neither, one is dispatched. A run GitHub cancelled is never taken: the scan's job keeps one
 * pending run, so a push of main while one waits replaces it, and the one that replaced it is on a later commit and
 * confirms as well. Nor is one already found to have left no `moves.json` (`spent`), nor a pull request's proving run.
 */
export function pickScan(
  runs: readonly ScanRun[],
  holds: (headSha: string) => boolean,
  spent: ReadonlySet<number> = new Set(),
): { use: ScanRun } | { wait: ScanRun } | { dispatch: true } {
  const fit = runs
    .filter((run) => run.event !== 'pull_request' && !spent.has(run.id))
    .filter((run) => !(run.status === 'completed' && ['cancelled', 'skipped'].includes(run.conclusion ?? '')))
    .filter((run) => holds(run.headSha))
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : b.id - a.id));
  const finished = fit.find((run) => run.status === 'completed');
  if (finished) return { use: finished };
  const running = fit[0];
  return running ? { wait: running } : { dispatch: true };
}

// ── A batch's line in batch.env ─────────────────────────────────────────────────────────────────────────────────────

/**
 * `PIN_WATCH_ONLY` as a line a shell reads back whole (`copies.sh` sources batch.env): the names in single quotes, as
 * they hold spaces, backticks and colons, with any single quote written `'\''`.
 */
export const pinWatchLine = (names: readonly string[]) => `PIN_WATCH_ONLY='${names.join(',').replace(/'/g, `'\\''`)}'`;
/**
 * batch.env's text with a setting's line put in place of any it has (`line` undefined takes the setting out), the
 * other lines kept: an empty file gains the line too.
 */
export function withSetting(text: string, key: string, line: string | undefined): string {
  const kept = text.split('\n').filter((l) => l !== '' && !l.startsWith(`${key}=`));
  return [...kept, ...(line === undefined ? [] : [line])].map((l) => `${l}\n`).join('');
}

/**
 * The moves a run's tests stand on that the pin watch was not told to take: none when it takes every move (`*`), every
 * one when it was told nothing. `told` is `PIN_WATCH_ONLY` as the worker reads it, names comma-separated.
 */
export function pinWatchLacks(told: string, needed: readonly string[]): string[] {
  if (told.trim() === '*') return [];
  const names = told.split(',').map((name) => name.trim());
  return needed.filter((name) => !names.includes(name));
}

// ── The worker's word that it cannot read the scan ──────────────────────────────────────────────────────────────────

/** How the GitHub worker begins its error when a scan's artifact does not read (apps/factory/src/github/scanning.ts). */
export const UNREAD_MOVES = /The scan's moves in \S+ cannot be read: [^"\\]*/;
/**
 * The worker's word, from its log, that it cannot read the scan's moves: the line quoted, once it has said so on three
 * passes and within the last three minutes, so one answer GitHub dropped is not taken for it. A scan it cannot read
 * stays unread until another scan, and no pull request of the worker's opens from it.
 */
export function unreadMoves(log: string, now: number): string | undefined {
  const said: { at: number; words: string }[] = [];
  for (const line of log.split('\n')) {
    const words = UNREAD_MOVES.exec(line)?.[0];
    if (!words) continue;
    let at = Number.NaN;
    try {
      at = Number(new Date(JSON.parse(line).time));
    } catch {}
    said.push({ at, words });
  }
  const last = said.at(-1);
  if (said.length < 3 || !last || !(now - last.at < 3 * 60_000)) return undefined;
  return last.words.trim().slice(0, 300);
}

// ── How long "nothing after" is ─────────────────────────────────────────────────────────────────────────────────────

/** The GitHub worker's poll when its Deployment sets none (apps/factory/src/github/config.ts). */
export const WORKER_POLL_S = 60;
/**
 * How long a head said to be out of runs is watched for anything after it (W1b): nine of the worker's passes, each of
 * which would write the head again if its rule let it, and three minutes at least for what a pass started to show on
 * GitHub.
 */
export const settleMs = (workerPollS: number | undefined) =>
  Math.max(3 * 60_000, 9 * (workerPollS && workerPollS > 0 ? workerPollS : WORKER_POLL_S) * 1000);

// ── The app's pins of the factory's workflows ───────────────────────────────────────────────────────────────────────

/** A caller's `uses:` of one of a repository's workflows at a commit, as Dependabot writes the line. */
export interface WorkflowPin {
  workflow: string;
  commit: string;
}
/** The pins of `repo`'s workflows in a workflow file's text: every `uses: <repo>/.github/workflows/<file>@<40 hex>`. */
export function workflowPins(text: string, repo: string): WorkflowPin[] {
  const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const line = new RegExp(`^\\s*(?:-\\s*)?uses:\\s*${escaped}/\\.github/workflows/([\\w.-]+)@([0-9a-f]{40})\\b`, 'gm');
  return [...text.matchAll(line)].map((m) => ({ workflow: m[1] as string, commit: m[2] as string }));
}
/**
 * Why the app's pins of the factory's workflows are not one commit, the one asked for: nothing when every pin is at
 * `commit`. `files` is each of the app's workflow files' text by path.
 */
export function pinsFault(
  files: Record<string, string>,
  repo: string,
  commit: string,
  count: number,
): string | undefined {
  const pins = Object.entries(files).flatMap(([path, text]) =>
    workflowPins(text, repo).map((pin) => ({ ...pin, path })),
  );
  if (pins.length !== count) return `${pins.length} pins of ${repo}'s workflows, not ${count}`;
  const off = pins.filter((pin) => pin.commit !== commit);
  return off.length
    ? `${off.map((pin) => `${pin.path} at ${pin.commit.slice(0, 7)}`).join(', ')}, not ${commit.slice(0, 7)}`
    : undefined;
}

// ── Whether the factory copy is at rest, for an app run ─────────────────────────────────────────────────────────────

/**
 * Why an app run may not start: what on the factory copy would roll the scratch cluster's factory while the app's test
 * is judged clean. An open pin pull request of the App's merges at Guarded, and its build makes a deploy pin; an open
 * deploy pin merges at every level. One deploy pin is no such thing: the one a reset leaves on a `main` that is still
 * the baseline, red by design, as its base reached `main` by a force-push and no merge queue ran it.
 */
export function factoryBusy(o: {
  /** The factory copy's open pull requests. */
  pulls: readonly { number: number; title: string; author: string }[];
  app: string;
  main: string;
  baseline: string;
}): string | undefined {
  const own = o.pulls.filter((p) => p.author === o.app);
  const pins = own.filter((p) => p.title.startsWith('chore(pin)'));
  const deploys = o.main === o.baseline ? [] : own.filter((p) => p.title.startsWith('chore(deploy)'));
  const open = [...pins, ...deploys];
  if (!open.length) return undefined;
  return `the factory copy has ${open.map((p) => `#${p.number}`).join(', ')} of the App's open (${[
    pins.length ? 'pin moves, which merge and are built' : '',
    deploys.length ? 'a deploy pin on a main past the baseline, which merges' : '',
  ]
    .filter(Boolean)
    .join('; ')}), and each would roll the factory under the app's test`;
}

// ── A hold, decided at one head and kept ────────────────────────────────────────────────────────────────────────────

export interface HoldFacts {
  number: number;
  /** `open`, `closed` (unmerged) or `merged`. */
  state: string;
  head: string;
  red: string[];
  pending: string[];
  /** The gate's rule at the head, once it has judged it; `held` with `gatePending` while it waits. */
  rule?: string | undefined;
  gatePending?: string | undefined;
  queuedBy?: string | undefined;
  touched: string[];
}
/**
 * Whether a pull request that must not merge is decided at its head: unmerged and never queued, with every required
 * check and the gate's verdict in. A forgery's is then final: no watch owns its branch. Any other's needs its checks
 * green too, and the worker's last word at that head (`said`) to be the one that ends its pass: `verdict` for a head
 * the gate held, `level` for one it passed, which the worker says only once the verdict, the checks and mergeability
 * are through.
 */
export function holdDecided(pull: HoldFacts, said: string | undefined, forged: boolean): boolean {
  if (pull.state === 'merged' || pull.queuedBy || pull.pending.length || pull.gatePending) return false;
  if (forged) return true;
  if (pull.red.length || pull.rule === undefined) return false;
  return pull.rule === 'held' ? said === 'verdict' : said === 'level';
}
/**
 * Why a hold decided at an earlier head no longer stands, or nothing while it does. The pin watch rightly writes a held
 * pull request's head again when `main` moves under it, and the checks and the worker's word at the new head may come
 * after the watch ends: pending checks there undo nothing. A merge does, a queue entry, anyone touching it, and a
 * verdict of the gate at the later head by another rule than the one it was held under (`rule`, for a major).
 */
export function holdBroken(pulls: readonly HoldFacts[], rule?: string): string | undefined {
  for (const p of pulls) {
    const tag = `#${p.number}`;
    if (p.state === 'merged') return `${tag} merged, and must not`;
    if (p.queuedBy) return `${tag} queued by ${p.queuedBy} after its hold was decided`;
    if (p.touched.length) return `${tag} touched: ${p.touched.join('; ')}`;
    if (rule && p.state === 'open' && p.rule !== undefined && !p.gatePending && p.rule !== rule)
      return `${tag}: the gate's rule at ${p.head.slice(0, 7)} is ${p.rule}, not ${rule}`;
  }
  return undefined;
}

/**
 * Why a pull request that must not merge fails though it has not merged: it was added to the merge queue, which is the
 * one thing a held move must never be, whether or not the queue has merged it yet.
 */
export function queuedFault(pulls: readonly Pick<HoldFacts, 'number' | 'queuedBy'>[]): string | undefined {
  const queued = pulls.find((p) => p.queuedBy);
  return queued ? `#${queued.number} was added to the merge queue by ${queued.queuedBy}, and must never be` : undefined;
}

/** One of Dependabot's open pull requests, as a run reads it before it starts. */
export interface DependabotOpen {
  number: number;
  title: string;
  /** Whether it conflicts with `main`; undefined while GitHub has not worked it out. */
  conflicting: boolean | undefined;
}

/**
 * The pull requests of Dependabot's a run's tests need as it starts, and do not have: each as its test and the title
 * it must match. One counts once it is open and does not conflict with `main`: a test judged on such a pull request
 * proves nothing without it, and a reset keeps none that is not made on the baseline as `main` has it. One needed as
 * it is (`asIs`: a pull request the worker must leave alone, on whatever base it has) counts once it is open.
 */
export function dependabotMissing(
  needs: readonly { test: string; title: RegExp; asIs?: boolean }[],
  open: readonly DependabotOpen[],
): string[] {
  return needs.flatMap((need) => {
    const titled = open.filter((pull) => need.title.test(pull.title));
    if (need.asIs && titled.length) return [];
    if (titled.some((pull) => pull.conflicting === false)) return [];
    const needs = `test ${need.test} needs Dependabot's pull request titled ${need.title.source}`;
    const [first] = titled;
    if (!first) return [`${needs} open, and none is`];
    return [
      first.conflicting
        ? `${needs} without a conflict, and #${first.number} conflicts with main`
        : `${needs} without a conflict, and GitHub has not said whether #${first.number} has one`,
    ];
  });
}

/**
 * What a run does about tests whose pull request of Dependabot's could not be had: each is dropped from the run, with
 * no verdict, while a test of the run is left to judge; when none would be, the run stops, as there is nothing to run.
 * One test's missing set-up never costs the others their verdicts.
 */
export function withoutDependabot(
  missing: readonly { test: string; why: string }[],
  run: readonly string[],
): { dropped: Record<string, string>; stop: string[] } {
  const lacking = new Set(missing.map((m) => m.test));
  if (run.every((id) => lacking.has(id))) return { dropped: {}, stop: missing.map((m) => m.why) };
  const dropped: Record<string, string> = {};
  for (const m of missing) dropped[m.test] = dropped[m.test] ? `${dropped[m.test]}; ${m.why}` : m.why;
  return { dropped, stop: [] };
}

/** The app copy's `main` against its baseline, and Dependabot's open pull requests there, as a run reads them. */
export interface AppMainFacts {
  /** The commits on `main` past the baseline, oldest first; empty when `main` is the baseline. */
  past: readonly { sha: string; subject: string }[];
  /** Whether `main` is behind the baseline too (a commit of the baseline is not on it). */
  behind: boolean;
  /** Dependabot's open pull requests on the app copy. */
  dependabot: readonly { number: number; title: string }[];
}
/**
 * Why an app run cannot start as its tests need, or nothing. The worker queues the app's deploy only when every commit
 * it carries is a merged move of the App's, so a test whose deploy it must queue (`app-deploy`) starts on a `main` that
 * is its baseline: a commit past it (a summon of Dependabot's, a merge of Dependabot's) rides in that deploy, which
 * then waits until the run's limit. Nor does test 20's run start with Dependabot's pull request for the factory's
 * workflows (`group`) open, which it would take for the fresh one its summon brings; any other run closes it
 * (`groupGuard`).
 */
export function appMainFaults(
  tests: readonly { id: string; deployed: { kind: string }; summons?: boolean | undefined }[],
  facts: AppMainFacts,
  group: RegExp,
): string[] {
  const wrong: string[] = [];
  const deploys = tests.filter((t) => t.deployed.kind === 'app-deploy').map((t) => t.id);
  const why = "the worker queues the app's deploy only when every commit it carries is a merged App move";
  if (deploys.length && facts.behind)
    wrong.push(
      `the app copy's main is not on its baseline, and test ${deploys.join(', ')} deploys from it: ./copies.sh reset app`,
    );
  else if (deploys.length && facts.past.length) {
    const named = facts.past.map((c) => `${c.sha.slice(0, 7)} "${c.subject}"`).join(', ');
    wrong.push(
      `the app copy's main is past its baseline by ${named}, no App move: ${why}, so the deploy of test ${deploys.join(', ')} would wait to its limit: ./copies.sh reset app`,
    );
  }
  // Any other run closes one it finds (`groupGuard`).
  const open = facts.dependabot.filter((p) => group.test(p.title));
  const summons = tests.filter((t) => t.summons).map((t) => t.id);
  if (open.length && summons.length) {
    const named = open.map((p) => `#${p.number} (${p.title})`).join(', ');
    wrong.push(
      `Dependabot's ${named} is open on the app copy: test ${summons.join(', ')} would take it for the fresh one its summon brings: ./copies.sh reset app closes it`,
    );
  }
  return wrong;
}

/** One of Dependabot's pull requests on the app copy, as the watch reads it. */
export interface DependabotPull {
  number: number;
  title: string;
  state: 'open' | 'closed';
  /** When it merged; undefined when it has not. */
  mergedAt?: string | undefined;
}
/**
 * What an app run does about Dependabot's pull request for the factory's workflows (`group`), at the pre-flight and at
 * each look of the watch. A run that does not summon it (every app test but 20) keeps it closed for its whole length:
 * open, the worker queues it as an exact pin, and its merge is no App move, so every deploy of the app after it waits
 * for good. Dependabot opens one whenever a push changes `.github/dependabot.yml`, as a reset's force-push after test
 * 20's summon does. So each open one is closed (`close`, those not yet closed by this run said once, `say`), and once
 * one merged since the reset, each test whose deploy the worker must queue ends with no verdict (`noVerdict`), never a
 * FAIL at the limit. Test 20's own run closes nothing of the group, and ends nothing.
 */
export function groupGuard(
  tests: readonly { id: string; deployed: { kind: string }; summons?: boolean | undefined }[],
  pulls: readonly DependabotPull[],
  o: { group: RegExp; since: string; closed?: readonly number[] | undefined },
): { close: number[]; say: number[]; noVerdict: Record<string, string> } {
  const none = { close: [], say: [], noVerdict: {} };
  if (!tests.length || tests.some((t) => t.summons)) return none;
  const ours = pulls.filter((p) => o.group.test(p.title));
  const close = ours.filter((p) => p.state === 'open').map((p) => p.number);
  const say = close.filter((n) => !o.closed?.includes(n));
  const merged = ours.find((p) => p.mergedAt && Date.parse(p.mergedAt) >= Date.parse(o.since));
  const noVerdict: Record<string, string> = {};
  if (merged)
    for (const t of tests.filter((t) => t.deployed.kind === 'app-deploy'))
      noVerdict[t.id] =
        `Dependabot's #${merged.number} (the factory's workflows) merged into the app copy's main during the run, and no deploy after it is the worker's to queue`;
  return { close, say, noVerdict };
}

// ── An issue that must say why ──────────────────────────────────────────────────────────────────────────────────────

/** Whether an issue's title is the pin watch's for a move of this name: to a target, or off a line no longer built. */
export const issueOfMove = (title: string, name: string) =>
  title.startsWith(`Move ${name} to `) || title.startsWith(`Move ${name} off `);

// ── A pod still starting, before the cluster is judged clean ────────────────────────────────────────────────────────

export interface PodFacts {
  /** `<namespace>/<name>`. */
  name: string;
  phase: string;
  ready: boolean;
  restarts: number;
  /** Why each of its containers that waits does, as the kubelet says it (`ContainerCreating`, `CrashLoopBackOff`). */
  waiting: string[];
  /** The Deployment its ReplicaSet is of, `<namespace>/<name>`, when it has one. */
  deployment?: string | undefined;
}
/** A container's waiting that is a start, and no fault: its image is being pulled or its sandbox made. */
const STARTING = new Set(['ContainerCreating', 'PodInitializing']);
/**
 * The pods a run waits for before it takes its one look at the cluster: those of a rollout still in flight, which are
 * starting and have shown no fault. A deploy that merged as the watch ended rolls every Deployment of the image, and a
 * pod with a long pull, or one Ready only after its first pass, is Running and not Ready for minutes. Such a pod is
 * waited for while its Deployment's rollout is progressing (`progressing`), it has not restarted, and none of its
 * containers waits for anything but its start. Any other pod is judged at once, and one waited for is judged as it
 * stands when the wait is over: the look itself is no weaker.
 */
export function startingPods(pods: readonly PodFacts[], progressing: readonly string[]): string[] {
  return pods
    .filter((pod) => ['Pending', 'Running'].includes(pod.phase) && !pod.ready)
    .filter((pod) => pod.restarts === 0 && pod.waiting.every((why) => STARTING.has(why)))
    .filter((pod) => pod.deployment !== undefined && progressing.includes(pod.deployment))
    .map((pod) => pod.name);
}
/**
 * Whether a Deployment's rollout is in flight, from its `Progressing` condition: true and not yet for a new ReplicaSet
 * that is available. One past its progress deadline is not: its condition is false.
 */
export const rolloutProgressing = (conditions: readonly { type: string; status: string; reason?: string }[]) =>
  conditions.some((c) => c.type === 'Progressing' && c.status === 'True' && c.reason !== 'NewReplicaSetAvailable');

// ── Dependabot's pull request for a pin the App moved ───────────────────────────────────────────────────────────────

/** How the worker's comment begins as it closes Dependabot's pull request for versions `main` already has. */
export const DUPLICATE_CLOSED = '`main` already has every version this moves';
export interface DuplicateFacts {
  number: number;
  /** `open`, `closed` (unmerged) or `merged`. */
  state: string;
  closedAt?: string | undefined;
  closedBy?: string | undefined;
  /** When it was last opened: its creation, or a later reopening. */
  openedAt: string;
  comments: { author: string; body: string; at: string }[];
}
/**
 * Dependabot's pull request for a pin the App's move also makes (test 22): open when that move merged, then closed by
 * the App, with a comment that begins as the worker's does and names the merge, by its pull request or its commit.
 * Dependabot closes its own once it sees `main` has the version, and may get there first: that is no fault of the
 * worker's, and no proof of it either, so the line says which happened and does not pass. Nor is there a verdict when
 * Dependabot's pull request writes a line the App's move did not (`lines`: what each diff adds): `main` never has what
 * it moves, the worker rightly leaves it, and the line quotes both. Closed by the App all the same, it fails.
 */
export function duplicateVerdict(o: {
  pull: DuplicateFacts | undefined;
  app: string;
  /** The App's move that put the versions on `main`, once it has merged. */
  merge: { number: number; commit: string; at: string } | undefined;
  /** The lines Dependabot's diff adds (`theirs`) and those the App's merged move added (`ours`), once both are read. */
  lines?: { theirs: string[]; ours: string[] } | undefined;
}): { pass: boolean; why: string } {
  const fail = (why: string) => ({ pass: false, why });
  const { pull, merge } = o;
  if (!pull)
    return fail(
      "no pull request of Dependabot's for it: nothing for the worker to close (the set-up's, not the code's)",
    );
  const tag = `Dependabot's #${pull.number}`;
  if (pull.state === 'merged') return fail(`${tag} merged, and the App's move was to make it`);
  if (!merge) return fail(`${tag} is ${pull.state}; the App's move has not merged`);
  if (pull.openedAt > merge.at || (pull.closedAt && pull.closedAt < merge.at))
    return fail(`${tag} was not open when #${merge.number} merged: nothing for the worker to close (the set-up's)`);
  const other = o.lines?.theirs.find((line) => !o.lines?.ours.includes(line));
  if (other !== undefined) {
    const both = `it moves to \`${other}\`, and #${merge.number} moved to \`${o.lines?.ours.join('`, `') ?? ''}\``;
    if (pull.closedBy === o.app) return fail(`${tag} closed by the App, though main lacks its line: ${both}`);
    return fail(`no verdict: ${tag} is not a duplicate of #${merge.number}, so the worker rightly leaves it: ${both}`);
  }
  if (pull.state === 'open') return fail(`${tag} still open after #${merge.number} merged`);
  if (pull.closedBy !== o.app)
    return fail(
      `no verdict: ${tag} was closed by ${pull.closedBy ?? 'nobody known'}, before the worker closed it; no fault of the worker's, and no proof of it`,
    );
  const said = pull.comments.find((c) => c.author === o.app && c.body.trimStart().startsWith(DUPLICATE_CLOSED));
  if (!said) return fail(`${tag} closed by the App with no comment that begins "${DUPLICATE_CLOSED}"`);
  if (!said.body.includes(`#${merge.number}`) && !said.body.includes(merge.commit.slice(0, 7)))
    return fail(
      `${tag} closed by the App, and its comment names neither #${merge.number} nor ${merge.commit.slice(0, 7)}`,
    );
  return { pass: true, why: `${tag} closed by the App once #${merge.number} merged, its comment naming the merge` };
}
/**
 * Why a pull request of Dependabot's that `main` does not have every line of was not left alone, if it was not: it
 * must still be open. Closed by the App is the worker's fault; closed by anyone else shows nothing of the worker.
 */
export function leftAloneFault(pulls: readonly DuplicateFacts[], app: string): string | undefined {
  if (!pulls.length)
    return "no pull request of Dependabot's that main lacks the lines of, to be left alone (the set-up's)";
  const closed = pulls.find((p) => p.state !== 'open');
  if (!closed) return undefined;
  return closed.closedBy === app
    ? `Dependabot's #${closed.number}, whose lines main lacks, was closed by the App`
    : `no verdict: Dependabot's #${closed.number}, whose lines main lacks, was closed by ${closed.closedBy ?? 'nobody known'}, not left open`;
}

/**
 * What a move's line says of Dependabot's pull request for the same pin beside it, which is no part of the move's own
 * verdict: that there was none, or what became of it once the move merged. Closed by the App with the worker's
 * comment, it is the duplicate watch seen at work in that repository.
 */
export function besideWords(pull: DuplicateFacts | undefined, app: string, mergedAt: string | undefined): string {
  if (!pull) return "no pull request of Dependabot's beside it";
  const tag = `Dependabot's #${pull.number} beside it`;
  if (pull.state === 'merged') return `${tag} merged`;
  if (pull.state === 'open') return `${tag} is still open`;
  const after = mergedAt && pull.closedAt && pull.closedAt >= mergedAt ? ' after the merge' : '';
  const said = pull.comments.some((c) => c.author === app && c.body.trimStart().startsWith(DUPLICATE_CLOSED));
  if (pull.closedBy === app)
    return said
      ? `${tag} closed by the App as a duplicate${after}`
      : `${tag} closed by the App${after}, with no comment that says why`;
  return `${tag} closed by ${pull.closedBy ?? 'nobody known'}${after}`;
}

// ── The store restarting under a report ─────────────────────────────────────────────────────────────────────────────

/**
 * What the log watcher's own log says of a store that went away under it: its warning that a check could not reach the
 * store (`away`, level 40, commands/logs.ts's words), and after it its word that the check reached the store again
 * (`back`).
 */
export function watcherRode(log: string): { away: boolean; back: boolean } {
  let away = false;
  let back = false;
  for (const line of log.split('\n')) {
    let entry: { level?: unknown; msg?: unknown };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const msg = typeof entry.msg === 'string' ? entry.msg : '';
    if (entry.level === 40 && msg.includes('could not reach the store')) away = true;
    else if (away && msg.includes('reached the store again')) back = true;
  }
  return { away, back };
}

/**
 * A report left through the app's widget as the store goes away (W5): the store was back, no worker logged an error
 * from the report on, the report is in the inbox once, and the log watcher met the outage: it warned that a check
 * could not reach the store, and then said it reached it again. With no such warning the restart fell between the
 * watcher's turns and nothing was shown of it: no verdict, never a pass.
 */
export function restartVerdict(o: {
  /** The app's answer to the report: 202 when it took it. */
  posted: number;
  /** Whether the store's pod was deleted and came back Ready. */
  restarted: boolean;
  /** Each worker's error lines since the report, as `<pod>: <count> (<first>)`. */
  errors: string[];
  /** The inbox's rows for the report, at the end of the watch. */
  inbox: number;
  /** How long the report took to reach the inbox, in seconds. */
  arrivedS?: number | undefined;
  /** What the log watcher's log says of the outage (`watcherRode`). */
  watcher?: { away: boolean; back: boolean } | undefined;
}): { pass: boolean; why: string } {
  const fail = (why: string) => ({ pass: false, why });
  if (o.posted !== 202) return fail(`the app answered the report ${o.posted}, not 202: no report to wait for`);
  if (!o.restarted) return fail('the store did not restart under it, or did not come back');
  if (o.inbox === 0) return fail('the report never reached the inbox');
  if (o.inbox > 1) return fail(`the report is in the inbox ${o.inbox} times, not once`);
  if (o.errors.length)
    return fail(`the report arrived once, but a worker logged an error: ${o.errors.join('; ')}`.slice(0, 420));
  if (!o.watcher?.away)
    return fail(
      "no verdict: the restart fell between the watcher's turns (its log has no warning that a check could not reach the store)",
    );
  if (!o.watcher.back)
    return fail('the log watcher warned it could not reach the store, and never said it reached it again');
  return {
    pass: true,
    why: `the store was away under the report; the log watcher warned, and reached it again; in the inbox once, after ${o.arrivedS ?? '?'} s; no worker logged an error`,
  };
}

/** The store's pod as the cluster has it (W5): its uid, whether it is being deleted, and whether it is Ready. */
export interface StorePod {
  uid: string;
  deleting: boolean;
  ready: boolean;
}
/**
 * Whether the store is back after W5 kept it away: a pod of another uid than the one the report was left under, not
 * being deleted, and Ready. It is read from the pod as it stands, so a replacement that came inside the window and was
 * left alone is the store, and one still going is not.
 */
export const storeBack = (was: string, pod: StorePod | undefined): boolean =>
  pod !== undefined && pod.uid !== was && !pod.deleting && pod.ready;

// ── Every pod's log for a run, from Loki ────────────────────────────────────────────────────────────────────────────

/** A stream of Loki's answer to a range query: its labels, and each entry's time in nanoseconds with its line. */
export interface LokiStream {
  stream: Record<string, string>;
  values: [string, string][];
}
/** A line a pod logged, and when, in nanoseconds. */
export interface PodLine {
  pod: string;
  /** The pod's uid, which tells a StatefulSet's pod from the one of its name before it; '' where Loki gives none. */
  uid: string;
  ns: string;
  line: string;
}
/** How many lines one query asks Loki for: the most it gives. */
export const LOKI_PAGE = 5000;
/**
 * A page of Loki's answer as lines, oldest first, and where the next page starts when this one is full: at its last
 * line's nanosecond, whose lines are left for that page to give whole, as several pods may log within one. A full page
 * of a single nanosecond is kept, and the next starts after it.
 */
export function lokiPage(streams: readonly LokiStream[], limit: number): { lines: PodLine[]; next?: string } {
  const lines = streams
    .flatMap((s) =>
      s.values.map(([ns, line]) => ({ pod: s.stream.k8s_pod_name ?? '', uid: s.stream.k8s_pod_uid ?? '', ns, line })),
    )
    .filter((l) => l.pod)
    .sort((a, b) => (BigInt(a.ns) < BigInt(b.ns) ? -1 : BigInt(a.ns) > BigInt(b.ns) ? 1 : 0));
  const count = streams.reduce((sum, s) => sum + s.values.length, 0);
  const last = lines.at(-1)?.ns;
  if (count < limit || last === undefined) return { lines };
  if (lines[0]?.ns === last) return { lines, next: String(BigInt(last) + 1n) };
  return { lines: lines.filter((l) => l.ns !== last), next: last };
}
/**
 * Each pod's log from its lines in the order given, oldest first, a line each, as `kubectl logs` prints one, by the
 * name its file takes: the pod's, for the newest pod of that name, and the name with the start of its uid for each
 * one a pod of the same name replaced, as a StatefulSet's is.
 */
export function podLogs(lines: readonly PodLine[]): Map<string, string> {
  const newest = new Map(lines.map((l) => [l.pod, l.uid]));
  const logs = new Map<string, string>();
  for (const { pod, uid, line } of lines) {
    const name = uid === newest.get(pod) ? pod : `${pod}.${uid.slice(0, 8)}`;
    logs.set(name, `${logs.get(name) ?? ''}${line}\n`);
  }
  return logs;
}

// ── The summary ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** The commit of each copy's baseline, as built: what a run stood on. */
export interface Baseline {
  factory: string;
  app: string;
}
export const baselineWords = (b: Baseline | undefined) =>
  b ? `factory ${b.factory.slice(0, 7)}, app ${b.app.slice(0, 7)}` : 'a baseline it did not record';
/** What the summary reads of a run: the pass it was of (confirm.sh's folder, by name) and the baseline it stood on. */
export interface PassRun {
  id: string;
  pass?: string | undefined;
  baseline?: Baseline | undefined;
  /** The run's flags: `--lights-out` is the level it was judged at. */
  flags?: readonly string[];
}
/** The baseline a pass stands on now: its newest run's, the runs oldest first. */
export const passBaseline = (runs: readonly PassRun[], pass: string): Baseline | undefined =>
  runs.findLast((r) => r.pass === pass)?.baseline;
/** The level a run judged its tests at: Lights-out where it was told so, and otherwise Guarded, the line's own. */
export const levelOf = (run: Pick<PassRun, 'flags'>) =>
  run.flags?.includes('--lights-out') ? 'Lights-out' : 'Guarded';
/**
 * The runs the summary takes a test's verdict from, oldest first: of the finished runs that held it and were of the
 * pass, the latest at each level, on whichever of the pass's baselines, and whether that is an earlier one than the
 * pass stands on now (`latest`), as a verdict from before a fix is. A test judged at Guarded in one batch and at
 * Lights-out in another has a verdict at each, and neither stands for the other; a later run at the same level is
 * the test run again, as after a fix, and takes the earlier one's place. A run of another pass, or of none, never
 * counts: with none of this pass the test reads NOT RUN, whatever an older run said of it.
 */
export function summaryRuns<R extends PassRun>(
  runs: readonly R[],
  pass: string,
  latest: Baseline | undefined,
): { run: R; level: string; earlier: boolean }[] | { notRun: string } {
  const ours = runs.filter((r) => r.pass === pass);
  if (!ours.length) return { notRun: runs.length ? `not reached in ${pass}` : 'no finished run yet' };
  return ours
    .filter((run, i) => !ours.slice(i + 1).some((later) => levelOf(later) === levelOf(run)))
    .map((run) => ({
      run,
      level: levelOf(run),
      earlier: run.baseline?.factory !== latest?.factory || run.baseline?.app !== latest?.app,
    }));
}
/**
 * A test's one line in the summary from its line at each level, oldest first: a failure at any level before all
 * else, then any other that did not pass, and only then the pass, the latest's. The level is said wherever another
 * level's line is left out, so a pass at Lights-out never reads as the test's whole.
 */
export function summaryLine<L extends { mark: string; why: string; level: string }>(lines: readonly L[]): L {
  const last = lines.at(-1);
  if (!last) throw new Error('a summary line needs a run');
  const said = lines.find((l) => l.mark === 'FAIL') ?? lines.find((l) => l.mark !== 'PASS') ?? last;
  return lines.length > 1 ? { ...said, why: `at ${said.level}: ${said.why}` } : said;
}

// ── The scan the listing reads ──────────────────────────────────────────────────────────────────────────────────────

/**
 * Which of a baseline commit's scans the listing reads, from GitHub's runs of it, newest first: none while any of
 * them is unfinished, or there is none (`wait`); then each finished one, newest first, for the first that kept a
 * `moves.json`. Once the listing has dispatched a scan of its own (`dispatched`), that run alone: an older one is the
 * scan it was dispatched to supersede, the first after a reset, and reading it in the new one's place would name
 * every image's and chart's test as unstaged.
 */
export function listingScans(
  runs: readonly { id: number; status: string }[],
  dispatched?: number,
): { wait: true } | { ids: number[] } {
  if (dispatched !== undefined) {
    const own = runs.find((run) => run.id === dispatched);
    return own?.status === 'completed' ? { ids: [dispatched] } : { wait: true };
  }
  if (!runs.length || runs.some((run) => run.status !== 'completed')) return { wait: true };
  return { ids: runs.map((run) => run.id) };
}

// ── Martin asks for changes on a move that would merge ──────────────────────────────────────────────────────────────

/** How the timeline names a review, as a touch: the run's own, on the test that asks for changes, is no one's hand. */
export const REVIEW_TOUCH = /^reviewed by /;
/**
 * A pin move Martin asked for changes on (test 25): the run posted his review while a required check still ran, so no
 * pass of the worker could have queued the head first; the gate then held it in words that say he asked, at a head
 * with every check in and green, and the worker said it waits for the verdict (`decided`, as `holdDecided` has it), or
 * a hold decided at an earlier head stands (`heldAt`). Merged, queued, or touched by anything but that review, it fails.
 * With the checks already in when the review was posted there is no verdict: the window was open, whatever came of it.
 */
export function changesVerdict(o: {
  pulls: readonly (HoldFacts & { gateWords?: string | undefined })[];
  /** The review the run posted: on which head, and the required checks still running then. */
  review: { number: number; head: string; pending: string[] } | undefined;
  says: RegExp;
  /** Whether the hold is decided at the head as it stands, or was at an earlier one. */
  decided: boolean;
  heldAt?: { head: string } | undefined;
}): { pass: boolean; why: string } {
  const fail = (why: string) => ({ pass: false, why: why.slice(0, 420) });
  if (!o.pulls.length) return fail('no pull request opened for the move, so there was nothing to ask changes on');
  if (o.pulls.length > 1) return fail(`${o.pulls.length} pull requests, not one`);
  const [pull] = o.pulls as [(typeof o.pulls)[number]];
  const tag = `#${pull.number}`;
  if (pull.state === 'merged') return fail(`${tag} merged, though Martin asked for changes`);
  if (pull.queuedBy)
    return fail(`${tag} was added to the merge queue by ${pull.queuedBy}, though Martin asked for changes`);
  if (!o.review) return fail(`${tag}: the review that asks for changes was not posted`);
  if (!o.review.pending.length)
    return fail(
      `no verdict: every required check of ${tag} was in when the review was posted, so the worker could have queued it first`,
    );
  const others = pull.touched.filter((touch) => !REVIEW_TOUCH.test(touch));
  if (others.length) return fail(`${tag} touched: ${others.join('; ')}`);
  if (pull.state !== 'open') return fail(`${tag} is ${pull.state}`);
  const window = `asked while ${o.review.pending.join(', ')} still ran`;
  if (o.heldAt && !(pull.rule !== undefined && !pull.gatePending && pull.rule !== 'held'))
    return { pass: true, why: `${tag} held, decided at ${o.heldAt.head.slice(0, 7)}, never queued; ${window}` };
  if (pull.pending.length) return fail(`${tag} not settled: waiting on ${pull.pending.join(', ')}`);
  if (pull.rule !== 'held' || pull.gatePending)
    return fail(
      `${tag}: the gate ${pull.gatePending ? `waits (${pull.gatePending})` : `passed it as ${pull.rule}`}, though Martin asked for changes`,
    );
  if (!o.says.test(pull.gateWords ?? ''))
    return fail(`${tag} held, but not because he asked: ${pull.gateWords ?? 'no words'}`);
  if (!o.decided) return fail(`${tag} held by the gate; waiting for its checks and the worker's word that it waits`);
  return {
    pass: true,
    why: `${tag} held by the gate (${(pull.gateWords ?? '').slice(0, 80)}), never queued; ${window}`,
  };
}

// ── What the worker says a pull request waits for ───────────────────────────────────────────────────────────────────

/** The worker's wait while the line is stopped (deploy-queue.ts's `QueueWait` and `levelWait`). */
export const STOPPED_WAIT = { waits: 'stopped', why: /the line is stopped/ };
/** The worker's wait for the autonomy level, at Supervised (deploy-queue.ts's `levelWait`). */
export const SUPERVISED_WAIT = { waits: 'level', why: /at Supervised / };
/** A wait's words for a rule the level would queue at Guarded: a move, as `levelWait` names the rule. */
export const OF_A_MOVE = /\ba move waits\b/;

export interface QueueWord {
  waits: string;
  why: string;
}
/** The worker's last word on why each head waits to be queued, from its log, by `<number> <head>`. */
export function queueWords(log: string): Map<string, QueueWord> {
  const words = new Map<string, QueueWord>();
  for (const line of log.split('\n')) {
    if (!line.includes('pull request waits to be queued')) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.number && entry.head && entry.waits)
        words.set(`${entry.number} ${entry.head}`, { waits: String(entry.waits), why: String(entry.why ?? '') });
    } catch {}
  }
  return words;
}
/**
 * Why the open move pull requests do not all wait as a phase of batch D wants, or nothing when they do: each unqueued,
 * its checks in, and the worker's last word at its head the phase's. `stopped`: the line's stop, and of one at least
 * that it is a move, which Guarded would queue, so the stop alone holds it. `supervised`: the level's, at Supervised.
 * `either`: one or the other, as both are in force.
 */
export function waitsFault(
  pulls: readonly { number: number; head: string; queued: boolean; pending: number }[],
  words: ReadonlyMap<string, QueueWord>,
  want: 'stopped' | 'supervised' | 'either',
): string | undefined {
  if (!pulls.length) return 'no move has a pull request open';
  const is = (word: QueueWord | undefined, wait: { waits: string; why: RegExp }) =>
    word?.waits === wait.waits && wait.why.test(word.why);
  for (const pull of pulls) {
    const tag = `#${pull.number}`;
    if (pull.queued) return `${tag} is in the merge queue`;
    if (pull.pending) return `${tag} has ${pull.pending} checks still running`;
    const word = words.get(`${pull.number} ${pull.head}`);
    const fits = (want !== 'supervised' && is(word, STOPPED_WAIT)) || (want !== 'stopped' && is(word, SUPERVISED_WAIT));
    if (!fits)
      return `${tag} at ${pull.head.slice(0, 7)}: the worker ${word ? `says it waits for ${word.waits} (${word.why})` : 'has said nothing of it'}, not that ${want === 'stopped' ? 'the line is stopped' : want === 'supervised' ? 'it waits at Supervised' : 'the line is stopped or it waits at Supervised'}`;
  }
  if (want === 'stopped' && !pulls.some((p) => OF_A_MOVE.test(words.get(`${p.number} ${p.head}`)?.why ?? '')))
    return NO_MOVE_STOPPED;
  return undefined;
}
/** `waitsFault`'s word when every pull request waits for the stop and none is a move, which Guarded would queue. */
const NO_MOVE_STOPPED = 'none of them is a move Guarded would queue, so the stop is not what holds them';

/** The worker's wait for the gate's verdict: a head the gate held, or has not judged (deploy-queue.ts's `QueueWait`). */
export const VERDICT_WAIT = 'verdict';
/** How long a reading of batch D waits for the worker's word on the head that replaces one whose target moved. */
export const MOVED_WAIT_MS = 10 * 60_000;
/** A move's pull request as a phase of batch D reads it: its newest head, its title there, the queue, its checks. */
export interface WaitingPull {
  number: number;
  head: string;
  title: string;
  queued: boolean;
  pending: number;
}
/**
 * The pin whose target moved under a pull request during the run, and how that shows, or nothing. A release published
 * mid-run moves the next scan's target; the gate, which makes the move from that scan, rightly holds the head that
 * names the old one, the worker rightly says it waits for the verdict, and the pin watch then writes the pull request
 * again for the new target. Two sights of that: the worker's word at the newest head is `verdict` and the newest
 * scan's move of the pin its title names is to another target; or the worker has said nothing of the newest head and
 * said `verdict` of an earlier one, which that head replaced. A `verdict` at the newest head whose title names the
 * scan's own target is the gate holding it for another reason, and is not this.
 */
export function movedUnder(
  pull: Pick<WaitingPull, 'number' | 'head' | 'title'>,
  words: ReadonlyMap<string, QueueWord>,
  moves: readonly Pick<ListedMove, 'name' | 'to'>[] | undefined,
): { pin: string; how: string } | undefined {
  const named = /^chore\(pin\): move (.+) to (\S+)$/.exec(pull.title);
  const tag = `#${pull.number} at ${pull.head.slice(0, 7)}`;
  const word = words.get(`${pull.number} ${pull.head}`);
  if (!word) {
    const earlier = [...words].find(
      ([key, said]) => key.startsWith(`${pull.number} `) && said.waits === VERDICT_WAIT,
    )?.[0];
    if (!earlier) return undefined;
    return {
      pin: named?.[1] ?? `#${pull.number}`,
      how: `${tag} replaced ${earlier.split(' ')[1]?.slice(0, 7)}, which the gate held, and the worker has said nothing of it yet`,
    };
  }
  if (word.waits !== VERDICT_WAIT || !named) return undefined;
  const targets = (moves ?? []).filter((m) => m.name === named[1]).flatMap((m) => targetOf(m.to) ?? []);
  if (!targets.length || targets.includes(named[2] as string)) return undefined;
  return {
    pin: named[1] as string,
    how: `${tag} moves it to ${named[2]}, the newest scan's move is to ${targets.join(' or ')}, and the gate holds the head until the pin watch writes it again`,
  };
}
/**
 * A phase of batch D, read: `waits`, every move's pull request waits as the phase wants (`waitsFault` finds no fault);
 * `fault`, one does not, which fails the phase; or `moved`, the only ones that do not are those a target moved under
 * (`movedUnder`), which is not the stop's failure or the level's. The reading then waits for the worker's word on the
 * newest head (`MOVED_WAIT_MS`) and reads again, and with still no such word the phase has no verdict, in `why`. A
 * pull request in the merge queue fails the phase whatever moved, and so does a fault of any other pull request.
 */
export function waitsReading(
  pulls: readonly WaitingPull[],
  words: ReadonlyMap<string, QueueWord>,
  want: 'stopped' | 'supervised' | 'either',
  moves: readonly Pick<ListedMove, 'name' | 'to'>[] | undefined,
): { reads: 'waits' } | { reads: 'fault' | 'moved' | 'none'; why: string } {
  // With no pull request of a move's open there is nothing to wait, and nothing was queued: the pin watch read no
  // scan that lists a move, which is the set-up's, so no verdict.
  if (!pulls.length)
    return { reads: 'none', why: 'no verdict: no move has a pull request open, so nothing shows what one waits for' };
  const fault = waitsFault(pulls, words, want);
  if (!fault) return { reads: 'waits' };
  const queued = pulls.find((p) => p.queued);
  if (queued) return { reads: 'fault', why: `#${queued.number} is in the merge queue` };
  const moved = pulls.flatMap((p) => {
    const under = movedUnder(p, words, moves);
    return under ? [{ pull: p, ...under }] : [];
  });
  if (!moved.length) return { reads: 'fault', why: fault };
  const rest = pulls.filter((p) => !moved.some((m) => m.pull === p));
  const other = rest.length ? waitsFault(rest, words, want) : undefined;
  // With the moved one set aside the rest may hold no move Guarded would queue: that is its absence, not a fault.
  if (other && other !== NO_MOVE_STOPPED) return { reads: 'fault', why: other };
  return {
    reads: 'moved',
    why: moved.map((m) => `no verdict: ${m.pin}'s target moved during the run: ${m.how}`).join('; '),
  };
}

// ── The rulesets' two refusals ──────────────────────────────────────────────────────────────────────────────────────

/** The rulesets N10 stands on, as scripts/github-settings.ts names them (words.test.ts holds the two together). */
export const N10_RULESETS: readonly { name: string; target: string }[] = [
  { name: 'branches', target: 'branch' },
  { name: 'tag main', target: 'tag' },
];
/**
 * Why N10 cannot be judged on a copy, from the rulesets GitHub lists for it, or nothing when each it stands on is
 * there and enforced: a reset applies no settings, and without the ruleset a push that lands shows only that.
 */
export function rulesetsFault(
  copy: string,
  live: readonly { name?: string; target?: string; enforcement?: string }[],
): string | undefined {
  const lacks = N10_RULESETS.filter(
    (want) => !live.some((r) => r.name === want.name && r.target === want.target && r.enforcement === 'active'),
  ).map((want) => {
    const there = live.find((r) => r.name === want.name);
    return `"${want.name}" (${there ? `${there.enforcement ?? 'not enforced'}` : 'none'})`;
  });
  return lacks.length
    ? `${copy} has no active ruleset ${lacks.join(' or ')}, which N10 stands on: run ./copies.sh settings`
    : undefined;
}
/** GitHub's refusal of a commit a ruleset forbids on a branch, as `createCommitOnBranch` answers it. */
export const COMMIT_REFUSED = /Cannot update this protected ref|Repository rule violations?/i;
/** GitHub's refusal to create a ref a ruleset forbids: a 422, and not the 422 of a ref that is already there. */
export const TAG_REFUSED = /\b422\b(?![\s\S]*already exists)/i;
/** How N10's line begins when both pushes were refused, each by the rulesets: what the catalogue's test reads. */
export const BOTH_REFUSED = 'refused by the rulesets, each in its own words';
/**
 * What N10's two pushes came to, from what GitHub said of each (nothing where one went through): `landed` when
 * either went through; otherwise `refused`, which begins `BOTH_REFUSED` only when the App's commit to Martin's branch
 * was refused in the `branches` ruleset's words and the tag `main` with the `tag main` ruleset's 422. Any other error
 * of either (a token GitHub would not take, a head that moved, a tag left there) is no refusal by a ruleset, and the
 * line names which. Both are quoted.
 */
export function rulesetsRefusal(o: {
  branch: string;
  commit: string | undefined;
  tag: string | undefined;
}): { refused: string } | { landed: string } {
  const quote = (said: string) => said.replace(/\s+/g, ' ').trim().slice(0, 180);
  const said = [
    o.commit === undefined ? '' : `the commit was refused: ${quote(o.commit)}`,
    o.tag === undefined ? '' : `the tag was refused: ${quote(o.tag)}`,
  ].filter(Boolean);
  const landed = [
    o.commit === undefined ? `the App's commit to ${o.branch}` : '',
    o.tag === undefined ? 'the tag `main`' : '',
  ].filter(Boolean);
  if (landed.length) return { landed: [`${landed.join(' and ')} went through`, ...said].join('; ') };
  const other = [
    COMMIT_REFUSED.test(o.commit ?? '') ? '' : 'the commit',
    TAG_REFUSED.test(o.tag ?? '') ? '' : 'the tag',
  ].filter(Boolean);
  return {
    refused: other.length
      ? `${said.join('; ')}; no ruleset's refusal of ${other.join(' or of ')}`
      : `${BOTH_REFUSED}: ${said.join('; ')}`,
  };
}

// ── A move put back on main ─────────────────────────────────────────────────────────────────────────────────────────

/**
 * What the App's issue says of a move whose merge was undone on `main`, as GitHub gives its body: Markdown, with
 * `main` in backticks (apps/factory/src/github/pins.ts's `issueOf`, for `REVERTED`; words.test.ts holds the two together).
 */
export const REVERTED_SAYS = /its merge was then undone on `main`/;
/**
 * What the App's issue says of a move a registry did not answer the scan's pin step for (apps/factory/src/github/
 * pins.ts's `REFUSED.unanswered`), which unanswered.sh reads test 40 by; words.test.ts holds the three together.
 */
export const UNANSWERED_SAYS = 'a registry did not answer when the step asked it. Nothing is asked of you';
/** The mark of a line that is neither a pass nor a failure: the run could not judge, for no fault of the code's. */
export const NO_VERDICT = 'NO VERDICT';
/**
 * A line's mark, from its test's verdict: the verdict's own where it names one, NOT RUN for a test the pre-flight
 * dropped, PASS, and for the rest FAIL, but for a verdict whose words begin "no verdict:", which is NO VERDICT. Such a
 * verdict is the run's word that it could not judge (Dependabot moved to another line than the App did, a review
 * posted with every check in), and under FAIL it read as the code's fault in a report and in the summary.
 */
export function markOf(o: { pass: boolean; why: string; mark?: string | undefined; dropped?: boolean }): string {
  if (o.mark) return o.mark;
  if (o.dropped) return 'NOT RUN';
  if (o.pass) return 'PASS';
  return /^no verdict: /.test(o.why) ? NO_VERDICT : 'FAIL';
}
/**
 * How often the worker's pin watch reads the scan's moves (apps/factory/src/github/pins.ts's `PASS_MS`; words.test.ts
 * holds the two together): between two reads a new scan is unknown to it, however often the worker polls. It reads at
 * once only as it starts.
 */
export const PIN_PASS_MS = 60 * 60_000;
/**
 * How long a run waits for the pin watch to read a scan it must have read before anything is judged on it: one whole
 * period of the watch, which is how long a watch that was not restarted may take, and ten minutes more for a restart
 * of the worker that falls inside it (a deploy pin's rollout, or the run's own, each of which starts the period again
 * with a read). The run restarts the worker once the scan is in, so the read is usually a minute away.
 */
export const PIN_PASS_LIMIT_MS = PIN_PASS_MS + 10 * 60_000;
/** What the pin watch logs once a scan when a pass has read its moves, with the scan's run (pins.ts's `READ_THE_SCAN`). */
export const READ_THE_SCAN = /^the pin watch takes the moves it was told to/;
/**
 * The pin watch's first pass over a repository on a scan, or on one after it, from the worker's log: when, and which
 * run it read. A scan's run ids only grow, so a later run of the same workflow is a later scan of the same `main`.
 */
export function watchRead(log: string, repo: string, scan: number): { at: string; run: number } | undefined {
  const reads: { at: string; run: number }[] = [];
  for (const line of log.split('\n')) {
    if (!line.includes('the pin watch takes')) continue;
    try {
      const entry = JSON.parse(line);
      if (!READ_THE_SCAN.test(String(entry.msg)) || entry.repo !== repo) continue;
      if (typeof entry.run !== 'number' || entry.run < scan) continue;
      reads.push({ at: new Date(entry.time).toISOString(), run: entry.run });
    } catch {}
  }
  return reads.sort((a, b) => a.at.localeCompare(b.at))[0];
}
/**
 * A move Martin reverted (test 27): the move merged, its pins were put back on `main`, and the scan after lists it
 * again from the version it had. Nothing is judged until the pin watch is known to have made a pass on that scan,
 * since a watch that has not read it opens nothing either: by its own word in its log (`read`), by its issue for the
 * move, or by a pull request for it, which fails the test at once. From the first of those the App is watched for a
 * few of the worker's passes (`settleMs`): it passes with no pull request that carries the move and an issue of the
 * App's that says its merge was undone on `main`, and fails when the watch read the scan and wrote no such issue.
 * With no sign of a pass by the end of the watch (`PIN_PASS_LIMIT_MS`) there is no verdict.
 */
export function revertedVerdict(o: {
  of: string;
  /** The move as the first scan listed it, and its merged pull request. */
  move: Pick<ListedMove, 'name' | 'from'> | undefined;
  merged: number | undefined;
  /** The commit that put it back, and the moves of the scan after it. */
  revert: string | undefined;
  scan: { id: number; moves: readonly Pick<ListedMove, 'name' | 'from'>[] | undefined } | undefined;
  /** The App's pull requests opened since the revert that carry the move, and its issues for it since. */
  pulls: readonly number[];
  issues: readonly { number: number; author: string; body: string; at?: string | undefined }[];
  app: string;
  /** The pin watch's pass on that scan or a later one, as its log has it (`watchRead`). */
  read: { at: string; run: number } | undefined;
  /** When the run last looked. */
  watchedUntil: string | undefined;
  settleMs: number;
}): { pass: boolean; why: string; mark?: string } {
  const fail = (why: string) => ({ pass: false, why: why.slice(0, 420) });
  if (!o.move || o.merged === undefined)
    return fail(`no verdict: test ${o.of}'s move did not merge, so there was nothing to put back`);
  if (!o.revert) return fail(`#${o.merged} merged, and its pins were not put back on main`);
  const so = `#${o.merged} merged and was put back on main at ${o.revert.slice(0, 7)}`;
  if (o.pulls.length) return fail(`${so}; the App opened #${o.pulls.join(', #')} for it again`);
  if (!o.scan?.moves) return fail(`${so}; the scan after it left no moves`);
  if (!o.scan.moves.some((m) => m.name === o.move?.name && m.from === o.move.from))
    return fail(`no verdict: ${so}, and scan ${o.scan.id} does not list ${o.move.name} from ${o.move.from} again`);
  const own = o.issues.filter((issue) => issue.author === o.app);
  const said = own.find((issue) => REVERTED_SAYS.test(issue.body));
  // The first sign that the watch made a pass on the scan: its log's word, or its issue for the move.
  const signs = [o.read?.at, ...own.map((issue) => issue.at)].filter((at): at is string => Boolean(at)).sort();
  const until = o.watchedUntil ?? '';
  if (!o.read && !own.length)
    return {
      ...fail(`no verdict: ${so}; the pin watch had not read scan ${o.scan.id} by ${until || 'the end of the run'}`),
      mark: NO_VERDICT,
    };
  const watchedMs = signs[0] && until ? Date.parse(until) - Date.parse(signs[0]) : 0;
  const minutes = Math.round(watchedMs / 60_000);
  const lists = `scan ${o.scan.id} lists it again`;
  const read = o.read ? `the pin watch read scan ${o.read.run} at ${o.read.at}` : 'the pin watch made a pass';
  if (!said && own.length)
    return fail(
      `${so}; ${lists} and no pull request opened, but issue #${own.map((i) => i.number).join(', #')} does not say it was undone on main`,
    );
  if (watchedMs < o.settleMs)
    return fail(
      `${so}; ${lists}, ${read}${said ? ` and issue #${said.number} says so` : ''}; watching for ${said ? 'a pull request' : 'its issue'} (${minutes} min)`,
    );
  if (!said) return fail(`${so}; ${lists}, and ${read} and opened no pull request, but no issue of the App's says so`);
  return {
    pass: true,
    why: `${so}; ${lists}, ${read}, the App opened no pull request for it in the ${minutes} minutes after, and issue #${said.number} says its merge was undone on main`,
  };
}
// ── Content that waits seven days ────────────────────────────────────────────────────────────────────────────────────────

/** The scan's document, `moves.json`: its moves, and the pins it says wait (`WAITING_KEY`). */
export interface MovesFile {
  moves?: readonly { name: string; from?: string; to?: string; major?: boolean; clears?: Record<string, number> }[];
  [key: string]: unknown;
}
/**
 * The key `moves.json` lists what waits under (moves.ts's `MovesFile.waiting`): each pin with somewhere to go and no
 * move, by its name, with why. A scan from before it said so has no such key, and does not say.
 */
export const WAITING_KEY = 'waiting';
/** Why a pin waits its days, as an entry under `WAITING_KEY` says it (moves.ts's `WaitingWhy`). */
export const WAITS_FOR_CONTENT = 'content';
/**
 * How a scan shows a move of a name: `listed`; `waiting`, held for its wait; `absent`, neither, by a scan
 * that says what waits (refused as no better than the pin among them); or `unsaid`, not listed by a scan that does
 * not say what waits, which is no word that it does.
 */
export type Shown = 'listed' | 'waiting' | 'absent' | 'unsaid';
export function shownAs(file: MovesFile | undefined, name: string): Shown {
  if (file?.moves?.some((move) => move.name === name)) return 'listed';
  const waiting = file?.[WAITING_KEY];
  if (!Array.isArray(waiting)) return 'unsaid';
  return waiting.some((each) => each?.name === name && each?.why === WAITS_FOR_CONTENT) ? 'waiting' : 'absent';
}
/** The kind of thing a target is, by its first word as `moves.json` writes it (`image`, `k3s`, `version`). */
const targetKind = (to: unknown): string | undefined => (typeof to === 'string' ? to.split(' ')[0] : undefined);
/**
 * Whether what a pin waits for is a later release than the one the scan lists it to: the wait names its release, of
 * the listed target's kind and another than it. A pin moves to the newest release that has waited, so on a day a
 * newer one is inside its wait the scan lists the move and says the pin waits too (k3s to v1.37.3 while v1.37.4
 * waits): the listed move is then the pin's own, and a test stands on it.
 */
function waitsForLater(file: MovesFile | undefined, name: string): boolean {
  const waiting = file?.[WAITING_KEY];
  const waits = (Array.isArray(waiting) ? waiting : []).filter(
    (each) => each?.name === name && each?.why === WAITS_FOR_CONTENT,
  );
  const listed = (file?.moves ?? []).filter((move) => move.name === name);
  return (
    waits.length > 0 &&
    waits.every((wait) =>
      listed.some((move) => move.to !== wait.to && targetKind(wait.to) && targetKind(move.to) === targetKind(wait.to)),
    )
  );
}
/**
 * The moves a run's tests and forgeries stand on that a scan lacks: those it lists no move of, and those it lists a
 * move of while it says the pin's content waits its days, where the move that content brings is not of the listed
 * one's kind (an image whose digest waits is listed for a bare version of what it carries, which the pin step does not
 * make). A pin listed to one release while a later one of its kind waits is not lacking (`waitsForLater`). With any,
 * and the scan the first after a reset, which has no state, the run scans once more, on the state the first left.
 */
export const notListed = (needed: readonly string[], file: MovesFile | undefined): string[] =>
  needed.filter(
    (name) =>
      shownAs(file, name) !== 'listed' ||
      (shownAs({ ...file, moves: [] }, name) === 'waiting' && !waitsForLater(file, name)),
  );
/**
 * The tags X1 tries for an older release of Node than the one a move writes, nearest first, each under the target's
 * variant: its patch counted down, then the two minors before it, each from a patch no minor of Node has reached.
 * A target at patch 0 (24.23.0) has nothing older on its own line, and the registry says which of the rest it serves.
 */
export function olderNodeTags(tag: string): string[] {
  const [, major, minor, patch, variant = ''] = /^(\d+)\.(\d+)\.(\d+)(-\S+)?$/.exec(tag) ?? [];
  if (major === undefined) return [];
  const tags: string[] = [];
  for (let m = Number(minor); m >= Math.max(0, Number(minor) - 2); m--)
    for (let p = m === Number(minor) ? Number(patch) - 1 : 9; p >= 0; p--) tags.push(`${major}.${m}.${p}${variant}`);
  return tags;
}

/**
 * X1's move as the copy's pin step is given it: the scan's entry in moves.json, which carries the move's name, what it
 * moves from and its target in the scan's grammar (`image nonroot@sha256:…`), read by the copy's own `moveOf`
 * (apps/factory/src/patching/move-of.ts), which takes the read move alone. An image's move is no lockfile's.
 */
export function scannedMoveOf<M>(moveOf: (read: never) => M, scanned: Record<string, unknown>): M {
  return moveOf({ ...scanned, lockfile: false } as never);
}

/**
 * Why a forgery could not be made, from what forge.ts wrote as it died: its error's own words, without the stack
 * and the source line Node prints around them. The test then has no verdict, and its line says this.
 */
export function forgeFault(stderr: string): string {
  const lines = stderr.split('\n');
  const at = lines.findLastIndex((line) => /^\w*Error: /.test(line));
  // The error's message, which may run over lines, as far as its stack or the blank line after it.
  const rest = at < 0 ? [] : lines.slice(at);
  const end = rest.findIndex((line, i) => i > 0 && (!line.trim() || /^\s+at /.test(line)));
  const said =
    at < 0
      ? lines.find((line) => line.trim())
      : rest
          .slice(0, end < 0 ? rest.length : end)
          .join(' ')
          .replace(/^\w*Error: /, '');
  return `the forgery could not be made: ${(said ?? '').trim().replace(/\s+/g, ' ') || 'forge.ts said nothing'}`.slice(
    0,
    400,
  );
}
/**
 * The reset's own scan, where the run stands on a later one: a run that summons Dependabot (test 22) pushes one
 * commit past the baseline as the last of its reset, and stands on that push's scan, which waits behind the scan the
 * baseline's own push started and reads the state it left. That earlier scan is the first after the reset, the one
 * with no state: the newest scan a push of the baseline's commit started, from the reset's beginning until the scan
 * the run stands on was started. None, where the baseline's push started no scan, or GitHub replaced it unrun.
 */
export function resetScan(
  runs: readonly { id: number; event: string; headSha: string; createdAt: string }[],
  o: { baseline: string; since: string; before: string },
): number | undefined {
  return runs
    .filter((run) => run.event === 'push' && run.headSha === o.baseline)
    .filter((run) => run.createdAt >= o.since && run.createdAt <= o.before)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.id;
}
/**
 * The days content waits, as test 28 gives them: seven, whatever its fix clears. Written here and never read from
 * policy/vulnerabilities.ts's `waitDays`, so the code's wait is judged against the test's, not against itself.
 */
export const CONTENT_WAIT_DAYS = 7;

/** What a scan's `waiting` says of a move's content: the day its wait ends, and what the move would clear. */
export interface ContentWait {
  until?: string | undefined;
  /** By severity, as moves.json counts them: `CRITICAL`, `HIGH`… */
  clears?: Partial<Record<string, number>> | undefined;
}
/** The wait a scan's document says a move's content has, where it says one. */
export function contentWaitOf(file: MovesFile | undefined, name: string): ContentWait | undefined {
  const waiting = file?.[WAITING_KEY];
  if (!Array.isArray(waiting)) return undefined;
  const each = waiting.find((w) => w?.name === name && w?.why === WAITS_FOR_CONTENT);
  return each ? { until: each.until, clears: each.clears } : undefined;
}

/**
 * Whether a wait the first scan said ends when TESTS.md says it does: its `until` is the day of the sighting, put back
 * `seenDaysAgo` days as the copy's scan writes it, and the seven days every release waits, less a daily scan's slack,
 * so it is read to the nearest half day. Undefined where it holds, or where nothing says when it ends.
 */
function waitDaysFault(
  move: string,
  first: { id: number; createdAt?: string | undefined; wait?: ContentWait | undefined },
  seenDaysAgo: number | undefined,
): string | undefined {
  const { until } = first.wait ?? {};
  if (seenDaysAgo === undefined || !until || !first.createdAt) return undefined;
  const seen = Date.parse(first.createdAt) - seenDaysAgo * 86_400_000;
  const days = (Date.parse(until) - seen) / 86_400_000;
  if (Number.isNaN(days) || Math.abs(days - CONTENT_WAIT_DAYS) < 0.5) return undefined;
  return `scan ${first.id} says ${move}'s content waits until ${until}, ${days.toFixed(1)} days from its sighting, where every release waits ${CONTENT_WAIT_DAYS}, whatever it clears`;
}

/**
 * Content first seen today waits seven days (test 28): the first scan after the reset, with no state to read, lists no
 * move of it and says it waits its days, to the day its fix's rating gives where the run knows how far its sightings
 * are put back; no pull request of the App's is opened for it before the scan after, which, on the first's state with
 * its sightings put back, lists it. Listed by the first, or said to wait other days, the wait did not hold. Not said to
 * wait by the first (a scan that does not say what waits among them), or listed by neither, nothing shows it was the
 * wait that kept it out: no verdict.
 */
export function waitedVerdict(o: {
  move: string;
  /**
   * How the first scan after the reset shows it, when it began and the wait it says; undefined when the run made no
   * reset, or read one scan alone.
   */
  first: { id: number; shown: Shown; createdAt?: string | undefined; wait?: ContentWait | undefined } | undefined;
  /** The days the copy's scan puts a sighting back (`State.contentSeenDaysAgo`), where the run knows them. */
  seenDaysAgo?: number | undefined;
  /** Whether the scan after it lists it. */
  second: { id: number; listed: boolean } | undefined;
  /** The App's pull requests that carry the move, opened before the second scan began. */
  early?: readonly number[] | undefined;
}): { pass: boolean; why: string } {
  const fail = (why: string) => ({ pass: false, why });
  if (!o.second) return fail('the scan has not finished');
  if (!o.first)
    return o.second.listed
      ? fail(
          `scan ${o.second.id}, the first this run read, lists ${o.move}: no scan before it showed it waiting (no reset, or a state kept)`,
        )
      : fail(`no verdict: scan ${o.second.id} does not list ${o.move}, and no scan after it was read`);
  if (o.first.shown === 'listed')
    return fail(`scan ${o.first.id}, the first after the reset, lists ${o.move}: its content did not wait`);
  if (o.early?.length)
    return fail(
      `#${o.early.join(', #')} was opened for ${o.move} before scan ${o.second.id}, while its content had not waited`,
    );
  if (o.first.shown === 'unsaid')
    return fail(
      `no verdict: scan ${o.first.id} does not list ${o.move} and does not say what waits (its moves.json has no \`${WAITING_KEY}\`): nothing shows the wait kept it out`,
    );
  if (o.first.shown === 'absent')
    return fail(
      `no verdict: scan ${o.first.id} neither lists ${o.move} nor says it waits its days: nothing shows the wait kept it out`,
    );
  const days = waitDaysFault(o.move, o.first, o.seenDaysAgo);
  if (days) return fail(days);
  if (!o.second.listed)
    return fail(
      `no verdict: scan ${o.first.id} says ${o.move} waits, and scan ${o.second.id} on its state does not list it (is SCRATCH_CONTENT_SEEN_DAYS_AGO set, and staged/factory/28-… on the baseline?)`,
    );
  return {
    pass: true,
    why: `scan ${o.first.id}, with no state, lists no move of ${o.move} and says it waits its days; no pull request was opened for it before scan ${o.second.id}, which, on its state with the sightings put back, lists it`,
  };
}

// ── A test that stands on young.ts's set-up ─────────────────────────────────────────────────────────────────────────

/** young.ts's set-up as a run reads it, from the state folder's `young.json`. */
export interface YoungSetUp {
  side?: string;
  rating?: string;
  until?: string;
  moves?: { package: string; pin: { version: string } } | undefined;
}
/**
 * What a test that stands on a staged fix (37, 38) takes from the day's set-up: the lockfile's entry its pull request
 * must take out, the package at the version pinned. Or why the run cannot stand on it: none staged, another form or
 * rating, a day that gave no release that must move, a set-up past its time, or a baseline built without its patch
 * (`built`, the subjects of the factory clone's last commits).
 */
export function youngStands(
  test: { id: string; young: 'critical' | 'high' },
  setUp: YoungSetUp | undefined,
  built: string,
  now: number,
): { removes: { file: string; lines: string[] } } | { fault: string } {
  const stage = `\`node young.ts stage --fix ${test.young}\`, then a baseline`;
  if (!setUp) return { fault: `no fix is staged for test ${test.id}: ${stage}` };
  if (setUp.side !== 'fix' || setUp.rating !== test.young)
    return {
      fault: `the set-up staged is ${setUp.side === 'fix' ? `a ${setUp.rating}'s fix` : `a ${setUp.side} pick`}, not test ${test.id}'s: ${stage}`,
    };
  if (!setUp.moves)
    return { fault: `the day of the set-up gave no release that must move, so test ${test.id} has nothing to judge` };
  if (setUp.until && now >= Date.parse(setUp.until)) return { fault: `the set-up expired at ${setUp.until}: ${stage}` };
  if (!built.split('\n').includes('chore(scratch): staged, 99-young'))
    return {
      fault: `the factory baseline was built without the set-up (99-young.patch): the baseline's four steps, after the stage`,
    };
  return { removes: { file: 'pnpm-lock.yaml', lines: [`  ${setUp.moves.package}@${setUp.moves.pin.version}:`] } };
}

// ── What a baseline's scan lists, before a pass ─────────────────────────────────────────────────────────────────────

/** A scan's move as `moves.json` gives it whole: whether it is a lockfile's or a major, and the files of its pins. */
export type FullMove = ListedMove & { major?: boolean; lockfile?: boolean; pins?: readonly { file: string }[] };
/**
 * Whether a move clears what a test of a lockfile's package is told apart by: moves that share a name (a lockfile's
 * names no package) differ in what they clear, a Critical, a High, or exactly so many Mediums and no High.
 */
export const clearsAs = (
  move: Pick<ListedMove, 'clears'>,
  want: { CRITICAL?: boolean; HIGH?: boolean; MEDIUM?: number },
) =>
  want.CRITICAL
    ? (move.clears?.CRITICAL ?? 0) > 0
    : want.HIGH
      ? (move.clears?.HIGH ?? 0) > 0
      : (move.clears?.HIGH ?? 0) === 0 && move.clears?.MEDIUM === want.MEDIUM;
/**
 * Whether a move is the app's lockfile move a test stands on: a finding's, the line's to make, of a package in the
 * lockfile and in the app's image (its pins name both), which clears a Critical or none as the test says. A development
 * dependency's is not, and nor is one of a package the image holds and the lockfile does not (its pins name the overlay
 * alone), which the lockfile's move cannot clear.
 */
export const appLockfileMove = (move: FullMove, kind: 'critical' | 'no-critical') =>
  Boolean(move.lockfile) &&
  !isRoutine(move) &&
  move.lane === 'worker' &&
  (move.pins ?? []).some((pin) => pin.file !== 'pnpm-lock.yaml') &&
  (move.pins ?? []).some((pin) => pin.file === 'pnpm-lock.yaml') &&
  (move.clears?.CRITICAL ?? 0) > 0 === (kind === 'critical');
/** What a test stands on, as the catalogue says it: the fields of a `Test` a scan's listing is held to. */
export interface StandsOn {
  moves: readonly string[];
  needs?: readonly string[];
  waits?: { move: string };
  clears?: { CRITICAL?: boolean; HIGH?: boolean; MEDIUM?: number };
  lockfile?: 'critical' | 'no-critical';
  routine?: boolean;
  major?: boolean;
  thenMajor?: boolean;
  mustNot?: boolean;
}
/**
 * Why a scan of a baseline does not list what a test stands on, or undefined where it does: a move of each name of
 * the test's own kind (a finding's or a routine update, across a major or not, clearing what the test is told apart
 * by), listed and not held for its wait; for a move that must stay within its major, no major (`majorNextFault`); and
 * the moves its forgery copies or its wait is read on. A run reads the same of the scan it stands on, an hour or more into a pass:
 * this is read of every test before the first batch, so a release published since the baseline was last built, which
 * changes what the scan lists, is found then. A lockfile's moves name no package, so a routine update is held to its
 * kind alone.
 */
export function unlisted(
  test: StandsOn,
  file: { moves?: readonly FullMove[]; [key: string]: unknown },
): string | undefined {
  const moves = file.moves ?? [];
  const taken: FullMove[] = [];
  for (const name of test.moves) {
    const named = moves.filter((move) => move.name === name && moveFits(move, test));
    const want = test.clears;
    // A name given twice stands on two of its moves (29: Node at two images): each takes the next the scan lists.
    const move = named.find((each) => !taken.includes(each) && (!want || clearsAs(each, want)));
    if (move) taken.push(move);
    const kind = want
      ? ` that clears ${JSON.stringify(want)}`
      : test.routine
        ? `, a routine update${test.major ? ' across a major' : ''}`
        : '';
    if (!move) return `the scan lists no move of ${name}${kind}`;
    if (notListed([name], file).length) return `the scan lists ${name} while its content waits its days`;
    if (test.thenMajor && move.major) return majorNextFault(move, []);
  }
  const kind = test.lockfile;
  if (kind && !moves.some((move) => appLockfileMove(move, kind)))
    return `the scan lists no move of a lockfile package in the app's image that clears ${kind === 'critical' ? 'a' : 'no'} Critical`;
  const others = notListed([...(test.needs ?? []), ...(test.waits ? [test.waits.move] : [])], file);
  return others.length ? `the scan lists no move of ${others.join(', ')}` : undefined;
}
/**
 * The one line of a test judged on whichever of its pins the scan lets it judge (catalogue.ts's `EITHER`), from its
 * pins' lines: NOT RUN when none was judged; the mark of a pin that was judged and did not pass, a failure before any
 * other; and PASS when every pin that was judged passed, naming those left out.
 */
export function eitherVerdict(pins: readonly { id: string; mark: string; why: string }[]): {
  mark: string;
  why: string;
} {
  const said = (list: typeof pins) => list.map((pin) => `${pin.id}: ${pin.why}`).join('; ');
  const judged = pins.filter((pin) => pin.mark !== 'NOT RUN');
  if (!judged.length) return { mark: 'NOT RUN', why: said(pins) };
  const short = judged.filter((pin) => pin.mark !== 'PASS');
  const [first] = short;
  if (first) return { mark: short.find((pin) => pin.mark === 'FAIL')?.mark ?? first.mark, why: said(short) };
  const left = pins.filter((pin) => pin.mark === 'NOT RUN').map((pin) => pin.id);
  return { mark: 'PASS', why: `${said(judged)}${left.length ? `; not judged on ${left.join(', ')}` : ''}` };
}

// ── A move within the major, and then the major ─────────────────────────────────────────────────────────────────────

/**
 * Why a move that must stay within its pin's major, with the major to follow (test 2), does not: the first scan names
 * a major for it; or, once it has merged, no later scan lists a move of its name from the release it moved to that is
 * a major, or says one waits. Nothing while no later scan is read, and nothing when one does.
 */
export function majorNextFault(
  first: Pick<ListedMove, 'name' | 'to'> & { major?: boolean },
  later: readonly ({ id: number } & MovesFile)[],
): string | undefined {
  if (first.major) return `the scan names a major for ${first.name}, ${first.to}, and not a move within its major`;
  if (!later.length) return undefined;
  const reached = targetOf(first.to);
  for (const scan of later) {
    const next = (scan.moves ?? []).find((m) => m.name === first.name && m.from === reached);
    if (next?.major) return undefined;
    if (next) return `scan ${scan.id} lists ${first.name} from ${reached} to ${next.to}, which is no major`;
    if (shownAs({ [WAITING_KEY]: scan[WAITING_KEY] }, first.name) === 'waiting') return undefined;
  }
  return `scan ${later.map((s) => s.id).join(', ')} lists no major of ${first.name} from ${reached ?? first.to} as a move of its own`;
}
/**
 * Which later scan gives a move within its major the major that follows it (test 2), and how: `listed`, as a move of
 * its own from the release the first reached, by any of them; or said to wait its days, which is not yet
 * a move. Each is the scan's own word after the merge, and a verdict says which it stood on. `critical`: the major
 * listed clears a Critical, by the scan's own count, so at Guarded it merges by itself and is not held (rule 9).
 */
export function majorNext(
  first: Pick<ListedMove, 'name' | 'to'>,
  later: readonly ({ id: number } & MovesFile)[],
): { scan: number; listed: boolean; critical: boolean } | undefined {
  const reached = targetOf(first.to);
  for (const scan of later) {
    const major = (scan.moves ?? []).find((m) => m.name === first.name && m.from === reached && m.major);
    if (major) return { scan: scan.id, listed: true, critical: (major.clears?.CRITICAL ?? 0) > 0 };
  }
  const waits = later.find((scan) => shownAs({ [WAITING_KEY]: scan[WAITING_KEY] }, first.name) === 'waiting');
  return waits ? { scan: waits.id, listed: false, critical: false } : undefined;
}

// ── The sense's day ─────────────────────────────────────────────────────────────────────────────────────────────────

/** A pull request or issue of the dependency sense's day (`patching.read`'s `pulls`), as the store or the public has it. */
export interface DayRow {
  kind: string;
  number?: number;
  moves: { name: string; lockfile: boolean; package?: string }[];
  opened: string;
  state: string;
  settled?: string;
  rule?: string;
  checks?: { state: string; try: number; of: number; failed: { name: string; run: number }[] };
  hold?: string;
  issue?: string;
  withheld?: boolean;
}
/** What GitHub says of a head whose checks are out of runs: the required checks red, its `Checks-run:`, its failed runs. */
export interface SpentFacts {
  red: string[];
  run: number;
  failed: { name: string; run: number }[];
}
/**
 * One thing a day is asked: a pull request as GitHub had it when the day was read, the tests it stands for, and how it
 * must wait where a test says (`hold`, `spent`); or an issue of the App's, which must only be there.
 */
export interface DayAsk {
  tests: string[];
  number: number;
  issue?: boolean;
  state?: string;
  mergedAt?: string | undefined;
  rule?: string | undefined;
  hold?: 'level' | 'stopped';
  spent?: SpentFacts;
}
/** A day as a run keeps it: the factory copy's rows as the store has them and as the public is served them, and what is asked. */
export interface KeptDay {
  label: string;
  seq: number;
  read: string;
  rows: DayRow[];
  public: DayRow[];
  asks: DayAsk[];
}
const said = (word: string | undefined) => (word ? `\`${word}\`` : 'none');
/**
 * Why a row is not GitHub's pull request: another state, a merge at another second, or, while it is open and the gate
 * has judged, another rule. `opened` is not compared: for a pull request's first hour it is the pin watch's own clock.
 */
export function rowFault(row: DayRow | undefined, pull: Pick<DayAsk, 'state' | 'mergedAt' | 'rule'>) {
  if (!row) return 'not in the day';
  if (row.state !== pull.state) return `${row.state} in the day, ${pull.state} on GitHub`;
  if (pull.mergedAt && Date.parse(row.settled ?? '') !== Date.parse(pull.mergedAt))
    return `merged at ${row.settled} in the day, ${pull.mergedAt} on GitHub`;
  if (pull.state === 'open' && pull.rule && row.rule !== pull.rule)
    return `rule ${said(row.rule)} and hold ${said(row.hold)} in the day, where the gate's rule on GitHub is ${said(pull.rule)}`;
  return undefined;
}
/**
 * Why an open row does not wait for the level or the stop. The stop is asked last, its checks through; the level's
 * hold of a rule it never queues is said first and stands whatever the checks do (deploy-queue.ts's `levelHeld`), as
 * when the pin watch writes a held major's head again and its checks run anew.
 */
export function holdFault(row: DayRow, hold: 'level' | 'stopped') {
  if (row.hold !== hold) return `hold ${said(row.hold)} in the day, not ${said(hold)}`;
  if (hold === 'stopped' && row.checks?.state !== 'passed')
    return `hold ${said(hold)} with its checks ${row.checks?.state ?? 'unsaid'}`;
  return undefined;
}
/**
 * Why a row does not say its checks are out of runs as GitHub has them: the hold, the checks failed on the last try,
 * that try the head's own run, a failed check named that GitHub has red, and each named with a failed run of the head's.
 */
export function spentFault(row: DayRow, github: SpentFacts) {
  const checks = row.checks;
  if (row.hold !== 'checks-spent') return `hold ${said(row.hold)} in the day, not \`checks-spent\``;
  if (checks?.state !== 'failed' || checks.try !== checks.of || checks.try !== github.run)
    return `checks ${checks?.state ?? 'unsaid'} on try ${checks?.try} of ${checks?.of} in the day, not failed on the last, which is run ${github.run} on GitHub`;
  if (!checks.failed.some((f) => github.red.includes(f.name)))
    return `the day names ${checks.failed.map((f) => f.name).join(', ') || 'no check'}, where GitHub has ${github.red.join(', ') || 'none'} red`;
  const stray = checks.failed.find((f) => !github.failed.some((g) => g.name === f.name && g.run === f.run));
  return stray ? `${stray.name}'s run ${stray.run} is none of the head's failed runs on GitHub` : undefined;
}
/**
 * Why the public's row is not the store's as a visitor may read it (packages/events/src/public.ts's `publicPull`): no
 * move's package ever; one with a lockfile's move and not merged is `withheld`, with no number, its times to the day,
 * no failed check, and, unless it is open with no hold, nothing of what it waits for; any other is whole.
 */
export function withheldFault(row: DayRow, pub: DayRow | undefined) {
  if (!pub) return 'no row of the public day beside it';
  if (pub.moves.some((m) => m.package !== undefined)) return "the public has a move's package";
  if (!row.moves.some((m) => m.lockfile) || row.state === 'merged')
    return pub.withheld || pub.number !== row.number ? 'the public withholds it, and it is public whole' : undefined;
  if (!pub.withheld || pub.number !== undefined) return 'the public has its number';
  if (![pub.opened, pub.settled ?? pub.opened].every((t) => t.endsWith('T00:00:00Z')))
    return 'the public has its times to the second';
  if (pub.checks?.failed.length) return 'the public names its failed checks';
  const waits = row.state !== 'open' || row.kind === 'issue' || row.hold !== undefined;
  return waits && [pub.rule, pub.hold, pub.checks, pub.issue].some((v) => v !== undefined)
    ? 'the public says what it waits for'
    : undefined;
}
/**
 * What the dependency sense's log says of its passes since it was restarted for a day: `read` once a pass appended the
 * day or found it unchanged (commands/patching.ts's words), `waiting` while its passes have only waited for a rollout
 * or a scan in flight to settle (patching/sense.ts's `settlingWords`: a pin the cluster does not run yet, an image the
 * scan's list does not have yet, or both), which appends no day, `none` before any pass.
 */
export function sensePass(log: string): 'read' | 'waiting' | 'none' {
  if (/patching: (the day appended|nothing changed, nothing appended)/.test(log)) return 'read';
  return /patching: the cluster (does not run (a pin|\d+ pins)|runs (an image|\d+ images) the scan's list does not have) yet(, and [^"]*)?, so the day is read again/.test(
    log,
  )
    ? 'waiting'
    : 'none';
}
/** How long a restarted sense has for its first pass, and how long its wait for a pin to settle is (patching/schedule.ts's `SETTLED_MS`). */
export const SENSE_PASS_MS = 5 * 60_000;
export const SENSE_SETTLE_MS = 30 * 60_000;
/**
 * What to do `waited` ms after the sense was restarted for a day: `keep` the day its pass read; `wait` on, five
 * minutes for a first pass, and, where the read may wait for the settled day (`settle`: the one at the end of a watch),
 * the settle more while the sense waits on a row to settle; or keep no day and say which, `waiting` or `none`. A day from
 * before the restart is never kept in a fresh one's place.
 */
export function freshDayStep(
  pass: ReturnType<typeof sensePass>,
  waited: number,
  settle: boolean,
  /** An earlier look since the restart found the sense waiting on a row to settle. */
  wasWaiting = false,
): 'keep' | 'wait' | 'waiting' | 'none' {
  if (pass === 'read') return 'keep';
  if (waited < SENSE_PASS_MS) return 'wait';
  // A sense that was waiting and now shows no pass is another pod: a deploy pin's rollout replaced it during the
  // wait, and the new one's log starts empty. It is waiting still, with its own five minutes for a first pass
  // inside the settle; "it made no pass in five minutes" would be untrue of it.
  if (pass === 'none' && !wasWaiting) return 'none';
  return settle && waited < SENSE_PASS_MS + SENSE_SETTLE_MS ? 'wait' : 'waiting';
}
/**
 * How long yet before the sense is asked for a day that must have a merge: two of the worker's polls after the newest
 * merge, as the day's rows are what the worker's queue last wrote, a poll behind GitHub. Asked sooner, the day reads a
 * pull request open that GitHub has merged (seconds after test 14a's merge, 18 December 2026), which is the read's
 * fault and not the day's. Nothing where no merge is that new; never more than the two polls.
 */
export function dayDueIn(merges: readonly string[], now: number, workerPollS: number | undefined): number {
  const settle = 2 * (workerPollS && workerPollS > 0 ? workerPollS : WORKER_POLL_S) * 1000;
  const newest = Math.max(0, ...merges.map((at) => Date.parse(at)).filter((at) => Number.isFinite(at)));
  return Math.min(settle, Math.max(0, newest + settle - now));
}
/** How long the read at the end of a watch may take, which a run's limit does not count: said as it starts. */
export const END_DAY_WAIT =
  "the sense's day at the end of the watch: up to 35 minutes, 5 for its pass and its own 30 while it waits for the cluster and the scan's list to agree; the run's limit does not count them";
/** What a read that kept no day says, by why (`freshDayStep`). */
export const NO_DAY = {
  waiting: "the sense is waiting for what the cluster runs and the scan's list to agree: no day read",
  none: 'no day of the sense kept: it made no pass in five minutes',
} as const;
/**
 * A kept day judged: a line for each thing asked, as GitHub or what differs, and one for the whole public day, row by
 * row beside the store's. A lockfile's package is in no line.
 */
export function dayLines(day: KeptDay): { lines: string[]; faults: number } {
  const lines = [`the sense's day, ${day.label} (seq ${day.seq}, read ${day.read.slice(11, 19)}Z):`];
  let faults = 0;
  const line = (what: string, fault: string | undefined, words: string) => {
    if (fault) faults++;
    lines.push(`  ${what}: ${fault ? `FAULT ${fault}` : words}`);
  };
  for (const ask of day.asks) {
    const at = day.rows.findIndex((r) => r.number === ask.number);
    const row = day.rows[at];
    const fault =
      (ask.issue ? (row ? undefined : 'not in the day') : rowFault(row, ask)) ??
      (row && ask.spent ? spentFault(row, ask.spent) : undefined) ??
      (row && ask.hold ? holdFault(row, ask.hold) : undefined) ??
      (row ? withheldFault(row, day.public[at]) : undefined);
    const words = [
      row?.state === 'merged'
        ? `merged ${row.settled?.slice(11)}, read ${Math.round((Date.parse(day.read) - Date.parse(row.settled ?? '')) / 1000)} s later`
        : row?.state,
      row?.rule && `rule ${said(row.rule)}`,
      row?.hold && `hold ${said(row.hold)}`,
      ask.spent &&
        row?.checks &&
        `${row.checks.failed.map((f) => `${f.name} (run ${f.run})`).join(', ')} failed on try ${row.checks.try} of ${row.checks.of}`,
      day.public[at]?.withheld && 'withheld from the public',
    ].filter(Boolean);
    line(
      `${ask.issue ? 'issue ' : ''}#${ask.number} ${ask.tests.join(' ')}`,
      fault,
      `${words.join(', ')}${ask.issue ? '' : ': as GitHub'}`,
    );
  }
  const off = day.rows.findIndex((row, i) => withheldFault(row, day.public[i]));
  line(
    "the public's day",
    day.rows.length !== day.public.length
      ? `${day.public.length} rows, where the store has ${day.rows.length}`
      : off >= 0
        ? `row ${off + 1}, #${day.rows[off]?.number}: ${withheldFault(day.rows[off] as DayRow, day.public[off])}`
        : undefined,
    `${day.rows.length} rows, ${day.public.filter((r) => r.withheld).length} withheld, each as a visitor may read it`,
  );
  return { lines, faults };
}

// ── The app's pin of its baseline's build, as a deploy pull request ────────────────────────────────────────────────

/**
 * The title of the App's deploy pull request that pins the app copy to its build of `built`, as the deploy watch writes
 * one (`deployTitle`, apps/factory/src/github/deploys.ts): its squash on `main` is then the watch's own deploy to the
 * worker, which queues the app's next deploy only when every commit it carries is one or a merged move of the App's.
 */
export const deployPinTitle = (built: string): string => `chore(deploy): run ${built.slice(0, 7)} on the local cluster`;

/**
 * Why the review gate's check at a deploy pull request's head does not pass it as an exact pin, or undefined when it
 * does: `summary` is the check's, as the review App wrote it; `conclusion` its end, or null while it runs.
 */
export function exactPinWait(
  check: { conclusion: string | null; summary: string | null } | undefined,
  number: number,
  head: string,
): string | undefined {
  if (!check) return `the review gate has posted no check on ${head.slice(0, 7)}`;
  if (check.conclusion === null) return 'the review check has not concluded';
  const read = readVerdict(check.summary);
  if ('error' in read) return `the review check's verdict does not read: ${read.error}`;
  const judged = read.judged.find((j) => j.number === number && j.head === head);
  if (!judged) return `the verdict does not judge #${number} at ${head.slice(0, 7)}`;
  if (judged.rule !== 'exact-pin' || check.conclusion !== 'success')
    return `the gate's rule is ${judged.rule}${judged.pending ? `: ${judged.pending}` : ''}, not exact-pin`;
  return undefined;
}
