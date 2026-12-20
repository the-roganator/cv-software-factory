import { gzipSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import {
  type Alert,
  alertsIn,
  hold,
  isOurs,
  keyOf,
  realApi,
} from '../../../../../apps/factory/src/vulnerabilities/alerts.ts';
import {
  alertKey,
  type Finding,
  LIMITS,
  type Severity,
  sarif,
} from '../../../../../apps/factory/src/vulnerabilities/sarif.ts';
import { FACTORY, type World, world } from './fixture.ts';

let w: World | undefined;
afterEach(() => {
  vi.unstubAllGlobals();
  w?.close();
  w = undefined;
});

const SHA = 'a'.repeat(40);
const MAIN = 'refs/heads/main';
const DAY = 86_400_000;

const finding = (advisory: string, pkg: string, severity: Severity = 'HIGH'): Finding => ({
  item: 'pnpm-lock.yaml',
  listed: 'pnpm-lock.yaml',
  label: 'pnpm-lock.yaml',
  file: 'pnpm-lock.yaml',
  line: 12,
  type: 'pnpm',
  package: pkg,
  installed: '1.0.0',
  fixed: '1.0.1',
  advisory,
  severity,
});

const A = finding('GHSA-aaaa-aaaa-aaaa', 'left-pad', 'CRITICAL');
const B = finding('GHSA-bbbb-bbbb-bbbb', 'is-odd');
const C = finding('GHSA-cccc-cccc-cccc', 'is-even', 'MEDIUM');

function setUp() {
  w = world();
  return { w, as: w.as(w.gh.tokenFor('mrogan')) };
}

/** The scan's upload of its findings, as `upload-sarif` makes it on main. */
const scan = (findings: Finding[], limits = LIMITS) =>
  (w as World).gh.uploadSarif(FACTORY, { commitSha: SHA, ref: MAIN, sarif: sarif(findings, '0.58.0', limits) });

const alerts = async (as: ReturnType<World['as']>, query = '') => {
  const response = await as(`/repos/${FACTORY}/code-scanning/alerts?tool_name=Trivy&per_page=100${query}`);
  expect(response.status).toBe(200);
  return (await response.json()) as (Alert & Record<string, unknown>)[];
};

it('opens an alert for each result of an upload, in the scan’s category', async () => {
  const { as } = setUp();
  scan([A, B]);
  const open = await alerts(as, '&state=open');
  expect(open.map((a) => a.number).sort()).toEqual([1, 2]);
  const critical = open.find((a) => a.rule?.id === A.advisory);
  expect(critical).toMatchObject({
    state: 'open',
    fixed_at: null,
    tool: { name: 'Trivy', version: '0.58.0', guid: null },
    rule: { severity: 'error', security_severity_level: 'critical' },
    most_recent_instance: { ref: MAIN, category: 'vulnerabilities/01', state: 'open', commit_sha: SHA },
  });
  expect(critical?.most_recent_instance?.location).toEqual({
    path: 'pnpm-lock.yaml',
    start_line: 12,
    end_line: 12,
    start_column: 1,
    end_column: 1,
  });
  expect(open.every(isOurs)).toBe(true);
  // Each of the twenty categories is an analysis, the empty ones too.
  const analyses = await (await as(`/repos/${FACTORY}/code-scanning/analyses?ref=${MAIN}&per_page=100`)).json();
  expect(analyses).toHaveLength(20);
});

it('fixes an alert a later analysis lacks, and reopens it with its number when it is seen again', async () => {
  const { w, as } = setUp();
  scan([A, B]);
  const numberOf = async (state: string) =>
    (await alerts(as, `&state=${state}`)).find((a) => a.rule?.id === B.advisory);
  const first = await numberOf('open');
  w.clock.advance(DAY);
  scan([A]);
  const fixed = await numberOf('fixed');
  expect(fixed).toMatchObject({ number: first?.number, state: 'fixed', fixed_at: '2026-12-02T09:00:00Z' });
  expect(fixed).toMatchObject({ most_recent_instance: { state: 'fixed' } });
  expect(await numberOf('open')).toBeUndefined();
  w.clock.advance(DAY);
  scan([A, B]);
  expect(await numberOf('open')).toMatchObject({ number: first?.number, state: 'open', fixed_at: null });
  expect(await numberOf('fixed')).toBeUndefined();
});

it('keeps an alert whose result moves to another category', async () => {
  const { as } = setUp();
  // A run to a result: one package's result in the first category, the other's in the second.
  const one = { ...LIMITS, results: 1 };
  scan([A, B], one);
  const before = await alerts(as);
  const moving = before.find((a) => a.most_recent_instance?.category === 'vulnerabilities/02');
  const staying = before.find((a) => a.most_recent_instance?.category === 'vulnerabilities/01');
  const left = [A, B].find((f) => f.advisory === moving?.rule?.id) as Finding;
  scan([left], one);
  const after = await alerts(as);
  expect(after.find((a) => a.number === moving?.number)).toMatchObject({
    state: 'open',
    most_recent_instance: { category: 'vulnerabilities/01', state: 'open' },
  });
  expect(after.find((a) => a.number === staying?.number)?.state).toBe('fixed');
});

it('dismisses an alert with a reason, by whom, and reopens it', async () => {
  const { as } = setUp();
  scan([A]);
  const path = `/repos/${FACTORY}/code-scanning/alerts/1`;
  expect((await as(path, { method: 'PATCH', body: { state: 'dismissed' } })).status).toBe(422);
  const dismissed = await as(path, {
    method: 'PATCH',
    body: { state: 'dismissed', dismissed_reason: "won't fix", dismissed_comment: 'cannot reach us' },
  });
  expect(await dismissed.json()).toMatchObject({
    state: 'dismissed',
    dismissed_reason: "won't fix",
    dismissed_comment: 'cannot reach us',
    dismissed_by: { login: 'mrogan' },
    dismissed_at: '2026-12-01T09:00:00Z',
  });
  expect(await alerts(as, '&state=open')).toHaveLength(0);
  // Seen again, a dismissed alert stays dismissed.
  scan([A]);
  expect((await alerts(as, '&state=dismissed')).map((a) => a.number)).toEqual([1]);
  const reopened = await (await as(path, { method: 'PATCH', body: { state: 'open' } })).json();
  expect(reopened).toMatchObject({ state: 'open', dismissed_by: null, dismissed_reason: null, dismissed_at: null });
});

it('answers the scan’s own reader: alerts held to the policy by the key sarif.ts gives', async () => {
  const { w } = setUp();
  scan([A, B]);
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) =>
    (w as World).fetch(input instanceof Request ? input.url : String(input), init),
  );
  const api = realApi(w.gh.tokenFor('mrogan'), 'https://api.github.com');
  const open = await alertsIn(api, FACTORY, 'open');
  expect(open.map(keyOf).sort()).toEqual([alertKey(A), alertKey(B)].sort());
  const quiet = () => {};
  await hold(api, FACTORY, { [alertKey(A)]: 'excepted until 2027-03-01' }, quiet);
  const dismissed = await alertsIn(api, FACTORY, 'dismissed');
  expect(dismissed).toMatchObject([
    { rule: { id: A.advisory }, dismissed_reason: "won't fix", dismissed_comment: 'excepted until 2027-03-01' },
  ]);
  // With nothing excepted, it is reopened.
  const changes = await hold(api, FACTORY, {}, quiet);
  expect(changes).toEqual([{ number: dismissed[0]?.number, to: 'open' }]);
  expect(await alertsIn(api, FACTORY, 'dismissed')).toEqual([]);
});

