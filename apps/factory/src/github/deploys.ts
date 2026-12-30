/**
 * The deploy watch: the App's deploy pull requests (ADR 0005, docs/COMPONENTS/GITHUB-WORKER.md#deploys). Argo CD
 * deploys only what is in git, so a new image reaches a cluster through a pull request that pins its digest. The build
 * workflow opens none: `deployWatch` sees each new image in GHCR and proposes it.
 *
 * A deploy moves one or more pin files (`DEPLOYS`), each pinning images built together from one commit.
 */
import type { Logger } from 'pino';
import { parse } from 'yaml';
import { z } from 'zod';
import type { Actions } from './actions.ts';
import type { WatchedHeads } from './branches.ts';
import { type GitHub, GitHubError } from './client.ts';
import {
  type DeployBuild,
  type DeployProposal,
  DeployProposals,
  type FailedJob,
  type Move,
  type Proposal,
} from './deploy-proposals.ts';
import { type DeployTarget, deployLabel, type Pin, scratchBranch } from './deploy-targets.ts';
import {
  type Brings,
  bringsIn,
  deployBody,
  deployCommit,
  deployTitle,
  type Runs,
  said,
  titleNames,
  titleRuns,
} from './deploy-words.ts';
import { isOwnCommit } from './own-commit.ts';
import { type PinSource, treeSource } from './pin-guard.ts';
import type { Watch } from './poller.ts';
import { finished, outcomeOf } from './reads.ts';
import type { Registry } from './registry.ts';
import { pipeline, type Signatures, UnsignedError } from './signatures.ts';

/**
 * How long after it first sees a build with no signature the watch warns of it: longer than the jobs after the push
 * can take, the SBOMs' (30 minutes at most) and the signing's (20), in either repository's build.yml.
 */
export const SIGNING_GRACE_MS = 60 * 60_000;

const PIN_FILE = z
  .object({
    images: z
      .array(z.object({ name: z.string(), digest: z.string().optional(), newName: z.string().optional() }))
      .nullable()
      .optional(),
  })
  .nullable();

/** A pin file that does not say what the factory expects of it. */
export class PinFileError extends Error {
  override name = 'PinFileError';
}

function pinEntries(file: string) {
  const parsed = PIN_FILE.safeParse(parse(file));
  if (!parsed.success) throw new PinFileError('The pin file is not a kustomization with images.');
  return parsed.data?.images ?? [];
}

/** The digests a pin file holds, by kustomize name. */
export function pinned(file: string): Map<string, string> {
  return new Map(pinEntries(file).flatMap((i) => (i.digest ? [[i.name, i.digest] as const] : [])));
}

/**
 * Refuses a pin file that names any of these images anywhere but where the deploy has it in GHCR: a digest looked up
 * or written under another name would be another image's, or none.
 */
export function expectNames(file: string, images: readonly { name: string; image: string }[]): void {
  const entries = pinEntries(file);
  for (const { name, image } of images) {
    const entry = entries.find((e) => e.name === name);
    if (entry && entry.newName !== `ghcr.io/${image}`) {
      throw new PinFileError(`The pin file names ${name}'s image ${entry.newName ?? 'nowhere'}, not ghcr.io/${image}.`);
    }
  }
}

/**
 * The pin file with each image moved to its new digest. Only the digests change, as text: the file keeps the layout
 * `kustomize edit` gave it, so the diff is the digests and nothing else.
 */
export function repin(file: string, proposal: Proposal): string {
  expectNames(file, proposal.digests);
  const current = pinned(file);
  let next = file;
  for (const { name, digest } of proposal.digests) {
    const old = current.get(name);
    if (!old) throw new PinFileError(`The pin file has no digest for ${name}.`);
    // A function, so nothing in the digest is read as a replacement pattern.
    next = next.replace(old, () => digest);
  }
  return next;
}

