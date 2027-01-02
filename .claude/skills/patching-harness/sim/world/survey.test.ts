/**
 * Holds survey.ts to the sources: every host the scan's, the pin step's and the review gate's modules name in their
 * code, every process they start, and every command and action the two workflows' steps run, must be one survey.ts
 * lists with who answers it; every shim it names must be in the world's `shims/`, and every fixed host of the world's
 * one `World.handlers()` answers. A change that reaches something new fails here, naming the file and the line.
 *
 * The sources are read, never run: the modules from the scripts the workflows' `run:` steps start, followed through
 * their imports. Comments are not code, so a host a doc comment names is no request; a host in a string is taken to
 * be one. TypeScript 7 gives no compiler API to node, so the sources are read by a lexer here, which knows strings,
 * templates, comments and regular expressions, and nothing more of the language than it needs.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isMap, isScalar, isSeq, LineCounter, parseDocument, type Scalar } from 'yaml';
import { SCRATCH_COPY } from '../../../../../scripts/scratch-copy.ts';
import { ACTIONS, HOSTS, TOOLS, WORLD_HOSTS } from './survey.ts';
import { World } from './world.ts';

const ROOT = resolve(import.meta.dirname, '../../../../..');
const WORKFLOWS = ['.github/workflows/vulnerabilities.yml', '.github/workflows/review.yml'];
const ADD = 'add it to survey.ts, with who answers it, and make that part answer it';

// The lexer.

interface Token {
  kind: 'ident' | 'number' | 'string' | 'template' | 'regex' | 'punct';
  text: string;
  /** A string's value; a template's text up to its first substitution or its end. */
  value?: string;
  /** A template with no substitution: as literal as a string. */
  whole?: boolean;
  /** A template's text that ends where a substitution starts, after which an expression begins. */
  opens?: boolean;
  start: number;
  end: number;
}

/** Keywords after which a `/` starts a regular expression rather than dividing. */
const BEFORE_EXPRESSION = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'case',
  'do',
  'else',
  'yield',
  'await',
]);

function lex(src: string): Token[] {
  const tokens: Token[] = [];
  const braces: ('code' | 'template')[] = [];
  // A shebang is no code.
  let i = src.startsWith('#!') ? src.indexOf('\n') : 0;
  const regexAllowed = () => {
    const prev = tokens.at(-1);
    if (!prev) return true;
    if (prev.kind === 'ident') return BEFORE_EXPRESSION.has(prev.text);
    if (prev.kind === 'punct') return prev.text !== ')' && prev.text !== ']';
    return prev.kind === 'template' && prev.opens === true;
  };
  // A template's text from `from` to its end or its next substitution.
  const templateChunk = (from: number, first: boolean) => {
    let j = from;
    while (j < src.length) {
      if (src[j] === '\\') j += 2;
      else if (src[j] === '`') {
        tokens.push({
          kind: 'template',
          text: src.slice(from, j),
          value: src.slice(from, j),
          whole: first,
          start: from,
          end: j + 1,
        });
        return j + 1;
      } else if (src[j] === '$' && src[j + 1] === '{') {
        tokens.push({
          kind: 'template',
          text: src.slice(from, j),
          value: src.slice(from, j),
          whole: false,
          opens: true,
          start: from,
          end: j,
        });
        braces.push('template');
        return j + 2;
      } else j++;
    }
    throw new Error(`an unclosed template at line ${lineOf(src, from)}`);
  };
  while (i < src.length) {
    const c = src[i] as string;
    const next = src[i + 1];
    if (/\s/.test(c)) i++;
    else if (c === '/' && next === '/') i = src.indexOf('\n', i) === -1 ? src.length : src.indexOf('\n', i);
    else if (c === '/' && next === '*') {
      const close = src.indexOf('*/', i + 2);
      i = close === -1 ? src.length : close + 2;
    } else if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === '\\' ? 2 : 1;
      const raw = src.slice(i + 1, j);
      tokens.push({
        kind: 'string',
        text: src.slice(i, j + 1),
        value: raw.replace(/\\(.)/g, '$1'),
        start: i,
        end: j + 1,
      });
      i = j + 1;
    } else if (c === '`') i = templateChunk(i + 1, true);
    else if (c === '}' && braces.at(-1) === 'template') {
      braces.pop();
      i = templateChunk(i + 1, false);
    } else if (c === '/' && regexAllowed()) {
      let j = i + 1;
      let inClass = false;
      while (j < src.length && (inClass || src[j] !== '/')) {
        if (src[j] === '\n') throw new Error(`a regular expression runs past line ${lineOf(src, i)}`);
        if (src[j] === '\\') j++;
        else if (src[j] === '[') inClass = true;
        else if (src[j] === ']') inClass = false;
        j++;
      }
      j++;
      while (j < src.length && /[a-z]/i.test(src[j] as string)) j++;
      tokens.push({ kind: 'regex', text: src.slice(i, j), start: i, end: j });
      i = j;
    } else if (/[A-Za-z_$#]/.test(c)) {
      let j = i + 1;
      while (j < src.length && /[\w$]/.test(src[j] as string)) j++;
      tokens.push({ kind: 'ident', text: src.slice(i, j), start: i, end: j });
      i = j;
    } else if (/\d/.test(c)) {
      let j = i + 1;
      while (j < src.length && /[\w.]/.test(src[j] as string)) j++;
      tokens.push({ kind: 'number', text: src.slice(i, j), start: i, end: j });
      i = j;
    } else {
      const three = src.slice(i, i + 3);
      const two = src.slice(i, i + 2);
      const text =
        three === '...' ? three : two === '?.' && !/\d/.test(src[i + 2] ?? '') ? two : two === '=>' ? two : c;
      if (text === '{') braces.push('code');
      if (text === '}') braces.pop();
      tokens.push({ kind: 'punct', text, start: i, end: i + text.length });
      i += text.length;
    }
  }
  return tokens;
}