it('pages a list with an absolute Link to the next', async () => {
  const { w } = setUp();
  scan([A, B, C]);
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) =>
    (w as World).fetch(input instanceof Request ? input.url : String(input), init),
  );
  const real = realApi(w.gh.tokenFor('mrogan'), 'https://api.github.com');
  const asked: string[] = [];
  const api = {
    get: (path: string) => {
      asked.push(path);
      return real.get(path.replace('per_page=100', 'per_page=2'));
    },
    patch: real.patch,
  };
  const open = await alertsIn(api, FACTORY, 'open', { query: '&sort=created&direction=asc' });
  expect(open.map((a) => a.number)).toEqual([1, 2, 3]);
  expect(asked).toHaveLength(2);
  expect(asked[1]).toMatch(/^https:\/\/api\.github\.com\/repos\/.*\/code-scanning\/alerts\?.*page=2/);
});

it('takes a gzipped, Base64 upload by REST from a job with security-events: write', async () => {
  const { w } = setUp();
  const body = {
    commit_sha: SHA,
    ref: MAIN,
    sarif: gzipSync(JSON.stringify(sarif([A]))).toString('base64'),
  };
  const path = `/repos/${FACTORY}/code-scanning/sarifs`;
  expect((await w.fetch(`https://api.github.com${path}`, { method: 'POST', body: '{}' })).status).toBe(401);
  const reader = w.as(w.gh.jobToken(FACTORY, { contents: 'read' }, 1));
  expect((await reader(path, { method: 'POST', body })).status).toBe(403);
  // As a workflow names the permission: `security-events`.
  const job = w.as(w.gh.jobToken(FACTORY, { 'security-events': 'write' }, 1));
  const posted = await job(path, { method: 'POST', body });
  expect(posted.status).toBe(202);
  const { id, url } = (await posted.json()) as { id: string; url: string };
  const status = (await (await job(url)).json()) as { processing_status: string; analyses_url: string; errors: null };
  expect(status).toMatchObject({ processing_status: 'complete', errors: null });
  const analyses = (await (await job(status.analyses_url)).json()) as { sarif_id: string; category: string }[];
  expect(analyses).toHaveLength(20);
  expect(analyses.every((a) => a.sarif_id === id)).toBe(true);
  expect((await alerts(job, '&state=open')).map((a) => a.rule?.id)).toEqual([A.advisory]);
  // Two runs of one tool in one category are refused, as code scanning refuses them.
  const twice = sarif([A]);
  twice.runs[1] = { ...twice.runs[0], automationDetails: { id: 'vulnerabilities/01/' } } as (typeof twice.runs)[0];
  const refused = await job(path, {
    method: 'POST',
    body: { ...body, sarif: gzipSync(JSON.stringify(twice)).toString('base64') },
  });
  const failed = await (await job(((await refused.json()) as { url: string }).url)).json();
  expect(failed).toMatchObject({ processing_status: 'failed', analyses_url: null });
});

