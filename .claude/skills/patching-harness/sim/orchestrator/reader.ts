/**
 * The simulation's reads of a run, for the core's `observe` (`../../core/observe.ts`, `Reader`): every read the harness
 * makes with `gh` and `kubectl`, answered from the simulation. GitHub's are made of the fake GitHub's own API, through
 * the in-process router, with Martin's token, so the core reads the fake as the harness reads GitHub, in GitHub's shape;
 * the cluster's from the simulation's cluster (`cluster.ts`); the clock is the virtual one. Beside them, the reads the
 * harness makes of the scratch cluster's store and its workers' logs, which the core's verdict of "clean" needs.
 *
 * A read that fails throws, as the core asks: one that cannot be made must never pass for an empty answer.
 */
// biome-ignore-all lint/suspicious/noExplicitAny: it reads GitHub's JSON as the fake gives it, untyped, as the core does
import type { SimClock } from '../ports.ts';
import type { Sql } from './deps.ts';
import type { Logs } from './logs.ts';

/** Argo CD's Applications and every pod, as the core's `Cluster` (`../../core/state.ts`) has them. */
export interface ClusterView {
  apps: Map<string, { sync: string; health: string; revision?: string; charts: Map<string, string> }>;
  pods: {
    name: string;
    ready: boolean;
    phase: string;
    images: string[];
    restarts: number;
    waiting: string[];
    deployment?: string | undefined;
  }[];
}

/** What the reader asks of the simulation's cluster (`cluster.ts`). */
export interface ClusterReads {
  view(): ClusterView | Promise<ClusterView>;
  /** A Rollout as Argo Rollouts keeps it (`status`, `spec.strategy.canary.steps`). */
  rollout(namespace: string, name: string): unknown;
  /** Argo CD looking at git now: the simulation's cluster settles on its own clock, so this changes nothing. */
  refresh?(): void;
}

/**
 * The core's `Reader` (`../../core/observe.ts`), as the core draws it: the same names and shapes, so the simulation's
 * reader is handed to `observer()` as the harness's is.
 */
export interface Reader {
  api<T = any>(repo: string, path: string): Promise<T>;
  firstPage<T = any>(repo: string, path: string): Promise<T>;
  graphql<T = any>(repo: string, query: string, vars?: Record<string, number>): Promise<T>;
  file(repo: string, path: string, ref: string): Promise<string>;
  main(repo: string): Promise<string>;
  past(repo: string, commit: string, later?: string): Promise<boolean>;
  openAlertsAt(repo: string, path: string): Promise<number>;
  cluster(): Promise<ClusterView>;
  appRollout(): Promise<any>;
  refresh(): Promise<void>;
  now(): number;
}

/** The reads beyond the core's: the store, as `psql` gives it, and the workers' logs, as `kubectl logs` does. */
export interface SimReads extends Reader {
  /** A query of the store, as rows of text, as the harness's `store()` gives them. */
  store(query: string): Promise<string[][]>;
  /** A worker's log since a time, one JSON line a line: `github` is the GitHub worker's. */
  workerLog(worker: string, since?: number): string;
  /** Each worker's error lines since a time, a line a worker, as the harness's `errorLines` says them. */
  errorLines(since?: number): { errors: string[]; errorAt: string[] };
}

export interface ReaderParts {
  /** The in-process router, which hands `api.github.com` to the fake GitHub. */
  fetch: typeof fetch;
  /** Martin's token: the harness reads as his login. */
  token: string;
  clock: SimClock;
  cluster: ClusterReads;
  logs: Logs;
  /** The store, as its owner, as the harness's `psql -U factory` reads it. */
  store?: Sql | undefined;
  /** The app's repository, whose Rollout `appRollout` reads. */
  app?: string;
}

const API = 'https://api.github.com';

export class SimReader implements SimReads {
  readonly #parts: ReaderParts;
  /** What was said of two commits: one never comes to be before or after another. */
  readonly #pasts = new Map<string, boolean>();

  constructor(parts: ReaderParts) {
    this.#parts = parts;
  }