const lineOf = (src: string, at: number) => src.slice(0, at).split('\n').length;
const isLiteral = (token: Token | undefined) =>
  token?.kind === 'string' || (token?.kind === 'template' && token.whole === true);
const punct = (token: Token | undefined, text: string) => token?.kind === 'punct' && token.text === text;
const ident = (token: Token | undefined, text?: string) =>
  token?.kind === 'ident' && (text === undefined || token.text === text);

// What a module imports, names and starts.

interface Import {
  spec: string;
  typeOnly: boolean;
}

function importsOf(tokens: Token[]): Import[] {
  const found: Import[] = [];
  for (const [i, token] of tokens.entries()) {
    if (!ident(token, 'import') && !ident(token, 'export')) continue;
    if (punct(tokens[i - 1], '.') || punct(tokens[i - 1], '?.')) continue;
    const next = tokens[i + 1];
    if (ident(token, 'import') && punct(next, '(') && isLiteral(tokens[i + 2])) {
      found.push({ spec: tokens[i + 2]?.value ?? '', typeOnly: false });
      continue;
    }
    if (ident(token, 'import') && next?.kind === 'string') {
      found.push({ spec: next.value ?? '', typeOnly: false });
      continue;
    }
    const typeOnly = ident(next, 'type') && !ident(tokens[i + 2], 'from');
    // An export that names no module (`export const`, `export function`) is passed over.
    if (ident(token, 'export') && !punct(next, '{') && !punct(next, '*') && !typeOnly) continue;
    for (let j = i + 1; j < tokens.length && !punct(tokens[j], ';'); j++) {
      if (ident(tokens[j], 'from') && tokens[j + 1]?.kind === 'string') {
        found.push({ spec: tokens[j + 1]?.value ?? '', typeOnly });
        break;
      }
    }
  }
  return found;
}

