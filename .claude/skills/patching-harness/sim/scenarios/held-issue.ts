/**
 * Test 32 in the simulation alone, judged by the core's `heldIssue` (`../../core/held.ts`): an issue of the App's for a
 * move it leaves unmade, written for one target, which the App closes once a later scan holds the pin for a later
 * target's content.
 *
 * The issue is had by putting a merged move back on `main`: Postgres's, to a target T1. The world then gives an
 * advisory on a package T1 brings that the pin has not, so T1 is no better than the pin, and a newer image T2 that
 * fixes it, published now. T2 is inside its wait, so the scan holds the pin for T2's content and lists no move of it.
 *
 * A wait that runs out before the worker's last pass ends the case with NO VERDICT and what it waited for.
 */
// biome-ignore-all lint/suspicious/noExplicitAny: it reads GitHub's JSON as the fake gives it, untyped
import { type HeldScan, heldIssue, PIN, type Seen } from '../../core/held.ts';
import type { Contents } from '../world/model.ts';
import type { World } from '../world/world.ts';
import { type Case, type CaseOptions, type CaseResult, MINUTE, startCase } from './stale.ts';

/** The advisory staged on the package T1 brings: Alpine's, rated Critical, fixed at the release T2 carries. */
const ADVISORY = 'CVE-2026-320032';
const PACKAGE = 'llvm22-libs';
const FIXED = '22.1.4-r0';

/** A step whose wait ran out, or that had nothing to go on: what it waited for or lacked, as the case's line says it. */
interface RanOut {
  ranOut: string;
}

/** Runs 32's case to its verdict. The caller stops `simulation` after. */
export async function runHeld(options: CaseOptions): Promise<CaseResult> {
  const c = await startCase(options, 'held-issue', ['32']);
  const { simulation } = c;
  const seen: Seen = {};
  const finish = () => c.finish([heldIssue(seen).line], seen);
  const noVerdict = (why: string) => {
    seen.ranOut = why;
    return finish();
  };

  // 1. The reset, and the scan that lists Postgres's move, to T1.
  const reset = await c.reset();
  if ('ranOut' in reset) return noVerdict(reset.ranOut);
  const { s1, t0 } = reset;
  const listed = (JSON.parse(reset.moves).moves as { name: string; to: string }[]).find((m) => m.name === PIN);
  const t1 = /^image ([^@\s]+)@/.exec(listed?.to ?? '')?.[1];
  if (!t1) return noVerdict(`scan ${s1} lists no move of ${PIN} to an image`);

  // 2. The worker merges it.
  await c.release(['1']);
  const merged = await c.mergedSince(t0, (ref) => ref.includes(PIN));
  await simulation.worker.pause();
  if (!merged) return noVerdict(`${PIN}'s move did not merge in an hour of scan ${s1}`);
  c.say(`#${merged.number} merged at ${merged.merged_at}, as ${merged.merge_commit_sha}`);

  // 3. The merge put back, and the issue the watch opens for the move listed again.
  const putBack = await putBackMerge(c, merged.merge_commit_sha, s1);
  if ('ranOut' in putBack) return noVerdict(putBack.ranOut);
  const issue = await issueOpened(c, putBack.scan);
  if ('ranOut' in issue) return noVerdict(issue.ranOut);
  seen.issue = issue;

  // 4. The world changes: T1 no better than the pin, T2 its fix, published now; and the scan of it.
  const changed = changeWorld(c.joined.world, t1);
  if ('ranOut' in changed) return noVerdict(changed.ranOut);
  c.say(changed.said);
  const held = await scanOfChange(c, putBack.scan);
  if ('ranOut' in held) return noVerdict(held.ranOut);
  seen.held = held;
  c.say(`scan ${held.id}, after the world changed`);
  if (heldIssue(seen).done) return finish();

  // 5. The worker's pass on that scan.
  seen.ended = await issueAfterPass(c, issue.number, held.id);
  return finish();
}

/** The merge put back on `main`, and the scan after it, past the scan `past`, which lists the move again: its id. */
async function putBackMerge(c: Case, merge: string, past: number): Promise<{ scan: number } | RanOut> {
  const reverted = await c.simulation.revertOnMain(c.repo, merge);
  c.say(`on ${c.repo}'s main at ${reverted}: put back what ${String(merge).slice(0, 7)} moved`);
  const since = c.now();
  await c.simulation.dispatchScan(c.repo);
  const scan = await c.scanAfter(since, 25, past);
  if (scan === undefined) return { ranOut: 'the scan after the merge was put back did not finish in 25 minutes' };
  if (!(await c.movesOf(scan, 'scan2'))) return { ranOut: `scan ${scan} left no moves.json` };
  c.state.scan2 = await c.scan(scan);
  return { scan };
}

