/**
 * The public stream over a backlog many times what a socket holds: all of it arrives on one connection, events
 * appended meanwhile after it, and a browser that takes nothing is cut off.
 */
import { createServer, type Server } from 'node:http';
import { connect } from 'node:net';
import type { RawEvent } from '@software-factory/events';
import { streamEvents } from '@software-factory/store';
import { listenLocal } from '@software-factory/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { Feed } from '../src/feed.ts';
import { resumeFrom, stream } from '../src/stream.ts';

// Each a few kilobytes: 500 of them, a page of the stream's reads, are 2 MB.
const BYTES = 4000;
const events = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => ({
    event: {
      id: crypto.randomUUID(),
      seq: from + i,
      ts: new Date().toISOString(),
      work_item: null,
      type: 'work-item.summarised',
      version: 1,
      actor: 'planner',
      summary: `Event ${from + i}`,
      payload: { padding: 'x'.repeat(BYTES) },
      artifacts: [],
    } as RawEvent & { seq: number },
    appendedAt: Date.now(),
  }));

let server: Server | undefined;
let port = 0;
const serve = async (feed: Feed, stalledMs?: number) => {
  server = createServer((req, res) =>
    stream(
      feed,
      req,
      res,
      resumeFrom(req, new URL(req.url ?? '/', 'http://console')),
      stalledMs === undefined ? {} : { stalledMs },
    ),
  );
  const listening = await listenLocal(server);
  port = listening.port;
  return listening.url;
};
afterEach(() => {
  server?.closeAllConnections();
  return new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
});

/** Reads one connection until it has `last`, with every ID it was sent; fails if the stream closes first. */
async function idsTo(url: string, after: number, last: number, meanwhile?: (seen: number) => void): Promise<number[]> {
  const res = await fetch(`${url}/?after=0`, { headers: after ? { 'last-event-id': String(after) } : {} });
  const reader = res.body?.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let ids: number[] = [];
  while (ids.at(-1) !== last) {
    const chunk = await reader?.read();
    // A stream that closes here was cut: the browser would be left to ask again.
    expect(chunk?.done, `closed after ${ids.at(-1) ?? after}, from ${after}`).toBe(false);
    text += decoder.decode(chunk?.value, { stream: true });
    const whole = text.lastIndexOf('\n\n');
    ids = ids.concat([...text.slice(0, whole + 1).matchAll(/^id: (\d+)$/gm)].map((id) => Number(id[1])));
    text = text.slice(whole + 1);
    meanwhile?.(ids.length);
  }
  await reader?.cancel();
  return ids;
}

describe('the public stream, of a backlog many times what a socket holds', () => {
  it('sends every event on one connection, from the first or from any event after', async () => {
    const feed = new Feed();
    feed.add(events(1, 1200));
    const url = await serve(feed);
    for (const after of [0, 100, 600, 699]) {
      const ids = await idsTo(url, after, 1200);
      expect(ids).toEqual(Array.from({ length: 1200 - after }, (_, i) => after + 1 + i));
    }
    await expect.poll(() => feed.subscribers).toBe(0);
  });

  it('sends an event appended while the backlog goes out after it, once', async () => {
    const feed = new Feed();
    feed.add(events(1, 1200));
    const url = await serve(feed);
    let appended = false;
    const ids = await idsTo(url, 0, 1203, (seen) => {
      if (appended || seen === 0) return;
      appended = true;
      feed.add(events(1201, 1203));
    });
    expect(ids).toEqual(Array.from({ length: 1203 }, (_, i) => i + 1));
  });

  it('cuts off a browser that takes nothing', async () => {
    const feed = new Feed();
    // More than this machine's sockets hold between them, so the server is left waiting.
    feed.add(events(1, 6000));
    await serve(feed, 300);
    const socket = connect(port, '127.0.0.1');
    socket.on('error', () => {});
    // It reads nothing, so it never learns it was cut off: the feed says when the server let go.
    socket.pause();
    socket.write('GET /?after=0 HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n');
    await expect.poll(() => feed.subscribers).toBe(1);
    await expect.poll(() => feed.subscribers, { timeout: 5000 }).toBe(0);
    socket.destroy();
  });

  it('sends a large event whole, with nothing else written inside it', async () => {
    const feed = new Feed();
    feed.add(
      events(1, 3).map((each) => ({ ...each, event: { ...each.event, payload: { padding: 'x'.repeat(1 << 20) } } })),
    );
    server = createServer((req, res) => stream(feed, req, res, 0, { heartbeatMs: 1 }));
    const res = await fetch((await listenLocal(server)).url);
    const reader = res.body?.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const data = () =>
      [...text.matchAll(/^data: (.*)\n\n/gm)].map(([, json]) => JSON.parse(json ?? '') as { seq?: number });
    while (!text.includes('\nid: 3\ndata: ') || !text.endsWith('\n\n') || data().filter((d) => d.seq).length < 3) {
      const chunk = await reader?.read();
      expect(chunk?.done).toBe(false);
      text += decoder.decode(chunk?.value, { stream: true });
    }
    await reader?.cancel();
    expect(data().flatMap((d) => d.seq ?? [])).toEqual([1, 2, 3]);
  });

  it('waits for a browser that reads slowly, however large the event', async () => {
    const feed = new Feed();
    // Events far larger than the socket takes in the time a stalled browser is given.
    feed.add(
      events(1, 5).map((each) => ({ ...each, event: { ...each.event, payload: { padding: 'x'.repeat(4 << 20) } } })),
    );
    await serve(feed, 1000);
    const socket = connect(port, '127.0.0.1');
    socket.on('error', () => {});
    socket.pause();
    socket.write('GET /?after=0 HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n');
    await expect.poll(() => feed.subscribers).toBe(1);
    // A little every 50 ms: each event takes it three times as long as a browser taking nothing is waited for.
    const reading = setInterval(() => socket.read(), 50);
    await new Promise((resolve) => setTimeout(resolve, 4000));
    clearInterval(reading);
    expect(feed.subscribers).toBe(1);
    socket.destroy();
  });
});

