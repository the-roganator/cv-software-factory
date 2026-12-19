/**
 * A host that does not answer as it should (model.ts's `Fault`): every handler of the world is wrapped here, so a
 * scenario makes any host stop answering, or answer 5xx, 429 or a 403 that says to wait, for every request or for a
 * path, until cleared or for a number of requests, whatever the host is.
 */
import type { HostHandler } from '../ports.ts';
import type { Fault } from './model.ts';
import { NoAnswer, type World } from './world.ts';

/** The fault that answers a request to a host now, if any, counting it against the fault's `times`. */
export function faultFor(world: World, host: string, path: string): Fault | undefined {
  const fault = world.data.faults.find(
    (each) => each.host === host && (each.path === undefined || path.startsWith(each.path)),
  );
  if (!fault) return undefined;
  if (fault.times !== undefined) {
    fault.times -= 1;
    if (fault.times <= 0) world.data.faults = world.data.faults.filter((each) => each !== fault);
  }
  return fault;
}

/** A host's handler behind the world's faults. */
export function faulted(world: World, host: string, handler: HostHandler): HostHandler {
  return async (request) => {
    const fault = faultFor(world, host, new URL(request.url).pathname);
    if (!fault) return handler(request);
    if (fault.answer === 'none') throw new NoAnswer(host);
    return new Response(request.method === 'HEAD' ? null : (fault.answer.body ?? `${fault.answer.status}\n`), {
      status: fault.answer.status,
      headers: fault.answer.headers ?? {},
    });
  };
}

/** The faults a scenario stages, by what they stand for. */
export const FAULTS = {
  /** No answer at all: the connection drops. */
  none: (host: string, path?: string): Fault => ({ host, ...(path ? { path } : {}), answer: 'none' }),
  /** A failure of the host's own. */
  serverError: (host: string, path?: string, status = 503): Fault => ({
    host,
    ...(path ? { path } : {}),
    answer: { status, body: status === 503 ? 'Service Unavailable' : 'Internal Server Error' },
  }),
  /** A limit on requests: 429, with a time to come back. */
  tooMany: (host: string, path?: string): Fault => ({
    host,
    ...(path ? { path } : {}),
    answer: {
      status: 429,
      headers: { 'retry-after': '60', 'content-type': 'application/json' },
      body: JSON.stringify({
        errors: [{ code: 'TOOMANYREQUESTS', message: 'You have reached your pull rate limit.' }],
      }),
    },
  }),
  /** A 403 that says to wait, as GitHub's API's rate limit does: none of its allowance left. */
  rateLimited: (host: string, path?: string): Fault => ({
    host,
    ...(path ? { path } : {}),
    answer: {
      status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-limit': '60', 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'API rate limit exceeded.' }),
    },
  }),
} as const;