/** The worker started on a scan until it opens the pin's issue, then stopped: the issue, and the target it names. */
async function issueOpened(c: Case, scan: number): Promise<NonNullable<Seen['issue']> | RanOut> {
  await c.simulation.kick();
  const issue = await c.within(15 * MINUTE, async () => {
    const open = await c.simulation.reader.api<any[]>(c.repo, 'issues?state=open&per_page=100');
    return open.find(
      (i) =>
        !i.pull_request &&
        String(i.body ?? '').includes('factory: pin-issue') &&
        String(i.title).startsWith(`Move ${PIN} `),
    );
  });
  await c.simulation.worker.pause();
  if (!issue) return { ranOut: `the worker opened no issue for ${PIN} in 15 minutes of its start on scan ${scan}` };
  const written = /factory: pin-target ([^ ]*) -->/.exec(issue.body ?? '')?.[1] ?? '';
  c.files['issue.txt'] = `${issue.title}\n${issue.body ?? ''}\n`;
  c.say(`issue #${issue.number}: ${issue.title} (pin-target ${written})`);
  return { number: issue.number, written };
}

/**
 * An advisory staged on a package the target `t1` brings, and a later image published now with the package at its fix:
 * what to say of it, or what the world lacks for it.
 */
function changeWorld(world: World, t1: string): { said: string } | RanOut {
  const index = world.digestOf(`${PIN}:${t1}`);
  const manifest = index ? world.platformManifest(index) : undefined;
  const contents = manifest && index ? world.contentsOf(manifest, index) : undefined;
  if (!contents?.os) return { ranOut: `the world holds no contents for ${PIN}:${t1}` };
  const brought = contents.results.some((r) => r.packages.some((p) => p.name === PACKAGE));
  if (!brought) return { ranOut: `${PIN}:${t1} brings no ${PACKAGE} for the advisory to be on` };
  const [family, release] = [contents.os.family, contents.os.name.split('.').slice(0, 2).join('.')];
  world.stageAdvisory({
    id: ADVISORY,
    title: `A staged advisory of ${PACKAGE}`,
    severity: 'CRITICAL',
    dataSource: { ID: family, Name: `${family} secdb` },
    affected: [{ ecosystem: `${family}:${release}`, package: PACKAGE, fixed: [FIXED] }],
  });
  const fixed: Contents = structuredClone(contents);
  for (const result of fixed.results)
    for (const pkg of result.packages) if (pkg.name === PACKAGE) Object.assign(pkg, { version: FIXED });
  const later = t1.replace(/^(\d+)\.(\d+)/, (_, major: string, minor: string) => `${major}.${Number(minor) + 1}`);
  world.publishImage(`${PIN}:${later}`, { contents: fixed });
  return {
    said: `${ADVISORY} on ${PACKAGE} below ${FIXED}, Critical, which ${PIN}:${t1} brings; ${PIN}:${later} published`,
  };
}

/** The scan of the changed world, past the scan `past`: what it lists, and what it says waits. */
async function scanOfChange(c: Case, past: number): Promise<(HeldScan & { id: number }) | RanOut> {
  const since = c.now();
  // Run by hand, so it asks the registry afresh: a push's scan takes the answers kept earlier in the day, before T2.
  await c.simulation.dispatchScan(c.repo);
  const id = await c.scanAfter(since, 25, past);
  if (id === undefined) return { ranOut: 'the scan after the world changed did not finish in 25 minutes' };
  const text = await c.movesOf(id, 'scan3');
  if (!text) return { ranOut: `scan ${id} left no moves.json` };
  c.state.scan3 = await c.scan(id);
  const file = JSON.parse(text) as Omit<HeldScan, 'id'>;
  return { id, moves: file.moves ?? [], ...(file.waiting ? { waiting: file.waiting } : {}) };
}

/**
 * The issue once the worker, started now, has passed on a scan: closed, or as it stands ten minutes after the worker's
 * log names the scan, or fifteen after its start.
 */
async function issueAfterPass(c: Case, issue: number, scan: number): Promise<NonNullable<Seen['ended']>> {
  const { simulation, repo } = c;
  await simulation.kick();
  const kicked = c.now();
  let deadline = c.now() + 15 * MINUTE;
  let read: any;
  for (;;) {
    await simulation.run(() => false, 0);
    read = await simulation.reader.firstPage(repo, `issues/${issue}`);
    if (read.state === 'closed' || c.now() >= deadline) break;
    if (deadline - c.now() > 10 * MINUTE && simulation.reader.workerLog('github', kicked).includes(String(scan)))
      deadline = c.now() + 10 * MINUTE;
    await simulation.advance(Math.min(MINUTE, deadline - c.now()));
  }
  const comments = await simulation.reader.api<any[]>(repo, `issues/${issue}/comments?per_page=100`);
  const ended: NonNullable<Seen['ended']> = {
    state: read.state === 'closed' ? 'CLOSED' : 'OPEN',
    comments: comments.map((each) => `${each.user?.login}: ${each.body}`),
  };
  c.files['issue-after.txt'] =
    `${ended.state} ${read.state_reason ?? ''}\n${ended.comments.map((each) => `${each}\n`).join('')}`;
  return ended;
}
