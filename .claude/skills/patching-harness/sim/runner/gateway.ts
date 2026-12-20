/**
 * The one door between a simulated process and the fakes (README.md, "Hosts"): an HTTP server on 127.0.0.1 alone, on a
 * free port, that answers only a request carrying the run's token, and hands it, as the request its client meant to
 * send, to the fake registered for the host it was meant for. A host no fake stands for is refused with
 * `REFUSED_STATUS`, naming it, so nothing a simulated process asks for reaches the network, and what it tried is said.
 *
 * A client reaches it in one of two forms: its own URL in `x-sim-url` and the token in `x-sim-token` (the preload's
 * `fetch`), or the path `/_sim/<token>/<host>/<path>` (pnpm, Helm and anything else that only takes a base URL). A
 * request in neither form, such as a proxy's absolute-form request or a `CONNECT` from a tool that took the gateway for
 * a proxy, is refused, naming the host it asked for.
 *
 * The simulation's own process uses the same routing without a socket: `Gateway.fetch`, which needs no token, as
 * nothing outside the process can call it.
 *
 * `RefusingProxy` is what `HTTP_PROXY` and `HTTPS_PROXY` name in a simulated process: a tool that ignores the preload and
 * honours the proxy is told, by the host it asked for, that it may not go there.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { listenLocal } from '@software-factory/testing';
import { GATEWAY_PREFIX, type HostHandler, isNoAnswer, REFUSED_STATUS, TOKEN_HEADER, URL_HEADER } from '../ports.ts';
import { pattern, timed } from '../profile.ts';

/** Headers that belong to one connection, or that the request's own URL and body decide, never passed on. */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authorization',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'host',
  'content-length',
  URL_HEADER,
  TOKEN_HEADER,
]);