interface Dependencies {
  github: GitHub;
  registry: Registry;
  signatures: Pick<Signatures, 'verify'>;
  actions: Actions;
  log: Logger;
  now?: () => number;
  /** Where the watch says which pull request is open for its target, and what it proposes. */
  proposals?: DeployProposals;
  /**
   * Where the watch records the commit it wrote to its branch, for its queue (`deploy-queue.ts`). Given, the watch also
   * reads its branch each pass, and writes its commit again when the branch is at any other; one this worker has not
   * yet written is recorded as it is when its head is already the commit the watch would write (`own-commit.ts`).
   */
  heads?: WatchedHeads;
  /**
   * For a deploy whose pull request the worker adds only when it carries only the App's moves (the app's): whether a
   * deploy of `pinned...commit` does (`carriesOther`, deploy-queue.ts). Given, the watch writes its commit again over
   * another head only for such a deploy, as known from its open proposal; any other it leaves to the line, which may
   * have queued that head.
   */
  onlyMoves?: (pinned: string, commit: string) => Promise<boolean>;
  /** What the watch reads of git's trees to know a head it did not write as its own: git's trees by default. */
  source?: PinSource;
}

const SHA = z.string().regex(/^[0-9a-f]{40}$/);
const HEAD = z.object({ object: z.object({ sha: SHA }) });
const COMMITS = z.array(z.object({ sha: z.string() }));
const CONTENT = z.object({ content: z.string() });
const PULLS = z.array(
  z.object({
    number: z.number().int().positive(),
    title: z.string(),
    state: z.string(),
    merged_at: z.string().nullable(),
    labels: z.array(z.object({ name: z.string() })),
    body: z.string().nullable().optional(),
  }),
);
const COMPARED = z.object({
  total_commits: z.number().int().nonnegative(),
  commits: z.array(
    z.object({
      sha: SHA,
      commit: z.object({
        message: z.string(),
        committer: z.object({ date: z.string().optional() }).nullable().optional(),
      }),
    }),
  ),
});
const CHECK_RUNS = z.object({
  check_runs: z.array(
    z.object({
      id: z.number().int(),
      name: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      app: z.object({ slug: z.string().optional() }).nullable().optional(),
      html_url: z.string().nullable().optional(),
    }),
  ),
});
// GitHub works out whether a pull request merges cleanly after it is asked, and says null until it has.
const MERGEABLE = z.object({ mergeable: z.boolean().nullable() });

/**
 * The newest of main's commits (newest first, from the head a pass reads) that every image the pin file pins was
 * built from, with each image's digest; or undefined when there is none newer than the pinned one. An image of the pin the file does not pin yet is
 * left out: the change that brings it in pins it.
 */
export async function newerBuild(
  { registry }: Pick<Dependencies, 'registry'>,
  pin: Pin,
  pinFile: string,
  commits: readonly { sha: string }[],
): Promise<Proposal | undefined> {
  expectNames(pinFile, pin.images);
  const pins = pinned(pinFile);
  const images = pin.images.filter((i) => pins.has(i.name));
  if (!images.length) return undefined;
  const tags = await Promise.all(images.map(async (i) => new Set(await registry.tags(i.image))));
  const newest = commits.findIndex((c) => tags.every((t) => t.has(c.sha)));
  if (newest === -1) return undefined;
  const commit = commits[newest]?.sha as string;

  const [first] = images;
  const pinnedDigest = first && pins.get(first.name);
  const pinnedCommit = first && pinnedDigest ? await registry.revision(first.image, pinnedDigest) : undefined;
  if (pinnedCommit) {
    const at = commits.findIndex((c) => c.sha === pinnedCommit);
    // The pin is this build, or a newer one than any this pin has a full set of images for.
    if (at !== -1 && at <= newest) return undefined;
  }
  const digests = await Promise.all(
    images.map(async (i) => ({ ...i, digest: await registry.digest(i.image, commit) })),
  );
  return { commit, pinned: pinnedCommit, digests };
}

/**
 * The most pages of a range's commits read, a hundred to a page: the first, which says how many there are, then the
 * newest. A deploy brings tens of commits; a range of more than a thousand is listed from its newest, and counted.
 */
export const MAX_RANGE_PAGES = 10;