describe('a stream woken as its read ends', () => {
  // How many microtasks after the read that found no more the next event is appended: one of them falls between the
  // loop's last look and its end.
  for (const depth of [0, 1, 2, 3, 4, 5, 6]) {
    it(`sends an event appended ${depth} microtasks after its last read`, async () => {
      const held = [{ seq: 1, json: '{}' }];
      let late = false;
      server = createServer((req, res) => {
        const stream = streamEvents(req, res, {
          after: 0,
          read: (after) => {
            const page = held.filter((event) => event.seq > after);
            if (!late && page.length === 0) {
              late = true;
              const append = (left: number): void => {
                if (left > 0) {
                  queueMicrotask(() => append(left - 1));
                  return;
                }
                held.push({ seq: 2, json: '{}' });
                stream.wake();
              };
              append(depth);
            }
            return page;
          },
          cacheControl: 'no-cache',
          log: { info: () => {}, warn: () => {}, error: () => {} },
        });
        // An append that wakes it once more, so the first read that finds nothing is not the stream's first.
        setTimeout(() => stream.wake(), 20);
      });
      const { url } = await listenLocal(server);
      expect(await idsTo(url, 0, 2)).toEqual([1, 2]);
    });
  }
});

describe('a stream ended while a large event goes out', () => {
  const ended = 'event: ended\ndata: {"why":"stopping"}\n\n';
  /** A stream of one event far larger than a socket takes at once, ended a moment into it; what the browser got. */
  const endedWithin = async (whole: boolean): Promise<string> => {
    const json = JSON.stringify({ seq: 1, padding: 'x'.repeat(8 << 20) });
    server = createServer((req, res) => {
      const stream = streamEvents(req, res, {
        after: 0,
        read: (after) => (after < 1 ? [{ seq: 1, json }] : []),
        cacheControl: 'no-cache',
        log: { info: () => {}, warn: () => {}, error: () => {} },
      });
      setTimeout(() => stream.end('stopping', ended, whole), 20);
    });
    const { url } = await listenLocal(server);
    const res = await fetch(url);
    // Nothing is read until the stream has been ended, so the event is still going out when it is.
    await new Promise((resolve) => setTimeout(resolve, 100));
    return res.text().catch(() => 'cut');
  };

  it('is cut at once, as a session that ended must be', async () => {
    expect(await endedWithin(false)).toBe('cut');
  });

  it('sends the event whole and then says why, when asked to, as a service that is stopping does', async () => {
    const text = await endedWithin(true);
    expect(text.endsWith(`\n\n${ended}`)).toBe(true);
    const [, data] = /^id: 1\ndata: (.*)\n\n/m.exec(text) ?? [];
    expect((JSON.parse(data ?? '{}') as { padding: string }).padding).toHaveLength(8 << 20);
    expect(text.match(/^event: /gm)).toHaveLength(1);
  });
});
