/**
 * The scan's alerts held to the policy, once code scanning has the whole upload: each open alert of the scan's own
 * categories (never CodeQL's or Scorecard's) that an exception in force excepts is dismissed as won't fix, its comment
 * the entry's reason and expiry; one dismissed with no exception in force, by anyone, is reopened; one whose exception's
 * comment changed is reopened and dismissed again. So those categories' state is policy/vulnerabilities.ts's alone.
 *
 *     SARIF_ID=<the upload's id> node apps/factory/src/vulnerabilities/alerts.ts <exceptions.json>
 *
 * The file is scan.ts's, beside its SARIF: each excepted result's comment by its alert's key (sarif.ts's `alertKey`).
 * GH_TOKEN needs `security-events: write`. The log names counts and alert numbers, never a package or an advisory.
 */
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { everyPage, lastPage } from './pages.ts';
import { category, LIMITS } from './sarif.ts';

/** An alert as code scanning's API gives it, as far as this reads it. */
export interface Alert {
  number: number;
  state: 'open' | 'dismissed' | 'fixed' | string;
  created_at?: string;
  updated_at?: string;
  fixed_at?: string | null;
  dismissed_reason?: string | null;
  dismissed_comment?: string | null;
  rule?: { id?: string } | null;
  tool?: { name?: string } | null;
  most_recent_instance?: {
    category?: string;
    message?: { text?: string };
    location?: { path?: string; start_line?: number };
  } | null;
}

export type Change = { number: number; to: 'dismissed'; comment: string } | { number: number; to: 'open' };

/** The scan's own categories, `vulnerabilities/01` to `vulnerabilities/20`, and only those. */
export const OURS = Array.from({ length: LIMITS.runs }, (_, index) => category(index));

/** Whether an alert is the scan's: Trivy's, in one of its categories. */
export const isOurs = (alert: Alert) =>
  alert.tool?.name === 'Trivy' && OURS.includes(alert.most_recent_instance?.category ?? '');

/** An alert's key, as sarif.ts's `alertKey` gives a result's: its rule, its file and line, and its message. */
export const keyOf = ({ rule, most_recent_instance: at }: Alert) =>
  JSON.stringify([rule?.id ?? '', at?.location?.path ?? '', at?.location?.start_line ?? 0, at?.message?.text ?? '']);

export const WONT_FIX = "won't fix";

/**
 * What changes, in order, for the alerts given (open and dismissed) and the comments by key: dismiss an open excepted
 * one; reopen a dismissed one nothing excepts; reopen and dismiss again one whose reason or comment is not the policy's.
 */
export function changes(alerts: Alert[], excepted: Record<string, string>): Change[] {
  const out: Change[] = [];
  for (const alert of alerts) {
    if (!isOurs(alert)) continue;
    const comment = excepted[keyOf(alert)];
    if (alert.state === 'open' && comment !== undefined) out.push({ number: alert.number, to: 'dismissed', comment });
    if (alert.state !== 'dismissed') continue;
    if (comment === undefined) out.push({ number: alert.number, to: 'open' });
    else if (alert.dismissed_reason !== WONT_FIX || (alert.dismissed_comment ?? '').trim() !== comment.trim())
      out.push({ number: alert.number, to: 'open' }, { number: alert.number, to: 'dismissed', comment });
  }
  return out;
}

/** GitHub's REST API, as far as this uses it, so the tests give it recorded answers. */
export interface Api {
  /** An answer, and its list's last page, where it is not that page's own. */
  get(path: string): Promise<{ body: unknown; last?: number | undefined }>;
  patch(path: string, body: Record<string, string>): Promise<unknown>;
}

/**
 * The repository's Trivy alerts in a state, every page; or, with `while`, those it holds for, in the order `query` asks
 * for, stopping at the first that it does not.
 */