/** Each `http(s)://<host>` in a string or a template's text, where it names a host. */
function hostsOf(tokens: Token[]): { host: string; at: number }[] {
  const found: { host: string; at: number }[] = [];
  for (const token of tokens) {
    if (token.kind !== 'string' && token.kind !== 'template') continue;
    for (const m of (token.value ?? '').matchAll(/\bhttps?:\/\/([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g))
      found.push({ host: (m[1] as string).toLowerCase(), at: token.start });
  }
  return found;
}

const CHILD_PROCESS = new Set(['node:child_process', 'child_process']);
const SPAWNS = new Set(['execFile', 'execFileSync', 'spawn', 'spawnSync', 'exec', 'execSync', 'fork']);

interface Spawn {
  /** The executable, where the first argument is a literal. */
  tool?: string;
  /** The first argument's source, where it is not. */
  dynamic?: string;
  /** The first element of the arguments, where it is a literal. */
  subcommand?: string;
  at: number;
}

/**
 * Each process a module starts: by a function of `node:child_process` it imports, a promisified one it names
 * (`const run = promisify(execFile)`), or one promisified where it is called.
 */
function spawnsOf(tokens: Token[], src: string): Spawn[] {
  const names = new Set<string>();
  const spaces = new Set<string>();
  for (const [i, token] of tokens.entries()) {
    if (!ident(token, 'import') || punct(tokens[i + 1], '.') || punct(tokens[i + 1], '(')) continue;
    let j = i + 1;
    while (j < tokens.length && !ident(tokens[j], 'from')) j++;
    if (!CHILD_PROCESS.has(tokens[j + 1]?.value ?? '')) continue;
    for (let k = i + 1; k < j; k++) {
      const each = tokens[k];
      if (!ident(each) || each?.text === 'type' || each?.text === 'as') continue;
      if (ident(tokens[k - 1], 'as') && punct(tokens[k - 2], '*')) spaces.add(each?.text ?? '');
      else if (ident(tokens[k + 1], 'as')) {
        if (SPAWNS.has(each?.text ?? '')) names.add(tokens[k + 2]?.text ?? '');
        k += 2;
      } else if (SPAWNS.has(each?.text ?? '')) names.add(each?.text ?? '');
    }
  }
  // `promisify(<a spawn>)`, at `i` (the name `promisify`, or `util` of `util.promisify`): where its `)` is.
  const promisified = (i: number) => {
    let k = i;
    if (ident(tokens[k], 'util') && punct(tokens[k + 1], '.')) k += 2;
    if (!ident(tokens[k], 'promisify') || !punct(tokens[k + 1], '(')) return -1;
    const named = tokens[k + 2];
    const spawn =
      (ident(named) && names.has(named?.text ?? '')) ||
      (ident(named) &&
        spaces.has(named?.text ?? '') &&
        punct(tokens[k + 3], '.') &&
        SPAWNS.has(tokens[k + 4]?.text ?? ''));
    if (!spawn) return -1;
    const close = ident(named) && names.has(named?.text ?? '') ? k + 3 : k + 5;
    return punct(tokens[close], ')') ? close : -1;
  };
  for (const [i, token] of tokens.entries()) {
    if (!(ident(token, 'const') || ident(token, 'let') || ident(token, 'var'))) continue;
    const name = tokens[i + 1];
    if (!ident(name) || !punct(tokens[i + 2], '=')) continue;
    const close = promisified(i + 3);
    if (close >= 0 && !punct(tokens[close + 1], '(')) names.add(name?.text ?? '');
  }
  const found: Spawn[] = [];
  const argumentAt = (open: number, at: number) => {
    const first: Token[] = [];
    let depth = 0;
    let k = open + 1;
    for (; k < tokens.length; k++) {
      const each = tokens[k] as Token;
      if (depth === 0 && (punct(each, ',') || punct(each, ')'))) break;
      if (punct(each, '(') || punct(each, '[') || punct(each, '{')) depth++;
      if (punct(each, ')') || punct(each, ']') || punct(each, '}')) depth--;
      first.push(each);
    }
    const subcommand =
      punct(tokens[k], ',') && punct(tokens[k + 1], '[') && isLiteral(tokens[k + 2]) ? tokens[k + 2]?.value : undefined;
    const spawn: Spawn = { at, ...(subcommand === undefined ? {} : { subcommand }) };
    if (first.length === 1 && isLiteral(first[0])) spawn.tool = first[0]?.value ?? '';
    else spawn.dynamic = src.slice(first[0]?.start ?? open, first.at(-1)?.end ?? open);
    found.push(spawn);
  };
  for (const [i, token] of tokens.entries()) {
    const prev = tokens[i - 1];
    const accessed = punct(prev, '.') || punct(prev, '?.') || ident(prev, 'function');
    if (ident(token) && names.has(token.text) && punct(tokens[i + 1], '(') && !accessed) argumentAt(i + 1, token.start);
    else if (
      ident(token) &&
      spaces.has(token.text) &&
      punct(tokens[i + 1], '.') &&
      SPAWNS.has(tokens[i + 2]?.text ?? '') &&
      punct(tokens[i + 3], '(')
    )
      argumentAt(i + 3, token.start);
    else if (!accessed) {
      const close = promisified(i);
      if (close >= 0 && punct(tokens[close + 1], '(')) argumentAt(close + 1, token.start);
    }
  }
  return found;
}

// The workflows.

interface Step {
  workflow: string;
  job: string;
  name: string;
  run?: string;
  /** The line of the script's first line. */
  runLine: number;
  uses?: string;
  usesLine: number;
}

function stepsOf(workflow: string): Step[] {
  const text = readFileSync(join(ROOT, workflow), 'utf-8');
  const lines = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lines });
  const jobs = doc.get('jobs', true);
  const steps: Step[] = [];
  if (!isMap(jobs)) return steps;
  const lineAt = (node: unknown) => (isScalar(node) && node.range ? lines.linePos(node.range[0]).line : 0);
  for (const pair of jobs.items) {
    const job = String(isScalar(pair.key) ? pair.key.value : pair.key);
    if (!isMap(pair.value)) continue;
    const uses = pair.value.get('uses', true);
    if (isScalar(uses))
      steps.push({ workflow, job, name: '', runLine: 0, uses: String(uses.value), usesLine: lineAt(uses) });
    const list = pair.value.get('steps', true);
    if (!isSeq(list)) continue;
    for (const item of list.items) {
      if (!isMap(item)) continue;
      const run = item.get('run', true) as Scalar | undefined;
      const used = item.get('uses', true) as Scalar | undefined;
      const block = run?.type === 'BLOCK_LITERAL' || run?.type === 'BLOCK_FOLDED';
      steps.push({
        workflow,
        job,
        name: String(item.get('name') ?? ''),
        ...(isScalar(run) ? { run: String(run.value) } : {}),
        runLine: lineAt(run) + (block ? 1 : 0),
        ...(isScalar(used) ? { uses: String(used.value) } : {}),
        usesLine: lineAt(used),
      });
    }
  }
  return steps;
}