/**
 * The commits one pin's move brings, `pinned...commit` as GitHub compares them, oldest first a hundred to a page: the
 * first page, which says how many there are, then the newest pages one at a time, up to `MAX_RANGE_PAGES` in all:
 * never a burst of them, which GitHub's secondary rate limit would answer for every read the worker makes. The list
 * is written after the pull request is opened or moved, so the time this takes holds no deploy back.
 * A comparison of two commits never changes, and once listed is not read again, so it is read, not polled: its
 * entries would only push the polls' own out of their cache.
 */
export async function range(github: GitHub, repo: string, pinned: string, commit: string) {
  const path = (page: number) => `/repos/${repo}/compare/${pinned}...${commit}?per_page=100&page=${page}`;
  const first = await github.read(repo, path(1), COMPARED);
  const pages = [first];
  const last = Math.ceil(first.total_commits / 100);
  for (let page = last; page > 1 && pages.length < MAX_RANGE_PAGES; page--) {
    pages.push(await github.read(repo, path(page), COMPARED));
  }
  // Each page's commits are oldest first; the pages after the first are newest first.
  const [, ...newest] = pages;
  const commits = [first, ...newest.reverse()].flatMap((p) => p.commits);
  const unique = [...new Map(commits.map((c) => [c.sha, c])).values()];
  return { total: first.total_commits, commits: unique };
}

/**
 * What a deploy brings: the commits in the range of each pin it moves from a known commit, each once, with the pins
 * it reaches, newest first, and the pins it moves with no range, whose changes it cannot list. The worker's own
 * deploy pull requests are counted apart and not listed: each moves only pins. Main's history is linear, so each commit's place in it
 * (`order`, main's newest commits from the head the pass read, newest first) orders them; one older than those is
 * ordered by when it was committed.
 */
export async function brings(
  github: GitHub,
  repo: string,
  target: DeployTarget,
  moves: readonly Pick<Move, 'pin' | 'proposal'>[],
  order: readonly { sha: string }[],
): Promise<Brings> {
  const ranged = moves.flatMap(({ pin, proposal }) =>
    proposal.pinned ? [{ pin, pinned: proposal.pinned, commit: proposal.commit }] : [],
  );
  const unranged = moves.filter((m) => !m.proposal.pinned).map((m) => m.pin);
  if (!ranged.length) return { pins: [], unranged, commits: [], count: 0, deploys: 0, whole: true };
  // Pins moved from the same commit to the same commit, as pins built together are, share one read.
  const ranges = new Map<string, { pinned: string; commit: string; pins: Pin[] }>();
  for (const { pin, pinned, commit } of ranged) {
    const key = `${pinned}...${commit}`;
    const same = ranges.get(key);
    if (same) same.pins.push(pin);
    else ranges.set(key, { pinned, commit, pins: [pin] });
  }
  const each = [...ranges.values()];
  const read = await Promise.all(each.map((r) => range(github, repo, r.pinned, r.commit)));
  const found = new Map<string, { sha: string; message: string; date: string; at: number; reaches: Set<Pin> }>();
  const deploys = new Set<string>();
  read.forEach(({ commits }, i) => {
    const pins = each[i]?.pins ?? [];
    commits.forEach((c, at) => {
      const seen = found.get(c.sha);
      if (deployCommit(c.commit.message)) deploys.add(c.sha);
      else if (seen) for (const pin of pins) seen.reaches.add(pin);
      else
        found.set(c.sha, {
          sha: c.sha,
          message: c.commit.message,
          date: c.commit.committer?.date ?? '',
          at,
          reaches: new Set(pins),
        });
    });
  });
  const place = new Map(order.map((c, i) => [c.sha, i]));
  const newest = [...found.values()].sort((a, b) => {
    const [pa, pb] = [place.get(a.sha), place.get(b.sha)];
    if (pa !== undefined && pb !== undefined) return pa - pb;
    if (pa !== undefined || pb !== undefined) return pa !== undefined ? -1 : 1;
    // The ranges are listed oldest first: a later place in one is newer.
    return b.date.localeCompare(a.date) || b.at - a.at;
  });
  return {
    pins: ranged.map((r) => r.pin),
    unranged,
    commits: newest.map(({ sha, message, reaches }) => ({
      sha,
      message,
      reaches: target.pins.filter((p) => reaches.has(p)),
    })),
    // Every one read. A range not read whole may hold more, deploys or not, so its count is the least it can be.
    count: found.size,
    deploys: deploys.size,
    whole: read.every((r) => r.commits.length >= r.total),
  };
}

