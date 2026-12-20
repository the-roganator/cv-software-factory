/**
 * The fake GitHub's REST plumbing: routes written as GitHub's documentation writes paths
 * (`/repos/{owner}/{repo}/pulls/{pull_number}`), the request as a route reads it, and answers in GitHub's own shapes:
 * JSON with an ETag that a conditional request can match, pages with a `Link` header, and errors as GitHub words them
 * (`{ message, documentation_url, status }`).
 *
 * A route is a row of a table (`Route`), so the table is also the inventory of what the fake answers
 * (`inventory.ts`), and a path no row matches is a 404 that names it, never a guess.
 */
import { createHash } from 'node:crypto';
import type { Caller } from './tokens.ts';

export type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

export interface Call {
  method: Method;
  /** The path as sent, decoded segment by segment into `params`. */
  path: string;
  params: Record<string, string>;
  query: URLSearchParams;
  headers: Headers;
  /** The body as JSON, or undefined when there is none. */
  body: unknown;
  /** The body's bytes, for an upload. */
  bytes: Uint8Array;
  /** Who is asking, from the request's token. */
  caller: Caller;
  /** `owner/name`, when the path names a repository. */
  repo: string | undefined;
}

export type Handler = (call: Call) => Response | Promise<Response>;

export interface Route {
  method: Method;
  /** GitHub's path, `{name}` for a segment; a trailing `{name+}` takes the rest of the path, slashes and all. */
  path: string;
  handler: Handler;
  /** What it is for, for the inventory. */
  about?: string;
}

/** A failure with GitHub's status and words, thrown anywhere in a handler and answered as GitHub would. */
export class Refusal extends Error {
  readonly status: number;
  readonly errors: unknown[] | undefined;
  constructor(status: number, message: string, errors?: unknown[]) {
    super(message);
    this.status = status;
    this.errors = errors;
  }
}

export const notFound = () => new Refusal(404, 'Not Found');

interface Compiled {
  route: Route;
  pattern: RegExp;
  names: string[];
}

export function compile(route: Route): Compiled {
  const names: string[] = [];
  const source = route.path
    .split('/')
    .map((segment) => {
      return segment.replace(
        /\{(\w+)(\+?)\}|([^{]+)/g,
        (_, name: string | undefined, rest: string, literal: string) => {
          if (name) {
            names.push(name);
            return rest ? '(.+)' : '([^/]+)';
          }
          return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        },
      );
    })
    .join('/');
  return { route, pattern: new RegExp(`^${source}$`), names };
}

export class Router {
  readonly #routes: Compiled[] = [];

  add(...routes: Route[]): void {
    for (const route of routes) this.#routes.push(compile(route));
  }

  get routes(): Route[] {
    return this.#routes.map((c) => c.route);
  }

  /** The route a method and path match, with its parameters; a path that matches with another method is a 405. */
  match(method: string, path: string): { route: Route; params: Record<string, string> } | 'method' | undefined {
    let other = false;
    for (const { route, pattern, names } of this.#routes) {
      const found = pattern.exec(path);
      if (!found) continue;
      if (route.method !== method) {
        other = true;
        continue;
      }
      const params: Record<string, string> = {};
      names.forEach((name, i) => {
        params[name] = decodeURIComponent(found[i + 1] as string);
      });
      return { route, params };
    }
    return other ? 'method' : undefined;
  }
}

const DOCS = 'https://docs.github.com/rest';

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  if (status === 204) return new Response(null, { status, headers });
  const text = JSON.stringify(body);
  return new Response(text, {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

export function error(status: number, message: string, errors?: unknown[]): Response {
  return json({ message, documentation_url: DOCS, status: String(status), ...(errors && { errors }) }, status);
}

export const noContent = () => new Response(null, { status: 204 });

/**
 * A GET's answer with an ETag of its body: a request whose `If-None-Match` names it is answered 304, as GitHub does,
 * so the client's conditional reads behave as they do against GitHub.
 */
export function conditional(call: Call, body: unknown, headers: Record<string, string> = {}): Response {
  const text = JSON.stringify(body);
  const etag = `W/"${createHash('sha256').update(text).digest('hex').slice(0, 32)}"`;
  if (call.headers.get('if-none-match') === etag)
    return new Response(null, { status: 304, headers: { etag, ...headers } });
  return new Response(text, {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', etag, ...headers },
  });
}

/** `per_page` and `page` as GitHub reads them: thirty by default, a hundred at most. */
export function pageOf(call: Call): { perPage: number; page: number } {
  const perPage = Math.min(100, Math.max(1, Number(call.query.get('per_page') ?? 30) || 30));
  const page = Math.max(1, Number(call.query.get('page') ?? 1) || 1);
  return { perPage, page };
}

/**
 * One page of a list, with GitHub's `Link` header naming the next and the last; `wrap` puts it in an object, as the
 * Actions and check run lists are (`{ total_count, workflow_runs }`).
 */
export function paged<T>(call: Call, items: readonly T[], wrap?: (page: T[], total: number) => unknown): Response {
  return pagedAs(call, items, (item) => item, wrap);
}

/**
 * `paged`, each item of the page put in its shape as the page is made: a long list (every alert, every commit) is
 * shaped a page at a time, not whole for each page asked. `shape` reads and changes nothing, so the answer is the one
 * shaping the whole list first gives.
 */
export function pagedAs<T, U>(
  call: Call,
  items: readonly T[],
  shape: (item: T) => U,
  wrap?: (page: U[], total: number) => unknown,
): Response {
  const { perPage, page } = pageOf(call);
  const slice = items.slice((page - 1) * perPage, page * perPage).map(shape);
  const last = Math.max(1, Math.ceil(items.length / perPage));
  const links: string[] = [];
  const at = (n: number) => {
    const query = new URLSearchParams(call.query);
    query.set('page', String(n));
    query.set('per_page', String(perPage));
    return `<https://api.github.com${call.path}?${query}>`;
  };
  if (page < last) links.push(`${at(page + 1)}; rel="next"`, `${at(last)}; rel="last"`);
  if (page > 1) links.push(`${at(page - 1)}; rel="prev"`, `${at(1)}; rel="first"`);
  const headers: Record<string, string> = links.length ? { link: links.join(', ') } : {};
  return conditional(call, wrap ? wrap(slice, items.length) : slice, headers);
}

/** A time as GitHub writes one: ISO 8601 in UTC, to the second. */
export const iso = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');

/** A field of a JSON body, as a string, or a 422 in GitHub's words. */
export function field(call: Call, name: string): string {
  const value = (call.body as Record<string, unknown> | undefined)?.[name];
  if (typeof value !== 'string' || value === '')
    throw new Refusal(422, `Invalid request.\n\n"${name}" wasn't supplied.`);
  return value;
}

export function bodyOf(call: Call): Record<string, unknown> {
  const body = call.body;
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}