  async #get(url: string, accept = 'application/vnd.github+json'): Promise<Response> {
    const response = await this.#parts.fetch(url, {
      headers: { authorization: `Bearer ${this.#parts.token}`, accept, 'x-github-api-version': '2022-11-28' },
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`GET ${url}: ${response.status} ${text.slice(0, 300)}`);
    }
    return response;
  }

  /** Every page of a read, as `gh api --paginate --slurp` gives them, flattened as the harness's `api` flattens them. */
  async api<T = any>(repo: string, path: string): Promise<T> {
    const pages: any[] = [];
    for (let url: string | undefined = `${API}/repos/${repo}/${path}`; url; ) {
      const response = await this.#get(url);
      pages.push(await response.json());
      url = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get('link') ?? '')?.[1];
    }
    if (pages.every(Array.isArray)) return pages.flat() as T;
    if (pages.length === 1) return pages[0] as T;
    const joined: Record<string, unknown> = { ...pages[0] };
    for (const key of Object.keys(joined))
      if (Array.isArray(joined[key])) joined[key] = pages.flatMap((page) => page[key] ?? []);
    return joined as T;
  }

  async firstPage<T = any>(repo: string, path: string): Promise<T> {
    return (await (await this.#get(`${API}/repos/${repo}/${path}`)).json()) as T;
  }

  async graphql<T = any>(repo: string, query: string, vars: Record<string, number> = {}): Promise<T> {
    if (/\bmutation\b/.test(query)) throw new Error('graphql: the reader only reads');
    const [owner = '', name = ''] = repo.split('/');
    const response = await this.#parts.fetch(`${API}/graphql`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.#parts.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables: { owner, name, ...vars } }),
    });
    const body = (await response.json().catch(() => ({}))) as { data?: T; errors?: { message: string }[] };
    if (!response.ok || body.errors?.length || !body.data)
      throw new Error(
        `graphql: ${response.status} ${body.errors?.map((e) => e.message).join('; ') ?? 'no data'}`.slice(0, 400),
      );
    return body.data;
  }

  async file(repo: string, path: string, ref: string): Promise<string> {
    const url = `${API}/repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`;
    return (await this.#get(url, 'application/vnd.github.raw')).text();
  }

  async main(repo: string): Promise<string> {
    return String((await this.firstPage<any>(repo, 'commits/main')).sha);
  }

  async past(repo: string, commit: string, later?: string): Promise<boolean> {
    if (!later) return false;
    if (later === commit) return true;
    const key = `${repo} ${commit}...${later}`;
    const known = this.#pasts.get(key);
    if (known !== undefined) return known;
    try {
      const is = ['ahead', 'identical'].includes(
        (await this.firstPage<any>(repo, `compare/${commit}...${later}`)).status,
      );
      this.#pasts.set(key, is);
      return is;
    } catch {
      return false;
    }
  }

  async openAlertsAt(repo: string, path: string): Promise<number> {
    const alerts = await this.api<any[]>(repo, 'code-scanning/alerts?state=open&ref=refs/heads/main&per_page=100');
    return alerts.filter((a) => a.most_recent_instance?.location?.path === path).length;
  }

  async cluster(): Promise<ClusterView> {
    return this.#parts.cluster.view();
  }

  async appRollout(): Promise<any> {
    return this.#parts.cluster.rollout('website', 'website');
  }

  async refresh(): Promise<void> {
    this.#parts.cluster.refresh?.();
  }

  now(): number {
    return this.#parts.clock.now();
  }

  async store(query: string): Promise<string[][]> {
    const sql = this.#parts.store;
    if (!sql) throw new Error('store: the simulation runs no store');
    const rows = await sql.unsafe(query).values();
    return rows.map((row: unknown[]) =>
      row.map((v) => (v === null ? '' : v instanceof Date ? v.toISOString() : String(v))),
    );
  }

  workerLog(worker: string, since = 0): string {
    return this.#parts.logs.text(worker, since);
  }

  errorLines(since = 0): { errors: string[]; errorAt: string[] } {
    const errors: string[] = [];
    const errorAt: string[] = [];
    const bad = this.#parts.logs.errors(since);
    for (const worker of new Set(bad.map((l) => l.worker))) {
      const lines = bad.filter((l) => l.worker === worker);
      const first = lines[0];
      const said = String(first?.msg || (first?.entry.err as { message?: string } | undefined)?.message || first?.text);
      errors.push(`${worker}: ${lines.length} (${said.slice(0, 160)})`);
    }
    for (const line of bad) errorAt.push(new Date(line.time).toISOString());
    return { errors, errorAt };
  }
}
