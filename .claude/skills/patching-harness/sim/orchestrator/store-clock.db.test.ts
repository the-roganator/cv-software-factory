/**
 * The store on the simulation's clock: what Postgres stamps and what the product asks it for the time are the virtual
 * time the loop has moved to, for every worker's role, and nothing of the store changes but its clock.
 *
 * Against a real Postgres, which the unit project does not start: these tests run where the store's global setup
 * provides one (`inject('databaseUrl')`), and are skipped elsewhere.
 */
import { afterEach, beforeEach, describe, expect, inject, it } from 'vitest';
import { storeClock } from '../../../../../packages/store/src/commands.ts';
import { createDatabase, type Database } from '../../../../../packages/store/test/postgres.ts';
import { VirtualClock } from './clock.ts';
import { EventLoop } from './loop.ts';
import { storeOnClock } from './store-clock.ts';

const url = inject('databaseUrl');
const START = Date.parse('2026-12-19T23:24:34.000Z');
const HOUR = 3_600_000;

describe.skipIf(!url)("the store on the simulation's clock", () => {
  let database: Database;
  beforeEach(async () => {
    database = await createDatabase(url, 'sim_clock', inject('databaseTemplate'));
  });
  afterEach(async () => {
    await database?.end();
  });

  it('answers the virtual time to the product’s queries and its defaults, moved with the loop', async () => {
    const clock = new VirtualClock(START);
    const loop = new EventLoop(clock);
    const store = await storeOnClock(database.owner, database.name, clock.now());
    loop.onMove((at) => store.set(at));
    // The columns that stamp the time, among them the inbox's arrival and lease and the line's take.
    expect(store.columns).toEqual(
      expect.arrayContaining(['inbox.received_at', 'inbox.not_before', 'line.taken_at', 'events.appended_at']),
    );

    const time = async () =>
      (await database.as.line<{ at: Date }[]>`select clock_timestamp() as at`)[0]?.at.toISOString();
    expect(await time()).toBe(new Date(START).toISOString());

    // Two hours on, as the loop moves: every role reads it, and Postgres's own stamp of an arrival is it.
    loop.after(2 * HOUR, 'an act', () => {});
    await loop.advance(2 * HOUR);
    const later = new Date(START + 2 * HOUR).toISOString();
    expect(await time()).toBe(later);
    expect(await storeClock(database.operator)).toBe(later.replace(/\.(\d{3})Z$/, '.$1000Z'));
    await database.owner`insert into inbox (id, sense, fingerprint, signal) values (${crypto.randomUUID()}, 'dependency', 'f', '{}')`;
    const [row] = await database.owner<
      { received_at: Date; not_before: Date }[]
    >`select received_at, not_before from inbox`;
    expect(row?.received_at.toISOString()).toBe(later);
    expect(row?.not_before.toISOString()).toBe(later);
  });

  it('leaves every other default and the product’s tables as they were', async () => {
    const before = await database.owner<{ table: string; column: string; expression: string }[]>`
      select c.relname as table, a.attname as column, pg_get_expr(d.adbin, d.adrelid) as expression
      from pg_attrdef d join pg_class c on c.oid = d.adrelid
        join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum
        join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' order by 1, 2`;
    await storeOnClock(database.owner, database.name, START);
    // Read as the product's tables were made, `sim` off the path, so each default names its function's schema.
    const after = await database.owner.begin(async (tx) => {
      await tx.unsafe('set local search_path = pg_catalog, public');
      return tx<{ table: string; column: string; expression: string }[]>`
      select c.relname as table, a.attname as column, pg_get_expr(d.adbin, d.adrelid) as expression
      from pg_attrdef d join pg_class c on c.oid = d.adrelid
        join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum
        join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' order by 1, 2`;
    });
    expect(after.map((d) => `${d.table}.${d.column}`)).toEqual(before.map((d) => `${d.table}.${d.column}`));
    for (const [i, d] of after.entries()) {
      const was = before[i]?.expression ?? '';
      expect(d.expression).toBe(was.replace(/\b(clock_timestamp|now)\(\)/g, 'sim.$1()'));
    }
  });

  it('puts a session the owner opened before it on the clock too, and refuses another role’s', async () => {
    // The owner's pool has a session open already, as the store's creation leaves one.
    await database.owner`select 1`;
    const store = await storeOnClock(database.owner, database.name, START);
    await store.set(START + HOUR);
    const [owned] = await database.owner<{ at: Date }[]>`select clock_timestamp() as at`;
    expect(owned?.at.toISOString()).toBe(new Date(START + HOUR).toISOString());

    const other = await createDatabase(url, 'sim_clock_open', inject('databaseTemplate'));
    try {
      await other.as.line`select 1`;
      await expect(storeOnClock(other.owner, other.name, START)).rejects.toThrow(/before any other session/);
    } finally {
      await other.end();
    }
  });
});
