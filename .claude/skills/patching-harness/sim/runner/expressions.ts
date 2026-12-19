/**
 * GitHub Actions' expression language, `${{ … }}`, as GitHub's documentation gives it: literals, the contexts, property
 * access, indexes and the object filter, `!`, the comparisons, `&&` and `||` (each giving one of its operands, so
 * `a && b || c` picks a value), and the functions the workflows call. Equality and order follow GitHub's table: strings
 * compare ignoring case, and values of different types are compared as numbers. Names of contexts, properties and
 * functions are matched ignoring case, as GitHub matches them.
 *
 * A function or a context GitHub does not have, or a call with the wrong number of arguments, fails when the text is
 * parsed, naming the file and the line, so a workflow that asks for something the runner does not do fails loudly
 * rather than evaluating to nothing.
 */
import { type Where, WorkflowError } from './errors.ts';

/** The status functions, as the job or the step that evaluates a condition answers them. `always()` needs none. */
export interface Status {
  success(): boolean;
  failure(): boolean;
  cancelled(): boolean;
}

export type ContextName =
  | 'github'
  | 'env'
  | 'vars'
  | 'secrets'
  | 'inputs'
  | 'needs'
  | 'steps'
  | 'job'
  | 'jobs'
  | 'runner'
  | 'matrix'
  | 'strategy';

const CONTEXTS: readonly ContextName[] = [
  'github',
  'env',
  'vars',
  'secrets',
  'inputs',
  'needs',
  'steps',
  'job',
  'jobs',
  'runner',
  'matrix',
  'strategy',
];

/**
 * What an expression is evaluated against: the contexts this place in the workflow offers (one left undefined is not
 * available here), the status functions where a condition may call them, `hashFiles` where there is a workspace, and
 * where the text is, for the errors.
 */
export interface Scope {
  contexts: Partial<Record<ContextName, unknown>>;
  status?: Status;
  hashFiles?(patterns: string[]): string;
  where: Where;
}

/** A parsed expression. */
export type Expr =
  | { kind: 'literal'; value: null | boolean | number | string }
  | { kind: 'context'; name: ContextName }
  | { kind: 'member'; object: Expr; property: string }
  | { kind: 'index'; object: Expr; index: Expr }
  | { kind: 'filter'; object: Expr }
  | { kind: 'not'; operand: Expr }
  | { kind: 'binary'; op: '==' | '!=' | '<' | '<=' | '>' | '>=' | '&&' | '||'; left: Expr; right: Expr }
  | { kind: 'call'; name: FunctionName; args: Expr[] };

type FunctionName =
  | 'contains'
  | 'startsWith'
  | 'endsWith'
  | 'format'
  | 'join'
  | 'toJSON'
  | 'fromJSON'
  | 'hashFiles'
  | 'success'
  | 'failure'
  | 'cancelled'
  | 'always';

/** Each function GitHub offers that the workflows call, by its name in lower case: its name and its arity. */
const FUNCTIONS: Record<string, { name: FunctionName; min: number; max: number }> = {
  contains: { name: 'contains', min: 2, max: 2 },
  startswith: { name: 'startsWith', min: 2, max: 2 },
  endswith: { name: 'endsWith', min: 2, max: 2 },
  format: { name: 'format', min: 1, max: Number.POSITIVE_INFINITY },
  join: { name: 'join', min: 1, max: 2 },
  tojson: { name: 'toJSON', min: 1, max: 1 },
  fromjson: { name: 'fromJSON', min: 1, max: 1 },
  hashfiles: { name: 'hashFiles', min: 1, max: Number.POSITIVE_INFINITY },
  success: { name: 'success', min: 0, max: 0 },
  failure: { name: 'failure', min: 0, max: 0 },
  cancelled: { name: 'cancelled', min: 0, max: 0 },
  always: { name: 'always', min: 0, max: 0 },
};

const STATUS_FUNCTIONS = new Set<FunctionName>(['success', 'failure', 'cancelled', 'always']);

// The tokens.

