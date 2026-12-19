import { describe, expect, it } from 'vitest';
import { VirtualClock } from './clock.ts';
import { Logs } from './logs.ts';
import { SimReader } from './reader.ts';

const REPO = 'the-roganator/cv-software-factory-scratch';
const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', ...headers } });

/** A double of the fake GitHub's API: a few answers by path, and every request kept. */
function api(answer: (url: URL, init: RequestInit) => Response | undefined) {
  const asked: { method: string; url: string; auth: string; body?: unknown }[] = [];
  const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    asked.push({
      method: init.method ?? 'GET',
      url: `${url.pathname}${url.search}`,
      auth: headers.get('authorization') ?? '',
      ...(init.body ? { body: JSON.parse(String(init.body)) } : {}),
    });
    return answer(url, init) ?? new Response('not found', { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, asked };
}

const cluster = {
  view: () => ({ apps: new Map(), pods: [] }),
  rollout: (namespace: string, name: string) => ({ namespace, name, status: { phase: 'Healthy' } }),
};

describe('the simulation’s reader', () => {
  it('reads every page as the harness does, with Martin’s token', async () => {
    const { fetch, asked } = api((url) => {
      if (url.pathname.endsWith('/pulls') && !url.searchParams.get('page'))
        return json([{ number: 1 }], { link: `<https://api.github.com${url.pathname}?page=2>; rel="next"` });
      if (url.pathname.endsWith('/pulls')) return json([{ number: 2 }]);
      if (url.pathname.endsWith('/check-runs') && !url.searchParams.get('page'))
        return json(
          { total_count: 2, check_runs: [{ id: 1 }] },
          { link: `<https://api.github.com${url.pathname}?page=2>; rel="next"` },
        );
      if (url.pathname.endsWith('/check-runs')) return json({ total_count: 2, check_runs: [{ id: 2 }] });
      if (url.pathname.endsWith('/commits/main')) return json({ sha: 'abc' });
      if (url.pathname.includes('/compare/')) return json({ status: 'ahead' });
      return undefined;
    });
    const reader = new SimReader({
      fetch,
      token: 'martins',
      clock: new VirtualClock(0),
      cluster,
      logs: new Logs(),
    });
    expect(await reader.api(REPO, 'pulls')).toEqual([{ number: 1 }, { number: 2 }]);
    expect(await reader.firstPage(REPO, 'pulls')).toEqual([{ number: 1 }]);
    expect(await reader.api(REPO, 'commits/x/check-runs')).toEqual({
      total_count: 2,
      check_runs: [{ id: 1 }, { id: 2 }],
    });
    expect(await reader.main(REPO)).toBe('abc');
    expect(await reader.past(REPO, 'a', 'b')).toBe(true);
    expect(await reader.past(REPO, 'a')).toBe(false);
    expect(asked.every((a) => a.auth === 'Bearer martins')).toBe(true);
    await expect(reader.api(REPO, 'nothing')).rejects.toThrow(/404/);
  });

  it('asks GraphQL with the repository’s owner and name, and refuses a mutation', async () => {
    const { fetch, asked } = api(() => json({ data: { repository: { ok: true } } }));
    const reader = new SimReader({ fetch, token: 't', clock: new VirtualClock(0), cluster, logs: new Logs() });
    expect(await reader.graphql(REPO, 'query { x }', { n: 3 })).toEqual({ repository: { ok: true } });
    expect(asked[0]?.body).toEqual({
      query: 'query { x }',
      variables: { owner: 'the-roganator', name: 'cv-software-factory-scratch', n: 3 },
    });
    await expect(reader.graphql(REPO, 'mutation { x }')).rejects.toThrow(/only reads/);
  });

  it('answers the cluster, the clock and the workers’ errors from the simulation', async () => {
    const logs = new Logs();
    const clock = new VirtualClock(Date.parse('2026-12-19T10:00:00Z'));
    const reader = new SimReader({ fetch: api(() => undefined).fetch, token: 't', clock, cluster, logs });
    const github = logs.logger('github');
    github.info('a pass');
    github.error({ err: new Error('GitHub refused') }, 'could not open the pull request');
    github.error('again');
    logs.logger('line').warn('only a warning');
    expect(reader.errorLines().errors).toEqual(['github: 2 (could not open the pull request)']);
    expect(reader.errorLines().errorAt).toHaveLength(2);
    expect(reader.workerLog('github').split('\n').filter(Boolean)).toHaveLength(3);
    expect(await reader.appRollout()).toMatchObject({ namespace: 'website', name: 'website' });
    expect(reader.now()).toBe(clock.now());
    await expect(reader.store('select 1')).rejects.toThrow(/runs no store/);
  });
});
