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
 * a write the socket cannot take waits for it to drain, and a large event goes 64 KB at a time; a browser that has not
 * taken what waits for it within 30 seconds is cut off, to resume from the last event it had. Each stream is logged as it ends: where it began, the last event it sent, how
 * many, and why it ended, as a warning when it was cut off.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

/** How many events a stream asks its caller for at a time. */
export const STREAM_PAGE = 500;
/** How long a browser may take to take what waits for it, 64 KB of an event at most, before it is cut off. */
export const STALLED_MS = 30_000;
const HEARTBEAT_MS = 15_000;
/** The most of one event handed to the socket at a time. */
const PIECE_BYTES = 64 * 1024;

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
  /**
   * Ends the stream, with a last message if it is still open, and why for the log. Within an event, the stream is cut
   * at once, unless `whole`: then the event in hand goes out first, and the last message after it, so the browser
   * hears it, and a browser that takes nothing is still cut off.
   */
  end(why: string, last?: string, whole?: boolean): void;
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

  // Part of an event is written and the rest is not: nothing else may be written until it is.
  let within = false;
  let waiting = '';
  // Asked to end within an event, once it is whole: its last words, which nothing but that event goes before.
  let closing: string | undefined;
  let closes = false;
  /**
   * Writes one message, waiting for the socket to take it. A large one goes a piece at a time, so that a browser on
   * a slow connection is waited for as long as it takes each piece in time, however large the event.
   */
  const write = async (message: string): Promise<void> => {
    if (Buffer.byteLength(message) <= PIECE_BYTES) {
      if (!res.write(message)) await drained();
      return;
    }
    const bytes = Buffer.from(message);
    within = true;
    try {
      for (let at = 0; at < bytes.length && !gone(); at += PIECE_BYTES) {
        if (!res.write(bytes.subarray(at, at + PIECE_BYTES))) await drained();
      }
    } finally {
      within = false;
      if (waiting && !gone() && !closes) res.write(waiting);
      waiting = '';
    }
  };

  let reading: Promise<void> | undefined;
  let again = false;
  // One read at a time, and one more if the caller said there was more meanwhile.
  const wake = (): void => {
    if (gone()) return;
    if (reading) {
      again = true;
      return;
    }
    again = false;
    reading = (async () => {
      do {
        again = false;
        for (;;) {
          if (gone()) return;
          const page = await read(last, STREAM_PAGE);
          for (const event of page) {
            if (gone()) return;
            if (event.seq <= last) continue;
            await write(`id: ${event.seq}\ndata: ${event.json}\n\n`);
            // Cut off or closed meanwhile: the event may not have arrived whole, and is not counted as sent.
            if (gone()) return;
            last = event.seq;
            sent++;
            onSent?.(event);
            // Asked to end while this event went out: whole now, and counted, it is the last, before the last words.
            if (closes) {
              res.end(closing);
              return;
            }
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
        // Woken after the loop last looked and before this ran: that one is read now, not at the next append.
        if (again) wake();
      });
  };

  const heartbeat = setInterval(() => {
    // Not within an event: one going out a piece at a time keeps the connection open by itself.
    if (!gone() && !within) res.write(': still here\n\n');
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
      if (gone()) return;
      if (within) waiting += message;
      else res.write(message);
    },
    end: (reason, lastWords, whole = false) => {
      if (!gone()) {
        why = reason;
        if (within && whole) {
          // The event in hand goes out first: the stream ends, and is logged, as its last piece is taken.
          closing = lastWords;
          closes = true;
          return;
        }
        // Within an event its last words would be read as part of it, so it is cut instead: the browser asks again.
        if (within) res.destroy();
        else res.end(lastWords);
      }
      cleanUp();
    },
  };
}
