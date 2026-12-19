/**
 * The logs of the workers the simulation runs in its own process: a pino logger for each, made with the factory's own
 * options (`log.ts`), whose every line is kept, by worker, as the cluster's pods' logs are. "Clean" (TESTS.md, what
 * every test asserts, 6) is read from them as the harness reads the pods': a line at `error` or above (pino's 50 and 60)
 * is a worker that logged an error.
 */

import { type Logger, logOptions } from '../../../../../apps/factory/src/log.ts';
import { pino } from './deps.ts';

/** One line a worker logged, as pino wrote it, and the worker. */
export interface LogLine {
  worker: string;
  level: number;
  /** The virtual time pino stamped it with. */
  time: number;
  msg: string;
  /** The whole line, parsed. */
  entry: Record<string, unknown>;
  text: string;
}

/** pino's level for `error`. */
export const ERROR = 50;

export class Logs {
  readonly lines: LogLine[] = [];
  readonly #echo: ((line: LogLine) => void) | undefined;

  /** `echo`, when given, is handed each line as it is logged (a scenario's `--verbose`). */
  constructor(echo?: (line: LogLine) => void) {
    this.#echo = echo;
  }

  /** A logger for one worker, at `level` (`debug` by default: everything is kept, and read as it is needed). */
  logger(worker: string, level = 'debug'): Logger {
    return pino(logOptions(level), {
      write: (text: string) => {
        let entry: Record<string, unknown>;
        try {
          entry = JSON.parse(text) as Record<string, unknown>;
        } catch {
          entry = { level: 30, msg: text };
        }
        const line: LogLine = {
          worker,
          level: Number(entry.level ?? 30),
          time: Number(entry.time ?? 0),
          msg: String(entry.msg ?? ''),
          entry,
          text: text.trimEnd(),
        };
        this.lines.push(line);
        this.#echo?.(line);
      },
    });
  }

  /** A worker's log since a time, as `kubectl logs --since-time` gives it: its lines' text, one a line. */
  text(worker: string, since = 0): string {
    return this.lines
      .filter((l) => l.worker === worker && l.time >= since)
      .map((l) => `${l.text}\n`)
      .join('');
  }

  /** Every line at `error` or above since a time, by any worker. */
  errors(since = 0): LogLine[] {
    return this.lines.filter((l) => l.level >= ERROR && l.time >= since);
  }

  /** The workers that have logged. */
  workers(): string[] {
    return [...new Set(this.lines.map((l) => l.worker))];
  }
}
