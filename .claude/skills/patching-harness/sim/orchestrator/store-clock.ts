/**
 * The store's clock, put on the simulation's. What Postgres stamps itself (a column's default of `clock_timestamp()`
 * or `now()`: when a signal reached the inbox, when the line took a work item, when an event was appended) and what
 * the product's queries ask it for the time (a lease's end, a signal's `not_before`, how long ago the line's gates
 * passed) are otherwise the Mac's real time, while everything the workers write from `Date` is virtual: the two meet in
 * one row (a signal received in real time and triaged in virtual time) and in the harness's own reads of the store,
 * which compare the store's stamps with a scan's time. So the run's database answers the simulation's time instead.
 *
 * Done on the run's own database, never on the template or the product: a schema `sim` with a one-row table of the
 * virtual time and its own `clock_timestamp()` and `now()` reading it; the database's `search_path` putting `sim`
 * before `pg_catalog`, so every session started after it calls them where the product's SQL says
 * `clock_timestamp()`; and each column default that stamps the time written again to call them, as a default is bound
 * to `pg_catalog`'s function when its table is made. The table is moved with the loop's clock (`EventLoop.onMove`),
 * before anything runs at the new time, so Postgres reads the time `Date` does. Nothing the product reads names the
 * schema, and no query of its changes: within one act the time stands still in both, as it does in `Date`.
 *
 * A function that sets its own `search_path` (a security definer's) still reads the real clock: none of them is on the
 * path of a patching test.
 */
import type { Sql } from './deps.ts';

/** The columns whose default stamps the time, and the default each gets in its place. */
const STAMPS = /\b(clock_timestamp|now)\(\)/g;

export interface StoreClock {
  /** Moves the store's clock to a virtual time. */
  set(at: number): Promise<void>;
  /** The columns whose default now reads the simulation's time, `table.column`. */
  readonly columns: string[];
}

/**
 * Puts the store's clock on the simulation's, at `at`, through `sql`, a connection that owns the database. Run before
 * any other role's session of the run's starts, which it refuses: one already open would keep the real clock.
 */
export async function storeOnClock(sql: Sql, database: string, at: number): Promise<StoreClock> {
  await sql.begin(async (tx) => {
    await tx.unsafe('create schema sim');
    await tx.unsafe('create table sim.virtual_time (at timestamptz not null)');
    await tx`insert into sim.virtual_time (at) values (${new Date(at).toISOString()}::timestamptz)`;
    await tx.unsafe(
      "create function sim.clock_timestamp() returns timestamptz language sql volatile as 'select at from sim.virtual_time'",
    );
    await tx.unsafe(
      "create function sim.now() returns timestamptz language sql stable as 'select at from sim.virtual_time'",
    );
    await tx.unsafe('grant usage on schema sim to public');
    await tx.unsafe('grant select on sim.virtual_time to public');
  });
  const defaults = await sql<{ schema: string; table: string; column: string; expression: string }[]>`
    select n.nspname as schema, c.relname as table, a.attname as column, pg_get_expr(d.adbin, d.adrelid) as expression
    from pg_attrdef d
      join pg_class c on c.oid = d.adrelid
      join pg_namespace n on n.oid = c.relnamespace
      join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum
    where n.nspname not in ('pg_catalog', 'information_schema', 'sim')
      and pg_get_expr(d.adbin, d.adrelid) ~ '(clock_timestamp|now)\\(\\)'`;
  for (const { schema, table, column, expression } of defaults) {
    const virtual = expression.replace(STAMPS, 'sim.$1()');
    await sql.unsafe(
      `alter table ${quote(schema)}.${quote(table)} alter column ${quote(column)} set default ${virtual}`,
    );
  }
  await sql.unsafe(`alter database ${quote(database)} set search_path = sim, pg_catalog, "$user", public`);
  // The database's setting reaches a session as it starts: one already open keeps the real clock. The owner's own
  // other sessions are ended, for its pool to open again under the setting, and this one is set by hand; another
  // role's open session cannot be put right from here, so it fails the run rather than leave it on the real clock.
  const own = await sql.reserve();
  try {
    await own`select pg_terminate_backend(pid) from pg_stat_activity
      where datname = ${database} and usename = current_user and pid <> pg_backend_pid()`;
    await own.unsafe('set search_path = sim, pg_catalog, "$user", public');
    const others = await own<{ role: string }[]>`select distinct usename as role from pg_stat_activity
      where datname = ${database} and usename <> current_user and pid <> pg_backend_pid()`;
    if (others.length)
      throw new Error(
        `the store's clock is put on the simulation's before any other session of ${database} opens, and ${others.map((o) => o.role).join(', ')} had one open`,
      );
  } finally {
    own.release();
  }
  let now = at;
  return {
    columns: defaults.map((d) => `${d.table}.${d.column}`),
    async set(next: number) {
      if (next === now) return;
      now = next;
      await sql`update sim.virtual_time set at = ${new Date(next).toISOString()}::timestamptz`;
    },
  };
}

/** A name as SQL quotes an identifier. */
const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