type Token =
  | { kind: 'number'; value: number; at: number }
  | { kind: 'string'; value: string; at: number }
  | { kind: 'ident'; value: string; at: number }
  | { kind: 'punct'; value: string; at: number }
  | { kind: 'end'; at: number };

const NUMBER = /^-?(?:0x[0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/;
const IDENT = /^[A-Za-z_][A-Za-z0-9_-]*/;
const PUNCTS = ['==', '!=', '<=', '>=', '&&', '||', '(', ')', '[', ']', '.', ',', '!', '<', '>', '*'];

function tokenize(source: string, where: Where): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const fail = (message: string): never => {
    throw new WorkflowError(where, `bad expression \`${source.trim()}\`: ${message}`);
  };
  while (i < source.length) {
    const c = source[i] as string;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "'") {
      let value = '';
      let j = i + 1;
      for (;;) {
        if (j >= source.length) fail('a string is not closed');
        if (source[j] === "'") {
          if (source[j + 1] === "'") {
            value += "'";
            j += 2;
            continue;
          }
          break;
        }
        value += source[j];
        j++;
      }
      tokens.push({ kind: 'string', value, at: i });
      i = j + 1;
      continue;
    }
    const previous = tokens.at(-1);
    // A number may start with `-`; after a `.` a name is a property, which may begin with a digit.
    const afterDot = previous?.kind === 'punct' && previous.value === '.';
    const number = afterDot ? null : NUMBER.exec(source.slice(i));
    if (number && (c !== '-' || number[0].length > 1)) {
      const text = number[0];
      const value = /^-?0x/i.test(text)
        ? (text.startsWith('-') ? -1 : 1) * Number.parseInt(text.replace(/^-?0x/i, ''), 16)
        : Number(text);
      tokens.push({ kind: 'number', value, at: i });
      i += text.length;
      continue;
    }
    const ident = (afterDot ? /^[A-Za-z0-9_][A-Za-z0-9_-]*/ : IDENT).exec(source.slice(i));
    if (ident) {
      tokens.push({ kind: 'ident', value: ident[0], at: i });
      i += ident[0].length;
      continue;
    }
    const punct = PUNCTS.find((p) => source.startsWith(p, i));
    if (punct) {
      tokens.push({ kind: 'punct', value: punct, at: i });
      i += punct.length;
      continue;
    }
    fail(`unexpected \`${c}\` at ${i + 1}`);
  }
  tokens.push({ kind: 'end', at: source.length });
  return tokens;
}

// The parser: GitHub's precedence, from the tightest: `()`, `[]` and `.`, `!`, `<` `<=` `>` `>=`, `==` `!=`, `&&`, `||`.

