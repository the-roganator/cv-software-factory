/**
 * Enough of GraphQL to answer what the factory sends: a document's one operation, its fields with their aliases,
 * arguments and selections, variables, inline fragments and named fragments, read by a small recursive descent; and an
 * executor that walks the selection over objects whose fields are values or functions of their arguments.
 *
 * A field the objects do not have is an error that names it and the type it was asked of, so a query the fake was not
 * taught fails loudly rather than answering something GitHub would not.
 */

export type Value =
  | { kind: 'variable'; name: string }
  | { kind: 'literal'; value: unknown }
  | { kind: 'list'; values: Value[] }
  | { kind: 'object'; fields: Record<string, Value> };

export interface Field {
  kind: 'field';
  name: string;
  alias: string | undefined;
  args: Record<string, Value>;
  selections: Selection[] | undefined;
}

export type Selection =
  Field | { kind: 'inline'; on: string | undefined; selections: Selection[] } | { kind: 'spread'; name: string };

export interface Operation {
  type: 'query' | 'mutation';
  name: string | undefined;
  selections: Selection[];
  fragments: Map<string, { on: string; selections: Selection[] }>;
}

export class GraphQLFailure extends Error {
  readonly type: string;
  constructor(message: string, type = 'INVALID') {
    super(message);
    this.type = type;
  }
}

const PUNCTUATION = /^(\.\.\.|[!$():=@[\]{|}])/;
const NAME = /^[_A-Za-z][_0-9A-Za-z]*/;
const NUMBER = /^-?\d+(\.\d+)?([eE][+-]?\d+)?/;

function tokenise(source: string): string[] {
  const tokens: string[] = [];
  let rest = source;
  while (rest.length) {
    const space = /^([\s,]+|#[^\n]*)/.exec(rest);
    if (space) {
      rest = rest.slice(space[0].length);
      continue;
    }
    if (rest.startsWith('"""')) {
      const end = rest.indexOf('"""', 3);
      tokens.push(JSON.stringify(rest.slice(3, end)));
      rest = rest.slice(end + 3);
      continue;
    }
    if (rest[0] === '"') {
      const match = /^"(?:[^"\\]|\\.)*"/.exec(rest);
      if (!match) throw new GraphQLFailure('an unterminated string');
      tokens.push(match[0]);
      rest = rest.slice(match[0].length);
      continue;
    }
    const match = PUNCTUATION.exec(rest) ?? NAME.exec(rest) ?? NUMBER.exec(rest);
    if (!match) throw new GraphQLFailure(`unexpected ${JSON.stringify(rest.slice(0, 10))}`);
    tokens.push(match[0]);
    rest = rest.slice(match[0].length);
  }
  return tokens;
}

export function parse(source: string): Operation {
  const tokens = tokenise(source);
  let at = 0;
  const peek = () => tokens[at];
  const next = () => {
    const token = tokens[at++];
    if (token === undefined) throw new GraphQLFailure('the document ends early');
    return token;
  };
  const expect = (token: string) => {
    const got = next();
    if (got !== token) throw new GraphQLFailure(`expected ${token}, found ${got}`);
  };

  const value = (): Value => {
    const token = next();
    if (token === '$') return { kind: 'variable', name: next() };
    if (token === '[') {
      const values: Value[] = [];
      while (peek() !== ']') values.push(value());
      next();
      return { kind: 'list', values };
    }
    if (token === '{') {
      const fields: Record<string, Value> = {};
      while (peek() !== '}') {
        const name = next();
        expect(':');
        fields[name] = value();
      }
      next();
      return { kind: 'object', fields };
    }
    if (token.startsWith('"')) return { kind: 'literal', value: JSON.parse(token) };
    if (token === 'true' || token === 'false') return { kind: 'literal', value: token === 'true' };
    if (token === 'null') return { kind: 'literal', value: null };
    if (NUMBER.test(token)) return { kind: 'literal', value: Number(token) };
    // An enum value.
    return { kind: 'literal', value: token };
  };

  const args = (): Record<string, Value> => {
    const out: Record<string, Value> = {};
    if (peek() !== '(') return out;
    next();
    while (peek() !== ')') {
      const name = next();
      expect(':');
      out[name] = value();
    }
    next();
    return out;
  };

  const directives = () => {
    while (peek() === '@') {
      next();
      next();
      args();
    }
  };

  const selections = (): Selection[] => {
    expect('{');
    const out: Selection[] = [];
    while (peek() !== '}') {
      if (peek() === '...') {
        next();
        if (peek() === 'on' || peek() === '{') {
          let on: string | undefined;
          if (peek() === 'on') {
            next();
            on = next();
          }
          directives();
          out.push({ kind: 'inline', on, selections: selections() });
        } else {
          out.push({ kind: 'spread', name: next() });
          directives();
        }
        continue;
      }
      let name = next();
      let alias: string | undefined;
      if (peek() === ':') {
        next();
        alias = name;
        name = next();
      }
      const fieldArgs = args();
      directives();
      out.push({ kind: 'field', name, alias, args: fieldArgs, selections: peek() === '{' ? selections() : undefined });
    }
    next();
    return out;
  };

  let operation: Operation | undefined;
  const fragments = new Map<string, { on: string; selections: Selection[] }>();
  while (at < tokens.length) {
    const token = peek();
    if (token === 'fragment') {
      next();
      const name = next();
      expect('on');
      const on = next();
      fragments.set(name, { on, selections: selections() });
      continue;
    }
    let type: 'query' | 'mutation' = 'query';
    let name: string | undefined;
    if (token === 'query' || token === 'mutation') {
      type = next() as 'query' | 'mutation';
      if (peek() !== '(' && peek() !== '{') name = next();
      if (peek() === '(') {
        // Variable definitions: read and set aside; the variables sent are what count.
        let depth = 0;
        do {
          const t = next();
          if (t === '(') depth++;
          if (t === ')') depth--;
        } while (depth > 0);
      }
      directives();
    } else if (token !== '{') {
      throw new GraphQLFailure(`expected an operation, found ${token}`);
    }
    if (operation) throw new GraphQLFailure('the fake answers a document of one operation');
    operation = { type, name, selections: selections(), fragments };
  }
  if (!operation) throw new GraphQLFailure('the document has no operation');
  return operation;
}

