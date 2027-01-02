/**
 * The programs a `run:` step calls, read from its script well enough to say which ones it needs, and where the
 * simulation gets each: bash itself, the Mac's own system, the Mac's mise tools, the runner's shims, or the world's
 * fake tools. A step that calls a program none of them gives would run on the Mac's copy, or fail on its absence, so
 * the drift test names it before it can.
 */

/** Where each program a patching workflow's steps call comes from in the simulation. */
export const PROGRAMS: Record<string, string> = {
  // bash's own.
  cd: 'bash',
  echo: 'bash',
  printf: 'bash',
  test: 'bash',
  '[': 'bash',
  read: 'bash',
  exit: 'bash',
  set: 'bash',
  export: 'bash',
  // The Mac's system, which a step's PATH ends with.
  cat: 'system',
  cp: 'system',
  mkdir: 'system',
  rm: 'system',
  mv: 'system',
  grep: 'system',
  sed: 'system',
  id: 'system',
  jq: 'system',
  base64: 'system',
  tr: 'system',
  git: 'system, with file its only protocol and https://github.com/ rewritten to the bare repositories',
  // The Mac's mise tools, first after the shims.
  node: 'mise',
  pnpm: 'mise',
  mise: 'the runner, a link to the Mac’s own',
  // The runner's shims.
  date: 'runner shim, moved to the simulation’s time',
  sudo: 'runner shim, which runs the command as the runner’s user',
  gh: 'runner shim, `gh api` in Node, answered by the fake GitHub',
  // The world's fake tools, first on PATH.
  docker: 'world shim',
};

/**
 * What scripts/locked-tools.sh and scripts/sandbox.sh call of GitHub's runner that the Mac has not, or not alike: the
 * shims of `shims/machine/`, which the runner's `bash` puts before every other for the two alone. What else they call
 * (`awk`, `find`, `install`, `realpath`, `tar`…) is the Mac's own, by options both take.
 */
export const MACHINE: Record<string, string> = {
  chown: 'the real one to a number; to a user the Mac has not, nothing but a check that it was made',
  id: 'the real one, but for whether a user was made',
  sha256sum: "the world's checksum of a download, held to the one locked",
  sleep: 'no wait',
  sudo: 'the command as the Mac’s user, with what `--preserve-env` names of the environment',
  'systemd-run': 'the command with what `--setenv` gives it, in an empty folder of its own (`systemd-run.ts`)',
  uname: 'x86_64, as GitHub’s runner is',
  useradd: 'a user of the job’s alone',
};

const KEYWORDS = new Set([
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'case',
  'esac',
  'for',
  'while',
  'until',
  'do',
  'done',
  'in',
  'function',
  'select',
  '!',
  '{',
  '}',
  '[[',
  ']]',
  '(',
  ')',
  ';;',
  'time',
  'local',
  'declare',
  'readonly',
  'return',
  'break',
  'continue',
  'true',
  'false',
  ':',
  'shift',
  'unset',
  'eval',
  'exec',
]);

/**
 * The programs a script calls, by the word at each place a command starts: a line's start, after `;`, `&&`, `||`,
 * `|`, `$(` and a keyword, past any `NAME=value` before it. A case's patterns, a word built from a variable or a
 * quote, a path (a checkout's own script) and what a heredoc feeds are not read as programs.
 */
export function programs(script: string): Set<string> {
  const out = new Set<string>();
  const lines = script
    .replace(/\$\{\{[\s\S]*?\}\}/g, 'X')
    .replace(/\\\n/g, ' ')
    .split('\n');
  let heredoc: string | undefined;
  for (const raw of lines) {
    if (heredoc !== undefined) {
      if (raw.trim() === heredoc) heredoc = undefined;
      continue;
    }
    const opened = /<<-?\s*['"]?(\w+)['"]?/.exec(raw);
    if (opened && !raw.includes('<<<')) heredoc = opened[1];
    let line = raw.trim();
    if (line.startsWith('#')) continue;
    // A case's pattern, `a | b)`, is no command; what follows it may be.
    const pattern = /^[\w*|\s.-]+\)\s*(.*)$/.exec(line);
    if (pattern && !line.includes('(')) line = pattern[1] ?? '';
    const segments = line
      .replace(/'[^']*'/g, "''")
      .replace(/"(?:[^"\\]|\\.)*"/g, (quoted) => {
        // A command substitution inside a quote starts a command too.
        const inner = [...quoted.matchAll(/\$\(([^()]*)\)/g)].map((match) => match[1]).join(' ; ');
        return inner ? `"" ; ${inner}` : '""';
      })
      .split(/;;|;|&&|\|\||\||\$\(|`|\bthen\b|\bdo\b|\belse\b/);
    for (const segment of segments) {
      const words = segment.trim().split(/\s+/).filter(Boolean);
      let index = 0;
      while (index < words.length) {
        const word = (words[index] as string).replace(/^[({]+/, '');
        if (word === '' || KEYWORDS.has(word) || /^\w+=/.test(word) || /^[<>]|^\d?[<>]/.test(word)) {
          index++;
          continue;
        }
        // A path is a script of a checkout's, which runs as the checkout has it.
        if (/^[\w.[-]+$/.test(word) && !/^\d+$/.test(word)) out.add(word);
        break;
      }
    }
  }
  return out;
}
