/**
 * The bash the steps run on. GitHub's runners have bash 5; the Mac has only its own `/bin/bash`, 3.2, and neither mise
 * nor Homebrew gives this machine another, so the runner runs every step on 3.2 (`steps.ts`). A script that uses what
 * bash 4 or 5 added would run on GitHub and fail here, or worse run differently, so the drift test refuses any step
 * that runs for real and uses one of them (`bashFourOnly`): the steps stay within what both run alike.
 */
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: bash's own `${…}`, as a step's script writes it

/** What bash 4 or later added that a step could use, each with how it is written. */
const LATER: { what: string; pattern: RegExp }[] = [
  { what: 'an associative array (`declare -A`, bash 4.0)', pattern: /\b(?:declare|local|typeset)\s+-[a-zA-Z]*A/ },
  { what: 'a name reference (`declare -n`, bash 4.3)', pattern: /\b(?:declare|local|typeset)\s+-[a-zA-Z]*n\b/ },
  { what: '`mapfile` or `readarray` (bash 4.0)', pattern: /(?:^|[\s;|&(])(?:mapfile|readarray)\b/ },
  { what: 'a case change (`${x,,}`, `${x^^}`, bash 4.0)', pattern: /\$\{[#!]?\w+(?:\[[^\]]*\])?(?:,,?|\^\^?)[^}]*\}/ },
  { what: 'a transformation (`${x@Q}`, bash 4.4)', pattern: /\$\{\w+(?:\[[^\]]*\])?@[QEPAKaULuk]\}/ },
  { what: '`|&` (bash 4.0)', pattern: /\|&/ },
  { what: '`&>>` (bash 4.0)', pattern: /&>>/ },
  { what: '`coproc` (bash 4.0)', pattern: /(?:^|[\s;])coproc\b/ },
  { what: "a case's `;&` or `;;&` (bash 4.0)", pattern: /;;?&/ },
  { what: '`shopt -s globstar` or `lastpipe` (bash 4.0, 4.2)', pattern: /\bshopt\s+-s\s+.*\b(?:globstar|lastpipe)\b/ },
  {
    what: '`$EPOCHSECONDS`, `$EPOCHREALTIME`, `$BASHPID` or `$SRANDOM` (bash 4.0 and 5)',
    pattern: /\$\{?(?:EPOCHSECONDS|EPOCHREALTIME|BASHPID|SRANDOM)\b/,
  },
  { what: '`wait -n` (bash 4.3)', pattern: /\bwait\s+-n\b/ },
  { what: 'a negative subscript (`${a[-1]}`, bash 4.3)', pattern: /\$\{\w+\[-\d+\]\}/ },
  { what: "printf's `%(…)T` (bash 4.2)", pattern: /printf\s.*%\([^)]*\)T/ },
  { what: 'a brace range with a step (`{1..9..2}`, bash 4.0)', pattern: /\{-?\w+\.\.-?\w+\.\.-?\d+\}/ },
  { what: '`-v` of a variable in a test (bash 4.2)', pattern: /(?:\[\[|\btest|\[)\s+-v\s/ },
];

/** What a script uses of bash 4 or later, each said once, with the line it is first on. */
export function bashFourOnly(script: string): string[] {
  const found: string[] = [];
  const lines = script.split('\n');
  for (const { what, pattern } of LATER) {
    const at = lines.findIndex((line) => !/^\s*#/.test(line) && pattern.test(line));
    if (at >= 0) found.push(`${what}, at its line ${at + 1}`);
  }
  return found;
}
