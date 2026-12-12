/**
 * Server-sent events: every public event after the one a client last had, then each new one as it is appended. It is
 * the store's one stream (`packages/store/src/stream.ts`), which paces, resumes and logs it, reading the feed: the
 * public events, which are all this server holds.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { metrics } from '@opentelemetry/api';
import { type StreamOptions as Options, resumeFrom, streamEvents } from '@software-factory/store';
import type { Feed, FeedEvent, StoreKind } from './feed.ts';
import { log } from './log.ts';

export { resumeFrom };

const meter = metrics.getMeter('console');
const clients = meter.createUpDownCounter('console.stream.clients', {
  description: 'Browsers connected to the event stream',
});
const sent = meter.createCounter('console.stream.events', { description: 'Events sent to browsers' });
// From 0, so the first event sent is counted: Prometheus's `rate` reads nothing into a series' first sample.
sent.add(0);
const delay = meter.createHistogram('console.stream.delay', {
  description: 'Time from an event being appended to the store to its being sent to a browser',
  unit: 's',
  advice: { explicitBucketBoundaries: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5] },
});

export type StreamOptions = Pick<Options<FeedEvent>, 'heartbeatMs' | 'stalledMs'>;

export function stream(
  feed: Feed,
  req: IncomingMessage,
  res: ServerResponse,
  after: number,
  options: StreamOptions = {},
): void {
  // What the store holds: not an event, so it goes as a message of its own kind, first.
  const kindOf = (kind: StoreKind) => `event: store\ndata: ${JSON.stringify({ kind })}\n\n`;
  const opened = Date.now();
  const events = streamEvents(req, res, {
    ...options,
    after,
    read: (last, limit) => feed.after(last, limit),
    cacheControl: 'no-cache, no-transform',
    first: kindOf(feed.kind),
    log,
    onSent: (event) => {
      sent.add(1);
      // Only events appended while the stream is open say how long delivery takes; the backlog is as old as it is.
      if (event.appendedAt >= opened) delay.record(Math.max(0, Date.now() - event.appendedAt) / 1000);
    },
    onEnd: () => {
      unsubscribe();
      unsubscribeKind();
      clients.add(-1);
    },
  });
  clients.add(1);
  // Each append wakes the stream, which reads the feed from the last event it sent: none falls between.
  const unsubscribe = feed.subscribe(events.wake);
  // And the kind again if the store learns what it holds while the stream is open (an empty store, marked by
  // `make real-store`).
  const unsubscribeKind = feed.onKind((kind) => events.say(kindOf(kind)));
}