/**
 * The build workflow's latest job on a commit that did not succeed, from the check runs GitHub Actions posted there,
 * among the pin's `jobs` by name, each by its latest run, judged failed as the gates judge a check (`outcomeOf`);
 * undefined when none of them failed. A job's check run says which run it is of only in its address.
 */
export async function failedJob(
  github: GitHub,
  repo: string,
  pin: Pin,
  commit: string,
): Promise<FailedJob | undefined> {
  const names = new Set(pin.jobs ?? []);
  if (!names.size) return undefined;
  const { body } = await github.poll(repo, `/repos/${repo}/commits/${commit}/check-runs?per_page=100`, CHECK_RUNS);
  const runs = `https://github.com/${repo}/actions/runs/`;
  // Each job's latest run alone: a re-run still going, or passed, is not the failure before it.
  const latest = new Map<string, (typeof body.check_runs)[number]>();
  for (const run of body.check_runs) {
    if (run.app?.slug !== 'github-actions' || !names.has(run.name)) continue;
    if (run.id > (latest.get(run.name)?.id ?? -1)) latest.set(run.name, run);
  }
  const failed = [...latest.values()]
    .filter((r) => finished(r) && outcomeOf(r.conclusion) === 'failure')
    .sort((a, b) => b.id - a.id);
  for (const run of failed) {
    const url = run.html_url ?? '';
    const ids = url.startsWith(runs) ? /^(\d{1,15})\/job\/(\d{1,15})$/.exec(url.slice(runs.length)) : null;
    if (ids) return { run: Number(ids[1]), id: Number(ids[2]), name: run.name };
  }
  return undefined;
}

const runsOf = ({ pin, proposal }: Pick<Move, 'pin' | 'proposal'>): Runs => ({ pin, commit: proposal.commit });

/**
 * Watches one deploy, and opens or moves its pull request when main has a newer build of any of its pins, or makes
 * its commit again on main's head when its pull request conflicts with main.
 */