/** Parses an expression, the text inside `${{ }}`; fails naming the file and line on anything GitHub would not take. */
export function parse(source: string, where: Where): Expr {
  const tokens = tokenize(source, where);
  let position = 0;
  const peek = () => tokens[position] as Token;
  const fail = (message: string): never => {
    throw new WorkflowError(where, `bad expression \`${source.trim()}\`: ${message}`);
  };
  const isPunct = (value: string) => {
    const token = peek();
    return token.kind === 'punct' && token.value === value;
  };
  const expect = (value: string) => {
    if (!isPunct(value)) fail(`expected \`${value}\` at ${peek().at + 1}`);
    position++;
  };

  const binary = (ops: string[], next: () => Expr) => (): Expr => {
    let left = next();
    for (;;) {
      const token = peek();
      if (token.kind !== 'punct' || !ops.includes(token.value)) return left;
      position++;
      const right = next();
      left = { kind: 'binary', op: token.value as Extract<Expr, { kind: 'binary' }>['op'], left, right };
    }
  };

  const primary = (): Expr => {
    const token = peek();
    position++;
    switch (token.kind) {
      case 'number':
        return { kind: 'literal', value: token.value };
      case 'string':
        return { kind: 'literal', value: token.value };
      case 'punct':
        if (token.value === '(') {
          const inner = or();
          expect(')');
          return inner;
        }
        return fail(`unexpected \`${token.value}\` at ${token.at + 1}`);
      case 'end':
        return fail('it ends too soon');
      case 'ident': {
        if (isPunct('(')) {
          position++;
          const known = FUNCTIONS[token.value.toLowerCase()];
          if (!known) fail(`unsupported function ${token.value}`);
          const args: Expr[] = [];
          if (!isPunct(')')) {
            for (;;) {
              args.push(or());
              if (isPunct(',')) {
                position++;
                continue;
              }
              break;
            }
          }
          expect(')');
          const { name, min, max } = known as (typeof FUNCTIONS)[string];
          if (args.length < min || args.length > max) {
            fail(
              `${name} takes ${min === max ? min : max === Number.POSITIVE_INFINITY ? `at least ${min}` : `${min} to ${max}`} argument${max === 1 ? '' : 's'}, not ${args.length}`,
            );
          }
          return { kind: 'call', name, args };
        }
        if (token.value === 'true') return { kind: 'literal', value: true };
        if (token.value === 'false') return { kind: 'literal', value: false };
        if (token.value === 'null') return { kind: 'literal', value: null };
        const name = token.value.toLowerCase() as ContextName;
        if (!CONTEXTS.includes(name)) fail(`unknown context ${token.value}`);
        return { kind: 'context', name };
      }
    }
  };

  const postfix = (): Expr => {
    let object = primary();
    for (;;) {
      if (isPunct('.')) {
        position++;
        const token = peek();
        position++;
        if (token.kind === 'punct' && token.value === '*') object = { kind: 'filter', object };
        else if (token.kind === 'ident') object = { kind: 'member', object, property: token.value };
        else if (token.kind === 'number') object = { kind: 'member', object, property: String(token.value) };
        else fail(`expected a property name at ${token.at + 1}`);
      } else if (isPunct('[')) {
        position++;
        if (isPunct('*')) {
          position++;
          expect(']');
          object = { kind: 'filter', object };
          continue;
        }
        const index = or();
        expect(']');
        object = { kind: 'index', object, index };
      } else {
        return object;
      }
    }
  };

  const unary = (): Expr => {
    if (isPunct('!')) {
      position++;
      return { kind: 'not', operand: unary() };
    }
    return postfix();
  };
  const comparison = binary(['<', '<=', '>', '>='], unary);
  const equality = binary(['==', '!='], comparison);
  const and = binary(['&&'], equality);
  const or = binary(['||'], and);

  const expr = or();
  if (peek().kind !== 'end') fail(`unexpected \`${source.slice(peek().at).trim()}\` at ${peek().at + 1}`);
  return expr;
}

// The values and GitHub's coercions.

/** An array the object filter made: a property of it is that property of each of its items. */
const FILTERED = Symbol('filtered');
type Filtered = unknown[] & { [FILTERED]: true };
const filtered = (items: unknown[]): Filtered => Object.assign(items, { [FILTERED]: true as const });
const isFiltered = (value: unknown): value is Filtered => Array.isArray(value) && FILTERED in value;

type Kind = 'null' | 'boolean' | 'number' | 'string' | 'object';
const kindOf = (value: unknown): Kind => {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'string') return 'string';
  return 'object';
};

const toNumber = (value: unknown): number => {
  switch (kindOf(value)) {
    case 'null':
      return 0;
    case 'boolean':
      return value ? 1 : 0;
    case 'number':
      return value as number;
    case 'string': {
      const text = (value as string).trim();
      if (text === '') return 0;
      if (/^-?0x[0-9a-f]+$/i.test(text)) {
        return (text.startsWith('-') ? -1 : 1) * Number.parseInt(text.replace(/^-?0x/i, ''), 16);
      }
      return Number(text);
    }
    default:
      return Number.NaN;
  }
};

/** Whether a value counts as true: everything but `false`, `0`, `-0`, `''`, `null` and `NaN`. */
const truthy = (value: unknown): boolean => {
  switch (kindOf(value)) {
    case 'null':
      return false;
    case 'boolean':
      return value as boolean;
    case 'number':
      return value !== 0 && !Number.isNaN(value);
    case 'string':
      return value !== '';
    default:
      return true;
  }
};

