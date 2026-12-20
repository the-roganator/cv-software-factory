/**
 * What every Node process the simulation starts loads first (`NODE_OPTIONS=--import <this file>`): the fakes put in
 * from outside, so the product's code runs as it is, reading no setting of the simulation's (README.md, "The rule it
 * keeps").
 *
 * - `fetch` sends every request to the gateway, with the URL it was meant for in `x-sim-url` and the run's token, and
 *   follows a redirect itself, so a fake's `Location` goes through the gateway too. A request to the gateway itself
 *   (a repository's hook, asking in the gateway's own form) goes as it is. With no gateway it refuses every call:
 *   there is no way to the network from here, ever. A timeout the caller set (`AbortSignal.timeout`) does not abandon
 *   such a request: the fakes answer at the virtual time it was asked, which stands still while it waits, so a timeout
 *   in real time would be the machine's slowness taken for the host's. Any other abort is the caller's, and is kept.
 * - `node:http` and `node:https` refuse a request to any host but this machine's loopback, as a fence for code that
 *   does not use `fetch`.
 * - `Date` reads the simulation's clock: the real time moved by `SIM_CLOCK_OFFSET_MS`, the virtual time less the real
 *   time as the process started. `Date.now()`, `new Date()` and `Date()` are moved; a date made from a value is not,
 *   nor timers, nor `performance`, which measure real durations.
 * - Node keeps what it compiles in `SIM_COMPILE_CACHE`, for the next process that loads the same module.
 *
 * It imports Node's own modules alone, as it runs in whatever process the simulation starts, from whatever directory.
 * The names below are `ports.ts`'s, copied, as importing that file would tie every product process to it; a test holds
 * them equal.
 */
import { createRequire, enableCompileCache, syncBuiltinESMExports } from 'node:module';

export const GATEWAY_VARIABLE = 'SIM_GATEWAY';
export const TOKEN_VARIABLE = 'SIM_TOKEN';
export const CLOCK_OFFSET_VARIABLE = 'SIM_CLOCK_OFFSET_MS';
export const COMPILE_CACHE_VARIABLE = 'SIM_COMPILE_CACHE';

// Node's own cache of the code it compiled, shared by the simulation's processes: the product's modules load as they
// would, only sooner, as Node checks every entry against the file's own bytes.
const compileCache = process.env[COMPILE_CACHE_VARIABLE];
if (compileCache) enableCompileCache(compileCache);
export const URL_HEADER = 'x-sim-url';
export const TOKEN_HEADER = 'x-sim-token';

const gateway = process.env[GATEWAY_VARIABLE];
const token = process.env[TOKEN_VARIABLE] ?? '';
const realFetch = globalThis.fetch;
const REDIRECTS = 20;
/** How long a request through the gateway may take in real time before it is given up as a fault of the simulation. */
const BACKSTOP_MS = 10 * 60_000;

/** One request as the gateway is sent it: the URL it was meant for, and what it carries, its body read once. */
interface Asked {
  url: string;
  method: string;
  headers: Headers;
  body: ArrayBuffer | undefined;
  signal: AbortSignal;
}

/** Whether an abort is a timeout's, as `AbortSignal.timeout` gives one, alone or through `AbortSignal.any`. */
const timedOut = (reason: unknown): boolean => (reason as { name?: unknown } | undefined)?.name === 'TimeoutError';

/**
 * The signal a request through the gateway goes with: the caller's aborts but a timeout's, and a backstop of its own,
 * whose reason says it is the simulation's, so a fake that never answers is not taken for a host that was slow.
 */
function unhurried(signal: AbortSignal): AbortSignal {
  const controller = new AbortController();
  const follow = () => {
    if (!timedOut(signal.reason)) controller.abort(signal.reason);
  };
  if (signal.aborted) follow();
  else signal.addEventListener('abort', follow, { once: true });
  const backstop = setTimeout(
    () => controller.abort(new Error(`simulation: the gateway gave no answer in ${BACKSTOP_MS / 60_000} minutes`)),
    BACKSTOP_MS,
  );
  backstop.unref();
  controller.signal.addEventListener('abort', () => clearTimeout(backstop), { once: true });
  return controller.signal;
}

