/**
 * The dependency sense's pass: ask the GitHub worker for both repositories' moves and for the pull requests and issues
 * that carry them, list what the cluster's pods run, compare the two, and append the day as `patching.read` when it
 * differs from the last, or when the last is `KEEP_DAY_HOURS` old though nothing changed, so a quiet day reads apart
 * from a sense that stopped. It keeps nothing between passes: the last day is the store's, so a restart appends nothing
 * new unless something changed.
 *
 * A pass that finds a row of a rollout or a scan in flight that the store's last day does not have appends nothing and
 * reads again in five minutes, until the row has stood half an hour (`SETTLED_MS`), and then appends the day as it is.
 * Such a row is a pin the cluster does not run yet (`not-running`), or a pod that runs an image the list names at other
 * references only (`unlisted-image` of a listed repository), as the pods a rollout has already moved do while the scan
 * of the commit they came from has not ended: far more often than anything Martin must do, and gone within the half
 * hour. An image of a repository the list does not name at all waits for nothing. The row is known by the key the line
 * counts it by (`rowKey`), so what the sense holds back is what the line would count. The moves still go to triage from
 * a pass that waits.
 *
 * A read that fails, of either repository's moves or pull requests or of the cluster, appends nothing and says so: a
 * day is never made from part of what it says. A pass the worker's door refused outright, as when a deploy restarts the sense and the worker
 * together and the sense reads first, or the store refused it, is taken again shortly, for about five minutes, before it
 * counts as failed. It
 * acts only on a store of real events, or one that holds none yet: samples are not the factory's work.
 */
import { type NewEvent, upcast, VERSIONS } from '@software-factory/events';
import { type EventWriter, storeKind } from '@software-factory/store';
import type { Logger } from 'pino';
import type { Sql } from 'postgres';
import type { Moves } from '../github/scanning.ts';
import type { Outbox } from '../outbox.ts';
import { parseReference } from '../vulnerabilities/reference.ts';
import { compare, type Row } from './compare.ts';
import { type Day, dayOf, type PatchPull, type RepositoryRead, rowKey, sameDay, scannedOf } from './day.ts';
import type { RunningContainer } from './running.ts';
import { KEEP_DAY_HOURS, type Next, SETTLED_MS, SETTLING_MS } from './schedule.ts';
import { sendsOf } from './sends.ts';

/**
 * What the sense reads through: the GitHub worker's reads of the moves and of the pull requests and issues that carry
 * them, and the cluster's pods.
 */
export interface Senses {
  moves(repo: string): Promise<Moves>;
  pulls(repo: string): Promise<{ repository: string; pulls: PatchPull[] }>;
  running(): Promise<RunningContainer[]>;
}

export type Pass =
  | { pass: 'appended'; day: Day }
  | { pass: 'unchanged'; day: Day }
  | { pass: 'failed'; failed: string[] }
  /**
   * The GitHub worker's door refused the connection to every read that failed: it is still starting, as it is for a
   * moment when a deploy restarts it and the sense together. Nothing is appended.
   */
  | { pass: 'refused'; why: string[] }
  /**
   * A row of a rollout or a scan in flight that the last day did not have (`settles`): nothing is appended while it
   * may settle. `rows` are the new rows' keys.
   */
  | { pass: 'settling'; rows: string[] }
  | { pass: 'not-real' };

interface SenseOptions {
  sql: Sql;
  events: EventWriter;
  /**
   * Where the app's moves go to triage (`sends.ts`): the inbox, as the sense's role. Without one, as a dry run or a
   * test that needs none, nothing is sent.
   */
  outbox?: Outbox | undefined;
  senses: Senses;
  /** Both repositories, as `owner/name`. */
  repositories: readonly string[];
  log: Logger;
  now?: () => Date;
}

/**
 * Whether the connection was refused: nothing listened at the address. `fetch` gives it as its error's cause, and a
 * socket of the store's as the error itself.
 */
export function refused(error: unknown): boolean {
  for (let e = error, depth = 0; e && depth < 4; e = (e as { cause?: unknown }).cause, depth++)
    if ((e as { code?: unknown }).code === 'ECONNREFUSED') return true;
  return false;
}

/**
 * Whether the GitHub worker answered that it cannot give the read yet: it has just started, and its watches have not
 * each made a pass (503, `not-read-yet`); or a worker from before the read was served still answers, as one does for a
 * moment while a deploy replaces it beside the sense (404, `not-found`). Taken again shortly, as a refused connection
 * is, so a deploy costs the day minutes and not an hour; past `MOST_REFUSED` it counts as failed.
 */