export function valueIn(value: Value, variables: Record<string, unknown>): unknown {
  switch (value.kind) {
    case 'variable':
      return variables[value.name];
    case 'literal':
      return value.value;
    case 'list':
      return value.values.map((v) => valueIn(v, variables));
    case 'object':
      return Object.fromEntries(Object.entries(value.fields).map(([k, v]) => [k, valueIn(v, variables)]));
  }
}

/**
 * A node the executor walks: its GraphQL type's name, and each field as a value, a node, a list of nodes, or a
 * function of the field's arguments that gives one.
 */
export interface Node {
  __typename: string;
  [field: string]: unknown;
}

/** The selection over a node, as GitHub would answer it: each field by its alias, in the order asked. */
export function execute(
  node: Node,
  selections: Selection[],
  variables: Record<string, unknown>,
  fragments: Operation['fragments'],
  path: string[] = [],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const selection of selections) {
    if (selection.kind === 'spread') {
      const fragment = fragments.get(selection.name);
      if (!fragment) throw new GraphQLFailure(`no fragment named ${selection.name}`);
      if (matches(node, fragment.on))
        Object.assign(out, execute(node, fragment.selections, variables, fragments, path));
      continue;
    }
    if (selection.kind === 'inline') {
      if (!selection.on || matches(node, selection.on))
        Object.assign(out, execute(node, selection.selections, variables, fragments, path));
      continue;
    }
    const key = selection.alias ?? selection.name;
    if (selection.name === '__typename') {
      out[key] = node.__typename;
      continue;
    }
    if (!(selection.name in node)) {
      throw new GraphQLFailure(
        `the fake GitHub's GraphQL has no field "${selection.name}" on ${node.__typename} (at ${[...path, selection.name].join('.')}): teach it in sim/github/graphql.ts`,
      );
    }
    let value = node[selection.name];
    if (typeof value === 'function') {
      const args = Object.fromEntries(Object.entries(selection.args).map(([k, v]) => [k, valueIn(v, variables)]));
      value = (value as (args: Record<string, unknown>) => unknown)(args);
    }
    out[key] = shape(value, selection, variables, fragments, [...path, key]);
  }
  return out;
}

function shape(
  value: unknown,
  selection: Field,
  variables: Record<string, unknown>,
  fragments: Operation['fragments'],
  path: string[],
): unknown {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.map((v) => shape(v, selection, variables, fragments, path));
  if (selection.selections) {
    if (typeof value !== 'object') throw new GraphQLFailure(`${path.join('.')} is a scalar and takes no selection`);
    return execute(value as Node, selection.selections, variables, fragments, path);
  }
  return value;
}

/** Whether a node is of a type or implements an interface a fragment names. */
function matches(node: Node, on: string): boolean {
  if (node.__typename === on) return true;
  const implemented = (node as { __implements?: string[] }).__implements;
  return Array.isArray(implemented) && implemented.includes(on);
}
