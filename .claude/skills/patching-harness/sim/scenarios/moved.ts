/**
 * A move's target that moves on after its pull request opened (TESTS.md 21, on the factory's side, as SKILL.md's batch
 * D reads it), in the simulation: test 1's move, Postgres's, which no real registry republishes on demand.
 *
 * The run is test 1's campaign (`campaign.ts`), nobody touching anything, with one thing the world does mid-run: once
 * the move's pull request is open and the day has turned (`movedOnStart`), its checks and the merge queue still to
 * come, the registry publishes the next release on Postgres's line, holding what the target holds, so it is the newest that is better than the pin. Its
 * content waits its days from the scan that first sees it, and the copies' scan writes that sighting days back
 * (`SCRATCH_CONTENT_SEEN_DAYS_AGO`, staged/factory/28-…), so the scan that sees it lists it not, and the scan after it
 * does: both run at once, as the daily scan, on `main`. From then the run stands on that second scan, the one the gate
 * makes the move from, and test 1 is judged on it. At each look the watch reads why the worker says the pull request's
 * head waits, and decide.ts's `movedUnder` on it against that scan, until it reads the target moved under the head;
 * where the gate passed the head as it opened, the merge queue's run of the gate is what holds it.
 *
 * Judged by the core (`../../core/moved.ts`), with test 1's own verdict.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dayOf } from '../../../../../apps/factory/src/vulnerabilities/memo.ts';
import type { Database } from '../../../../../packages/store/test/postgres.ts';
import { movedUnder, queueWords, targetOf } from '../../bin/decide.ts';
import { type MovedOnRun, movedOnVerdict } from '../../core/moved.ts';
import type { Scan } from '../../core/state.ts';
import { printed } from '../../core/verdict.ts';
import { simBaseline } from '../baseline.ts';
import { SCRATCH } from '../orchestrator/product.ts';
import { World } from '../world/world.ts';
import { awaitScan, type CampaignResult, keep, runFactory, worldFor } from './campaign.ts';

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

/**
 * When the run starts: two minutes before the midnight (UTC) after the world was recorded, so the pull request opens
 * on that day and the release is published on the next. The scan keeps the day's lookups of registries (memo.ts): a
 * scan a push starts reads the answers the day's first one saved, so a release published later that day is unlisted to
 * it even after a scan run by hand has listed it, and it drops the fix that scan kept. Published after midnight, the
 * release is in the new day's answers from the first scan that asks, as the daily scan would see it.
 */
export function movedOnStart(recordedAt: number): number {
  const midnight = Date.parse(`${dayOf(recordedAt)}T00:00:00Z`) + 86_400_000;
  return Math.max(recordedAt, midnight - 2 * 60_000);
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
  const baseline = simBaseline();
  const record: MovedOnRun = { test: TEST, pin: PIN, pulls: [] };
  let listing: Scan | undefined;
  let said = '';
  const result = await runFactory({
    only: [TEST],
    store: options.store,
    label: '21',
    baseline,
    start: movedOnStart(World.recordedAt(worldFor(baseline))),
    ...(options.say ? { say: options.say } : {}),
    ...(options.root ? { root: options.root } : {}),
    during: async ({ simulation, joined, state, say }) => {
      const repo = SCRATCH.factory;
      const seen = state.seen[TEST]?.pulls[0];
      if (seen?.state !== 'open') return;
      if (!record.opened) {
        // Once it is open and the day has turned since the reset: before its checks and the merge queue are through.
        if (!state.scan1 || !state.resetAt) return;
        if (dayOf(simulation.clock.now()) === dayOf(Date.parse(state.resetAt))) return;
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
          const before = new Set(joined.runsOf(repo, 'vulnerabilities.yml').map((r) => r.id));
          await simulation.dispatchScan(repo);
          listing = await awaitScan(
            simulation,
            joined,
            repo,
            (r) => r.event === 'workflow_dispatch' && !before.has(r.id),
          );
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