export function unread(error: unknown): boolean {
  const e = error as { status?: unknown; kind?: unknown };
  return (e?.status === 503 && e.kind === 'not-read-yet') || (e?.status === 404 && e.kind === 'not-found');
}

/**
 * How many refused passes in a row before they count as a failure: the 21st some five minutes after the first. A
 * worker a deploy recreates pulls its image and listens within that, and on a new cluster the network policy has
 * refused a new pod's connections for up to 2.5 minutes (platform run 43268720731); five is twice that.
 */
export const MOST_REFUSED = 21;

/**
 * When the next pass is, after this one (`schedule.ts`): shortly after a pass refused, in five minutes after one that
 * waits for a row to settle, else an hour on.
 */
export function nextAfter(result: Pass): { next: Next } {
  return { next: result.pass === 'refused' ? 'shortly' : result.pass === 'settling' ? 'settling' : 'hour' };
}

/**
 * What `factory patching --once` exits with: 0 for a day read, 1 for a read that failed, 75 for a pass refused or one
 * that waits for a row to settle, which appended no day.
 */
export function exitCode(result: Pass): number {
  return result.pass === 'failed' ? 1 : result.pass === 'refused' || result.pass === 'settling' ? 75 : 0;
}

/**
 * Whether a row may be a rollout or a scan in flight, which the day waits on while it is new: a pin the cluster does not
 * run yet, or a pod that runs an image whose repository the list names (`listed`) at other references only, as the pods
 * a rollout has moved do until the scan of their commit ends. A pod running an image of a repository no item names, or
 * a digest the scan never read of a listed reference (a tag rebuilt upstream), is no deploy's, and waits for nothing.
 */
export function settles(row: Row, listed: ReadonlySet<string>): boolean {
  return (
    row.row === 'not-running' || (row.row === 'unlisted-image' && listed.has(parseReference(row.image).repository))
  );
}

