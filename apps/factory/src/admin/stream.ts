/**
 * The full events, live, to Martin's session alone: the public stream's twin (`apps/console/src/stream.ts`), with
 * each event whole rather than its public view. Both are the store's one stream (`packages/store/src/stream.ts`),
 * which paces, resumes and logs them; this one reads the full events, which only the admin service's role may.
 *
 * The session is checked again every few seconds, and the stream closes as soon as it is signed out, revoked or
 * expired: at once when this service ends it, and at the next check when `factory admin enrol --revoke-others` does,
 * or its hour runs out. It says why before it closes; the browser's next try is refused, and it stays closed.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { listen, readFull, resumeFrom, streamEvents } from '@software-factory/store';
import type { Sql } from 'postgres';
import type { Logger } from '../log.ts';
import type { AdminStore } from './store.ts';

export { resumeFrom };

/** How often an open stream checks its session is still live. */
export const RECHECK_MS = 5_000;

interface Open {
  session: string;
  /** Closes it, saying why: at once, or, when `whole`, after the event it is sending. */
  close(why: string, whole?: boolean): void;
}

/** Every full-event stream this service has open, told of each append through one LISTEN. */
export class FullEvents {
  readonly #sql: Sql;
  readonly #store: AdminStore;
  readonly #log: Logger;
  readonly #recheckMs: number;
  readonly #stalledMs: number | undefined;
  readonly #open = new Set<Open>();
  readonly #listeners = new Set<() => void>();
  #unlisten: (() => Promise<void>) | undefined;
  #stopped = false;

  constructor(sql: Sql, store: AdminStore, log: Logger, recheckMs = RECHECK_MS, stalledMs?: number) {
    this.#sql = sql;
    this.#store = store;
    this.#log = log;
    this.#recheckMs = recheckMs;
    this.#stalledMs = stalledMs;
  }

  /** Starts listening for appends. */
  async start(): Promise<void> {
    const wake = () => {
      for (const listener of this.#listeners) listener();
    };
    const { unlisten } = await listen(this.#sql, wake, wake);
    this.#unlisten = unlisten;
  }

  /**
   * Closes every stream, saying the service is stopping, and stops listening. A stream within an event sends it
   * whole first, so the browser hears why and opens its stream again at once, on the pod that replaces this one,
   * rather than finding the connection cut. It opens no stream after this (`stopped`).
   */
  async stop(): Promise<void> {
    this.#stopped = true;
    for (const open of [...this.#open]) open.close('stopping', true);
    await this.#unlisten?.();
  }

  /** Whether it has stopped: a stream opened now would hear of no append, and never be closed. */
  get stopped(): boolean {
    return this.#stopped;
  }

  /** Closes each stream of the sessions given, or of every session, saying why. */
  end(why: 'signed-out' | 'revoked', sessions?: readonly string[]): void {
    for (const open of [...this.#open]) if (!sessions || sessions.includes(open.session)) open.close(why);
  }

  get open(): number {
    return this.#open.size;
  }

  /** Streams every full event after `after` to a live session's browser, then each as it is appended. */
  stream(req: IncomingMessage, res: ServerResponse, session: string, after: number): void {
    const stream = streamEvents(req, res, {
      after,
      read: async (last, limit) =>
        (await readFull(this.#sql, last, { limit })).map(({ event }) => ({
          seq: event.seq,
          json: JSON.stringify(event),
        })),
      cacheControl: 'no-store, no-transform',
      log: this.#log,
      ...(this.#stalledMs !== undefined && { stalledMs: this.#stalledMs }),
      onEnd: () => {
        clearInterval(recheck);
        this.#listeners.delete(stream.wake);
        this.#open.delete(open);
      },
    });
    const open: Open = {
      session,
      close: (why, whole) => stream.end(why, `event: ended\ndata: ${JSON.stringify({ why })}\n\n`, whole),
    };
    const recheck = setInterval(() => {
      this.#store.session(session).then(
        (live) => {
          if (!live) open.close('ended');
        },
        (error: unknown) => {
          // A session that cannot be checked is not believed.
          this.#log.error({ err: error }, 'could not check a full-event stream’s session');
          open.close('unchecked');
        },
      );
    }, this.#recheckMs);
    this.#open.add(open);
    this.#listeners.add(stream.wake);
  }
}