/** What a host with no fake is answered: never a status a real host gives, and the host named. */
export function refused(host: string): Response {
  return new Response(`simulation: no fake answers for ${host}\n`, {
    status: REFUSED_STATUS,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}

/**
 * Answers a request from the fake registered for its host: `host:port` first when the URL names a port and a fake is
 * registered so, then the host name alone, both lower-case. A host no fake stands for is refused; a fake that throws is
 * a 500 naming the host and what it threw, so a fault in a fake is never taken for a host's answer. A host that gives
 * no answer at all (`NO_ANSWER`) is thrown on, for the caller to fail as a dropped connection does.
 */
export async function route(handlers: Map<string, HostHandler>, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const host = url.hostname.toLowerCase();
  const handler = (url.port && handlers.get(`${host}:${url.port}`)) || handlers.get(host);
  if (!handler) return refused(url.port ? `${host}:${url.port}` : host);
  try {
    return await handler(request);
  } catch (error) {
    if (isNoAnswer(error)) throw error;
    return new Response(`simulation: the fake for ${host} failed: ${error instanceof Error ? error.stack : error}\n`, {
      status: 500,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  }
}

/** Whether two tokens are the same, in time that does not depend on where they differ. */
function same(given: string | undefined, token: string): boolean {
  if (given === undefined) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The host a request in neither of the gateway's forms asked for: a proxy's absolute-form URL's, or its Host. */
function askedFor(request: IncomingMessage): string {
  const target = request.url ?? '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) {
    try {
      return new URL(target).host;
    } catch {
      return target;
    }
  }
  return request.headers.host ?? 'an unnamed host';
}

function answer(response: ServerResponse, status: number, text: string): void {
  response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
  response.end(`${text}\n`);
}

/** Refuses a `CONNECT`, naming the host it asked to reach, and closes the socket: no tunnel is ever made. */
function refuseConnect(request: IncomingMessage, socket: Duplex): void {
  const body = `simulation: no tunnel to ${request.url ?? 'an unnamed host'}\n`;
  socket.end(
    `HTTP/1.1 ${REFUSED_STATUS} Refused by the simulation\r\ncontent-type: text/plain; charset=utf-8\r\n` +
      `content-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
  );
  socket.destroy();
}

async function body(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

async function send(response: ServerResponse, answered: Response): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  answered.headers.forEach((value, name) => {
    if (name === 'set-cookie' || HOP_BY_HOP.has(name)) return;
    headers[name] = value;
  });
  const cookies = answered.headers.getSetCookie();
  if (cookies.length > 0) headers['set-cookie'] = cookies;
  const bytes = Buffer.from(await answered.arrayBuffer());
  headers['content-length'] = String(bytes.length);
  response.writeHead(answered.status, answered.statusText || undefined, headers);
  response.end(bytes);
}

export class Gateway {
  /** The run's token, which every request through the server carries. */
  readonly token: string;
  readonly #handlers: Map<string, HostHandler>;
  #server: Server | undefined;
  #url: string | undefined;

  constructor(options: { handlers?: Map<string, HostHandler>; token?: string } = {}) {
    this.token = options.token ?? randomBytes(32).toString('hex');
    this.#handlers = new Map();
    for (const [host, handler] of options.handlers ?? []) this.register(host, handler);
  }

  /** Puts a fake behind a host, as `api.github.com` or `registry.npmjs.org` (or `host:port`); a later one replaces it. */
  register(host: string, handler: HostHandler): void {
    this.#handlers.set(host.toLowerCase(), handler);
  }

  /**
   * The in-process router: the same routing as the server's, for the simulation's own process alone. A host that gives
   * no answer fails it as `fetch` fails on a dropped connection.
   */
  fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    return timed('fetch in this process', pattern(request.method, request.url), () =>
      route(this.#handlers, request),
    ).catch((error: unknown) => {
      throw isNoAnswer(error) ? new TypeError('fetch failed', { cause: error }) : error;
    });
  };

  /** `http://127.0.0.1:<port>`, once started. */
  get url(): string {
    if (this.#url === undefined) throw new Error('The gateway has not started.');
    return this.#url;
  }

  /** The address the server is bound to, once started: 127.0.0.1 and nothing else. */
  get address(): AddressInfo {
    if (!this.#server) throw new Error('The gateway has not started.');
    return this.#server.address() as AddressInfo;
  }

  async start(): Promise<void> {
    if (this.#server) return;
    const server = createServer((request, response) => {
      this.#serve(request, response).catch((error: unknown) => {
        // A host that gives no answer: the connection drops with nothing said, as it does on a host that is down.
        if (isNoAnswer(error)) response.socket?.destroy();
        else if (!response.headersSent) answer(response, 500, `simulation: the gateway failed: ${String(error)}`);
        else response.destroy();
      });
    });
    server.on('connect', refuseConnect);
    server.on('clientError', (_error, socket) => socket.destroy());
    // A connection is the client's to close, never the gateway's: the simulation's process does work that holds its
    // event loop (git, a fake's reads), and a server's timer that fires late (keep-alive, or the time it gives a request
    // to arrive whole) closes a connection a client has just sent a request on, which the client sees as `fetch
    // failed`. Every connection goes with `stop()`.
    server.keepAliveTimeout = 0;
    server.headersTimeout = 0;
    server.requestTimeout = 0;
    this.#url = (await listenLocal(server)).url;
    this.#server = server;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    if (!server) return;
    this.#server = undefined;
    this.#url = undefined;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  async #serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const target = request.url ?? '/';
    let url: string;
    if (target.startsWith(`${GATEWAY_PREFIX}/`)) {
      // `/_sim/<token>/<host>/<path…>`, its query kept.
      const [, , given = '', host = '', ...rest] = (target.split('?')[0] ?? '').split('/');
      if (!same(given, this.token)) return answer(response, 403, 'simulation: no token');
      if (!host) return answer(response, REFUSED_STATUS, 'simulation: the path names no host');
      const query = target.includes('?') ? target.slice(target.indexOf('?')) : '';
      url = `https://${host}/${rest.join('/')}${query}`;
    } else if (request.headers[URL_HEADER] !== undefined) {
      const given = request.headers[TOKEN_HEADER];
      if (!same(Array.isArray(given) ? given[0] : given, this.token)) {
        return answer(response, 403, 'simulation: no token');
      }
      url = String(request.headers[URL_HEADER]);
    } else {
      return answer(response, REFUSED_STATUS, `simulation: no fake answers for ${askedFor(request)}`);
    }

    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      if (value === undefined || HOP_BY_HOP.has(name)) continue;
      for (const one of Array.isArray(value) ? value : [value]) headers.append(name, one);
    }
    const method = request.method ?? 'GET';
    const bytes = method === 'GET' || method === 'HEAD' ? undefined : await body(request);
    let forwarded: Request;
    try {
      forwarded = new Request(url, bytes === undefined ? { method, headers } : { method, headers, body: bytes });
    } catch (error) {
      return answer(response, 400, `simulation: no request can be made for ${url}: ${String(error)}`);
    }
    await timed('gateway', pattern(method, url), async () => send(response, await route(this.#handlers, forwarded)));
  }
}

/**
 * The proxy every simulated process is pointed at: it refuses every request and every `CONNECT`, naming the host, so a
 * tool that ignores the preload but honours `HTTPS_PROXY` learns where it tried to go and gets no further.
 */
export class RefusingProxy {
  #server: Server | undefined;
  #url: string | undefined;

  get url(): string {
    if (this.#url === undefined) throw new Error('The refusing proxy has not started.');
    return this.#url;
  }

  /** The address the server is bound to, once started: 127.0.0.1 and nothing else. */
  get address(): AddressInfo {
    if (!this.#server) throw new Error('The refusing proxy has not started.');
    return this.#server.address() as AddressInfo;
  }

  async start(): Promise<void> {
    if (this.#server) return;
    const server = createServer((request, response) => {
      request.resume();
      answer(response, REFUSED_STATUS, `simulation: no way out to ${askedFor(request)}`);
    });
    server.on('connect', refuseConnect);
    server.on('clientError', (_error, socket) => socket.destroy());
    this.#url = (await listenLocal(server)).url;
    this.#server = server;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    if (!server) return;
    this.#server = undefined;
    this.#url = undefined;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
}
