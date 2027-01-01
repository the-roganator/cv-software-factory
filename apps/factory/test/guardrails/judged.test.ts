/**
 * How `make guardrails` judges what it took: a refusal record taken again against the one deploy/test/ keeps,
 * egress.sh's record, and the Apps' installations against what github-settings.ts declares (guardrails/records.ts,
 * guardrails/github.ts).
 */
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { APPS } from '../../../../scripts/github-settings.ts';
import { judgeInstallations, judgeRepositories, repositoriesOf } from '../../src/guardrails/github.ts';
import { type Context, TAKERS } from '../../src/guardrails/proofs.ts';
import {
  type EgressRecord,
  judgeEgress,
  judgeRecord,
  otherIdentityProblems,
  type RefusalRecord,
} from '../../src/guardrails/records.ts';

const kept = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../../../deploy/test/${name}.json`, import.meta.url), 'utf-8')) as RefusalRecord;

describe('a refusal record taken again', () => {
  it('holds when it was taken against the same policies, and the cluster answered each case as the record says', () => {
    for (const name of [
      'route-refusals',
      'flag-stages-refusals',
      'admission-refusals',
      'mark-refusals',
      'share-key-refusals',
    ]) {
      const record = kept(name);
      const judged = judgeRecord(record, structuredClone(record));
      expect(judged.held, name).toBe(true);
      expect(
        judged.lines.some((l) => l.startsWith('✗')),
        name,
      ).toBe(false);
    }
  });

  it('does not hold when a case refused in the record is admitted now, or a case is missing or new', () => {
    const record = kept('route-refusals');
    const fresh = structuredClone(record);
    const refused = fresh.cases?.find((c) => c.outcome === 'refused');
    if (!refused) throw new Error('no refused case');
    refused.outcome = 'admitted';
    const judged = judgeRecord(record, fresh);
    expect(judged.held).toBe(false);
    expect(judged.lines).toContain(`✗ ${refused.case}: admitted now, refused in deploy/test/`);

    const fewer = { ...structuredClone(record), cases: (record.cases ?? []).slice(1) };
    expect(judgeRecord(record, fewer).lines).toContain(`✗ ${record.cases?.[0]?.case}: not asked now`);
    const more = { ...structuredClone(record), cases: [...(record.cases ?? []), { case: 'new', outcome: 'refused' }] };
    expect(judgeRecord(record, more).lines).toContain('✗ new: not in deploy/test/');
  });

  it('does not hold when what it read of the live objects differs: a route of the app refused, a key not its Secret', () => {
    const mark = kept('mark-refusals');
    const fresh = structuredClone(mark);
    const live = fresh.live as { case: string; outcome: string }[];
    const route = live[0];
    if (!route) throw new Error('no live case');
    route.outcome = 'refused';
    expect(judgeRecord(mark, fresh).lines).toContain(`✗ ${route.case}: refused now, admitted in deploy/test/`);

    const share = kept('share-key-refusals');
    const mismatched = { ...structuredClone(share), live: { ...share.live, matchesSecret: false } };
    const judged = judgeRecord(share, mismatched);
    expect(judged.held).toBe(false);
    expect(judged.lines.some((l) => /^✗ live: .*"matchesSecret":false/.test(l))).toBe(true);
  });

  it('does not hold when the cluster’s Traefik is not the one the mark’s record read, as after a move to a new k3s', () => {
    const mark = kept('mark-refusals') as RefusalRecord & { traefik: { image: string; providers: string[] } };
    expect(judgeRecord(mark, structuredClone(mark)).held).toBe(true);
    const newer = structuredClone(mark);
    newer.traefik.image = 'rancher/mirrored-library-traefik:3.8.0';
    const judged = judgeRecord(mark, newer);
    expect(judged.held).toBe(false);
    expect(judged.lines.some((l) => /^✗ traefik: .*3\.8\.0.* now, .*take the record again/.test(l))).toBe(true);
    const crossing = structuredClone(mark);
    crossing.traefik.providers.push('--providers.kubernetescrd.allowCrossNamespace=true');
    expect(judgeRecord(mark, crossing).held).toBe(false);
    // A record that reads no Traefik is judged as before.
    const route = kept('route-refusals');
    expect(judgeRecord(route, { ...structuredClone(route), traefik: newer.traefik }).held).toBe(true);
  });

  it('does not hold when taken against other policies, or against a record with no hash or no refusal', () => {
    const record = kept('route-refusals');
    expect(judgeRecord(record, { ...structuredClone(record), policyHash: 'f'.repeat(64) }).held).toBe(false);
    const { policyHash: _, ...unhashed } = record;
    expect(judgeRecord(unhashed, record).held).toBe(false);
    const admitting = { ...record, cases: (record.cases ?? []).map((c) => ({ ...c, outcome: 'admitted' })) };
    expect(judgeRecord(admitting, admitting).lines).toContain('✗ the record in deploy/test/ refuses nothing');
  });

  it('holds an image signed by another identity to a refusal for its signature, where an image of ours runs', () => {
    const record = kept('admission-refusals');
    expect(otherIdentityProblems(record)).toEqual([]);
    const byRegistry = structuredClone(record);
    for (const c of byRegistry.cases ?? []) {
      if (c.case === 'other-identity') c.message = "images must come from this project's GHCR";
    }
    expect(otherIdentityProblems(byRegistry)).toContain('✗ factory other-identity: not refused for its signature');
    expect(otherIdentityProblems({ cases: [] })).toEqual(['✗ no other-identity case was asked']);
  });
});

describe('egress.sh’s record', () => {
  const check = (result: string, tag?: string) => ({
    group: 'g',
    check: `c-${result}`,
    from: 'factory/triage',
    address: 'http://x',
    wanted: 'blocked',
    got: result === 'ok' ? 'blocked' : 'reached',
    result,
    ...(tag && { tag }),
  });

  it('holds when every check was as wanted, and says what failed first', () => {
    const record: EgressRecord = { held: true, checks: [check('ok'), check('ok', 'read-only-telemetry')] };
    expect(judgeEgress(record)).toEqual({ held: true, lines: ['2 of 2 checks as wanted'] });
    const failed = judgeEgress({ held: false, checks: [check('ok'), check('fail')] });
    expect(failed.held).toBe(false);
    expect(failed.lines[0]).toBe('FAIL  c-fail (from factory/triage, to http://x): reached, wanted blocked');
    expect(judgeEgress({ held: true, checks: [] }).held).toBe(false);
  });

  it('says which checks took more than one try, and what each earlier try got', () => {
    const earlier = ['no name: EAI_AGAIN', 'no answer: TimeoutError'];
    const retried = { ...check('ok'), wanted: 'reached', got: 'reached, HTTP 200', earlier };
    expect(judgeEgress({ held: true, checks: [check('ok'), retried] })).toEqual({
      held: true,
      lines: [
        '2 of 2 checks as wanted',
        'ok    c-ok (from factory/triage, to http://x): reached, HTTP 200 (try 3; before it, no name: EAI_AGAIN, then no answer: TimeoutError)',
      ],
    });
  });

  it('reads the readers of telemetry by their tag, for the proof that nothing writes to production', () => {
    const record: EgressRecord = { held: false, checks: [check('fail'), check('ok', 'read-only-telemetry')] };
    expect(judgeEgress(record, 'read-only-telemetry').held).toBe(true);
    expect(judgeEgress({ checks: [check('ok')] }, 'read-only-telemetry').held).toBe(false);
  });
});

describe('the Apps’ installations', () => {
  const live = Object.values(APPS).map((app, i) => ({
    id: i,
    app_slug: app.slug,
    app_id: i,
    permissions: { ...(app.permissions as Record<string, string>) },
  }));

  it('hold when each is an App declared, with exactly the permissions declared', () => {
    const { held, lines } = judgeInstallations(live);
    expect(held).toBe(true);
    expect(lines[0]).toBe(
      '✓ mrogan-software-factory (0): actions read, checks write, contents write, issues write, metadata read, pull_requests write: as declared',
    );
  });

  it('do not hold with a permission more, a level higher or less, an App not declared, or none read', () => {
    const more = structuredClone(live);
    (more[1] as (typeof more)[number]).permissions.contents = 'read';
    expect(judgeInstallations(more).lines[1]).toMatch(/contents read, declared none/);
    const higher = structuredClone(live);
    (higher[1] as (typeof higher)[number]).permissions.pull_requests = 'write';
    expect(judgeInstallations(higher).held).toBe(false);
    const less = structuredClone(live);
    delete (less[0] as (typeof less)[number]).permissions.issues;
    expect(judgeInstallations(less).lines[0]).toMatch(/issues not held/);
    const stranger = [...live, { id: 9, app_slug: 'stranger', app_id: 9, permissions: { workflows: 'write' } }];
    expect(judgeInstallations(stranger).lines.at(-1)).toBe(
      '✗ stranger (9): workflows write: not an App scripts/github-settings.ts declares; writes workflows',
    );
    expect(judgeInstallations([]).held).toBe(false);
  });
});

describe('where the scratch App is installed', () => {
  const { slug, clientId, repositories: copies, permissions } = APPS.scratch;
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
  const elsewhere = 'the-roganator/elsewhere';

  /** GitHub, answering as the App on these repositories, and what it was asked. */
  const github = (on: string[], total = on.length) => {
    const asked: { method: string; path: string; token: string; body?: unknown }[] = [];
    const request = async (method: 'GET' | 'POST', path: string, token: string, body?: unknown) => {
      asked.push({ method, path, token, ...(body !== undefined && { body }) });
      return method === 'POST'
        ? { token: 'minted' }
        : { total_count: total, repositories: on.map((full_name) => ({ full_name })) };
    };
    return { asked, request };
  };

  it('is read as the App, with a token that reads metadata alone and is narrowed to no repository', async () => {
    const { asked, request } = github([...copies]);
    expect(await repositoriesOf(7, { clientId, privateKey }, request)).toEqual([...copies].sort());
    expect(asked[0]).toMatchObject({
      method: 'POST',
      path: '/app/installations/7/access_tokens',
      body: { permissions: { metadata: 'read' } },
    });
    expect(asked[1]).toMatchObject({ method: 'GET', token: 'minted' });
  });

  it('is not read from a list cut short, or an answer that is something else', async () => {
    await expect(repositoriesOf(7, { clientId, privateKey }, github([...copies], 3).request)).rejects.toThrow(
      /listed 2 of the installation's 3/,
    );
    await expect(repositoriesOf(7, { clientId, privateKey }, async () => ({}))).rejects.toThrow(/something else/);
  });

  it('holds on the copies alone, and not on one more, one fewer, or none', () => {
    expect(judgeRepositories(slug, copies, copies).held).toBe(true);
    const more = judgeRepositories(slug, copies, [...copies, elsewhere]);
    expect(more.held).toBe(false);
    expect(more.line).toContain(`on ${elsewhere}, which is not declared`);
    expect(judgeRepositories(slug, copies, copies.slice(1)).held).toBe(false);
    expect(judgeRepositories(slug, copies, []).line).toContain('is installed on no repository');
  });

  const take = (on: string[], key: () => Promise<string>, installed = true) => {
    const entries: (string | undefined)[] = [];
    const context = {
      gh: async () => ({
        installations: installed
          ? [{ id: 7, app_slug: slug, app_id: 1, permissions }]
          : [{ id: 1, app_slug: APPS.review.slug, app_id: 2, permissions: APPS.review.permissions }],
      }),
      appKey: (entry?: string) => {
        entries.push(entry);
        return key();
      },
      asApp: github(on).request,
    } as unknown as Context;
    return { entries, taken: TAKERS['app-permissions'](context) };
  };

  it('decides the proof: held on the copies, not on another repository, and not when it cannot be read', async () => {
    const held = take([...copies], async () => privateKey);
    expect(await held.taken).toMatchObject({ held: true });
    expect(held.entries).toEqual([APPS.scratch.key]);
    expect(await take([...copies, elsewhere], async () => privateKey).taken).toMatchObject({ held: false });
    const unread = await take([...copies], async () => {
      throw new Error('no such entry');
    }).taken;
    expect(unread).toMatchObject({ held: false, output: expect.stringMatching(/could not be read: no such entry/) });
  });

  it('asks nothing while it is not installed', async () => {
    const { entries, taken } = take([], async () => privateKey, false);
    expect(await taken).toMatchObject({ held: true });
    expect(entries).toEqual([]);
  });
});
