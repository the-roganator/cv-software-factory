/**
 * The runner's `gh`: GitHub's command line as far as the workflows' steps call it, `gh api`, answered by the fake
 * GitHub. The real `gh` is a Go binary that honours the refusing proxy and nothing else, so it could reach no fake; this
 * one is Node, which the preload sends to the gateway, so every request goes where any step's goes.
 *
 * It does what `gh api` does with what the steps give it: the endpoint (a path under `repos/`, or `graphql`), the
 * method (`-X`, `--method`; POST once a field is given, as gh does), headers (`-H`), fields (`-f` as strings, `-F` typed,
 * `@file` read; a query's string for a GET, the body otherwise, and a query's variables for `graphql`), `--input`,
 * `--paginate` (each page in turn, by the `Link` header) and `--jq` (each page through jq, strings printed raw, as gh
 * prints them). Its token is `GH_TOKEN`, else `GITHUB_TOKEN`. A status of 400 or more is said on stderr as gh says it,
 * the body still printed, and the exit is 1.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const API = 'https://api.github.com';

interface Call {
  endpoint: string;
  method: string | undefined;
  headers: [string, string][];
  raw: [string, string][];
  typed: [string, string][];
  input: string | undefined;
  paginate: boolean;
  jq: string | undefined;
}

function parse(args: string[]): Call {
  if (args[0] !== 'api') fail(`the simulation's gh does \`gh api\` alone, not \`gh ${args.join(' ')}\``);
  const call: Call = {
    endpoint: '',
    method: undefined,
    headers: [],
    raw: [],
    typed: [],
    input: undefined,
    paginate: false,
    jq: undefined,
  };
  const pair = (text: string): [string, string] => {
    const at = text.indexOf('=');
    return at < 0 ? [text, ''] : [text.slice(0, at), text.slice(at + 1)];
  };
  for (let i = 1; i < args.length; i++) {
    const arg = args[i] as string;
    const next = () => {
      const value = args[++i];
      if (value === undefined) fail(`${arg} needs a value`);
      return value as string;
    };
    const [flag, inline] =
      arg.startsWith('--') && arg.includes('=')
        ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]
        : [arg, undefined];
    const value = () => inline ?? next();
    switch (flag) {
      case '-X':
      case '--method':
        call.method = value().toUpperCase();
        break;
      case '-H':
      case '--header': {
        const header = value();
        const at = header.indexOf(':');
        call.headers.push([header.slice(0, at).trim(), header.slice(at + 1).trim()]);
        break;
      }
      case '-f':
      case '--raw-field':
        call.raw.push(pair(value()));
        break;
      case '-F':
      case '--field':
        call.typed.push(pair(value()));
        break;
      case '--input':
        call.input = value();
        break;
      case '--paginate':
        call.paginate = true;
        break;
      case '-q':
      case '--jq':
        call.jq = value();
        break;
      case '--silent':
      case '-i':
      case '--include':
        fail(`the simulation's gh does not do ${flag}`);
        break;
      default:
        if (flag.startsWith('-')) fail(`the simulation's gh does not know ${flag}`);
        if (call.endpoint) fail(`two endpoints: ${call.endpoint} and ${arg}`);
        call.endpoint = arg;
    }
  }
  if (!call.endpoint) fail('gh api needs an endpoint');
  return call;
}

/** A `-F` field's value, typed as gh types it: true, false, null, an integer, a file's text for `@file`, else a string. */
function typedValue(text: string): unknown {
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (text === 'null') return null;
  if (/^-?\d+$/.test(text)) return Number(text);
  if (text.startsWith('@')) return readFileSync(text.slice(1) === '-' ? 0 : text.slice(1), 'utf8');
  return text;
}

function fail(message: string): never {
  process.stderr.write(`gh: ${message}\n`);
  process.exit(1);
}

function print(text: string, jq: string | undefined) {
  if (!jq) {
    process.stdout.write(text.endsWith('\n') || !text ? text : `${text}\n`);
    return;
  }
  const done = spawnSync('jq', ['-r', jq], { input: text, encoding: 'utf8' });
  if (done.status !== 0) fail(`--jq ${jq}: ${done.stderr.trim()}`);
  process.stdout.write(done.stdout);
}

async function main() {
  const call = parse(process.argv.slice(2));
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  const fields: Record<string, unknown> = {};
  for (const [name, value] of call.raw) fields[name] = value;
  for (const [name, value] of call.typed) fields[name] = typedValue(value);
  const hasFields = Object.keys(fields).length > 0;
  const method = call.method ?? (hasFields || call.input ? 'POST' : 'GET');
  const graphql = call.endpoint === 'graphql';
  let url = /^https?:\/\//.test(call.endpoint) ? call.endpoint : `${API}/${call.endpoint.replace(/^\//, '')}`;
  let body: string | undefined;
  if (call.input) body = readFileSync(call.input === '-' ? 0 : call.input, 'utf8');
  else if (graphql) {
    const { query, ...variables } = fields;
    body = JSON.stringify({ query, variables });
  } else if (hasFields && method === 'GET') {
    const target = new URL(url);
    for (const [name, value] of Object.entries(fields)) target.searchParams.append(name, String(value));
    url = target.toString();
  } else if (hasFields) body = JSON.stringify(fields);

  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'user-agent': 'GitHub CLI (simulation)',
    ...(token ? { authorization: `token ${token}` } : {}),
    ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
  };
  for (const [name, value] of call.headers) headers[name.toLowerCase()] = value;

  for (let next: string | undefined = url; next; ) {
    const response = await fetch(next, { method, headers, ...(body !== undefined ? { body } : {}) });
    const text = await response.text();
    if (response.status >= 400) {
      process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
      let said = response.statusText;
      try {
        said = (JSON.parse(text) as { message?: string }).message ?? said;
      } catch {}
      fail(`${said} (HTTP ${response.status})`);
    }
    // GraphQL's errors come with a 200, and gh fails on them too.
    if (graphql) {
      const errors = (JSON.parse(text || '{}') as { errors?: { message: string }[] }).errors;
      if (errors?.length) {
        process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
        fail(errors.map((e) => e.message).join('; '));
      }
    }
    print(text, call.jq);
    next = call.paginate ? /<([^>]+)>;\s*rel="next"/.exec(response.headers.get('link') ?? '')?.[1] : undefined;
  }
}

await main();