interface Command {
  word: string;
  args: string[];
  /** The script's line, from 0. */
  line: number;
}

/** The sandbox a job with a secret runs its tools in, by its path in either checkout. */
const SANDBOX = /(^|\/)scripts\/sandbox\.sh$/;

const SHELL_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', '{', '}', '!']);
/** The shell's own commands, which start no process. */
const BUILTINS = new Set([
  'echo',
  'printf',
  'cd',
  'exit',
  'export',
  'set',
  'unset',
  'shift',
  'read',
  'local',
  'return',
  'true',
  'false',
  'test',
  '[',
  '[[',
  ':',
  'break',
  'continue',
  'wait',
  'trap',
]);

/**
 * The commands a bash script starts: each simple command's word, its arguments unquoted, and those in its command
 * substitutions; a case's patterns, assignments, redirections' targets and the shell's keywords are no command. A
 * command run through `sudo`, `env`, `mise exec … --` or `scripts/sandbox.sh … --` is a command of its own too.
 */
function shellCommands(script: string, startLine = 0): Command[] {
  type ShellToken = { word: string; line: number } | { op: string; line: number };
  const tokens: ShellToken[] = [];
  const nested: Command[] = [];
  let line = startLine;
  let word: string | undefined;
  let wordLine = line;
  const add = (text: string) => {
    if (word === undefined) {
      word = '';
      wordLine = line;
    }
    word += text;
  };
  const end = () => {
    if (word !== undefined) tokens.push({ word, line: wordLine });
    word = undefined;
  };
  // A substitution's end: the `)` that closes it, past quotes and nested parentheses.
  const closing = (from: number) => {
    let depth = 1;
    let j = from;
    while (j < script.length) {
      const c = script[j];
      if (c === '\\') j++;
      else if (c === "'") j = script.indexOf("'", j + 1);
      else if (c === '"') {
        j++;
        while (j < script.length && script[j] !== '"') j += script[j] === '\\' ? 2 : 1;
      } else if (c === '(') depth++;
      else if (c === ')' && --depth === 0) return j;
      j++;
    }
    throw new Error('an unclosed command substitution');
  };
  const substitute = (from: number) => {
    const close = closing(from);
    nested.push(...shellCommands(script.slice(from, close), line));
    add('X');
    return close + 1;
  };
  let i = 0;
  while (i < script.length) {
    const c = script[i] as string;
    if (c === '\\' && script[i + 1] === '\n') {
      end();
      line++;
      i += 2;
    } else if (c === '\\') {
      add(script[i + 1] ?? '');
      i += 2;
    } else if (c === '\n') {
      end();
      tokens.push({ op: '\n', line });
      line++;
      i++;
    } else if (c === ' ' || c === '\t') {
      end();
      i++;
    } else if (c === '#' && word === undefined) {
      while (i < script.length && script[i] !== '\n') i++;
    } else if (c === "'") {
      const close = script.indexOf("'", i + 1);
      add(script.slice(i + 1, close));
      line += script.slice(i, close).split('\n').length - 1;
      i = close + 1;
    } else if (c === '"') {
      add('');
      i++;
      while (i < script.length && script[i] !== '"') {
        if (script[i] === '\\') {
          add(script[i + 1] ?? '');
          i += 2;
        } else if (script[i] === '$' && script[i + 1] === '(') i = substitute(i + 2);
        else {
          if (script[i] === '\n') line++;
          add(script[i] as string);
          i++;
        }
      }
      i++;
    } else if (c === '$' && script[i + 1] === '(') i = substitute(i + 2);
    else if (c === '<' || c === '>') {
      end();
      while (i < script.length && /[<>&\d-]/.test(script[i] as string)) i++;
      tokens.push({ op: 'redirect', line });
    } else if (/[;&|()]/.test(c)) {
      end();
      const two = script.slice(i, i + 2);
      const op = two === ';;' || two === '&&' || two === '||' ? two : c;
      tokens.push({ op, line });
      i += op.length;
    } else {
      add(c);
      i++;
    }
  }
  end();

  const commands: Command[] = [];
  const cases: boolean[] = [];
  let current: { word: string; line: number }[] = [];
  let header = false;
  let target = false;
  const finish = () => {
    let words = current;
    current = [];
    while (words[0] && (SHELL_KEYWORDS.has(words[0].word) || /^[A-Za-z_]\w*=/.test(words[0].word)))
      words = words.slice(1);
    if (!words[0] || words[0].word === 'for') return;
    commands.push({ word: words[0].word, args: words.slice(1).map((w) => w.word), line: words[0].line });
  };
  for (const token of tokens) {
    if (cases.at(-1)) {
      // A case's pattern, up to its `)`.
      if ('word' in token && token.word === 'esac') cases.pop();
      else if ('op' in token && token.op === ')') cases[cases.length - 1] = false;
      continue;
    }
    if ('op' in token) {
      if (token.op === 'redirect') {
        target = true;
        continue;
      }
      finish();
      if (token.op === ';;' && cases.length) cases[cases.length - 1] = true;
      continue;
    }
    if (target) {
      target = false;
      continue;
    }
    if (header) {
      if (token.word === 'in') {
        header = false;
        cases.push(true);
      }
      continue;
    }
    if (!current.length && token.word === 'case') {
      header = true;
      continue;
    }
    if (!current.length && token.word === 'esac') {
      cases.pop();
      continue;
    }
    current.push(token);
  }
  finish();
  const all = [...commands, ...nested];
  // A command another starts: `sudo <command>`, `env [NAME=value]… <command>`, and what follows a `--`.
  for (const command of [...all]) {
    let rest: string[] | undefined;
    if (command.word === 'sudo')
      rest = command.args.slice(
        Math.max(
          0,
          command.args.findIndex((arg) => !arg.startsWith('-')),
        ),
      );
    if (command.word === 'env') rest = command.args.filter((arg) => !/^[A-Za-z_]\w*=/.test(arg));
    const starts = (command.word === 'mise' && command.args[0] === 'exec') || SANDBOX.test(command.word);
    if (starts && command.args.includes('--')) rest = command.args.slice(command.args.indexOf('--') + 1);
    if (rest?.[0]) all.push({ word: rest[0], args: rest.slice(1), line: command.line });
  }
  return all;
}

