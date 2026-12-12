/**
 * The first read of the public events, begun before the rest of the page's script has arrived: the two download side
 * by side, and the first view has its events half a second sooner on a phone. The build gives this module a file of
 * its own and a script element ahead of the entry's (vite.config.ts), and `source.ts` imports the same module, so the
 * page asks once in every browser. A `<link rel="preload" as="fetch">` did the same in Chrome alone: Safari matches no
 * such preload to a `fetch`, and asked twice.
 */

/** Whether the page reads this server's events; a recording's reads a log folder (`origin` in `source.ts`). */
const live = !document.querySelector('meta[name="sf-events"]')?.getAttribute('content')?.startsWith('log:');

let first: Promise<Response> | undefined = live ? fetch('/api/events?after=0') : undefined;
// A read nobody takes, or that fails before anybody has, is not an error of the page's.
first?.catch(() => {});

/** The first read, once: whoever asks again (a retry, a return from the full events) reads for themselves. */
export function firstRead(): Promise<Response> | undefined {
  const read = first;
  first = undefined;
  return read;
}