/**
 * A value as GitHub writes it into text: null as nothing, a boolean as `true` or `false`, a number as JavaScript writes
 * it (an integral one with no `.0`), an array as `Array` and an object as `Object`.
 */
export function stringify(value: unknown): string {
  switch (kindOf(value)) {
    case 'null':
      return '';
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      return Object.is(value, -0) ? '0' : String(value);
    case 'string':
      return value as string;
    default:
      return Array.isArray(value) ? 'Array' : 'Object';
  }
}

const upper = (text: string) => text.toUpperCase();

/** GitHub's `==`: strings ignoring case, values of different types as numbers, arrays and objects by identity. */
const equals = (a: unknown, b: unknown): boolean => {
  const ka = kindOf(a);
  const kb = kindOf(b);
  if (ka === kb) {
    switch (ka) {
      case 'null':
        return true;
      case 'string':
        return upper(a as string) === upper(b as string);
      case 'number':
        return a === b;
      default:
        return a === b;
    }
  }
  if (ka === 'object' || kb === 'object') return false;
  return toNumber(a) === toNumber(b);
};

/** GitHub's order: strings ignoring case, values of different types as numbers; NaN, an array or an object is unordered. */
const order = (a: unknown, b: unknown): number => {
  const ka = kindOf(a);
  const kb = kindOf(b);
  if (ka === 'object' || kb === 'object') return Number.NaN;
  if (ka === kb && ka === 'string') {
    const x = upper(a as string);
    const y = upper(b as string);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  const x = toNumber(a);
  const y = toNumber(b);
  if (Number.isNaN(x) || Number.isNaN(y)) return Number.NaN;
  return x < y ? -1 : x > y ? 1 : 0;
};

/** An object's property by its name, ignoring case where no key matches exactly. */
const property = (object: unknown, name: string): unknown => {
  if (object === null || typeof object !== 'object') return null;
  if (Array.isArray(object)) return null;
  const record = object as Record<string, unknown>;
  if (Object.hasOwn(record, name)) return record[name] ?? null;
  const lower = name.toLowerCase();
  const key = Object.keys(record).find((k) => k.toLowerCase() === lower);
  return key === undefined ? null : (record[key] ?? null);
};

const indexOf = (object: unknown, index: unknown): unknown => {
  if (isFiltered(object)) {
    return filtered(
      object.flatMap((item) => {
        const value = indexOf(item, index);
        return value === null ? [] : [value];
      }),
    );
  }
  if (Array.isArray(object)) {
    const n = toNumber(index);
    if (!Number.isInteger(Math.trunc(n)) || Number.isNaN(n)) return null;
    return object[Math.trunc(n)] ?? null;
  }
  return property(object, stringify(index));
};

const filter = (object: unknown): Filtered => {
  if (isFiltered(object)) {
    return filtered(object.flatMap((item) => (item !== null && typeof item === 'object' ? Object.values(item) : [])));
  }
  if (Array.isArray(object)) return filtered([...object]);
  if (object !== null && typeof object === 'object') return filtered(Object.values(object));
  return filtered([]);
};

const format = (args: unknown[], where: Where): string => {
  const template = stringify(args[0]);
  let out = '';
  for (let i = 0; i < template.length; i++) {
    const c = template[i];
    if (c === '{') {
      if (template[i + 1] === '{') {
        out += '{';
        i++;
        continue;
      }
      const close = template.indexOf('}', i);
      const index = close === -1 ? '' : template.slice(i + 1, close);
      if (!/^\d+$/.test(index) || Number(index) + 1 >= args.length) {
        throw new WorkflowError(where, `format('${template}'): no argument for \`{${index}}\``);
      }
      out += stringify(args[Number(index) + 1]);
      i = close;
    } else if (c === '}') {
      if (template[i + 1] !== '}') throw new WorkflowError(where, `format('${template}'): a \`}\` is not doubled`);
      out += '}';
      i++;
    } else {
      out += c;
    }
  }
  return out;
};

const call = (name: FunctionName, args: Expr[], scope: Scope): unknown => {
  const status = () => {
    if (!scope.status) throw new WorkflowError(scope.where, `${name}() is not available here`);
    return scope.status;
  };
  switch (name) {
    case 'success':
      return status().success();
    case 'failure':
      return status().failure();
    case 'cancelled':
      return status().cancelled();
    case 'always':
      return true;
    default:
      break;
  }
  const values = args.map((arg) => evaluateExpr(arg, scope));
  switch (name) {
    case 'contains': {
      const [search, item] = values;
      if (Array.isArray(search)) return search.some((element) => equals(element, item));
      return upper(stringify(search)).includes(upper(stringify(item)));
    }
    case 'startsWith':
      return upper(stringify(values[0])).startsWith(upper(stringify(values[1])));
    case 'endsWith':
      return upper(stringify(values[0])).endsWith(upper(stringify(values[1])));
    case 'format':
      return format(values, scope.where);
    case 'join': {
      const [array, separator] = values;
      const sep = values.length > 1 ? stringify(separator) : ',';
      if (Array.isArray(array)) return array.map(stringify).join(sep);
      return stringify(array);
    }
    case 'toJSON':
      return JSON.stringify(values[0] ?? null, null, 2);
    case 'fromJSON': {
      const text = stringify(values[0]);
      try {
        return JSON.parse(text);
      } catch (error) {
        throw new WorkflowError(scope.where, `fromJSON('${text}'): ${(error as Error).message}`);
      }
    }
    case 'hashFiles':
      if (!scope.hashFiles) throw new WorkflowError(scope.where, 'hashFiles is not available here');
      return scope.hashFiles(values.map(stringify));
  }
};

function evaluateExpr(expr: Expr, scope: Scope): unknown {
  switch (expr.kind) {
    case 'literal':
      return expr.value;
    case 'context': {
      const value = scope.contexts[expr.name];
      if (value === undefined) throw new WorkflowError(scope.where, `the context ${expr.name} is not available here`);
      return value;
    }
    case 'member': {
      const object = evaluateExpr(expr.object, scope);
      return indexOf(object, expr.property);
    }
    case 'index':
      return indexOf(evaluateExpr(expr.object, scope), evaluateExpr(expr.index, scope));
    case 'filter':
      return filter(evaluateExpr(expr.object, scope));
    case 'not':
      return !truthy(evaluateExpr(expr.operand, scope));
    case 'binary': {
      const left = evaluateExpr(expr.left, scope);
      switch (expr.op) {
        case '&&':
          return truthy(left) ? evaluateExpr(expr.right, scope) : left;
        case '||':
          return truthy(left) ? left : evaluateExpr(expr.right, scope);
        default:
          break;
      }
      const right = evaluateExpr(expr.right, scope);
      switch (expr.op) {
        case '==':
          return equals(left, right);
        case '!=':
          return !equals(left, right);
        case '<':
          return order(left, right) < 0;
        case '<=':
          return order(left, right) <= 0;
        case '>':
          return order(left, right) > 0;
        case '>=':
          return order(left, right) >= 0;
      }
      return null;
    }
    case 'call':
      return call(expr.name, expr.args, scope);
  }
}

/** Evaluates an expression, the text inside `${{ }}`, to its value. */
export function evaluate(source: string, scope: Scope): unknown {
  const value = evaluateExpr(parse(source, scope.where), scope);
  return isFiltered(value) ? [...value] : value;
}

/** Whether an expression calls a status function, so that GitHub adds no `success() &&` to it as a condition. */
export function usesStatus(expr: Expr): boolean {
  switch (expr.kind) {
    case 'literal':
    case 'context':
      return false;
    case 'member':
    case 'filter':
      return usesStatus(expr.object);
    case 'index':
      return usesStatus(expr.object) || usesStatus(expr.index);
    case 'not':
      return usesStatus(expr.operand);
    case 'binary':
      return usesStatus(expr.left) || usesStatus(expr.right);
    case 'call':
      return STATUS_FUNCTIONS.has(expr.name) || expr.args.some(usesStatus);
  }
}

// Templates in text.

type Segment = { kind: 'text'; text: string } | { kind: 'template'; source: string };

const segments = (text: string, where: Where): Segment[] => {
  const out: Segment[] = [];
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf('${{', i);
    if (open === -1) {
      out.push({ kind: 'text', text: text.slice(i) });
      break;
    }
    if (open > i) out.push({ kind: 'text', text: text.slice(i, open) });
    let j = open + 3;
    let close = -1;
    while (j < text.length) {
      if (text[j] === "'") {
        j++;
        while (j < text.length) {
          if (text[j] === "'") {
            if (text[j + 1] === "'") {
              j += 2;
              continue;
            }
            break;
          }
          j++;
        }
        j++;
        continue;
      }
      if (text.startsWith('}}', j)) {
        close = j;
        break;
      }
      j++;
    }
    if (close === -1) throw new WorkflowError(where, `a \`\${{\` is not closed: ${text.slice(open).trim()}`);
    out.push({ kind: 'template', source: text.slice(open + 3, close) });
    i = close + 2;
  }
  return out;
};

