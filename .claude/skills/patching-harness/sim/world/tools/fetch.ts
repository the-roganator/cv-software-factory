/**
 * `fetch`, as the fake tools have it in the simulation's own process: every request answered by the world's host for
 * it (`World.handlers()`, behind the world's faults), never by the network. GitHub's releases API is the world's too
 * (hosts/releases.ts), as the fake GitHub hands it the same paths; anything else of GitHub's is not the world's to
 * answer. A host the world does not stand for is refused as the gateway refuses it, with a status no real host gives,
 * and a host that gives no answer fails as `fetch` fails on a dropped connection, so a tool reads both as it would.
 */
import { REFUSED_STATUS } from '../../ports.ts';
import { RELEASE_PATH, releasesApi } from '../hosts/releases.ts';
import { NoAnswer, type World } from '../world.ts';

/** How a fake tool reaches a host: `fetch`'s own shape, for the parts the tools use. */
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** The world's `fetch`, redirects followed as `fetch` follows them unless the request says otherwise. */
export function worldFetch(world: World): Fetch {
  const once = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    // Read for each request: a scenario's change to the world (a registry it adds) is answered at once.
    const handler =
      url.host === 'api.github.com' && RELEASE_PATH.test(url.pathname)
        ? releasesApi(world)
        : url.host === 'api.github.com'
          ? undefined
          : world.handlers().get(url.host);
    if (!handler)
      return new Response(`the simulation stands for no ${url.host}\n`, {
        status: REFUSED_STATUS,
        headers: { 'content-type': 'text/plain' },
      });
    try {
      return await handler(request);
    } catch (error) {
      if (error instanceof NoAnswer) throw new TypeError('fetch failed', { cause: error });
      throw error;
    }
  };
  return async (input, init) => {
    init?.signal?.throwIfAborted();
    const first = new Request(input, init);
    // Read once, so a redirect that keeps the method sends it again.
    const body = first.method === 'GET' || first.method === 'HEAD' ? undefined : await first.arrayBuffer();
    let request = new Request(first.url, {
      method: first.method,
      headers: first.headers,
      redirect: first.redirect,
      body: body ?? null,
    });
    for (let hops = 0; ; hops += 1) {
      const response = await once(request);
      const location = response.headers.get('location');
      if (!REDIRECTS.has(response.status) || !location || request.redirect === 'manual') return response;
      if (request.redirect === 'error') throw new TypeError('fetch failed', { cause: new Error('a redirect') });
      if (hops >= 20) throw new TypeError('fetch failed', { cause: new Error('redirect count exceeded') });
      const next = new URL(location, request.url);
      const asGet =
        response.status === 303 || ((response.status === 301 || response.status === 302) && request.method === 'POST');
      const headers = new Headers(request.headers);
      // As fetch does: a credential is not carried to another origin.
      if (next.origin !== new URL(request.url).origin) headers.delete('authorization');
      request = asGet
        ? new Request(next, { method: request.method === 'HEAD' ? 'HEAD' : 'GET', headers })
        : new Request(next, { method: request.method, headers, body: body ?? null, redirect: request.redirect });
    }
  };
}
