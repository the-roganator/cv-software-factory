import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * confirm.sh, run as it is beside stand-ins for the harness, the copies and the cluster: how a pass goes on from what
 * the listing says of its baseline (`harness.ts listing`: 0 every test has something to judge, 3 some have not, 1 it
 * could not be read). `mise` stands for every `mise exec -- node harness.ts …` and writes down each it is asked.
 */
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const HEAD = 'a'.repeat(40);

function confirm(listing: { exit: number; says: string }) {
  const dir = mkdtempSync(join(tmpdir(), 'confirm-'));
  dirs.push(dir);
  const [state, calls] = [join(dir, 'state'), join(dir, 'calls')];
  mkdirSync(join(state, 'work'), { recursive: true });
  writeFileSync(join(state, 'work', 'factory.sha'), `${HEAD}\n`);
  writeFileSync(calls, '');
  copyFileSync(join(import.meta.dirname, 'confirm.sh'), join(dir, 'confirm.sh'));
  const scripts = {
    'copies.sh': 'exit 0',
    'level.sh': 'exit 0',
    'stop.sh': 'exit 0',
    gh: 'exit 0',
    // Root as `await_root` asks for it: Synced and Healthy, on the commit just pushed.
    kubectl: `case "$*" in *sync.status*) echo "Synced Healthy" ;; *sync.revision*) echo ${HEAD} ;; esac`,
    mise: `shift 4
echo "$*" >>"${calls}"
if [ "$1" = listing ]; then printf '%s\\n' "$SAYS"; exit "$LISTED"; fi`,
  };
  for (const [name, body] of Object.entries(scripts)) writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
  for (const name of ['confirm.sh', ...Object.keys(scripts)]) chmodSync(join(dir, name), 0o755);
  const ran = spawnSync(join(dir, 'confirm.sh'), [join(dir, 'logs')], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      PATCHING_HARNESS_STATE: state,
      STEPS: 'apps',
      APP_TESTS: '8a 10',
      KEEP_BASELINE: '',
      LISTING: '',
      LIMIT: '',
      SAYS: listing.says,
      LISTED: String(listing.exit),
    },
  });
  const asked = readFileSync(calls, 'utf8').trim().split('\n');
  return { status: ran.status, out: ran.stdout, apps: asked.filter((call) => call.startsWith('app ')) };
}

const APPS = ['app 8a --with 24 --limit 60', 'app 10 --limit 60'];

describe('a pass, by what its listing says', () => {
  it('runs every step where every test has something to judge', () => {
    const pass = confirm({ exit: 0, says: 'lists what its 31 tests stand on' });
    expect(pass.apps).toEqual(APPS);
    expect(pass.status).toBe(0);
  });

  it('runs every step where a test has nothing to judge, and ends as no pass, naming it', () => {
    const pass = confirm({ exit: 3, says: 'the scan lists no move\nunstaged, with nothing to judge today: 6' });
    expect(pass.apps).toEqual(APPS);
    expect(pass.status).toBe(1);
    expect(pass.out.split('##### broke, so no pass:')[1]).toContain('unstaged, with nothing to judge today: 6');
  });

  it('runs no step where the listing could not be read', () => {
    const pass = confirm({ exit: 1, says: 'scan 3 left no moves.json: run again' });
    expect(pass.apps).toEqual([]);
    expect(pass.status).toBe(1);
  });
});
