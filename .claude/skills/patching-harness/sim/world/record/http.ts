/**
 * The recording's one way to the network: every request anonymous, each with a time limit, tried again a bounded
 * number of times on a dropped connection, a 429 or a 5xx, a few at a time per host, and every answer worth keeping
 * kept under the recording's `.cache/http/`, so a recording stopped half way starts again where it stopped. Nothing
 * here carries a credential but the registries' anonymous tokens, which are asked for afresh and never kept.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** An answer as it came: its status, its headers and its bytes, and the URL it came from after any redirect. */
export interface Answer {
  url: string;
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

export interface HttpOptions {
  /** Where answers are kept, or none. */
  cache?: string | undefined;
  /** At most this many requests to one host at once. */
  perHost?: number;
  timeoutMs?: number;
  /** How many times a request is tried in all. */
  tries?: number;
  log?: (line: string) => void;
}

/** A request the recording makes: GET or HEAD, with the headers given (an `accept`, a registry's anonymous token). */
export interface Ask {
  method?: 'GET' | 'HEAD';
  headers?: Record<string, string>;
  /** Kept and read back from the cache unless false: a token's answer never is. */
  keep?: boolean;
  timeoutMs?: number;
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** A limit on how many of something run at once. */
export class Limit {
  #running = 0;
  readonly #waiting: (() => void)[] = [];
  readonly size: number;
  constructor(size: number) {
    this.size = size;
  }

  async run<T>(what: () => Promise<T>): Promise<T> {
    if (this.#running >= this.size) await new Promise<void>((go) => this.#waiting.push(go));
    this.#running++;
    try {
      return await what();
    } finally {
      this.#running--;
      this.#waiting.shift()?.();
    }
  }
}

/** Runs each of a list through `work`, `size` at a time, and gives what each gave, or its error, in order. */
export async function pool<T, R>(items: readonly T[], size: number, work: (item: T, index: number) => Promise<R>) {
  const results: ({ ok: true; value: R } | { ok: false; error: unknown })[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = { ok: true, value: await work(items[index] as T, index) };
      } catch (error) {
        results[index] = { ok: false, error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  return results;
}

export class Http {
  readonly #cache: string | undefined;
  readonly #perHost: number;
  readonly #timeoutMs: number;
  readonly #tries: number;
  readonly #limits = new Map<string, Limit>();
  readonly #log: (line: string) => void;
  /** How many requests went to the network, and how many were answered from the cache. */
  readonly counts = { fetched: 0, cached: 0, bytes: 0 };

  constructor(options: HttpOptions = {}) {
    this.#cache = options.cache;
    this.#perHost = options.perHost ?? 6;
    this.#timeoutMs = options.timeoutMs ?? 120_000;
    this.#tries = options.tries ?? 4;
    this.#log = options.log ?? (() => {});
    if (this.#cache) mkdirSync(this.#cache, { recursive: true });
  }

  /** An answer, from the cache where it is kept, else from the network, tried again on a fault. */
  async get(url: string, ask: Ask = {}): Promise<Answer> {
    const method = ask.method ?? 'GET';
    const keep = ask.keep !== false;
    const key = createHash('sha256')
      .update(`${method} ${url} ${ask.headers?.accept ?? ''} ${ask.headers?.authorization ? 'token' : 'none'}`)
      .digest('hex');
    const file = this.#cache && join(this.#cache, key.slice(0, 2), key);
    if (keep && file && existsSync(`${file}.json`)) {
      this.counts.cached++;
      const meta = JSON.parse(readFileSync(`${file}.json`, 'utf-8')) as Omit<Answer, 'body'>;
      return { ...meta, body: method === 'HEAD' ? Buffer.alloc(0) : readFileSync(`${file}.body`) };
    }
    const host = new URL(url).host;
    let limit = this.#limits.get(host);
    if (!limit) {
      limit = new Limit(this.#perHost);
      this.#limits.set(host, limit);
    }
    const answer = await (limit as Limit).run(() => this.#fetch(url, method, ask));
    // An answer that holds, kept: a success or a 404; never a 401 (a token's dance) or a fault.
    if (keep && file && (answer.status < 300 || answer.status === 404)) {
      mkdirSync(join(this.#cache as string, key.slice(0, 2)), { recursive: true });
      writeFileSync(`${file}.body.part`, answer.body);
      renameSync(`${file}.body.part`, `${file}.body`);
      const { body: _, ...meta } = answer;
      writeFileSync(`${file}.json`, JSON.stringify(meta));
    }
    return answer;
  }

  /** The text of a URL that must answer 200. */
  async text(url: string, ask: Ask = {}): Promise<string> {
    const answer = await this.get(url, ask);
    if (answer.status !== 200) throw new Error(`${url}: ${answer.status}`);
    return answer.body.toString('utf-8');
  }

  async #fetch(url: string, method: string, ask: Ask): Promise<Answer> {
    let last: unknown;
    for (let attempt = 1; attempt <= this.#tries; attempt++) {
      try {
        const response = await fetch(url, {
          method,
          redirect: 'follow',
          headers: { 'user-agent': 'software-factory-simulation-recorder', ...ask.headers },
          signal: AbortSignal.timeout(ask.timeoutMs ?? this.#timeoutMs),
        });
        const body = method === 'HEAD' ? Buffer.alloc(0) : Buffer.from(await response.arrayBuffer());
        this.counts.fetched++;
        this.counts.bytes += body.length;
        if (response.status === 429 || response.status >= 500) {
          last = new Error(`${url}: ${response.status}`);
          // A limit says how long to wait, which is waited, up to a minute.
          const after = Number(response.headers.get('retry-after'));
          await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 60) * 1000 : 2000 * 2 ** attempt);
          continue;
        }
        return { url: response.url || url, status: response.status, headers: headersOf(response.headers), body };
      } catch (error) {
        last = error;
        this.#log(`  ${url}: ${(error as Error).message}, try ${attempt} of ${this.#tries}`);
        await sleep(2000 * 2 ** attempt);
      }
    }
    throw last instanceof Error ? last : new Error(String(last));
  }
}

const headersOf = (headers: Headers) => {
  const all: Record<string, string> = {};
  headers.forEach((value, name) => {
    all[name] = value;
  });
  return all;
};

/** An answer as a fetch `Response`, for a reader that takes one (registry.ts's `Get`). */
export function asResponse(answer: Answer, method = 'GET'): Response {
  const body = method === 'HEAD' || answer.status === 204 || answer.status === 304 ? null : new Uint8Array(answer.body);
  const response = new Response(body, { status: answer.status, headers: answer.headers });
  Object.defineProperty(response, 'url', { value: answer.url });
  return response;
}
