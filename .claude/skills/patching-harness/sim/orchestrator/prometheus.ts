/**
 * Prometheus, as the line asks it of the app (`clients/prometheus.ts`, given this as its `fetch`): each version's
 * figures by its pod-template hash (`release/analysis.ts`'s `versionQueries`), and each route's (`routeQueries`), for a
 * release's steps, its looks and a rollback's signals. Healthy by default: requests flowing, no 5xx, a low p99. A
 * scenario makes a version, or every one, answer otherwise (`set`).
 *
 * A query is known by its shape alone (a `histogram_quantile` is the latency; a ratio over 5xx answers the error
 * share; `increase` of the 5xx the errors; `increase` of the count the requests; `by (http_route)` one series a route).
 * A query of any other shape (an alert's expression, which Verify asks of a sense that is not the dependency sense's)
 * is answered with nothing: the simulation has no figures for it, and says so in `unknown`.
 */

/** A version's figures over the analysis's window, as the app's telemetry would give them. */
export interface Figures {
  /** Requests answered in the window. */
  requests: number;
  /** The share of them answered 5xx, 0 to 1. */
  errorShare: number;
  /** The p99 latency, in seconds. */
  latencySeconds: number;
}

export const HEALTHY: Figures = { requests: 600, errorShare: 0, latencySeconds: 0.08 };

/** The routes a route query answers for, each with the version's figures. */
const ROUTES = ['/', '/search'];

/** The base URL the line's `Prometheus` is given: never asked over the network, since `fetch` is this. */
export const PROMETHEUS_URL = 'http://prometheus.simulation';

export class SimPrometheus {
  #all: Figures = HEALTHY;
  readonly #byHash = new Map<string, Figures>();
  /** Every query of a shape it does not know, for a test to see what went unanswered. */
  readonly unknown: string[] = [];

  /** The figures of one version, by its pod-template hash, or of every version not named. */
  set(figures: Partial<Figures>, hash?: string): void {
    if (hash) this.#byHash.set(hash, { ...(this.#byHash.get(hash) ?? this.#all), ...figures });
    else this.#all = { ...this.#all, ...figures };
  }

  /** Every version healthy again. */
  reset(): void {
    this.#all = HEALTHY;
    this.#byHash.clear();
  }

  readonly fetch = async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const query = url.searchParams.get('query') ?? '';
    const value = this.#value(query);
    if (url.pathname === '/api/v1/query') {
      const time = Number(url.searchParams.get('time') ?? Date.now() / 1000);
      return json({
        status: 'success',
        data: { resultType: 'vector', result: value.map(([metric, v]) => ({ metric, value: [time, String(v)] })) },
      });
    }
    if (url.pathname === '/api/v1/query_range') {
      const start = Number(url.searchParams.get('start'));
      const end = Number(url.searchParams.get('end'));
      const step = Number(url.searchParams.get('step')) || 60;
      const times: number[] = [];
      for (let t = start; t <= end && times.length < 11_000; t += step) times.push(t);
      return json({
        status: 'success',
        data: {
          resultType: 'matrix',
          result: value.map(([metric, v]) => ({ metric, values: times.map((t) => [t, String(v)]) })),
        },
      });
    }
    return new Response(JSON.stringify({ status: 'error', error: `no ${url.pathname} here` }), { status: 404 });
  };

  /** A query's series, each its labels and value: none for a shape it does not know. */
  #value(query: string): [Record<string, string>, number][] {
    // The version's hash, as the queries label it (`release/analysis.ts`'s `labels`): the label's name is theirs.
    const hash = /[a-z0-9_]*hash="([a-z0-9]{1,16})"/.exec(query)?.[1];
    const f = (hash && this.#byHash.get(hash)) || this.#all;
    const byRoute = /by \((?:le, )?http_route\)/.test(query);
    const fives = /=~"5\.\."/.test(query);
    let v: number;
    if (/histogram_quantile/.test(query)) v = f.latencySeconds;
    // The share: the 5xx answers' rate over every answer's.
    else if (fives && /\)\s*\/\s*sum\(/.test(query)) v = f.errorShare;
    else if (fives) v = (f.requests * f.errorShare) / (byRoute ? ROUTES.length : 1);
    else if (/increase\(/.test(query)) v = f.requests / (byRoute ? ROUTES.length : 1);
    else {
      this.unknown.push(query);
      return [];
    }
    return byRoute ? ROUTES.map((route) => [{ http_route: route }, v]) : [[{}, v]];
  }
}

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
