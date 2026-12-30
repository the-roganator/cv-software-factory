import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { MADE_MARK } from '../../../../apps/factory/src/github/made-marks.ts';
import { EDITS_MARK } from '../../../../apps/factory/src/github/pin-words.ts';

/**
 * copies.sh's `forget_closed`, taken from the script by its name, beside a `gh` that stands for GitHub: the App's closed
 * pull requests are a file the fake answers the list and each read from, with the script's own `--jq`, and each edit's
 * title and body are kept by its number. The marks are read back as the pin watch reads them.
 */
const dir = mkdtempSync(join(tmpdir(), 'forget-closed-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const [A, B] = ['a'.repeat(64), 'b'.repeat(64)];
const made = `<!-- factory: pin-made ${A},${B} -->`;
const edits = `<!-- factory: pin-edits ${A} -->`;
const pull = (number: number, title: string, body: string, mergedAt: string | null = null) => ({
  number,
  title,
  body,
  mergedAt,
});

it('clears the marks of the pull requests closed without a merge, and leaves a merged one’s', () => {
  writeFileSync(
    join(dir, 'pulls.json'),
    JSON.stringify([
      pull(1, 'chore(pin): move vite to 7.1.2', `Moves vite.\n\n${edits}\n${made}\n`),
      pull(2, 'chore(reset): move k3s', `Moves k3s.\n\n<!-- factory: pin-edits reset -->\n${made}\n`),
      pull(3, 'chore(reset): move node', 'Moves node.\n'),
      pull(4, 'chore(pin): move argo-cd', `${edits}\n${made}\n`, '2026-12-22T15:00:00Z'),
    ]),
  );
  writeFileSync(join(dir, 'app.env'), 'SCRATCH_APP_SLUG=scratch\n');
  writeFileSync(
    join(dir, 'gh'),
    `#!/usr/bin/env bash
what="$1 $2" n=$3
while [[ $# -gt 0 ]]; do
  case $1 in --jq) q=$2 ;; --title) title=$2 ;; --body-file) body=$2 ;; esac
  shift
done
case $what in
  'pr list') jq -r "$q" "${dir}/pulls.json" ;;
  'pr view') jq --argjson n "$n" '.[] | select(.number == $n)' "${dir}/pulls.json" | jq -r "$q" ;;
  'pr edit') { echo "$title"; cat "$body"; } >"${dir}/edited-$n" ;;
  *) echo "unexpected: gh $what" >&2; exit 1 ;;
esac
`,
  );
  chmodSync(join(dir, 'gh'), 0o755);
  const script = readFileSync(join(import.meta.dirname, 'copies.sh'), 'utf8');
  const forget = /^forget_closed\(\) \{[\s\S]*?^\}$/m.exec(script)?.[0];
  const ran = spawnSync(
    'bash',
    [
      '-c',
      `set -euo pipefail\nSKILL="${dir}"\nsource "${join(import.meta.dirname, 'gh-retry.sh')}"\n${forget}\nforget_closed copy`,
    ],
    { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GH_RETRY_PAUSE: '0' } },
  );
  expect(ran.stderr).toBe('');
  expect(ran.stdout.trimEnd().split('\n')).toEqual([
    '  retitled #1, closed by a reset',
    '  retitled #2, closed by a reset',
  ]);
  for (const [n, title] of [
    [1, 'chore(reset): move vite to 7.1.2'],
    [2, 'chore(reset): move k3s'],
  ] as const) {
    const edited = readFileSync(join(dir, `edited-${n}`), 'utf8');
    expect(edited.split('\n')[0]).toBe(title);
    expect(edited).toContain(n === 1 ? 'Moves vite.' : 'Moves k3s.');
    expect(MADE_MARK.test(edited)).toBe(false);
    expect(EDITS_MARK.test(edited)).toBe(false);
  }
});
