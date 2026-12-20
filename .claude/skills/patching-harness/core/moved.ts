/**
 * A move's target that moves on after its pull request opened, on the factory's side (TESTS.md 21 is the app's line's;
 * SKILL.md's batch D reads the same thing): a release published mid-run moves the next scan's target; the gate, which
 * makes each move from the newest scan, holds a head that names the old one, the worker says it waits for the gate's
 * verdict, and the pin watch writes the same pull request again for the new target, which passes the gate, merges and
 * deploys, nobody touching it.
 *
 * Judged from what the run saw: the pull request as it opened and as it ended, what held the head for the old target
 * (decide.ts's reading of a target that moved under it, `movedUnder`, the reading batch D waits by, where the gate
 * held the head itself; or the merge queue's run of the gate, where the gate had passed the head before the target
 * moved), and the verdict of the test whose move it is, read on the scan that lists the new target, as that test's
 * line is judged in any run.
 */
import { NO_VERDICT } from '../bin/decide.ts';

/** What a run of it saw; a stage it did not reach is left out. */
export interface MovedOnRun {
  /** The test whose move it is, and the pin. */
  test: string;
  pin: string;
  /** The pull request as it opened: its number, head and title, and the scan it was opened from. */
  opened?: { number: number; head: string; title: string; scan: number };
  /** The release published once it was open, and the scan that lists it as the pin's target. */
  published?: string;
  listed?: { scan: number; target: string };
  /** decide.ts's reading of the target that moved under it (`movedUnder`), first made at a head that named the old. */
  moved?: { head: string; how: string; at: string };
  /**
   * How many times the worker added the head that named the old target to the merge queue: where the gate passed that
   * head before the target moved, the queue's own run of the gate, on the newest scan, is what holds it.
   */
  queuedOld?: number;
  /** The pull requests of the pin's move at the end, the test's own reading of them. */
  pulls: { number: number; head: string; title: string; mergedAt?: string | undefined }[];
  /** The verdict of the test whose move it is, on the scan that lists the new target. */
  verdict?: { pass: boolean; why: string };
}

/** The target a pin pull request's title names (`chore(pin): move <pin> to <target>`), or nothing. */
export const titleTarget = (title: string): string | undefined => /^chore\(pin\): move \S+ to (\S+)$/.exec(title)?.[1];

/** Its verdict: PASS, FAIL or NO VERDICT, and why. */
export function movedOnVerdict(run: MovedOnRun): { mark: string; why: string } {
  const none = (why: string) => ({ mark: NO_VERDICT, why: `no verdict: ${why}` });
  const fail = (why: string) => ({ mark: 'FAIL', why });
  const { pin, opened } = run;
  if (!opened) return none(`no pull request of ${pin}'s move opened, so no target moved under one`);
  if (!run.listed)
    return none(`no scan listed ${pin} at ${run.published ?? 'a later release'}: its target never moved`);
  const tag = `#${opened.number}`;
  const others = run.pulls.filter((p) => p.number !== opened.number);
  if (others.length)
    return fail(
      `#${others.map((p) => p.number).join(', #')} opened for ${pin} beside ${tag}: the new target is to take the same pull request`,
    );
  const pull = run.pulls[0];
  if (!pull) return fail(`${tag} is gone`);
  const named = titleTarget(pull.title);
  if (named !== run.listed.target)
    return fail(
      `${tag} names ${named ?? 'no target'}, not ${run.listed.target}, which scan ${run.listed.scan} lists${pull.mergedAt ? ', and merged so' : ''}`,
    );
  // What held the head for the old target until the pin watch wrote it again: the gate on that head, as decide.ts
  // reads it, or, where the gate had passed it before the target moved, the gate on the merge queue's commit for it.
  const queued = run.queuedOld ?? 0;
  const held = run.moved
    ? run.moved.how
    : queued
      ? `the gate passed ${opened.head.slice(0, 7)} before then, and held it in the merge queue (added ${queued} ${queued === 1 ? 'time' : 'times'})`
      : undefined;
  if (!held)
    return none(
      `${tag} was written again for ${run.listed.target}, but nothing read what held its head for ${titleTarget(opened.title)}`,
    );
  if (!run.verdict) return none(`${run.test}'s verdict was not read`);
  if (!run.verdict.pass) return fail(`${tag} at ${run.listed.target}: ${run.verdict.why}`);
  return {
    mark: 'PASS',
    why: `${tag} opened for ${titleTarget(opened.title)} on scan ${opened.scan}; scan ${run.listed.scan} listed ${run.listed.target}; ${held}; written again at ${pull.head.slice(0, 7)}: ${run.verdict.why}`,
  };
}
