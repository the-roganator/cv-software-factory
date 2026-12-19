/**
 * A small api.github.com for the orchestrator's own tests, until the fake GitHub (`../../github/`) is joined: the App's
 * two calls (its installation, an installation token), and whatever routes a test adds, each answered from memory;
 * anything else is GitHub's 404. Every request is kept, with the time the simulation's clock gave it, so a test can
 * say what the worker asked and when.
 *
 * Beside it, `routed`: a `fetch` that hands each request to the handler for its host, and refuses any other host with
 * the gateway's 599 (`../../ports.ts`), so nothing a test runs can reach the network.
 */
import { generateKeyPairSync } from 'node:crypto';
import { type HostHandler, REFUSED_STATUS, type SimClock } from '../../ports.ts';
import type { SimApp } from '../needs.ts';

/** One request as the double saw it. */
export interface Seen {
  method: string;
  path: string;
  /** The clock's time when it came. */
  at: number;
  authorization: string | null;
  body: unknown;
}

type Route = (request: { method: string; path: string; body: unknown; url: URL }) => unknown | Promise<unknown>;

/** JSON as GitHub answers it. */
export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

export class GitHubDouble {
  readonly seen: Seen[] = [];
  readonly app: SimApp;
  readonly #routes: { method: string; path: RegExp; route: Route }[] = [];
  readonly #clock: SimClock;

  constructor(clock: SimClock, login = 'mrogan-software-factory[bot]') {
    this.#clock = clock;
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    this.app = {
      clientId: 'Iv1.simulation',
      privateKey: String(privateKey.export({ type: 'pkcs8', format: 'pem' })),
      login,
    };
    this.on('GET', /^\/repos\/[^/]+\/[^/]+\/installation$/, () => ({ id: 1 }));
    this.on('POST', /^\/app\/installations\/1\/access_tokens$/, () => ({
      token: `ghs_simulation_${this.seen.length}`,
      expires_at: new Date(this.#clock.now() + 3_600_000).toISOString(),
      permissions: { contents: 'write', pull_requests: 'write', issues: 'write', checks: 'write' },
    }));
  }

  /** Answers `method` on a path that matches (the path with its query) with what `route` returns, as JSON. */
  on(method: string, path: RegExp, route: Route): this {
    this.#routes.unshift({ method, path, route });
    return this;
  }

  /** The requests for paths that match. */
  asked(path: RegExp, method = 'GET'): Seen[] {
    return this.seen.filter((s) => s.method === method && path.test(s.path));
  }

  readonly handler: HostHandler = async (request) => {
    const url = new URL(request.url);
    const path = `${url.pathname}${url.search}`;
    const text = request.method === 'GET' || request.method === 'HEAD' ? '' : await request.text();
    const body = text ? (JSON.parse(text) as unknown) : undefined;
    this.seen.push({
      method: request.method,
      path,
      at: this.#clock.now(),
      authorization: request.headers.get('authorization'),
      body,
    });
    const found = this.#routes.find((r) => r.method === request.method && r.path.test(path));
    if (!found)
      return json({ message: 'Not Found', documentation_url: 'https://docs.github.com/rest', status: '404' }, 404);
    const answer = await found.route({ method: request.method, path, body, url });
    return answer instanceof Response ? answer : json(answer);
  };
}

/** A `fetch` that answers each request by its host's handler, and refuses every other host. */
export function routed(handlers: Map<string, HostHandler>): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const host = new URL(request.url).host;
    const handler = handlers.get(host);
    if (!handler) return new Response(`the simulation has no ${host}`, { status: REFUSED_STATUS });
    return handler(request);
  };
}