export async function alertsIn(
  api: Api,
  repository: string,
  state: 'open' | 'dismissed' | 'fixed',
  options: { query?: string; while?: (alert: Alert) => boolean } = {},
) {
  const first = `/repos/${repository}/code-scanning/alerts?tool_name=Trivy&state=${state}&per_page=100${options.query ?? ''}`;
  return everyPage(first, async (path) => {
    const { body, last } = await api.get(path);
    if (!Array.isArray(body)) throw new Error(`code scanning answered ${path} with something other than a list`);
    const items = options.while ? (body as Alert[]).filter(options.while) : (body as Alert[]);
    return { items, last, more: items.length === body.length };
  });
}

/**
 * Waits until every category has an analysis of the upload with no error, and throws when one still has none after five
 * minutes: code scanning can drop part of an upload and call its processing complete.
 */
export async function processed(api: Api, repository: string, upload: string, wait = () => sleep(30_000)) {
  for (let tries = 10; ; tries--) {
    const { body } = await api.get(`/repos/${repository}/code-scanning/analyses?sarif_id=${upload}&per_page=100`);
    const kept = (body as { category: string; error: string }[]).filter(({ error }) => !error);
    const lost = OURS.filter((ours) => !kept.some(({ category }) => category === ours));
    if (!lost.length) return;
    if (tries === 1) throw new Error(`code scanning kept no analysis of this upload in ${lost.join(', ')}`);
    await wait();
  }
}

/**
 * Holds the repository's alerts to the comments by key: reads the dismissed alerts, and the open ones only when
 * something is excepted, then makes each change. A change that fails stops the run with the rest unmade.
 */
export async function hold(api: Api, repository: string, excepted: Record<string, string>, log = console.log) {
  const dismissed = await alertsIn(api, repository, 'dismissed');
  const open = Object.keys(excepted).length ? await alertsIn(api, repository, 'open') : [];
  const todo = changes([...open, ...dismissed], excepted);
  for (const change of todo)
    await api.patch(
      `/repos/${repository}/code-scanning/alerts/${change.number}`,
      change.to === 'open'
        ? { state: 'open' }
        : { state: 'dismissed', dismissed_reason: WONT_FIX, dismissed_comment: change.comment },
    );
  const dismissedNow = todo.filter((change) => change.to === 'dismissed').map((change) => change.number);
  const reopened = todo.filter((change) => change.to === 'open' && !dismissedNow.includes(change.number));
  const again = todo.filter((change) => change.to === 'open' && dismissedNow.includes(change.number));
  log(
    `Alerts held to the policy: ${Object.keys(excepted).length} results excepted, ${dismissedNow.length - again.length} alerts dismissed, ${again.length} dismissed again with a new comment, ${reopened.length} reopened.`,
  );
  for (const change of reopened) log(`  Reopened #${change.number}: dismissed, and no exception in force.`);
  return todo;
}

/** The API through fetch, with the token; a list's last page is its `Link: rel="last"`'s. */
export function realApi(token: string, base = process.env.GITHUB_API_URL ?? 'https://api.github.com'): Api {
  const ask = async (method: string, path: string, body?: Record<string, string>) => {
    const response = await fetch(path.startsWith('http') ? path : `${base}${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
        'content-type': 'application/json',
      },
      ...(body && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${(await response.text()).slice(0, 300)}`);
    return { body: await response.json(), link: response.headers.get('link') ?? '' };
  };
  return {
    async get(path) {
      const { body, link } = await ask('GET', path);
      return { body, last: lastPage(link) };
    },
    patch: async (path, body) => (await ask('PATCH', path, body)).body,
  };
}

export async function main([file]: string[]): Promise<number> {
  const { GH_TOKEN: token, SARIF_ID: upload } = process.env;
  if (!file || !token || !upload) {
    console.error("Usage: GH_TOKEN=<token> SARIF_ID=<the upload's id> alerts.ts <exceptions.json>");
    return 2;
  }
  try {
    const { repository, excepted } = JSON.parse(readFileSync(file, 'utf-8')) as {
      repository: string;
      excepted: Record<string, string>;
    };
    const api = realApi(token);
    await processed(api, repository, upload);
    await hold(api, repository, excepted);
    return 0;
  } catch (error) {
    console.error(`::error::The alerts could not be held to the policy: ${(error as Error).message}`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
