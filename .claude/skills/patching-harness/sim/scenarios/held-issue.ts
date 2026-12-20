/**
 * Test 32 in the simulation alone, judged after each step by the core's `heldIssue` (`../../core/held.ts`): an issue
 * of the App's for a move it leaves unmade, written for one target, which the App closes once a later scan holds the
 * pin for a later target's content.
 *
 *   1. A reset with the worker stopped, and the two scans; the second lists Postgres's move to its newest image that
 *      has waited, T1 (test 1's).
 *   2. The worker, its watch taking that move, merges it, nobody touching it. The worker is stopped.
 *   3. Martin puts the merge back on `main`, and `main` is scanned: the move is listed again, and the worker, started
 *      again, opens an issue for it, which says its merge was undone and the watch leaves it unmade until its target
 *      changes. The worker is stopped.
 *   4. The world changes: an advisory, rated Critical, on `llvm22-libs`, a package T1 brings that the pin has not, so
 *      T1 is no better than the pin, fixed by a newer image T2 published now. `main` is scanned (a run by hand asks
 *      the registry afresh): T1 has waited but is no better, so the fix is T2, inside its seven days, and the scan
 *      holds the pin for T2's content and lists no move of it.
 *   5. The worker, started again, must close the issue, saying the scan holds the pin for a later target.
 *
 * Every wait has a limit, in virtual time, and one that runs out ends the case with NO VERDICT and what it waited for.
 */
// biome-ignore-all lint/suspicious/noExplicitAny: it reads GitHub's JSON as the fake gives it, untyped
import { type HeldScan, heldIssue, PIN, type Seen } from '../../core/held.ts';
import type { Contents } from '../world/model.ts';
import { type CaseOptions, type CaseResult, MINUTE, startCase } from './stale.ts';

/** The advisory staged on the package T1 brings: Alpine's, rated Critical, fixed at the release T2 carries. */
const ADVISORY = 'CVE-2026-320032';
const PACKAGE = 'llvm22-libs';
const FIXED = '22.1.4-r0';

/** Runs 32's case to its verdict. The caller stops `simulation` after. */
export async function runHeld(options: CaseOptions): Promise<CaseResult> {
  const c = await startCase(options, 'held-issue', ['32']);
  const { simulation, joined, repo } = c;
  const seen: Seen = {};
  const finish = () => c.finish([heldIssue(seen).line], seen);
  const noVerdict = (why: string) => {
    seen.ranOut = why;
    return finish();
  };

  // 1. The reset, and the scan that lists Postgres's move.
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

  // 3. The merge put back, the scan that lists the move again, and the issue the watch opens for it.
  const reverted = await simulation.revertOnMain(repo, merged.merge_commit_sha);
  c.say(`on ${repo}'s main at ${reverted}: put back what ${String(merged.merge_commit_sha).slice(0, 7)} moved`);
  const t2 = c.now();
  await simulation.dispatchScan(repo);
  const s2 = await c.scanAfter(t2, 25, s1);
  if (s2 === undefined) return noVerdict('the scan after the merge was put back did not finish in 25 minutes');
  if (!(await c.movesOf(s2, 'scan2'))) return noVerdict(`scan ${s2} left no moves.json`);
  c.state.scan2 = await c.scan(s2);
  await simulation.kick();
  const issue = await c.within(15 * MINUTE, async () => {
    const open = await simulation.reader.api<any[]>(repo, 'issues?state=open&per_page=100');
    return open.find(
      (i) =>
        !i.pull_request &&
        String(i.body ?? '').includes('factory: pin-issue') &&
        String(i.title).startsWith(`Move ${PIN} `),
    );
  });
  await simulation.worker.pause();
  if (!issue) return noVerdict(`the worker opened no issue for ${PIN} in 15 minutes of its start on scan ${s2}`);
  const written = /factory: pin-target ([^ ]*) -->/.exec(issue.body ?? '')?.[1] ?? '';
  seen.issue = { number: issue.number, written };
  c.files['issue.txt'] = `${issue.title}\n${issue.body ?? ''}\n`;
  c.say(`issue #${issue.number}: ${issue.title} (pin-target ${written})`);

  // 4. The world changes: T1 no better than the pin, T2 its fix, published now; and the scan of it.
  const world = joined.world;
  const index = world.digestOf(`${PIN}:${t1}`);
  const manifest = index ? world.platformManifest(index) : undefined;
  const contents = manifest && index ? world.contentsOf(manifest, index) : undefined;
  if (!contents?.os) return noVerdict(`the world holds no contents for ${PIN}:${t1}`);
  const brought = contents.results.some((r) => r.packages.some((p) => p.name === PACKAGE));
  if (!brought) return noVerdict(`${PIN}:${t1} brings no ${PACKAGE} for the advisory to be on`);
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
  c.say(`${ADVISORY} on ${PACKAGE} below ${FIXED}, Critical, which ${PIN}:${t1} brings; ${PIN}:${later} published`);
  const t3 = c.now();
  await simulation.dispatchScan(repo);
  const s3 = await c.scanAfter(t3, 25, s2);
  if (s3 === undefined) return noVerdict('the scan after the world changed did not finish in 25 minutes');
  const scan3 = await c.movesOf(s3, 'scan3');
  if (!scan3) return noVerdict(`scan ${s3} left no moves.json`);
  c.state.scan3 = await c.scan(s3);
  const file = JSON.parse(scan3) as Omit<HeldScan, 'id'>;
  seen.held = { id: s3, moves: file.moves ?? [], ...(file.waiting ? { waiting: file.waiting } : {}) };
  c.say(`scan ${s3}, after the world changed`);
  if (heldIssue(seen).done) return finish();

  // 5. The worker's pass on that scan: ten minutes after its log names the scan, an open issue is one it left.
  await simulation.kick();
  const kicked = c.now();
  let deadline = c.now() + 15 * MINUTE;
  let read: any;
  for (;;) {
    await simulation.run(() => false, 0);
    read = await simulation.reader.firstPage(repo, `issues/${issue.number}`);
    if (read.state === 'closed' || c.now() >= deadline) break;
    if (deadline - c.now() > 10 * MINUTE && simulation.reader.workerLog('github', kicked).includes(String(s3)))
      deadline = c.now() + 10 * MINUTE;
    await simulation.advance(Math.min(MINUTE, deadline - c.now()));
  }
  const comments = await simulation.reader.api<any[]>(repo, `issues/${issue.number}/comments?per_page=100`);
  seen.ended = {
    state: read.state === 'closed' ? 'CLOSED' : 'OPEN',
    comments: comments.map((each) => `${each.user?.login}: ${each.body}`),
  };
  c.files['issue-after.txt'] =
    `${seen.ended.state} ${read.state_reason ?? ''}\n${seen.ended.comments.map((each) => `${each}\n`).join('')}`;
  return finish();
}
