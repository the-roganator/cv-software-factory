import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * summon.sh, sourced through rulesets.sh as copies.sh sources it, beside a `gh` that stands for GitHub: Dependabot's
 * pull requests on the copy (title, branch, state) and the branches still there are files the fake reads, and every
 * change asked of GitHub, the clone's git and the rulesets is a line of one log, so what came before the summon's push
 * is read back. The state of 22 December 2026: #1213's branch outlived its close, and Dependabot opened nothing.
 */
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const FACTORY = 'the-roganator/cv-software-factory-scratch';
const POSTGRES = 'dependabot/docker/deploy/base/postgres/docker-f821c1472d';
const PLAYWRIGHT = 'dependabot/playwright-7b17d5e073';
const ACTIONS = 'dependabot/github_actions/actions-70eb640c93';
const REMAKE = 'bump postgres in /deploy/base/postgres';
const GROUP = 'dependabot/github_actions/factory-3f1c0a9e2b';
const APP = 'the-roganator/cv-worlds-worst-website-scratch';

type Pull = { title: string; branch: string; open: boolean };

function summon(o: { pulls: Pull[]; branches: string[]; copy?: string; side?: string; failDelete?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), 'summon-'));
  dirs.push(dir);
  const [log, pulls, refs] = [join(dir, 'log'), join(dir, 'pulls'), join(dir, 'refs')];
  writeFileSync(log, '');
  // As each read's --jq would print it: Dependabot's, any state, as `<lowercased title>\t<branch>`; the open ones'
  // branches; the branches under dependabot/.
  writeFileSync(
    pulls,
    o.pulls.map((p) => `${p.open ? 'open' : 'closed'}\t${p.title.toLowerCase()}\t${p.branch}\n`).join(''),
  );
  writeFileSync(refs, o.branches.map((b) => `${b}\n`).join(''));
  writeFileSync(
    join(dir, 'gh'),
    `#!/usr/bin/env bash
case "$*" in
  'pr list'*'--state all'*) cut -f2,3 "${pulls}" ;;
  'pr list'*'--state open'*) awk -F'\\t' '$1 == "open" { print $3 }' "${pulls}" ;;
  'api --paginate repos/'*'/git/matching-refs/heads/dependabot/'*) cat "${refs}" ;;
  'api -X DELETE '*) echo "gh $*" >>"${log}"; ${o.failDelete ? 'echo "HTTP 422" >&2; exit 1' : 'exit 0'} ;;
  *) echo "unexpected: gh $*" >&2; exit 1 ;;
esac
`,
  );
  chmodSync(join(dir, 'gh'), 0o755);
  const side = o.side ?? 'factory';
  mkdirSync(join(dir, 'work', side, '.github'), { recursive: true });
  writeFileSync(join(dir, 'work', side, '.github/dependabot.yml'), 'version: 2\n');
  const ran = spawnSync(
    'bash',
    [
      '-c',
      `set -euo pipefail
say() { printf '\\n== %s\\n' "$*"; }
die() { printf 'copies.sh: %s\\n' "$*" >&2; exit 1; }
WORK="${join(dir, 'work')}" FACTORY_COPY="${o.copy ?? FACTORY}" APP_COPY=the-roganator/cv-worlds-worst-website-scratch
SUMMONED="chore(scratch): ask Dependabot to look now" DEPENDABOT_REMAKE_FACTORY='${REMAKE}'
DEPENDABOT_SUMMON_APP='bump the factory group'
source "${join(import.meta.dirname, 'rulesets.sh')}"
source "${join(import.meta.dirname, 'summon.sh')}"
git() { echo "git $3" >>"${log}"; }
ruleset() { echo "ruleset $1 $2" >>"${log}"; }
summon_dependabot ${side}`,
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
const deleted = (log: string[]) => log.filter((l) => l.includes('DELETE')).map((l) => l.replace(/.*heads\//, ''));
const pushAt = (log: string[]) => log.findIndex((l) => l.startsWith('git push'));

describe('a summon on the factory copy, and Dependabot’s stale branches for Postgres', () => {
  it('deletes the branch a closed pull request for Postgres left, before the summon’s push', () => {
    const ran = summon({
      pulls: [
        { title: `chore(deps): Bump postgres in /deploy/base/postgres`, branch: POSTGRES, open: false },
        { title: `chore(deps): bump postgres in /deploy/base/postgres`, branch: POSTGRES, open: false },
      ],
      branches: [POSTGRES],
    });
    expect(ran.status).toBe(0);
    expect(deleted(ran.log)).toEqual([POSTGRES]);
    expect(ran.log.findIndex((l) => l.includes('DELETE'))).toBeLessThan(pushAt(ran.log));
    expect(ran.log).toContain(`ruleset ${FACTORY} disabled`);
    expect(ran.out).toContain(`deleted Dependabot's branch ${POSTGRES}`);
  });

  it('keeps a branch an open pull request heads, and one already gone is not asked for', () => {
    const open = summon({
      pulls: [{ title: `chore(deps): Bump postgres in /deploy/base/postgres`, branch: POSTGRES, open: true }],
      branches: [POSTGRES],
    });
    expect(open.status).toBe(0);
    expect(deleted(open.log)).toEqual([]);
    expect(open.out).toContain(`kept Dependabot's branch ${POSTGRES}: an open pull request heads it`);
    const gone = summon({
      pulls: [{ title: `chore(deps): bump postgres in /deploy/base/postgres`, branch: POSTGRES, open: false }],
      branches: [],
    });
    expect(gone.status).toBe(0);
    expect(deleted(gone.log)).toEqual([]);
    expect(pushAt(gone.log)).toBeGreaterThanOrEqual(0);
  });

  it('never deletes a branch of another entry: Playwright’s group, the actions', () => {
    const ran = summon({
      pulls: [
        {
          title: 'chore(deps): bump the "playwright" group with 2 updates across multiple ecosystems',
          branch: PLAYWRIGHT,
          open: false,
        },
        { title: 'chore(deps): bump the actions group with 3 updates', branch: ACTIONS, open: false },
        { title: 'chore(deps): bump postgres in /deploy/base/postgres', branch: POSTGRES, open: false },
      ],
      branches: [PLAYWRIGHT, ACTIONS, POSTGRES],
    });
    expect(ran.status).toBe(0);
    expect(deleted(ran.log)).toEqual([POSTGRES]);
  });

  it('deletes no Postgres branch on the app copy’s summon, nor any on a repository whose name does not end -scratch', () => {
    const pulls = [{ title: 'chore(deps): bump postgres in /deploy/base/postgres', branch: POSTGRES, open: false }];
    const app = summon({ pulls, branches: [POSTGRES], side: 'app' });
    expect(app.status).toBe(0);
    expect(deleted(app.log)).toEqual([]);
    const real = summon({ pulls, branches: [POSTGRES], copy: 'the-roganator/cv-software-factory' });
    expect(real.status).toBe(1);
    expect(real.log).toEqual([]);
    expect(real.err).toContain('does not look like a scratch copy; refusing');
  });

  it('says a branch it could not delete, and summons all the same', () => {
    const ran = summon({
      pulls: [{ title: 'chore(deps): bump postgres in /deploy/base/postgres', branch: POSTGRES, open: false }],
      branches: [POSTGRES],
      failDelete: true,
    });
    expect(ran.status).toBe(0);
    expect(ran.err).toContain(`could not delete Dependabot's branch ${POSTGRES}`);
    expect(pushAt(ran.log)).toBeGreaterThan(0);
  });
});

describe("test 20's summon on the app copy", () => {
  it('deletes the branch a closed pull request for the factory’s workflows left, then pushes the summon', () => {
    const ran = summon({
      pulls: [
        { title: 'ci: bump the factory group with 6 updates', branch: GROUP, open: false },
        { title: 'chore(deps): bump anchore/syft from v1.54.0 to v1.55.0', branch: 'dependabot/syft', open: false },
      ],
      branches: [GROUP, 'dependabot/syft'],
      side: 'app',
    });
    expect(ran.status).toBe(0);
    expect(deleted(ran.log)).toEqual([GROUP]);
    expect(ran.log.findIndex((l) => l.includes('DELETE'))).toBeLessThan(pushAt(ran.log));
    expect(ran.log).toContain(`ruleset ${APP} disabled`);
  });
});