/** What the rows a pass waits on are, in the words of its log: `the cluster ${words}, so the day is read again …`. */
export function settlingWords(rows: Row[]): string {
  const pins = rows.filter((row) => row.row === 'not-running').length;
  const images = rows.length - pins;
  return [
    pins && `does not run ${pins === 1 ? 'a pin' : `${pins} pins`} yet`,
    images && `runs ${images === 1 ? 'an image' : `${images} images`} the scan's list does not have yet`,
  ]
    .filter(Boolean)
    .join(', and ');
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class PatchingSense {
  readonly #sql: Sql;
  readonly #events: EventWriter;
  readonly #outbox: Outbox | undefined;
  readonly #senses: Senses;
  readonly #repositories: readonly string[];
  readonly #log: Logger;
  readonly #now: () => Date;
  /** How many passes in a row the worker's door has refused. */
  #refused = 0;
  /**
   * Each row that may settle (`settles`) the last day does not have, by its key, and when this sense first read it: the day waits
   * while any has stood less than `SETTLED_MS`. A row that goes is forgotten, and one that comes back stands anew; a
   * pass that fails or is refused before it compares changes nothing here, so its row has stood since it was first
   * read, neither anew nor sooner. A sense restarted holds each from its own first read, so a pass waits only while
   * the store's last day is younger than `KEEP_DAY_HOURS`: restarts hold a day no longer than that, and never the day
   * that says the sense still reads. With no day in the store there is nothing to wait by.
   */
  readonly #held = new Map<string, number>();

  constructor({ sql, events, outbox, senses, repositories, log, now = () => new Date() }: SenseOptions) {
    // A day holds one or two repositories (`patching.read`): more could never be appended, so it would never read.
    if (repositories.length < 1 || repositories.length > 2)
      throw new Error(`The sense reads one or two repositories, not ${repositories.length}`);
    // Each once, and each owner/name, or every day would fail the schema, or every read GitHub.
    if (new Set(repositories).size !== repositories.length || repositories.some((r) => !/^[\w.-]+\/[\w.-]+$/.test(r)))
      throw new Error(`The sense reads each repository once, as owner/name: ${repositories.join(', ')}`);
    this.#sql = sql;
    this.#events = events;
    this.#outbox = outbox;
    this.#senses = senses;
    this.#repositories = repositories;
    this.#log = log;
    this.#now = now;
  }

  async pass(): Promise<Pass> {
    // Refused passes count only in a row: any other pass starts the count again.
    let result: Pass;
    try {
      result = await this.#pass();
    } catch (error) {
      // The store refused the connection, as a new pod's are until the network policy admits it: taken again shortly,
      // as the worker's door is.
      if (!refused(error) || this.#refused + 1 >= MOST_REFUSED) {
        this.#refused = 0;
        throw error;
      }
      this.#refused++;
      const why = [`the store: ${message(error)}`];
      this.#log.info({ why }, 'patching: the store refused the connection, so the day is read again shortly');
      return { pass: 'refused', why };
    }
    if (result.pass !== 'refused') this.#refused = 0;
    return result;
  }

  async #pass(): Promise<Pass> {
    if ((await storeKind(this.#sql)) === 'sample') return { pass: 'not-real' };
    const asked: { what: string; worker?: true; read: () => Promise<unknown> }[] = [
      ...this.#repositories.flatMap((repo) => [
        { what: `the moves of ${repo}`, worker: true as const, read: () => this.#senses.moves(repo) },
        {
          what: `the pull requests of ${repo}`,
          worker: true as const,
          read: async () => {
            const read = await this.#senses.pulls(repo);
            if (read.repository !== repo) throw new Error(`the worker answered for ${read.repository}`);
            return read.pulls;
          },
        },
      ]),
      { what: "the cluster's pods", read: () => this.#senses.running() },
    ];
    const answers = await Promise.allSettled(asked.map(({ read }) => read()));
    const failed = answers.flatMap((answer, i) =>
      answer.status === 'rejected' ? [`${asked[i]?.what}: ${message(answer.reason)}`] : [],
    );
    // The worker's door refused every read that failed: it is starting, so the pass is taken again shortly, a few times
    // in a row, before it is a failure. A refusal of the cluster's own read is a failure at once.
    const doorRefused =
      failed.length > 0 &&
      answers.every(
        (answer, i) =>
          answer.status === 'fulfilled' || (asked[i]?.worker && (refused(answer.reason) || unread(answer.reason))),
      );
    if (doorRefused && this.#refused + 1 < MOST_REFUSED) {
      this.#refused++;
      this.#log.info(
        { why: failed },
        "patching: the GitHub worker's door refused the connection, so the day is read again shortly",
      );
      return { pass: 'refused', why: failed };
    }
    if (failed.length) {
      const why = doorRefused ? `, refused by the GitHub worker's door ${MOST_REFUSED} times in a row` : '';
      this.#log.error({ failed }, `patching: ${failed.length} of the reads failed${why}, so the day is not appended`);
      return { pass: 'failed', failed };
    }
    const values = answers.map((answer) => (answer as PromiseFulfilledResult<unknown>).value);
    const reads: RepositoryRead[] = this.#repositories.map((_, i) => ({
      moves: values[2 * i] as Moves,
      pulls: values[2 * i + 1] as PatchPull[],
    }));
    const containers = values.at(-1) as RunningContainer[];

    const lists = reads.map(({ moves }) => ({ repository: moves.repository, scanned: scannedOf(moves) }));
    // With a repository's list missing, every image of it would look unlisted: no rows rather than wrong ones.
    const compared = lists.every((list) => list.scanned.length > 0);
    if (!compared)
      this.#log.warn(
        { without: lists.filter((l) => !l.scanned.length).map((l) => l.repository) },
        'patching: a scan wrote no list of what it read, so the cluster is not compared with it',
      );
    const now = this.#now();
    const day = dayOf(reads, containers.length, compared ? compare(containers, lists) : null, now);

    const last = await this.#last();
    // A day unchanged is appended again once the last is `KEEP_DAY_HOURS` old, so a quiet day reads apart from a
    // sense that stopped.
    const kept = now.getTime() - (last?.at ?? 0) < KEEP_DAY_HOURS * 3_600_000;
    const unchanged = sameDay(day, last?.day ?? null) && kept;
    // A row of a rollout or a scan in flight, new since the last day: the day waits until each has stood half an hour,
    // and never past the age at which a day is appended whatever it says.
    const had = new Set((last?.day.rows ?? []).map(rowKey));
    const listed = new Set(
      lists.flatMap(({ scanned }) => scanned.map((image) => parseReference(image.image).repository)),
    );
    const freshRows = day.rows.filter((row) => settles(row, listed) && !had.has(rowKey(row)));
    const fresh = freshRows.map(rowKey);
    for (const key of [...this.#held.keys()]) if (!fresh.includes(key)) this.#held.delete(key);
    for (const key of fresh) if (!this.#held.has(key)) this.#held.set(key, now.getTime());
    const newest = Math.max(...this.#held.values());
    const settling = last !== null && kept && fresh.length > 0 && now.getTime() - newest < SETTLED_MS;
    if (settling)
      this.#log.info(
        { rows: fresh, stood: Math.floor((now.getTime() - newest) / 60_000), of: SETTLED_MS / 60_000 },
        `patching: the cluster ${settlingWords(freshRows)}, so the day is read again in ${SETTLING_MS / 60_000} minutes`,
      );
    else if (!unchanged) await this.#events.append(dayEvent(day, now));
    // Every pass that reads sends, the day changed or not: the same send has the same id, and the inbox keeps the first,
    // so a sense restarted sends nothing twice, and a send that failed goes again at the next pass.
    const unsent = await this.#send(reads.map((read) => read.moves));
    if (unsent.length) {
      const appended = settling ? 'the day waiting' : unchanged ? 'the day unchanged' : 'the day appended';
      // The store refused the connection, as a new pod's are until the network policy admits it: sent again shortly.
      if (unsent.every((u) => u.refused) && this.#refused + 1 < MOST_REFUSED) {
        this.#refused++;
        const why = unsent.map((u) => u.why);
        this.#log.info({ why }, `patching: the store refused the moves' sends, ${appended}, so they go again shortly`);
        return { pass: 'refused', why };
      }
      const failed = unsent.map((u) => u.why);
      this.#log.error({ failed }, `patching: ${failed.length} of the moves were not sent to triage, ${appended}`);
      return { pass: 'failed', failed };
    }
    if (settling) return { pass: 'settling', rows: fresh };
    return unchanged ? { pass: 'unchanged', day } : { pass: 'appended', day };
  }

  /**
   * Sends each repository's moves for the line to triage (`sends.ts`), says each it could not make a signal of, and
   * returns each send that failed, and whether the store refused the connection.
   */
  async #send(all: Moves[]): Promise<{ why: string; refused: boolean }[]> {
    const outbox = this.#outbox;
    if (!outbox) return [];
    const failed: { why: string; refused: boolean }[] = [];
    let sent = 0;
    for (const moves of all) {
      const { sends, skipped } = sendsOf(moves, moves.file?.judged ?? moves.run.updatedAt);
      if (skipped.length)
        this.#log.warn({ repository: moves.repository, skipped }, 'patching: moves for the line not sent whole');
      for (const { id, signal } of sends) {
        try {
          await outbox.send(signal, id);
          sent++;
        } catch (error) {
          failed.push({ why: `a move of ${moves.repository} to triage: ${message(error)}`, refused: refused(error) });
        }
      }
    }
    if (sent) this.#log.info({ sent }, 'patching: the moves for the line sent to triage');
    return failed;
  }

  /** The last day appended, and when, which the sense's role alone appends and reads. */
  async #last(): Promise<{ day: Day; at: number } | null> {
    const [row] = await this.#sql<{ type: string; version: number; payload: unknown; ts: Date }[]>`
      select type, version, payload, ts from events where type = 'patching.read' order by seq desc limit 1`;
    if (!row) return null;
    const read = upcast(row);
    if (!read.ok) throw new Error(`The last patching.read is version ${row.version}, newer than this sense's`);
    return { day: read.event.payload as Day, at: row.ts.getTime() };
  }
}

/** The day's event, with a summary in a line. */
function dayEvent(day: Day, now: Date): NewEvent<'patching.read'> {
  const moves = day.repositories.map((r) => `${r.moves.length} in ${r.repository.split('/')[1]}`).join(', ');
  const rows = day.compared
    ? day.rows.length
      ? `; ${day.rows.length} ${day.rows.length === 1 ? 'thing' : 'things'} the cluster runs that the list does not say`
      : '; the cluster runs what the list says'
    : '; the cluster not compared';
  return {
    id: crypto.randomUUID(),
    ts: now.toISOString(),
    work_item: null,
    type: 'patching.read',
    version: VERSIONS['patching.read'],
    actor: 'factory',
    summary: `The day's moves: ${moves}${rows}`,
    payload: day,
    artifacts: [],
  };
}