it('deletes every analysis as the harness’s reset does, and with them every alert', async () => {
  const { w, as } = setUp();
  // Two categories to a file, not twenty: each request the fake answers looks at the repositories' refs first.
  const two = { ...LIMITS, runs: 2 };
  scan([A, B], two);
  w.clock.advance(DAY);
  scan([A], two);
  w.clock.advance(DAY);
  scan([A, C], two);
  const list = async () => {
    const response = await as(`/repos/${FACTORY}/code-scanning/analyses?per_page=100`);
    return response.status === 404 ? undefined : ((await response.json()) as { id: number; deletable: boolean }[]);
  };
  const all = (await list()) ?? [];
  expect(all).toHaveLength(6);
  const older = all.find((a) => !a.deletable);
  const refused = await as(`/repos/${FACTORY}/code-scanning/analyses/${older?.id}`, { method: 'DELETE' });
  expect(refused.status).toBe(400);
  // copies.sh's loop: the first deletable analysis not already passed over, deleted with confirm_delete.
  const gone = new Set<number>();
  let deleted = 0;
  for (;;) {
    const next = (await list())?.find((a) => a.deletable && !gone.has(a.id));
    if (!next) break;
    const response = await as(`/repos/${FACTORY}/code-scanning/analyses/${next.id}?confirm_delete=true`, {
      method: 'DELETE',
    });
    if (response.ok) deleted += 1;
    else gone.add(next.id);
    expect(deleted + gone.size).toBeLessThanOrEqual(6);
  }
  expect({ deleted, passedOver: gone.size }).toEqual({ deleted: 6, passedOver: 0 });
  const none = await as(`/repos/${FACTORY}/code-scanning/analyses?per_page=1`);
  expect(none.status).toBe(404);
  expect(await alerts(as)).toEqual([]);
  // Numbers are never given again.
  scan([B], two);
  expect((await alerts(as)).map((a) => a.number)).toEqual([4]);
});

it('asks for confirmation before deleting the last analysis of a set', async () => {
  const { as } = setUp();
  scan([A]);
  const [latest] = (await (await as(`/repos/${FACTORY}/code-scanning/analyses?per_page=1&ref=main`)).json()) as {
    id: number;
  }[];
  const path = `/repos/${FACTORY}/code-scanning/analyses/${latest?.id}`;
  const refused = await as(path, { method: 'DELETE' });
  expect(refused.status).toBe(400);
  expect(((await refused.json()) as { message: string }).message).toMatch(/Use confirm_delete/);
  expect((await as(`${path}?confirm_delete`, { method: 'DELETE' })).status).toBe(200);
});

it('lets no anonymous caller read code scanning, even of a public repository', async () => {
  const { w } = setUp();
  scan([A]);
  const response = await w.fetch(`https://api.github.com/repos/${FACTORY}/code-scanning/alerts`);
  expect(response.status).toBe(401);
});
