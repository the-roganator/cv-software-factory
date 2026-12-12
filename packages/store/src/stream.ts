/**
 * Events to one browser as server-sent events: every event after the one it last had, then each new one as the caller
 * says there is more. Both streams are this one, the console's public events and the admin service's full ones
 * (`apps/console/src/stream.ts`, `apps/factory/src/admin/stream.ts`). It reads nothing itself: each caller gives it
 * its own `read`, so what a stream can send is what its caller can read, and nothing else.
 *
 * Each event goes out with its seq as its ID. A browser that loses the connection reconnects on its own with
 * `Last-Event-ID`, and gets every event it missed, once. A comment every 15 seconds keeps an idle connection open
 * through proxies.
 *
 * Events are written no faster than the browser takes them. A store's history is many times what a socket holds, so
 * a write the socket cannot take waits for it to drain; a browser that takes nothing for 30 seconds is cut off, to
 * resume from the last event it had. Each stream is logged as it ends: where it began, the last event it sent, how
 * many, and why it ended, as a warning when it was cut off.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

/** How many events a stream asks its caller for at a time. */
export const STREAM_PAGE = 500;
/** How long a browser may take nothing of what waits for it before it is cut off. */
export const STALLED_MS = 30_000;
const HEARTBEAT_MS = 15_000;

export interface StreamedEvent {
  seq: number;
  /** The event as JSON, as the browser is to have it. */
  json: string;
}

/** As much of a pino logger as a stream uses. */
export interface StreamLog {
  info(fields: object, message: string): void;
  warn(fields: object, message: string): void;
  error(fields: object, message: string): void;
}

export interface StreamOptions<E extends StreamedEvent> {
  /** The last event the browser has. */
  after: number;
  /** The next events after a seq, in order, at most `limit`: fewer when there are no more. */
  read(after: number, limit: number): E[] | Promise<E[]>;
  cacheControl: string;
  /** A message to send before any event. */
  first?: string;
  log: StreamLog;
  heartbeatMs?: number;
  stalledMs?: number;
  /** Called with each event as it is written. */
  onSent?(event: E): void;
  /** Called once, when the stream has ended, whoever ended it. */
  onEnd?(): void;
}

export interface EventStream {
  /** There may be more to read. */
  wake(): void;
  /** Sends a message that is not an event, between events. */
  say(message: string): void;
  /** Ends the stream, with a last message if it is still open, and why for the log. */
  end(why: string, last?: string): void;
}

/** Where a browser resumes: the ID of the last event it had, or `?after=` on its first connection. */
export function resumeFrom(req: IncomingMessage, url: URL): number {
  const value = req.headers['last-event-id'] ?? url.searchParams.get('after') ?? '0';
  const seq = Number(Array.isArray(value) ? value[0] : value);
  return Number.isSafeInteger(seq) && seq >= 0 ? seq : 0;
}

export function streamEvents<E extends StreamedEvent>(
  req: IncomingMessage,
  res: ServerResponse,
  {
    after,
    read,
    cacheControl,
    first = '',
    log,
    heartbeatMs = HEARTBEAT_MS,
    stalledMs = STALLED_MS,
    onSent,
    onEnd,
  }: StreamOptions<E>,
): EventStream {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': cacheControl,
    connection: 'keep-alive',
    // Tells a buffering proxy (nginx, for one) to pass each event straight on.
    'x-accel-buffering': 'no',
  });
  res.write(`retry: 2000\n\n${first}`);

  // Ended by the caller, or by the browser: nothing more may be written, though a read may still be in flight.
  let ended = false;
  const gone = () => ended || res.destroyed || res.writableEnded;
  let last = after;
  let sent = 0;
  const opened = Date.now();
  // Why the stream ended, for the log: the browser left, unless something here ended it first.
  let why = 'browser';

  /** Resolves when the socket has taken what was written, or the stream has closed. */
  const drained = () =>
    new Promise<void>((resolve) => {
      const stalled = setTimeout(() => {
        why = 'stalled';
        res.destroy();
      }, stalledMs);
      const done = () => {
        clearTimeout(stalled);
        res.off('drain', done);
        res.off('close', done);
        resolve();
      };
      res.once('drain', done);
      res.once('close', done);
    });

  let reading: Promise<void> | undefined;
  let again = false;
  // One read at a time, and one more if the caller said there was more meanwhile.
  const wake = (): void => {
    if (gone()) return;
    if (reading) {
      again = true;
      return;
    }
    reading = (async () => {
      do {
        again = false;
        for (;;) {
          if (gone()) return;
          const page = await read(last, STREAM_PAGE);
          for (const event of page) {
            if (gone()) return;
            if (event.seq <= last) continue;
            last = event.seq;
            sent++;
            const taken = res.write(`id: ${event.seq}\ndata: ${event.json}\n\n`);
            onSent?.(event);
            if (!taken) await drained();
          }
          if (page.length < STREAM_PAGE) break;
        }
      } while (again);
    })()
      .catch((error: unknown) => {
        log.error({ err: error }, 'could not read the events for a stream');
        why = 'failed';
        res.destroy();
      })
      .finally(() => {
        reading = undefined;
      });
  };

  const heartbeat = setInterval(() => {
    if (!gone()) res.write(': still here\n\n');
  }, heartbeatMs);
  const cleanUp = () => {
    if (ended) return;
    ended = true;
    clearInterval(heartbeat);
    const fields = { after, last, sent, ms: Date.now() - opened, why };
    if (why === 'stalled') log.warn(fields, 'an event stream’s browser took nothing, and was cut off');
    else log.info(fields, 'an event stream ended');
    onEnd?.();
  };
  res.once('close', cleanUp);
  req.once('aborted', () => res.destroy());
  wake();

  return {
    wake,
    say: (message) => {
      if (!gone()) res.write(message);
    },
    end: (reason, lastWords) => {
      if (!gone()) {
        why = reason;
        res.end(lastWords);
      }
      cleanUp();
    },
  };
}
