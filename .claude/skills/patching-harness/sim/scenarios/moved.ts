/**
 * A move's target that moves on after its pull request opened (TESTS.md 21, on the factory's side, as SKILL.md's batch
 * D reads it), in the simulation: test 1's move, Postgres's, which no real registry republishes on demand.
 *
 * The run is test 1's campaign (`campaign.ts`), nobody touching anything, with one thing the world does mid-run: once
 * the move's pull request is open, its checks and the gate's verdict still to come, the registry publishes the next
 * release on Postgres's line, holding what the target holds, so it is the newest that is better than the pin. Its
 * content waits its days from the scan that first sees it, and the copies' scan writes that sighting days back
 * (`SCRATCH_CONTENT_SEEN_DAYS_AGO`, staged/factory/28-…), so the scan that sees it lists it not, and the scan after it
 * does: both run at once, as the daily scan, on `main`. From then the run stands on that second scan, the one the gate
 * makes the move from, and test 1 is judged on it. At each look the watch reads why the worker says the pull request's
 * head waits, and decide.ts's `movedUnder` on it against that scan, until it reads the target moved under the head.
 *
 * Judged by the core (`../../core/moved.ts`), with test 1's own verdict.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Database } from '../../../../../packages/store/test/postgres.ts';
import { movedUnder, queueWords, targetOf } from '../../bin/decide.ts';
import { type MovedOnRun, movedOnVerdict } from '../../core/moved.ts';
import type { Scan } from '../../core/state.ts';
import { printed } from '../../core/verdict.ts';
import type { Joined } from '../join.ts';
import { realNow } from '../orchestrator/clock.ts';
import { SCRATCH } from '../orchestrator/product.ts';
import type { Simulation } from '../orchestrator/simulation.ts';
import { awaitScan, type CampaignResult, keep, runFactory } from './campaign.ts';

/** Its title, as its line prints it. */
export const MOVED_ON_TITLE = 'a target that moves on after its pull request opened';
const TEST = '1';
const PIN = 'postgres';

/** The next release on a tag's line: `18.7-alpine3.24` to `18.8-alpine3.24`. */
export function nextOnLine(tag: string): string {
  const parts = /^(\d+)\.(\d+)(.*)$/.exec(tag);
  if (!parts) throw new Error(`${tag} is not a version on a line`);
  return `${parts[1]}.${Number(parts[2]) + 1}${parts[3]}`;
}

/** How long the clock is held, in real time, for a scan's own jobs at most. */
const HELD_MS = 30 * 60_000;

/**
 * The daily scan run now on `main`, its real jobs taking no virtual time, as the loop means a workflow's real work to
 * (`../orchestrator/loop.ts`): the clock is held, in real time, until its stubbed first job sleeps, the loop steps
 * until that job is done, and the clock is held again until the run ends. The loop counts every sleep against every
 * piece of work in flight, so a pull request's stubbed checks asleep beside it would let the clock run on through a
 * quarter of an hour of checks, the gate and the queue while the scan's own jobs ran: the pull request would merge
 * before the scan that moves its target is in.
 */
async function heldScan(simulation: Simulation, joined: Joined, repo: string): Promise<Scan> {
  const before = new Set(joined.runsOf(repo, 'vulnerabilities.yml').map((r) => r.id));
  const mine = () =>
    joined.runsOf(repo, 'vulnerabilities.yml').find((r) => r.event === 'workflow_dispatch' && !before.has(r.id));
  await simulation.dispatchScan(repo);
  // Its first job's sleep put in the loop before the loop steps: until then the clock would jump to whatever is due
  // next, a check of the pull request's among them.
  const until = realNow() + HELD_MS;
  const asleep = () => simulation.loop.pending().some((entry) => entry.name.startsWith(`coverage on ${repo} `));
  while (!asleep() && !mine()?.conclusion && realNow() < until)
    await new Promise((resolve) => setTimeout(resolve, 500));
  await simulation.run(() => {
    const run = mine();
    return Boolean(run && (run.conclusion || run.jobs.some((job) => job.name === 'coverage')));
  }, 10 * 60_000);
  while (!mine()?.conclusion && realNow() < until) await new Promise((resolve) => setTimeout(resolve, 2_000));
  return awaitScan(simulation, joined, repo, (r) => r.id === mine()?.id);
}

export interface MovedOnResult extends CampaignResult {
  moved: MovedOnRun;
}