/** The source of each `${{ … }}` in a text, in order. */
export function templates(text: string, where: Where): string[] {
  return segments(text, where).flatMap((segment) => (segment.kind === 'template' ? [segment.source] : []));
}

/** A text with each `${{ … }}` replaced by its value, written as GitHub writes a value into text. */
export function interpolate(text: string, scope: Scope): string {
  return segments(text, scope.where)
    .map((segment) => (segment.kind === 'text' ? segment.text : stringify(evaluate(segment.source, scope))))
    .join('');
}

/** The one `${{ }}` a text is, with nothing but space around it, or undefined. */
const only = (text: string, where: Where): string | undefined => {
  const parts = segments(text, where).filter((segment) => segment.kind === 'template' || segment.text.trim() !== '');
  return parts.length === 1 && parts[0]?.kind === 'template' ? parts[0].source : undefined;
};

/**
 * A value as an input or a matrix takes it: a text that is one `${{ }}` and nothing else gives that expression's value
 * as it is (a boolean stays a boolean), any other text is interpolated.
 */
export function value(text: string, scope: Scope): unknown {
  const source = only(text, scope.where);
  return source === undefined ? interpolate(text, scope) : evaluate(source, scope);
}

/**
 * An `if:`, with or without `${{ }}`. One that calls no status function is `success() && (…)`, as GitHub reads it. A
 * text that mixes `${{ }}` with other text is interpolated, and is true when the result is not empty, as on GitHub.
 */
