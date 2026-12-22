import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * dependabot.sh, sourced as copies.sh sources it, beside a `gh` that stands for GitHub: Dependabot's open and closed
 * pull requests on a copy are a file the fake reads, and every write asked of GitHub, and every summon (the one push
 * to `main` these functions can make), is a line of one log. The state of 22 December 2026: the app copy's reset
 * reopened #773, the group of the factory's workflows, summoned Dependabot for it, and the summon's commit and the
 * merge of #832 held 8a's deploy to its limit.
 */
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const APP = 'the-roganator/cv-worlds-worst-website-scratch';
const FACTORY = 'the-roganator/cv-software-factory-scratch';
const GROUP = 'ci: bump the factory group with 6 updates';
const SYFT = 'chore(deps): bump anchore/syft from v1.54.0 to v1.55.0';
const BASELINE_AT = '2026-12-22T15:00:00Z';
const BEFORE = '2026-12-01T00:00:00Z';

type Pull = { number: number; title: string; open: boolean; head?: string; conflicting?: boolean };

function reset(o: { copy: string; pulls: Pull[]; keepFactory?: string }) {
  const dir = mkdtempSync(join(tmpdir(), 'dependabot-'));
  dirs.push(dir);
  const [log, pulls] = [join(dir, 'log'), join(dir, 'pulls')];
  writeFileSync(log, '');
  // `<state>\t<number>\t<lowercased title>\t<branch>\t<mergeable>\t<head's date>`.
  writeFileSync(
    pulls,
    o.pulls
      .map(
        (p) =>
          `${p.open ? 'open' : 'closed'}\t${p.number}\t${p.title.toLowerCase()}\tdependabot/b-${p.number}\t${p.conflicting ? 'CONFLICTING' : 'MERGEABLE'}\t${p.head ?? BEFORE}\n`,
      )
      .join(''),
  );
  writeFileSync(
    join(dir, 'gh'),
    `#!/usr/bin/env bash
case "$*" in
  'pr list'*'--state open'*'number,title,headRefName'*) awk -F'\\t' '$1 == "open" { print $2 "\\t" $3 "\\t" $4 }' "${pulls}" ;;
  'pr list'*'--state open'*) awk -F'\\t' '$1 == "open" { print $3 }' "${pulls}" ;;
  'pr list'*'--state closed'*) awk -F'\\t' '$1 == "closed" { print $2 "\\t" $3 }' "${pulls}" ;;
  'pr view '*'headRefOid'*) echo "oid-$3" ;;
  'pr view '*'mergeable'*) awk -F'\\t' -v n="$3" '$2 == n { print $5 }' "${pulls}" ;;
  'api repos/'*'/commits/oid-'*) n=\${2##*oid-}; awk -F'\\t' -v n="$n" '$2 == n { print $6 }' "${pulls}" ;;
  'api repos/'*'/commits/baseline'*) echo baseline-sha ;;
  'api repos/'*'/activity'*) echo "${BASELINE_AT}" ;;
  'pr close '*|'pr reopen '*|'pr comment '*) echo "gh $1 $2 $3 \${@: -1}" >>"${log}" ;;
  *) echo "unexpected: gh $*" >&2; exit 1 ;;
esac
`,
  );
  chmodSync(join(dir, 'gh'), 0o755);
  const ran = spawnSync(
    'bash',
    [
      '-c',
      `set -euo pipefail
say() { printf '\\n== %s\\n' "$*"; }
die() { printf 'copies.sh: %s\\n' "$*" >&2; exit 1; }
FACTORY_COPY=${FACTORY} APP_COPY=${APP}
source "${join(import.meta.dirname, '..', 'baseline.env')}"
${o.keepFactory ? `DEPENDABOT_KEEP_FACTORY='${o.keepFactory}'` : ''}
source "${join(import.meta.dirname, 'gh-retry.sh')}"
source "${join(import.meta.dirname, 'dependabot.sh')}"
summon_dependabot() { echo "summon $1" >>"${log}"; }
dependabot_only_needed ${o.copy}`,
    ],
    { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GH_RETRY_PAUSE: '0' } },
  );
  return {
    status: ran.status,
    out: ran.stdout,
    err: ran.stderr,
    log: readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
  };
}
const summons = (log: string[]) => log.filter((l) => l.startsWith('summon'));

describe("the app copy's reset and Dependabot's pull requests", () => {
  it('closes an open pull request for the factory’s workflows, however fresh, and summons nothing', () => {
    const ran = reset({ copy: APP, pulls: [{ number: 832, title: GROUP, open: true, head: '2026-12-22T19:00:00Z' }] });
    expect(ran.status).toBe(0);
    expect(ran.log.some((l) => l.startsWith('gh pr close 832'))).toBe(true);
    expect(ran.log.some((l) => l.startsWith('gh pr reopen'))).toBe(false);
    expect(summons(ran.log)).toEqual([]);
    expect(ran.out).toContain("closed Dependabot's #832");
    expect(ran.out).toContain("test 20's run summons a fresh one");
  });

  it('leaves a closed one for the factory’s workflows closed, asks nothing of Dependabot, and summons nothing (#773)', () => {
    const ran = reset({ copy: APP, pulls: [{ number: 773, title: GROUP, open: false }] });
    expect(ran.status).toBe(0);
    expect(ran.log).toEqual([]);
    expect(ran.err).not.toContain('773');
  });

  it('reopens a closed one it keeps (Syft’s) and asks for a recreate, but summons nothing though it is stale', () => {
    const ran = reset({
      copy: APP,
      pulls: [
        { number: 773, title: GROUP, open: false },
        { number: 790, title: SYFT, open: false, conflicting: true },
      ],
    });
    expect(ran.status).toBe(0);
    expect(ran.log).toEqual([`gh pr reopen 790 ${APP}`, 'gh pr comment 790 @dependabot recreate']);
    expect(summons(ran.log)).toEqual([]);
    expect(ran.out).toContain("nothing is summoned, as the app copy's main stays at its baseline");
  });

  it('keeps an open Syft pull request and asks for a recreate, closing none of a single dependency', () => {
    const ran = reset({ copy: APP, pulls: [{ number: 790, title: SYFT, open: true }] });
    expect(ran.status).toBe(0);
    expect(ran.log).toEqual(['gh pr comment 790 @dependabot recreate']);
  });
});

describe("the factory copy's reset still summons for a stale pull request it reopened", () => {
  it('reopens a kept one, asks for a recreate, and summons Dependabot on the factory copy once', () => {
    const ran = reset({
      copy: FACTORY,
      keepFactory: 'bump pino',
      pulls: [{ number: 1300, title: 'chore(deps): bump pino from 10.3.1 to 10.4.0', open: false }],
    });
    expect(ran.status).toBe(0);
    expect(ran.log).toEqual([
      `gh pr reopen 1300 ${FACTORY}`,
      'gh pr comment 1300 @dependabot recreate',
      'summon factory',
    ]);
  });
});
