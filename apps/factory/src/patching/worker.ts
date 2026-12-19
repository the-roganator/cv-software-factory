/**
 * The dependency sense, built from what it reads through and its store, and its pass as `factory patching` runs it
 * (`commands/patching.ts`): the sense's `pass`, said in the log, with when the next is due and the exit code of a pass
 * run once. Built here and not in the command, so whatever runs the sense runs this same pass: the command each hour
 * (`schedule.ts`), and the patching simulation at the times it gives it.
 */
import { DiskArtifacts, EventWriter } from '@software-factory/store';
import type { Logger } from 'pino';
import type { Sql } from 'postgres';
import { inbox } from '../outbox.ts';
import type { Next } from './schedule.ts';
import { exitCode, nextAfter, PatchingSense, type Senses } from './sense.ts';

export interface PatchingWorkerOptions {
  /** As the sense's role, `factory_patching`. */
  sql: Sql;
  senses: Senses;
  repositories: readonly string[];
  log: Logger;
  now?: () => Date;
}

/** One pass's end: when the next is due, and what `--once` exits with. */
export interface PassEnd {
  next: Next;
  code: number;
}

export function patchingWorker({ sql, senses, repositories, log, now }: PatchingWorkerOptions): {
  sense: PatchingSense;
  pass: () => Promise<PassEnd>;
} {
  // The day carries no artifacts, so the writer never looks in the artifact store.
  const events = new EventWriter(sql, { kind: 'real', artifacts: new DiskArtifacts('/nonexistent') });
  const sense = new PatchingSense({
    sql,
    events,
    // The app's moves for the line, to triage (`sends.ts`), as the sense's role.
    outbox: inbox(sql, 'dependency'),
    repositories,
    log,
    senses,
    ...(now ? { now } : {}),
  });
  const pass = async (): Promise<PassEnd> => {
    try {
      const result = await sense.pass();
      if (result.pass === 'appended' || result.pass === 'unchanged') {
        const { day } = result;
        log.info(
          {
            moves: Object.fromEntries(day.repositories.map((r) => [r.repository, r.moves.length])),
            pulls: Object.fromEntries(day.repositories.map((r) => [r.repository, r.pulls.length])),
            compared: day.compared,
            rows: day.rows.length,
          },
          result.pass === 'appended' ? 'patching: the day appended' : 'patching: nothing changed, nothing appended',
        );
      } else if (result.pass === 'not-real') log.warn('patching: the store holds samples; nothing appended');
      return { next: nextAfter(result).next, code: exitCode(result) };
    } catch (error) {
      log.error({ err: error }, 'patching: the pass failed, so the day is not appended');
      return { next: 'hour', code: 1 };
    }
  };
  return { sense, pass };
}
