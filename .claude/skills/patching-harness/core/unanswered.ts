/**
 * Test 40's verdict (TESTS.md 40): a move the scan's pin step could not make because a registry did not answer it, and
 * the same move once it does. It is k3d's (14b's: one pin of `mise.lock`, the scan's two moves), whose release the step
 * dates by GitHub's API, kept from answering the step's job alone. These are the rules `../bin/unanswered.sh` reads its
 * line by on the copies, in the order it reads them, as one function the simulation judges by too, from what its run
 * saw at each stage; the script reads the same things with `gh`, and stops at the first rule that decides.
 *
 * A stage the run never reached, or a wait that ran out, is no verdict, saying what it waited for; what the code did
 * wrong is a failure.
 */
import { NO_VERDICT, UNANSWERED_SAYS } from '../bin/decide.ts';
import { APP_BOT } from './catalogue.ts';

/** Test 40's title, as its line prints it. */
export const UNANSWERED_TITLE = 'a registry that did not answer the pin step';
/** The host kept from answering the step: GitHub's API, which it asks only to date a tool's release. */
export const UNANSWERED_HOST = 'api.github.com';
/** k3d's moves, as `moves.json` names them: the two images its one pin of `mise.lock` stands for. */
export const K3D_MOVE = /k3d-io\/k3d-/;

/** The names of k3d's moves among a scan's. */
export const k3dMoves = (moves: readonly { name: string }[]): string[] =>
  moves.filter((m) => K3D_MOVE.test(m.name)).map((m) => m.name);

/** Whether an issue is the pin watch's for a move of k3d's: its mark in the body, k3d's image in the title. */
export const k3dIssue = (issue: { title: string; body?: string | null }): boolean =>
  (issue.body ?? '').includes('factory: pin-issue') && K3D_MOVE.test(issue.title);

/**
 * Whether a diff of `mise.lock` writes a tool's entry: a `version` line added within three lines of the entry's head,
 * as `gh pr diff` shows it (the script's `grep -A3 … | grep '^+version = '`).
 */
export function writesLockEntry(diff: string, tool: string): boolean {
  const lines = diff.split('\n');
  const head = new RegExp(`^[ +-]\\[\\[tools\\.${tool.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]\\]`);
  return lines.some((line, i) => head.test(line) && lines.slice(i + 1, i + 4).some((l) => /^\+version = /.test(l)));
}

/** A scan as the test reads it: its id, k3d's moves in its `moves.json` (none read where it left none), its pins job. */
export interface UnansweredScan {
  id: number;
  /** k3d's moves it lists; undefined where it left no `moves.json`. */
  listed: string[] | undefined;
  /**
   * Whether its pins job ran with the host kept from answering: on the copies, the staged step that does so ran and
   * succeeded; in the simulation, the world was silent for that job.
   */
  silenced: boolean;
  /** Its pins job's conclusion. */
  pins: string;
}

/** What a run of test 40 saw, stage by stage; a stage it did not reach is left out. */
export interface UnansweredRun {
  /** The reset's scan, with no state. */
  first?: number;
  /** The scan after it, whose step the host did not answer. */
  silent?: UnansweredScan;
  /** The worker's pass on that scan: k3d's issues it opened, with their words, and its pull requests that carry k3d. */
  opened?: { issues: { number: number; text: string }[]; pulls: number[] };
  /** The scan with the host answering again. */
  answered?: UnansweredScan;
  /** The worker's pass on that scan: those issues still open, its pull requests that carry k3d, who closed each. */
  closed?: { open: number[]; pulls: number[]; closedBy: Record<number, string> };
  /** How long each wait was given, in minutes, as the line says them. */
  limits?: { scanMin: number; issuesMin: number };
}

const list = (numbers: readonly number[]) => `#${numbers.join(', #')}`;

/** Test 40's verdict: its mark (PASS, FAIL or NO VERDICT) and why, from what the run saw. */
export function unansweredVerdict(run: UnansweredRun): { mark: string; why: string } {
  const none = (why: string) => ({ mark: NO_VERDICT, why });
  const fail = (why: string) => ({ mark: 'FAIL', why });
  const scanMin = run.limits?.scanMin ?? 25;
  const host = UNANSWERED_HOST;
  if (run.first === undefined) return none(`no scan of main finished in ${scanMin} minutes of the reset`);
  const s1 = run.silent;
  if (!s1) return none(`the scan after ${run.first} did not finish in ${scanMin} minutes`);
  if (!s1.listed) return none(`scan ${s1.id} left no moves.json`);
  if (!s1.listed.length) return none(`scan ${s1.id} lists no move of k3d's: nothing for the step to be refused`);
  if (!s1.silenced)
    return none(
      `scan ${s1.id}'s pins job did not keep ${host} away: the baseline lacks the set-up (staged/factory/95-a-host-that-does-not-answer.patch), or the variable was not read`,
    );
  if (s1.pins !== 'success')
    return none(
      `scan ${s1.id}'s pins job did not end well with ${host} away, so it sealed nothing: a refusal must cost the day's other moves nothing`,
    );
  const opened = run.opened;
  if (!opened) return none(`the worker was not started on scan ${s1.id}`);
  if (opened.pulls.length)
    return fail(
      `the worker opened ${list(opened.pulls)} carrying k3d from scan ${s1.id}, whose step ${host} did not answer`,
    );
  const want = s1.listed.length;
  const issues = opened.issues.map((i) => i.number);
  if (issues.length < want)
    return none(
      `the worker opened ${issues.length ? `only ${list(issues)}` : 'no issue'} for k3d's ${want} moves in ${run.limits?.issuesMin ?? 15} minutes of its start on scan ${s1.id}`,
    );
  for (const issue of opened.issues)
    if (!issue.text.includes(UNANSWERED_SAYS)) {
      const said = issue.text.split('\n').find((line) => line.includes('pin step')) ?? '';
      return fail(`#${issue.number}, for a move ${host} did not answer for, does not say so: ${said.slice(0, 200)}`);
    }
  const s2 = run.answered;
  if (!s2) return none(`the scan with ${host} answering did not finish in ${scanMin} minutes`);
  if (!s2.listed) return none(`scan ${s2.id} left no moves.json`);
  if (!s2.listed.length) return none(`scan ${s2.id} no longer lists k3d's moves`);
  if (s2.silenced) return none(`scan ${s2.id}'s pins job still kept ${host} away`);
  const closed = run.closed;
  if (!closed) return none(`the worker was not started on scan ${s2.id}`);
  if (closed.open.length)
    return fail(
      `${list(closed.open)} still open with scan ${s2.id}'s step answered: an issue for a registry's silence must end by itself`,
    );
  if (!closed.pulls.length)
    return fail(`scan ${s2.id}'s step was answered, and the worker opened no pull request that carries k3d`);
  for (const issue of issues) {
    const by = closed.closedBy[issue] ?? 'nobody';
    if (by !== APP_BOT) return fail(`#${issue} was closed by ${by}, not by the App`);
  }
  return {
    mark: 'PASS',
    why: `${list(issues)} opened on scan ${s1.id} saying a registry did not answer, with no pull request for k3d; closed by the App on scan ${s2.id}, with ${list(closed.pulls)} carrying k3d`,
  };
}

/** Test 40's line, as `unanswered.sh` prints it. */
export const unansweredLine = (verdict: { mark: string; why: string }) =>
  `40  ${verdict.mark}  ${UNANSWERED_TITLE}  ${verdict.why}`;