// The sources: the scripts the steps start, and everything they import.

/** The workspace's packages by name: a source that imports one by name imports its files. */
function workspacePackages() {
  const packages = new Map<string, string>();
  for (const parent of ['apps', 'packages'])
    for (const name of readdirSync(join(ROOT, parent))) {
      const file = join(ROOT, parent, name, 'package.json');
      if (existsSync(file))
        packages.set((JSON.parse(readFileSync(file, 'utf-8')) as { name: string }).name, dirname(file));
    }
  if (existsSync(join(ROOT, 'policy/package.json')))
    packages.set(
      (JSON.parse(readFileSync(join(ROOT, 'policy/package.json'), 'utf-8')) as { name: string }).name,
      join(ROOT, 'policy'),
    );
  return packages;
}

/** A script a step names, `node`'s or its own, from the repository's root: the factory's checkout is at `factory/` in some jobs. */
function scriptPath(arg: string) {
  const path = arg.replace(/^\$\{?GITHUB_WORKSPACE\}?\//, '');
  if (
    path.startsWith('factory/') &&
    !existsSync(join(ROOT, path)) &&
    existsSync(join(ROOT, path.slice('factory/'.length)))
  )
    return path.slice('factory/'.length);
  return path;
}

interface Source {
  file: string;
  src: string;
  tokens: Token[];
}

function readSources() {
  const steps = WORKFLOWS.flatMap(stepsOf);
  const commands = steps.flatMap((step) =>
    step.run === undefined ? [] : shellCommands(step.run).map((command) => ({ step, command })),
  );
  const entries = [
    ...new Set(
      commands
        .filter(({ command }) => command.word === 'node')
        .flatMap(({ command }) => command.args.filter((arg) => arg.endsWith('.ts')).slice(0, 1))
        .map(scriptPath),
    ),
  ].sort();
  const packages = workspacePackages();
  const sources = new Map<string, Source>();
  const unresolved: string[] = [];
  const thirdParty: string[] = [];
  const queue = entries.map((entry) => join(ROOT, entry));
  while (queue.length) {
    const path = queue.shift() as string;
    const file = relative(ROOT, path);
    if (sources.has(file)) continue;
    if (!existsSync(path)) {
      unresolved.push(file);
      continue;
    }
    const src = readFileSync(path, 'utf-8');
    let tokens: Token[];
    try {
      tokens = lex(src);
    } catch (error) {
      throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
    sources.set(file, { file, src, tokens });
    for (const { spec, typeOnly } of importsOf(tokens)) {
      if (typeOnly || spec.startsWith('node:')) continue;
      if (spec.startsWith('.')) {
        queue.push(resolve(dirname(path), spec));
        continue;
      }
      const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : (spec.split('/')[0] as string);
      const dir = packages.get(name);
      if (!dir) {
        thirdParty.push(`${file}: ${spec}`);
        continue;
      }
      const exports = (
        JSON.parse(readFileSync(join(dir, 'package.json'), 'utf-8')) as { exports?: Record<string, string> }
      ).exports;
      const target = exports?.[`.${spec.slice(name.length)}`];
      if (target) queue.push(join(dir, target));
      else unresolved.push(`${file}: ${spec}`);
    }
  }
  return { steps, commands, entries, sources: [...sources.values()], unresolved, thirdParty };
}

const READ = readSources();

/** The hosts survey.ts lists as named by a source. */
const SOURCE_HOSTS = new Set(HOSTS.filter((each) => each.named === 'source').map((each) => each.host));

describe('the lexer and the readers', () => {
  it('reads a host in a string, never in a comment', () => {
    const src = [
      '/** Fetches https://doc.example.org, as a doc comment says. */',
      '// and https://line.example.org',
      "const url = 'https://code.example.org/x';",
      'const quoted = /["\']https:\\/\\/regex.example.org/;',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a source's template, read here as its text
      'const template = `https://template.example.org/${name}/https://later.example.org`;',
    ].join('\n');
    expect(hostsOf(lex(src)).map((each) => each.host)).toEqual([
      'code.example.org',
      'template.example.org',
      'later.example.org',
    ]);
  });

  it('reads every spawn, by an import, an alias or a promisify at the call', () => {
    const src = [
      "import { execFile, execFileSync as sync } from 'node:child_process';",
      "import { promisify } from 'node:util';",
      "/** run('comment') is no spawn. */",
      'const run = promisify(execFile);',
      "const x = /'/.exec('not a spawn');",
      "await run(\n  'docker',\n  ['run', '--rm'],\n);",
      "sync('git', ['-C', dir]);",
      "await promisify(execFile)('helm', ['version', '--short']);",
      "await run(path, ['--version']);",
      "other.run('not ours');",
    ].join('\n');
    expect(spawnsOf(lex(src), src).map(({ tool, dynamic, subcommand }) => ({ tool, dynamic, subcommand }))).toEqual([
      { tool: 'docker', dynamic: undefined, subcommand: 'run' },
      { tool: 'git', dynamic: undefined, subcommand: '-C' },
      { tool: 'helm', dynamic: undefined, subcommand: 'version' },
      { tool: undefined, dynamic: 'path', subcommand: '--version' },
    ]);
  });

  it("reads a step's commands, past a case's patterns, quotes and substitutions", () => {
    const script = [
      'case "$GITHUB_EVENT_NAME" in',
      '  schedule | pull_request) ;;',
      '  push) [ -n "$X" ] || exit 1 ;;',
      'esac',
      'version=$(node a.ts --pnpm-version scanned)',
      'echo "day=$(date -u +%Y-%m-%d)" >> "$GITHUB_OUTPUT"',
      'if [ -d "$D" ]; then sudo chown -R "$(id -u):$(id -g)" "$D"; fi',
      'mise exec "pnpm@$version" -- node "$GITHUB_WORKSPACE/b.ts" \\',
      '  --out "$RUNNER_TEMP"',
      'factory/scripts/sandbox.sh --read "$D" -- node "$GITHUB_WORKSPACE/c.ts" || status=$?',
    ].join('\n');
    const words = shellCommands(script)
      .map((each) => `${each.line}:${each.word}`)
      .sort();
    expect(words).toEqual(
      [
        '2:[',
        '2:exit',
        '4:node',
        '5:echo',
        '5:date',
        '6:[',
        '6:sudo',
        '6:id',
        '6:id',
        '6:chown',
        '7:mise',
        '7:node',
        '9:factory/scripts/sandbox.sh',
        '9:node',
      ].sort(),
    );
  });
});

describe('the survey', () => {
  it('reads the scripts the workflows run, and what they import', () => {
    expect(READ.unresolved).toEqual([]);
    // Each source read to its end with its brackets in pairs: a regular expression or a string misread would not be.
    const unbalanced = READ.sources.filter(({ tokens }) =>
      ['()', '[]', '{}'].some(
        ([open, close]) =>
          tokens.filter((t) => punct(t, open as string)).length !==
          tokens.filter((t) => punct(t, close as string)).length,
      ),
    );
    expect(unbalanced.map((each) => each.file)).toEqual([]);
    for (const entry of [
      'apps/factory/src/vulnerabilities/scan.ts',
      'apps/factory/src/vulnerabilities/deadlines.ts',
      'apps/factory/src/vulnerabilities/keep-state.ts',
      'apps/factory/src/vulnerabilities/coverage.ts',
      'apps/factory/src/vulnerabilities/graph.ts',
      'apps/factory/src/vulnerabilities/alerts.ts',
      'scripts/pins.ts',
      'scripts/moves.ts',
      'scripts/review-gate.ts',
    ])
      expect(READ.entries).toContain(entry);
    const files = READ.sources.map((each) => each.file);
    for (const imported of [
      'scripts/derive.ts',
      'scripts/derive-in-sandbox.ts',
      'scripts/sides.ts',
      'scripts/sandbox.ts',
      'apps/factory/src/vulnerabilities/run-trivy.ts',
      'apps/runner/src/pins.ts',
      'apps/factory/src/vulnerabilities/registry.ts',
      'apps/factory/src/vulnerabilities/inventory.ts',
      'apps/factory/src/gates/lockfile-scan.ts',
    ])
      expect(files).toContain(imported);
  });

  it('finds no package of a third party in the sources, whose requests it could not read', () => {
    expect(
      READ.thirdParty.map(
        (each) => `${each}: a package the sources import may reach a host unread here; read it, and ${ADD}`,
      ),
    ).toEqual([]);
  });

  it('lists every host a source names', () => {
    const missing: string[] = [];
    for (const { file, src, tokens } of READ.sources)
      for (const { host, at } of hostsOf(tokens))
        if (!SOURCE_HOSTS.has(host))
          missing.push(`${file}:${lineOf(src, at)}: names ${host}, which survey.ts's HOSTS does not list: ${ADD}`);
    expect(missing).toEqual([]);
  });

  it('names no host a source no longer names', () => {
    const named = new Set(READ.sources.flatMap(({ tokens }) => hostsOf(tokens).map((each) => each.host)));
    const built = new Set(['registry-1.docker.io']);
    const stale = [...SOURCE_HOSTS].filter((host) => !named.has(host) && !built.has(host));
    expect(stale.map((host) => `survey.ts lists ${host} as named by a source, and none names it: take it out`)).toEqual(
      [],
    );
  });

  it('lists every process a source starts, and each shim by its callers and subcommands', () => {
    const missing: string[] = [];
    for (const { file, src, tokens } of READ.sources)
      for (const spawn of spawnsOf(tokens, src)) {
        const where = `${file}:${lineOf(src, spawn.at)}`;
        if (spawn.dynamic !== undefined) {
          const listed = Object.values(TOOLS).some((tool) =>
            tool.dynamic?.some((each) => each.file === file && each.argument === spawn.dynamic),
          );
          if (!listed)
            missing.push(
              `${where}: starts a process by \`${spawn.dynamic}\`, which no tool's \`dynamic\` in survey.ts names: ${ADD}`,
            );
          continue;
        }
        const tool = TOOLS[spawn.tool ?? ''];
        if (!tool) {
          missing.push(`${where}: starts ${spawn.tool}, which survey.ts's TOOLS does not list: ${ADD}`);
          continue;
        }
        if (tool.answeredBy !== 'shim') continue;
        if (!tool.spawnedBy.some((caller) => caller.file === file))
          missing.push(
            `${where}: starts ${spawn.tool}, a shim's tool, and survey.ts does not name this file among its callers: add it, with its arguments, and check the fake takes them`,
          );
        if (spawn.subcommand !== undefined && !tool.subcommands?.includes(spawn.subcommand))
          missing.push(
            `${where}: starts ${spawn.tool} ${spawn.subcommand}, a subcommand survey.ts does not list for its shim: add it there and to the fake`,
          );
      }
    expect(missing).toEqual([]);
  });

  it('names no caller that no longer starts its tool', () => {
    const spawned = new Map<string, Set<string>>();
    for (const { file, src, tokens } of READ.sources)
      for (const spawn of spawnsOf(tokens, src)) {
        const key = spawn.tool ?? `dynamic:${spawn.dynamic}`;
        spawned.set(file, (spawned.get(file) ?? new Set()).add(key));
      }
    const stale: string[] = [];
    for (const [name, tool] of Object.entries(TOOLS)) {
      for (const caller of tool.spawnedBy)
        if (!spawned.get(caller.file)?.has(name))
          stale.push(`survey.ts says ${caller.file} starts ${name}, and it does not`);
      for (const each of tool.dynamic ?? [])
        if (!spawned.get(each.file)?.has(`dynamic:${each.argument}`))
          stale.push(`survey.ts says ${each.file} starts ${name} by \`${each.argument}\`, and it does not`);
    }
    expect(stale).toEqual([]);
  });

  // A scratch copy's scan carries the harness's own steps, whose commands are no part of the repository's.
  it.skipIf(SCRATCH_COPY)("lists every command the workflows' steps start, and every action they use", () => {
    const missing: string[] = [];
    for (const { step, command } of READ.commands) {
      if (BUILTINS.has(command.word)) continue;
      const where = `${step.workflow}:${step.runLine + command.line} (${step.job}${step.name ? `, "${step.name}"` : ''})`;
      const tool = TOOLS[command.word.includes('/') ? scriptPath(command.word) : command.word];
      if (!tool) {
        missing.push(`${where}: runs ${command.word}, which survey.ts's TOOLS does not list: ${ADD}`);
        continue;
      }
      const subcommand = command.args.find((arg) => !arg.startsWith('-'));
      if (tool.answeredBy === 'shim' && subcommand !== undefined && !tool.subcommands?.includes(subcommand))
        missing.push(
          `${where}: runs ${command.word} ${subcommand}, a subcommand survey.ts does not list for its shim: add it there and to the fake`,
        );
    }
    for (const step of READ.steps) {
      if (step.uses === undefined) continue;
      const name = step.uses.replace(/@.*$/, '');
      if (!(name in ACTIONS))
        missing.push(
          `${step.workflow}:${step.usesLine} (${step.job}): uses ${name}, which survey.ts's ACTIONS does not list: add it there, and to the runner`,
        );
    }
    expect(missing).toEqual([]);
  });

  it("has each shim's tool in the world's shims folder", () => {
    const shims = World.empty({ now: () => 0 }).shimDir();
    const missing = Object.entries(TOOLS)
      .filter(([, tool]) => tool.answeredBy === 'shim')
      .map(([name]) => name)
      .filter((name) => {
        const file = join(shims, name);
        return !existsSync(file) || (statSync(file).mode & 0o111) === 0;
      })
      .map(
        (name) =>
          `${relative(ROOT, join(shims, name))}: survey.ts answers ${name} by a shim, and there is no executable shim of that name: write it`,
      );
    expect(missing).toEqual([]);
  });

  it("answers each of the world's fixed hosts in World.handlers()", () => {
    const handled = World.empty({ now: () => 0 }).handlers();
    const missing = WORLD_HOSTS.filter((host) => !handled.has(host)).map(
      (host) =>
        `${host}: survey.ts's WORLD_HOSTS lists it, and World.handlers() has no handler for it: register one in the world's hosts/`,
    );
    expect(missing).toEqual([]);
  });

  it("holds the world's fixed hosts to the hosts it answers by name", () => {
    const fixed = HOSTS.filter((each) => each.answeredBy === 'world' && !each.through && !each.host.startsWith('<'));
    expect(fixed.map((each) => each.host).filter((host) => !WORLD_HOSTS.includes(host))).toEqual([]);
  });
});
