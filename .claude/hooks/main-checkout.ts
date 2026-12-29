#!/usr/bin/env node
// A PreToolUse hook on the Bash tool (.claude/settings.json): keeps a git or gh command that moves HEAD or rewrites the
// index or tree out of the main checkout, which sessions share; each works in a worktree of its own
// (scratch/worktrees/<key>). `judge` says what it refuses.
// It guards against an accident, not against a command written to get past it: git reached by another name (an alias,
// `$GIT checkout`, `eval "$X"`) passes. It looks for a refused command anywhere in the text, code and quoted text
// alike, so from the main checkout a note that says "git commit" is refused too.
// Should the hook throw, it refuses if the text holds a refused command. Should node be missing, Claude Code takes the
// failed hook as no decision, and the call runs: the hook needs mise's Node on PATH.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';

const REFUSED =
  'checkout|switch|reset|stash|rebase|merge|cherry-pick|revert|apply|am|restore|clean|commit|add|rm|mv|bisect|update-index|read-tree|checkout-index|update-ref|symbolic-ref|pull';
// Between words: white space, or a backslash and the line's end.
const SP = '(?:\\s|\\\\\\n)+';
// A word as the shell reads one: quoted parts, a `$(…)` and a character after a backslash may be spaces, anywhere in
// it (`user.name="A B"`, `/a/main\ checkout`).
const WORD = `(?:"[^"]*"|'[^']*'|\\$\\([^)]*\\)|\\\\.|[^\\s"'\\\\])+`;
// git, then its own options, then the subcommand as the next word. So `git worktree add`, `git log --grep revert` and
// `gh api …/commits` are not refused commands. An option that takes its value as the next word is named; any other
// word that starts with `-` is an option whole.
const VALUED = '-[Cc]|--(?:git-dir|work-tree|namespace|exec-path|attr-source|super-prefix|config-env)';
const GIT = `\\bgit(?:${SP}(?:(?:${VALUED})${SP}${WORD}|-${WORD}))*${SP}(?:${REFUSED})(?![-\\w])`;
// gh, its own options (each with the word after it, which may be its value), then a command that moves a checkout's
// HEAD: a pull request's checkout or merge, the repository's sync, and every `gh stack` command but the four that
// leave the checkout alone, so one the extension adds is refused until it is named here.
const STACK_SAFE = 'view|link|push|submit';
const GH = `\\bgh(?:${SP}-${WORD}(?:${SP}${WORD})?)*?${SP}(?:pr${SP}(?:checkout|merge)|repo${SP}sync|stack${SP}(?!(?:${STACK_SAFE})\\b)[a-z])`;
const NAMES = new RegExp(`${GIT}|${GH}`);
const NAMES_GIT = new RegExp(GIT, 'g');
const NAMES_GH = new RegExp(GH);
// A statement a command may begin with that sets a variable to a literal absolute path: `WT=/a/b; ` or `WT="/a b" && `.
const SETS = /^\s*([A-Za-z_]\w*)=("\/[^"$`\\]*"|'\/[^']*'|\/[^\s;&|()<>$`"'\\]*)\s*(?:;|&&|\n)/;

/**
 * The command after the variables it sets at its start, each put in where it is used. One the rest could change (set
 * again, added to, or named by for, read, unset, local, declare, export, typeset or printf) is left as written, so a target that uses
 * it is one the hook cannot follow.
 */
export function expand(command: string): string {
  const values = new Map<string, string | undefined>();
  let rest = command;
  for (let m = SETS.exec(rest); m; m = SETS.exec(rest)) {
    const name = m[1] as string;
    const value = (m[2] as string).replace(/^["']|["']$/g, '');
    // One plain word only: a value with a space or a character the shell reads would not stay one word where it is put.
    values.set(name, values.has(name) || !/^[\w./@+,:=-]+$/.test(value) ? undefined : value);
    rest = rest.slice(m[0].length);
  }
  for (const [name, value] of values) {
    const changed = new RegExp(
      `\\b${name}\\+?=|\\b(for|read|unset|local|declare|export|typeset|printf)\\b[^;\\n&|]*\\b${name}\\b`,
    );
    if (value === undefined || changed.test(rest)) continue;
    rest = rest.replace(new RegExp(`\\$\\{${name}\\}|\\$${name}(?!\\w)`, 'g'), () => value);
  }
  return rest;
}
/** A word that moves where commands act, and the target it takes (after a space, or after `=`). */
const MOVES = /(?<=^|[\s;&|(])(cd|pushd|popd|-C|--git-dir|--work-tree|GIT_DIR|GIT_WORK_TREE)(?=$|[\s;&|)=])/g;
const TARGET = /^(?:"([^"]*)"|'([^']*)'|([^\s;&|()<>]*))/;

export type Place = 'main' | 'worktree' | 'repository' | 'none' | 'missing';

/** What a directory is: the main checkout of the project's repository (its git directory `mainGitDir`), or else. */
export function placeOf(dir: string, mainGitDir: string): Place {
  let real: string;
  try {
    real = realpathSync(dir);
  } catch {
    return 'missing';
  }
  const r = spawnSync(
    'git',
    ['-C', real, 'rev-parse', '--path-format=absolute', '--absolute-git-dir', '--git-common-dir'],
    { encoding: 'utf8' },
  );
  if (r.status !== 0) return 'none';
  const [gitDir = '', common = ''] = r.stdout.trim().split('\n').map(canonical);
  if (gitDir !== common) return 'worktree';
  return common === canonical(mainGitDir) ? 'main' : 'repository';
}

const canonical = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

const branch = (dir: string): string =>
  spawnSync('git', ['-C', dir, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { encoding: 'utf8' }).stdout.trim();

const ADVICE =
  'Run it from your worktree, or as `cd /full/path/to/worktree && …` or `git -C /full/path/to/worktree …`, the path written out.';

/**
 * Why the command is refused, or undefined to let it run. Text with no refused command passes, and so does one with no
 * word that moves where commands act (`MOVES`) from a worktree, another repository or none: a commit in a worktree is
 * the common case. From the main checkout that one is refused, but for `git pull --ff-only` (or `… origin main`) alone
 * with HEAD on main.
 * With such words, each target must be a literal path (`expand`) that is not the main checkout, and only the first may
 * be relative, as the others would be read from a directory the hook cannot know. From the main checkout each must also
 * be there, a worktree or another repository, each `cd` or `pushd` must be followed by `&&`, and either the text starts
 * with one, or `-C` is its only such word, on every refused git command, and it holds no refused gh command.
 */
export function judge(written: string, cwd: string, mainGitDir: string): string | undefined {
  if (!NAMES.test(written)) return undefined;
  const command = expand(written);
  const from = placeOf(cwd, mainGitDir);
  if (from === 'missing') return `the hook cannot find ${cwd}, where the command starts. ${ADVICE}`;
  const moves = [...command.matchAll(MOVES)];
  if (!moves.length) {
    if (from !== 'main') return undefined;
    const pull = /^\s*git pull --ff-only( origin main)?\s*$/.test(command) && branch(cwd) === 'main';
    return pull ? undefined : `this would change the main checkout, which sessions share. ${ADVICE}`;
  }
  // `&` alone, not `&&`, `>&`, `&>`, `2>&1` or `|&`: the list before it runs in the background, the rest where it began.
  if (/(?<![&>|<])&(?![&>])/.test(command)) return `a lone \`&\` leaves what follows where it started. ${ADVICE}`;
  const targets: { word: string; at: number; path: string | undefined; dir: string | undefined; after: string }[] = [];
  for (const [i, m] of moves.entries()) {
    const word = m[1] as string;
    const rest = command.slice((m.index as number) + m[0].length);
    const t = TARGET.exec(rest.replace(/^(=|[ \t]+)/, '')) as RegExpExecArray;
    let path = t[1] ?? t[2] ?? t[3];
    const after = rest.replace(/^(=|[ \t]+)/, '').slice(t[0].length);
    if ((word === 'cd' || word === 'pushd') && path === '' && /^\s*($|[;&|)])/.test(after)) path = homedir();
    if (word === 'popd' || !path || path === '-' || /[$`*?[\]{}~'"\\]/.test(path.replace(/^~(?=\/|$)/, ''))) {
      return `the hook cannot tell where \`${word}\` leads. ${ADVICE}`;
    }
    path = path.replace(/^~(?=\/|$)/, homedir());
    if (!isAbsolute(path) && i > 0) return `\`${word} ${path}\`: only the first target may be relative. ${ADVICE}`;
    const dir = word === '--git-dir' || word === 'GIT_DIR' ? undefined : resolve(cwd, path);
    targets.push({ word, at: m.index as number, path: resolve(cwd, path), dir, after });
  }
  for (const t of targets) {
    const place = t.dir ? placeOf(t.dir, mainGitDir) : undefined;
    const isMain = place === 'main' || (!t.dir && canonical(t.path as string) === canonical(mainGitDir));
    if (isMain) return `\`${t.word} ${t.path}\` is the main checkout, which sessions share. ${ADVICE}`;
    if (from !== 'main') continue;
    const ok = t.dir ? place === 'worktree' || place === 'repository' : existsSync(t.path as string);
    if (!ok) return `\`${t.word} ${t.path}\` is not a worktree or a repository. ${ADVICE}`;
    if ((t.word === 'cd' || t.word === 'pushd') && !/^\s*&&/.test(t.after)) {
      return `\`${t.word} ${t.path}\` is not followed by \`&&\`, so what follows may run in the main checkout. ${ADVICE}`;
    }
  }
  if (from !== 'main') return undefined;
  if (/^\s*(cd|pushd)\s/.test(command) && targets[0]?.at === command.search(/\S/)) return undefined;
  const covered = [...command.matchAll(NAMES_GIT)].every((g) => /\s-C\s/.test(g[0]));
  if (covered && !NAMES_GH.test(command) && !targets.some((t) => t.word !== '-C')) return undefined;
  return `from the main checkout, start with \`cd <worktree> &&\`, or give every git \`-C <worktree>\`. ${ADVICE}`;
}

/** The main checkout's git directory: the common one of the project's repository, or of this hook's. */
export function mainGitDir(project = process.env.CLAUDE_PROJECT_DIR ?? import.meta.dirname): string {
  const r = spawnSync('git', ['-C', canonical(project), 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error(`git cannot say where the project's repository is: ${r.stderr.trim()}`);
  return r.stdout.trim();
}

// Run as the hook (through a symlink too, as each side is resolved), not when the tests import it.
if (process.argv[1] && canonical(process.argv[1]) === canonical(import.meta.filename)) {
  let command = '';
  let why: string | undefined;
  try {
    const input = JSON.parse(readFileSync(0, 'utf8')) as { cwd?: string; tool_input?: { command?: unknown } };
    command = typeof input.tool_input?.command === 'string' ? input.tool_input.command : '';
    why = judge(command, input.cwd ?? process.cwd(), mainGitDir());
  } catch (error) {
    why = NAMES.test(command) ? `the main-checkout hook failed, so it refuses: ${String(error)}` : undefined;
  }
  if (why) {
    const output = { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why };
    process.stdout.write(JSON.stringify({ hookSpecificOutput: output }));
  }
}
