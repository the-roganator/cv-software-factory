import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { APP_BOT } from '../core/catalogue.ts';
import { UNANSWERED_SAYS } from './decide.ts';

/**
 * unanswered.sh, run whole beside stand-ins for the copy, its cluster and GitHub, where everything goes as test 40
 * wants it but for what each case names: who closed the issue, and whether the variable that keeps the host away can be
 * deleted. `gh` counts the scans dispatched: the first two run with the host away, the third with it answering.
 */
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const GH = `case "$*" in
  "variable set "*) touch "$AT/set" ;;
  "variable delete "*)
    if [ -n "$STUCK" ]; then echo "HTTP 403: Resource not accessible" >&2; exit 1; fi
    if [ ! -e "$AT/set" ]; then echo "HTTP 404: Not Found" >&2; exit 1; fi
    rm "$AT/set" ;;
  "workflow run "*) echo x >>"$AT/scans" ;;
  "run list "*createdAt*) grep -c x "$AT/scans" ;;
  "run list "*) ;;
  "run download "*) echo '{"moves":[{"name":"ghcr.io/k3d-io/k3d-tools"}]}' >"\${@: -1}/moves.json" ;;
  *"Keep a host"*) if [ -e "$AT/set" ]; then echo success; else echo skipped; fi ;;
  *actions/runs/*jobs*) echo success ;;
  "issue list "*) echo 5 ;;
  "issue view "*"title,body"*) echo "$SAYS" ;;
  "issue view "*"--jq .state"*) echo CLOSED ;;
  "issue view "*) ;;
  "pr list "*) [ "$(grep -c x "$AT/scans")" -lt 3 ] || echo 9 ;;
  "pr diff "*) printf ' [[tools.k3d]]\\n-version = "5.8.3"\\n+version = "5.9.0"\\n' ;;
  "api repos/"*/issues/5*) echo "$CLOSER" ;;
  *) echo "the double holds no answer for $*" >&2; exit 1 ;;
esac`;

function unanswered(given: { closer?: string; stuck?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), 'unanswered-'));
  dirs.push(dir);
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  copyFileSync(join(import.meta.dirname, '..', 'app.env'), join(dir, 'app.env'));
  for (const name of ['unanswered.sh', 'gh-retry.sh']) copyFileSync(join(import.meta.dirname, name), join(bin, name));
  const scripts = {
    'copies.sh': 'exit 0',
    'level.sh': 'exit 0',
    'stop.sh': 'exit 0',
    mise: 'exit 0',
    sleep: 'exit 0',
    git: 'printf "%040d\\trefs/heads/main\\n" 1',
    kubectl: 'case "$*" in *replicas*) echo 0 ;; esac',
    gh: GH,
  };
  for (const [name, body] of Object.entries(scripts)) writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
  for (const name of ['unanswered.sh', ...Object.keys(scripts)]) chmodSync(join(bin, name), 0o755);
  const ran = spawnSync(join(bin, 'unanswered.sh'), [], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      PATCHING_HARNESS_STATE: join(dir, 'state'),
      SKIP_RESET: '1',
      GH_RETRY_PAUSE: '0',
      AT: dir,
      SAYS: UNANSWERED_SAYS,
      CLOSER: given.closer ?? APP_BOT,
      STUCK: given.stuck ? 'yes' : '',
    },
  });
  const line = ran.stdout.split('\n').find((each) => each.startsWith('40  ')) ?? '';
  return { status: ran.status, line, err: ran.stderr, set: existsSync(join(dir, 'set')) };
}

describe('test 40, by unanswered.sh', () => {
  it('passes the issue the App closed, and leaves no host kept away', () => {
    const run = unanswered({});
    expect(run.line, run.err).toMatch(/^40 {2}PASS {2}/);
    expect(run).toMatchObject({ status: 0, set: false });
    expect(run.err).not.toContain('SCRATCH_UNANSWERED_HOST');
  });

  it('fails the issue another bot closed', () => {
    const run = unanswered({ closer: 'github-actions[bot]' });
    expect(run.line).toMatch(/^40 {2}FAIL .*#5 was closed by github-actions\[bot\], not by the App/);
    expect(run.status).toBe(1);
  });

  it('gives no verdict where the host cannot be let answer again, and says the variable is still set', () => {
    const run = unanswered({ stuck: true });
    expect(run.line).toMatch(/^40 {2}NO VERDICT .*SCRATCH_UNANSWERED_HOST/);
    expect(run.err).toContain('HTTP 403');
    expect(run.err).toContain('SCRATCH_UNANSWERED_HOST is still set');
  });
});