/** Runs it to its line and test 1's. The caller stops `simulation` after. */
export async function runMovedOn(options: {
  store: Database;
  say?: (line: string) => void;
  root?: string;
}): Promise<MovedOnResult> {
  const record: MovedOnRun = { test: TEST, pin: PIN, pulls: [] };
  let listing: Scan | undefined;
  let said = '';
  const result = await runFactory({
    only: [TEST],
    store: options.store,
    label: '21',
    ...(options.say ? { say: options.say } : {}),
    ...(options.root ? { root: options.root } : {}),
    during: async ({ simulation, joined, state, say }) => {
      const repo = SCRATCH.factory;
      const seen = state.seen[TEST]?.pulls[0];
      if (seen?.state !== 'open') return;
      if (!record.opened) {
        // As soon as it is open, before its checks and the gate's verdict are in: a quarter of an hour on.
        if (!state.scan1) return;
        const move = state.scan1.moves?.find((m) => m.name === PIN);
        const from = move && targetOf(move.to);
        if (!from) throw new Error(`scan ${state.scan1.id} lists no move of ${PIN} to a tag`);
        record.opened = { number: seen.number, head: seen.head, title: seen.title, scan: state.scan1.id };
        const world = joined.world;
        const now = world.digestOf(`${PIN}:${from}`);
        const manifest = now && world.platformManifest(now);
        const contents = manifest && world.contentsOf(manifest, now);
        if (!contents) throw new Error(`the world has no contents for ${PIN}:${from}`);
        record.published = nextOnLine(from);
        world.publishImage(`${PIN}:${record.published}`, { contents });
        say(`#${seen.number} is open at ${seen.head.slice(0, 7)} for ${from}: ${PIN}:${record.published} published`);
        // The scan that first sees its content, and the scan after it, which lists it.
        for (let i = 0; i < 2; i++) {
          listing = await heldScan(simulation, joined, repo);
          const at = new Date(simulation.clock.now()).toISOString().slice(11, 16);
          const to = listing.moves?.find((m) => m.name === PIN)?.to;
          say(`scan ${listing.id}, in at ${at}, lists ${PIN} ${to ? `to ${to}` : 'not'}`);
          if (to && targetOf(to) === record.published) {
            record.listed = { scan: listing.id, target: record.published };
            // The run stands on the scan that lists the new target, which the gate makes the move from.
            state.scan1 = listing;
            break;
          }
        }
        return;
      }
      // decide.ts's reading of the head while it names the old target and the newest scan lists the new.
      if (!record.listed || !listing?.moves) return;
      const live = await simulation.reader.api<{ head: { sha: string }; title: string }>(repo, `pulls/${seen.number}`);
      const pull = { number: seen.number, head: live.head.sha, title: live.title };
      const words = queueWords(simulation.reader.workerLog('github'));
      // What the run says as it goes: each head, and each word of the worker's on it, once.
      const word = words.get(`${pull.number} ${pull.head}`);
      const now = `${pull.head.slice(0, 7)} ${pull.title}: ${word ? `waits for ${word.waits} (${word.why})` : 'no word yet'}`;
      if (now !== said) {
        said = now;
        say(`#${pull.number} at ${now}`);
      }
      if (record.moved) return;
      const under = movedUnder(pull, words, listing.moves);
      if (under) {
        record.moved = { head: pull.head, how: under.how, at: new Date(simulation.clock.now()).toISOString() };
        say(`decide.ts reads ${PIN}'s target moved: ${under.how}`);
      }
    },
  });
  const seen = result.state.seen[TEST];
  record.pulls = (seen?.pulls ?? []).map((p) => ({
    number: p.number,
    head: p.head,
    title: p.title,
    mergedAt: p.mergedAt,
  }));
  // The worker's adds of the head for the old target to the merge queue, from its log.
  const opened = record.opened;
  if (opened)
    record.queuedOld = result.simulation.reader
      .workerLog('github')
      .split('\n')
      .filter(
        (line) => line.includes('added the pin pull request to the merge queue') && line.includes(opened.head),
      ).length;
  const own = result.verdicts.find((v) => v.id === TEST);
  if (own) record.verdict = { pass: own.pass, why: own.why };
  const judged = movedOnVerdict(record);
  const moved: MovedOnResult = {
    ...result,
    lines: [printed({ id: '21', mark: judged.mark, title: MOVED_ON_TITLE, why: judged.why }), ...result.lines],
    verdicts: [{ id: '21', pass: judged.mark === 'PASS', why: judged.why }, ...result.verdicts],
    moved: record,
  };
  keep(moved);
  writeFileSync(join(moved.folder, 'moved.json'), `${JSON.stringify(record, null, 2)}\n`);
  return moved;
}
