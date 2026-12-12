/**
 * The public stream over a backlog many times what a socket holds: all of it arrives on one connection, events
 * appended meanwhile after it, and a browser that takes nothing is cut off.
 */
import { createServer, type Server } from 'node:http';
import { connect } from 'node:net';
import type { RawEvent } from '@software-factory/events';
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
});
