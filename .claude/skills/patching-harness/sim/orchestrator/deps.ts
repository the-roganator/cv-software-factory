/**
 * The libraries the orchestrator shares with the factory, taken from the factory's own dependencies: the repository's
 * root has none of them, and the simulation adds none, so the loggers it hands the workers it runs are made by the same
 * pino the factory runs with. A connection to the store is the store's tests' own (`packages/store/test/postgres.ts`).
 */
import type { Database } from '../../../../../packages/store/test/postgres.ts';

export { type Logger, pino } from '../../../../../apps/factory/node_modules/pino/pino.js';
export type Sql = Database['owner'];