export function condition(text: string, scope: Scope): boolean {
  const trimmed = text.trim();
  const source = trimmed.includes('${{') ? only(trimmed, scope.where) : trimmed;
  if (source === undefined) {
    const status = templates(trimmed, scope.where).some((s) => usesStatus(parse(s, scope.where)));
    if (!status && !call('success', [], scope)) return false;
    return truthy(interpolate(trimmed, scope));
  }
  const expr = parse(source, scope.where);
  if (!usesStatus(expr) && !call('success', [], scope)) return false;
  return truthy(evaluateExpr(expr, scope));
}

/** The contexts and the functions an expression names, for the drift test. */
export function references(source: string, where: Where): { contexts: Set<string>; functions: Set<string> } {
  const contexts = new Set<string>();
  const functions = new Set<string>();
  const walk = (expr: Expr): void => {
    switch (expr.kind) {
      case 'literal':
        return;
      case 'context':
        contexts.add(expr.name);
        return;
      case 'member':
      case 'filter':
        walk(expr.object);
        return;
      case 'index':
        walk(expr.object);
        walk(expr.index);
        return;
      case 'not':
        walk(expr.operand);
        return;
      case 'binary':
        walk(expr.left);
        walk(expr.right);
        return;
      case 'call':
        functions.add(expr.name);
        expr.args.forEach(walk);
        return;
    }
  };
  walk(parse(source, where));
  return { contexts, functions };
}