export function deployWatch(deps: Dependencies, target: DeployTarget): Watch {
  const { github, signatures, actions, log, now = Date.now, proposals = new DeployProposals(), heads } = deps;
  const source = deps.source ?? treeSource(github);
  const { repo } = target;
  const label = deployLabel(target);
  // What this worker last proposed, from which newer builds, and at which head of main: a pass does nothing more until
  // any of them moves, and a dry run, which changes nothing in GitHub, records each proposal once.
  // `settled` is false while an open pull request's answer to whether it conflicts may yet change: it is asked again,
  // as GitHub may have answered from main before it moved.
  // `listed` is false while its body lacks the pull requests it brings, which a read failed to find: it is read again.
  let proposed: { found: string; title: string; head: string; settled?: false; listed?: false } | undefined;
  // When it first saw each digest with no signature, and the digests it has warned of, so each is said once.
  const waiting = new Map<string, number>();
  const warned = new Set<string>();

  // The build workflow's job that failed on the newest unsigned build's commit, as last read: its check runs are polled
  // each pass (a conditional request), as a job may still be running, or be run again, while the build is not signed.
  let lastJob: { commit: string; job: FailedJob | undefined } | undefined;

  /**
   * Whether every image of a build carries its pipeline's signature: `waiting` while one may yet, `refused` once it
   * is signed by anyone else or has waited longer than signing takes, which is said once; with the image checked last,
   * and, for one not signed, what the check said.
   */
  const signed = async (
    proposal: Proposal,
  ): Promise<{ state: 'signed' | 'waiting' | 'refused'; image: string; digest: string; error?: UnsignedError }> => {
    for (const { image, digest } of proposal.digests) {
      try {
        await signatures.verify(image, digest, pipeline(repo));
      } catch (error) {
        if (!(error instanceof UnsignedError)) throw error;
        const about = { repo, commit: proposal.commit, image, digest, reason: error.message };
        if (error.kind === 'unsigned' && !waiting.has(digest)) {
          waiting.set(digest, now());
          log.info(about, 'waiting for a build to be signed before proposing it');
        }
        const late = error.kind === 'refused' || now() - (waiting.get(digest) ?? 0) >= SIGNING_GRACE_MS;
        if (late && !warned.has(digest)) {
          warned.add(digest);
          log.warn(about, 'did not propose a build its pipeline did not sign');
        }
        return { state: late ? 'refused' : 'waiting', image, digest, error };
      }
    }
    const [first] = proposal.digests;
    return { state: 'signed', image: first?.image ?? '', digest: first?.digest ?? '' };
  };

  /**
   * The newest build of a deploy of one pin file as the line reads it (`DeployBuild`), from its move and its check. The
   * job that failed is read on each pass, by its latest run; a read that fails keeps what the last read of that commit
   * found.
   */
  const buildOf = async (move: Move, check: Awaited<ReturnType<typeof signed>>): Promise<DeployBuild> => {
    const { commit, pinned } = move.proposal;
    const { image, digest, error } = check;
    const base = { commit, pinned: pinned ?? null, image, digest };
    if (check.state === 'signed') return { ...base, signature: 'signed' };
    if (check.state === 'waiting') return { ...base, signature: 'signing' };
    try {
      lastJob = { commit, job: await failedJob(github, repo, move.pin, commit) };
    } catch (read) {
      log.warn({ repo, commit, err: read }, 'could not read which job of an unsigned build failed: asks again');
    }
    const job = lastJob?.commit === commit ? lastJob.job : undefined;
    return {
      ...base,
      signature: error?.kind === 'refused' ? 'refused' : 'unsigned',
      ...(error ? { reason: error.message } : {}),
      ...(job ? { job } : {}),
    };
  };

  /**
   * What a deploy brings, or null when it could not be read: the pull request goes without its list, rather than wait
   * for it, and a later pass fills it in.
   */
  const broughtBy = async (moves: readonly Move[], order: readonly { sha: string }[]): Promise<Brings | null> => {
    try {
      return await brings(github, repo, target, moves, order);
    } catch (error) {
      log.warn({ repo, err: error }, 'could not read the pull requests a deploy brings: it goes without them for now');
      return null;
    }
  };

  /**
   * Lists what a deploy brings in its open pull request's body, made from the body it has, once its title and branch
   * say the same build: whether the body now lists it. Its Carries are those it has as it is written.
   */
  const list = async (
    number: number,
    body: string | null | undefined,
    moves: readonly Move[],
    order: readonly { sha: string }[],
  ): Promise<boolean> => {
    const read = await broughtBy(moves, order);
    if (read === null) return false;
    await actions.updatePullRequest(repo, number, { body: deployBody(target, moves, body, read), keepCarries: true });
    return true;
  };

  /** The commit the deploy branch is at, or undefined when there is none. */
  const branchHead = async (): Promise<string | undefined> => {
    try {
      const { body } = await github.poll(repo, `/repos/${repo}/git/ref/heads/${target.branch}`, HEAD);
      return body.object.sha;
    } catch (error) {
      if (error instanceof GitHubError && error.kind === 'not-found') return undefined;
      throw error;
    }
  };

  /** Whether a deploy pull request conflicts with main, or GitHub has yet to say. */
  const conflicts = async (number: number): Promise<boolean | undefined> => {
    const { body: pull } = await github.poll(repo, `/repos/${repo}/pulls/${number}`, MERGEABLE);
    return pull.mergeable === null ? undefined : !pull.mergeable;
  };

  /**
   * Commits the moves on main's head, on the scratch branch, moves the deploy branch to that commit in one forced
   * update, and records it for the queue. The deploy branch is never at main's head itself, even for a moment: GitHub
   * would close its pull request, as one with nothing to merge. Each pin file moves in the one commit, so that they
   * merge, and deploy, together.
   */
  const write = async (head: string, title: string, moves: readonly Move[]): Promise<string> => {
    const scratch = scratchBranch(target);
    await actions.setBranch(repo, scratch, head, { force: true });
    const pins = await actions.commit(repo, {
      branch: scratch,
      expectedHead: head,
      message: title,
      changes: {
        additions: moves.map(({ pin, proposal, pinFile }) => ({
          path: pin.file,
          contents: new TextEncoder().encode(repin(pinFile, proposal)),
        })),
        deletions: [],
      },
    });
    await actions.setBranch(repo, target.branch, pins, { force: true });
    heads?.set(repo, target.branch, pins);
    await actions.deleteBranch(repo, scratch);
    return pins;
  };

  /**
   * Whether the deploy branch, which this worker has not written since it started, is already the commit `write` would
   * make of these moves on main's head: one commit of the App's on main, writing each pin file as `repin` writes it
   * from main's head and nothing else (`own-commit.ts`). Then it is recorded as the watch's, for its queue, and
   * nothing is written: a restart costs the deploy pull request no new head, and no round of its checks.
   */
  const keeps = async (head: string, moves: readonly Move[]): Promise<boolean> => {
    if (heads === undefined || heads.get(repo, target.branch) !== undefined) return false;
    const at = await branchHead();
    if (at === undefined) return false;
    const files = moves.map(({ pin, proposal, pinFile }) => ({ path: pin.file, text: repin(pinFile, proposal) }));
    if (!(await isOwnCommit(github, source, repo, head, at, files))) return false;
    heads.set(repo, target.branch, at);
    log.info(
      { repo, branch: target.branch, commit: at },
      'the deploy branch is already the commit the watch would write: the watch takes it as its own',
    );
    return true;
  };

  /** What the watch said last of an open pull request it could not write again, so it says each once. */
  let unwritten: string | undefined;

  /**
   * Where the open pull request stays as it is (a build of one of its pins still being signed, or refused), but its
   * branch is not at the commit this worker wrote (moved, or a restart): the watch writes the builds its title runs
   * again, each pin at the commit it names, each still signed by its pipeline, so the queue can add it, unless the
   * branch, not yet written by this worker, is already that commit (`keeps`); or, when it cannot, records nothing and
   * says why, once.
   */
  const keepAsIs = async (
    head: string,
    commits: readonly { sha: string }[],
    files: ReadonlyMap<Pin, string>,
    open?: { number: number; title: string },
  ): Promise<void> => {
    let existing = open;
    if (!existing) {
      const [owner] = repo.split('/');
      const { body: pulls } = await github.poll(
        repo,
        `/repos/${repo}/pulls?state=all&sort=created&direction=desc&per_page=20&head=${owner}:${encodeURIComponent(target.branch)}`,
        PULLS,
      );
      existing = pulls.find((p) => p.state === 'open');
    }
    if (!existing) return;
    const why = async (): Promise<string | Move[]> => {
      const moves: Move[] = [];
      for (const pin of target.pins) {
        const run = said(target, existing.title).find((r) => !pin.what || r.startsWith(`${pin.what} `));
        if (run === undefined) continue;
        const short = run.slice(-7);
        const pinFile = files.get(pin);
        const named = commits.filter((c) => c.sha.startsWith(short));
        if (pinFile === undefined || named.length !== 1) return `${short} is not one of main's last commits alone`;
        const at = commits.indexOf(named[0] as { sha: string });
        const proposal = await newerBuild(deps, pin, pinFile, commits.slice(at));
        if (!proposal || proposal.commit !== named[0]?.sha) return `no build of ${pin.file} at ${short} is found`;
        // Checked as they are, with none of the waiting `signed` keeps for a build being proposed.
        for (const { image, digest } of proposal.digests) {
          try {
            await signatures.verify(image, digest, pipeline(repo));
          } catch (error) {
            if (!(error instanceof UnsignedError)) throw error;
            return `the build at ${short} is not signed by its pipeline`;
          }
        }
        moves.push({ pin, proposal, pinFile });
      }
      if (!moves.length || deployTitle(target, moves.map(runsOf)) !== existing.title) {
        return 'its title names no build the watch writes';
      }
      return moves;
    };
    const moves = await why();
    if (typeof moves === 'string') {
      const words = `${existing.number} ${moves}`;
      if (unwritten !== words) {
        unwritten = words;
        log.warn(
          { repo, number: existing.number, why: moves },
          'the deploy pull request stays as it is and its branch is not the watch’s commit: it is not queued until the watch writes it',
        );
      }
      return;
    }
    if (await keeps(head, moves)) return;
    const commit = await write(head, existing.title, moves);
    log.info({ repo, number: existing.number, commit }, 'wrote the deploy pull request’s own builds again on main');
  };

  /**
   * Whether the watch may write its commit again over a head that is not its own: always, but for a deploy the worker
   * adds only when it carries only moves (`onlyMoves`), and then only when its open proposal is known to.
   */
  const ours = async (): Promise<boolean> => {
    if (!deps.onlyMoves) return true;
    const open = proposals.get(repo, target.branch);
    return open?.pinned ? deps.onlyMoves(open.pinned, open.commit) : false;
  };

  return async () => {
    // One head of main for the whole pass: the pin files, the commits and the branch all come from it, so a pin that
    // moves on main meanwhile is not reverted.
    const { body: main } = await github.poll(repo, `/repos/${repo}/git/ref/heads/main`, HEAD);
    const head = main.object.sha;
    const { body: commits } = await github.poll(repo, `/repos/${repo}/commits?sha=${head}&per_page=100`, COMMITS);
    const files = new Map<Pin, string>();
    const found = (
      await Promise.all(
        target.pins.map(async (pin): Promise<Move | undefined> => {
          const { body: file } = await github.poll(repo, `/repos/${repo}/contents/${pin.file}?ref=${head}`, CONTENT);
          const pinFile = Buffer.from(file.content, 'base64').toString('utf-8');
          files.set(pin, pinFile);
          const proposal = await newerBuild(deps, pin, pinFile, commits);
          return proposal && { pin, proposal, pinFile };
        }),
      )
    ).filter((m) => m !== undefined);
    // Nothing newer than any pin: whatever was proposed has merged.
    if (!found.length) {
      proposals.setBuild(target, undefined);
      return proposals.set(target, undefined);
    }
    // A build still being signed is waited for, and the pull request for the builds before stays as it is: the others
    // are not proposed without it only to move a minute later. One its pipeline did not sign is left out.
    const checks: Awaited<ReturnType<typeof signed>>[] = [];
    for (const move of found) checks.push(await signed(move.proposal));
    const states = checks.map((c) => c.state);
    // A deploy of one pin file says how its newest build stands, which the line reads for the work items it carries.
    const [only] = found;
    const [check] = checks;
    if (target.pins.length === 1 && only && check) proposals.setBuild(target, await buildOf(only, check));
    // Its branch at any commit but the one it wrote (moved by anyone, or not yet written by this worker): written again,
    // even where the pull request stays as it is below, so the queue never waits on a record a restart lost; unless,
    // not yet written by this worker, it is already the commit the watch would write (`keeps`).
    const at = heads && (await branchHead());
    const known = at === undefined ? !heads?.get(repo, target.branch) : heads?.has(repo, target.branch, at);
    let moved = heads !== undefined && !known && (await ours());
    if (states.includes('waiting')) return moved ? keepAsIs(head, commits, files) : undefined;
    const ready = found.filter((_, i) => states[i] === 'signed');
    const refused = found.filter((_, i) => states[i] === 'refused');
    if (!ready.length) return moved ? keepAsIs(head, commits, files) : undefined;
    const all = deployTitle(target, ready.map(runsOf));
    const current = proposed?.found === all && proposed.head === head;
    if (current && !moved && proposed?.settled !== false && proposed?.listed !== false) return;

    const [owner] = repo.split('/');
    const { body: pulls } = await github.poll(
      repo,
      `/repos/${repo}/pulls?state=all&sort=created&direction=desc&per_page=20&head=${owner}:${encodeURIComponent(target.branch)}`,
      PULLS,
    );
    const existing = pulls.find((p) => p.state === 'open');
    // A pin whose newest build was refused keeps the older one the open pull request runs: moving the pull request
    // without it would drop that pin, so it stays as it is until the pin has a build that is signed.
    if (existing && refused.some((m) => titleNames(target, existing.title, m.pin))) {
      return moved ? keepAsIs(head, commits, files, existing) : undefined;
    }
    // A build whose pull request Martin closed without merging is not proposed again, alone or beside another; the
    // next build of that pin is.
    const closed = pulls.filter((p) => p.state === 'closed' && !p.merged_at);
    const moves = ready.filter((m) => !closed.some((p) => titleRuns(target, p.title, runsOf(m))));
    if (moves.length < ready.length && proposed?.found !== all) {
      log.info(
        { repo, commits: ready.filter((m) => !moves.includes(m)).map((m) => m.proposal.commit) },
        'this build’s deploy pull request was closed; waiting for the next',
      );
    }
    if (!moves.length) {
      proposed = { found: all, title: '', head };
      proposals.set(target, undefined);
      return;
    }
    const title = deployTitle(target, moves.map(runsOf));
    const built = moves.map((m) => m.proposal.commit);
    // Kept for the line only for a deploy of one pin file, whose one move says the range of commits it carries.
    const open = (number: number): DeployProposal | undefined => {
      const [only] = moves;
      if (target.pins.length !== 1 || !only) return undefined;
      return {
        number,
        commit: only.proposal.commit,
        pinned: only.proposal.pinned ?? null,
        digests: only.proposal.digests,
      };
    };
    // Whether its body lists the pull requests it brings, or has none to list: until it does, each pass reads again.
    let listed = true;
    if (existing?.title === title) {
      // Opened by an earlier pass that did not get as far as its label.
      if (!existing.labels.some((l) => l.name === label)) await actions.addLabels(repo, existing.number, [label]);
      proposals.set(target, open(existing.number));
      // Opened by a pass whose read of what it brings failed, or before the body listed them.
      if (!bringsIn(existing.body)) listed = await list(existing.number, existing.body, moves, commits);
      // Not yet written by this worker, and already the commit it would write: its own, and only a conflict is left.
      if (moved && (await keeps(head, moves))) moved = false;
      if (moved) {
        log.warn(
          { repo, number: existing.number, branch: target.branch },
          'the deploy branch is not at the commit the watch wrote: the watch writes its own again',
        );
      } else {
        // Only its list was left to read: whether it conflicts was settled at this head.
        if (current && proposed?.settled !== false) {
          proposed = { found: all, title, head, ...(listed ? {} : { listed: false as const }) };
          return;
        }
        const conflicting = await conflicts(existing.number);
        // Not known yet: the next pass asks again.
        if (conflicting === undefined) return;
        if (!conflicting) {
          proposed = { found: all, title, head, settled: false, ...(listed ? {} : { listed: false as const }) };
          return;
        }
      }
    } else if (!existing && proposed?.title === title) {
      // A dry run's pull request, which GitHub has never heard of: recorded once, and not again as main moves.
      proposed = { found: all, title, head };
      return;
    }

    await write(head, title, moves);
    // Its title and body follow the branch at once, before anything slow, so they never name a build it does not run.
    // What it brings is listed after, from the body just written: one made again on main lists what it did.
    if (existing?.title === title) {
      log.info(
        { repo, number: existing.number, commits: built },
        moved
          ? 'made the deploy pull request again on main, as its branch was not the watch’s commit'
          : 'made the deploy pull request again on main, as it conflicted',
      );
    } else if (existing) {
      // Moved, it keeps what the line said it carries, which the newer build carries too, until the line says again.
      const body = deployBody(target, moves, existing.body);
      await actions.updatePullRequest(repo, existing.number, { title, body, keepCarries: true });
      proposals.set(target, open(existing.number));
      log.info({ repo, number: existing.number, commits: built }, 'moved the deploy pull request to a newer build');
      listed = await list(existing.number, body, moves, commits);
    } else {
      const body = deployBody(target, moves);
      const made = await actions.openPullRequest(repo, {
        head: target.branch,
        base: 'main',
        title,
        body,
        labels: [label],
      });
      proposals.set(target, open(made.number));
      log.info({ repo, number: made.number, commits: built }, 'opened a deploy pull request');
      listed = await list(made.number, body, moves, commits);
    }
    proposed = { found: all, title, head, ...(listed ? {} : { listed: false as const }) };
  };
}