/** Sends a request through the gateway, its URL in a header, and gives back the fake's answer, a redirect unfollowed. */
function viaGateway(asked: Asked, base: string): Promise<Response> {
  const headers = new Headers(asked.headers);
  headers.set(URL_HEADER, asked.url);
  headers.set(TOKEN_HEADER, token);
  const init: RequestInit = { method: asked.method, headers, redirect: 'manual', signal: asked.signal };
  if (asked.body !== undefined) init.body = asked.body;
  return realFetch(`${base}/`, init);
}

/** A response that says it came from the URL asked for, not from the gateway. */
function from(response: Response, url: string, redirected: boolean): Response {
  Object.defineProperty(response, 'url', { value: url });
  Object.defineProperty(response, 'redirected', { value: redirected });
  return response;
}

async function simulatedFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  if (!gateway) throw new TypeError('simulation: no gateway, so no network');
  const request = new Request(input, init);
  // The gateway itself, asked in its own form (a repository's hook, `x-sim-url` already set), is reached as it is.
  if (new URL(request.url).origin === new URL(gateway).origin) return realFetch(request);
  const mode = request.redirect;
  let asked: Asked = {
    url: request.url,
    method: request.method,
    headers: request.headers,
    body: request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.arrayBuffer(),
    signal: unhurried(request.signal),
  };
  for (let hop = 0; ; hop++) {
    const response = await viaGateway(asked, gateway);
    const location = response.headers.get('location');
    if (response.status < 300 || response.status > 399 || location === null || mode === 'manual') {
      return from(response, asked.url, hop > 0);
    }
    if (mode === 'error') throw new TypeError(`simulation: ${asked.url} redirected, and the request said not to`);
    if (hop >= REDIRECTS) throw new TypeError(`simulation: more than ${REDIRECTS} redirects from ${request.url}`);
    const url = new URL(location, asked.url).toString();
    const asGet =
      response.status === 303 || ((response.status === 301 || response.status === 302) && asked.method === 'POST');
    // As fetch does: a redirect to another origin takes no credentials there (GitHub's artifact link is one, to
    // storage that must not see the token), and one turned into a GET leaves its body's headers with its body.
    const headers = new Headers(asked.headers);
    if (new URL(url).origin !== new URL(asked.url).origin)
      for (const name of ['authorization', 'cookie', 'proxy-authorization']) headers.delete(name);
    if (asGet)
      for (const name of ['content-type', 'content-length', 'content-encoding', 'content-language', 'content-location'])
        headers.delete(name);
    asked = asGet ? { ...asked, url, headers, method: 'GET', body: undefined } : { ...asked, url, headers };
  }
}

globalThis.fetch = simulatedFetch as typeof fetch;

/** The hosts `node:http` and `node:https` may still reach: this machine's loopback, where only the simulation listens. */
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** The host an `http.request` or `http.get` call names, from a URL, a string or its options. */
function hostOf(args: unknown[]): string {
  const [first, second] = args;
  if (typeof first === 'string' || first instanceof URL) return new URL(first).hostname;
  const options = (first ?? (typeof second === 'object' ? second : undefined) ?? {}) as {
    hostname?: string;
    host?: string;
  };
  if (options.hostname) return options.hostname;
  if (options.host) return options.host.replace(/:\d+$/, '');
  return 'localhost';
}

const require = createRequire(import.meta.url);
for (const name of ['http', 'https'] as const) {
  const builtin = require(`node:${name}`) as Record<'request' | 'get', (...args: unknown[]) => unknown>;
  for (const method of ['request', 'get'] as const) {
    const real = builtin[method];
    builtin[method] = function fenced(this: unknown, ...args: unknown[]) {
      const host = hostOf(args);
      if (!LOOPBACK.has(host.toLowerCase())) {
        throw new Error(
          `simulation: a request to ${host} by node:${name} is refused: every request goes through fetch`,
        );
      }
      return real.apply(this, args);
    };
  }
}
syncBuiltinESMExports();

const offset = Number(process.env[CLOCK_OFFSET_VARIABLE] ?? 0);
if (Number.isFinite(offset) && offset !== 0) {
  const RealDate = Date;
  const now = () => RealDate.now() + offset;
  globalThis.Date = new Proxy(RealDate, {
    construct(target, args, newTarget) {
      return Reflect.construct(target, args.length === 0 ? [now()] : args, newTarget);
    },
    apply() {
      return new RealDate(now()).toString();
    },
    get(target, property, receiver) {
      if (property === 'now') return now;
      return Reflect.get(target, property, receiver);
    },
  });
}
