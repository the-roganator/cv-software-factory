/** What every part of the line's worker (`worker.ts`) is given, beside what it alone needs. */
import type { Logger } from 'pino';
import type { Sql } from 'postgres';
import type { GitHubPort } from './ports.ts';
import type { Queue } from './queue.ts';
import type { WorkItems } from './work-items.ts';

export interface LineContext {
  /** As the line's role (`factory_line`). */
  sql: Sql;
  github: GitHubPort;
  /** The app's repository, as `owner/name`. */
  repo: string;
  log: Logger;
  now: () => Date;
  queue: Queue;
  workItems: WorkItems;
}
