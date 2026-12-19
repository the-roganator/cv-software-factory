// biome-ignore-all lint/suspicious/noTemplateCurlyInString: GitHub Actions' templates, as a workflow writes them.
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  condition,
  evaluate,
  interpolate,
  parse,
  references,
  type Scope,
  type Status,
  stringify,
  templates,
  usesStatus,
  value,
} from './expressions.ts';

const where = { file: '.github/workflows/test.yml', line: 7 };
const passing: Status = { success: () => true, failure: () => false, cancelled: () => false };
const failing: Status = { success: () => false, failure: () => true, cancelled: () => false };
const cancelled: Status = { success: () => false, failure: () => false, cancelled: () => true };

const scope = (overrides: Partial<Scope> = {}): Scope => ({
  where,
  status: passing,
  contexts: {
    github: {
      event_name: 'pull_request',
      ref: 'refs/heads/main',
      event: { pull_request: { title: 'fix: a', user: { login: 'dependabot[bot]' }, base: { ref: 'main' } } },
    },
    env: { BUILD: 'true', EMPTY: '' },
    vars: {},
    secrets: { KEY: 'sealed' },
    inputs: { skip: false },
    needs: {
      kind: { result: 'success', outputs: { kind: 'code' } },
      'push-console': { result: 'success', outputs: { console: 'sha256:aa' } },
    },
    steps: { layers: { outputs: { 'cache-hit': 'true' }, outcome: 'success', conclusion: 'success' } },
    job: { workflow_repository: 'owner/factory' },
    matrix: { push: 'push-console', image: 'console' },
    strategy: { 'job-index': 2 },
    ...overrides.contexts,
  },
  ...Object.fromEntries(Object.entries(overrides).filter(([key]) => key !== 'contexts')),
});

/** A scope that offers no status functions, as a value outside a condition. */
const unconditional = (): Scope => {
  const { status: _, ...rest } = scope();
  return rest;
};

const ev = (source: string, s: Scope = scope()) => evaluate(source, s);

describe('literals', () => {
  it('reads null, booleans, numbers and strings', () => {
    expect(ev('null')).toBe(null);
    expect(ev('true')).toBe(true);
    expect(ev('false')).toBe(false);
    expect(ev('711')).toBe(711);
    expect(ev('-9.2')).toBe(-9.2);
    expect(ev('0xff')).toBe(255);
    expect(ev('-2.99e-2')).toBe(-0.0299);
    expect(ev("'Mona the Octocat'")).toBe('Mona the Octocat');
    expect(ev("'It''s open source!'")).toBe("It's open source!");
  });
});

describe('contexts and properties', () => {
  it('reads a property, an index, and a name with a hyphen', () => {
    expect(ev('github.event.pull_request.title')).toBe('fix: a');
    expect(ev("github['event_name']")).toBe('pull_request');
    expect(ev('steps.layers.outputs.cache-hit')).toBe('true');
    expect(ev('strategy.job-index')).toBe(2);
  });

  it('indexes by an expression', () => {
    expect(ev("needs[matrix.push].result == 'success' && needs[matrix.push].outputs[matrix.image] || ''")).toBe(
      'sha256:aa',
    );
  });

  it('gives null for anything missing, however deep', () => {
    expect(ev('github.event.merge_group.head_ref')).toBe(null);
    expect(ev('steps.nothing.outputs.x')).toBe(null);
    expect(ev("fromJSON('[1, 2]')[5]")).toBe(null);
    expect(ev("fromJSON('[1, 2]')[1]")).toBe(2);
  });

  it('matches contexts and properties ignoring case', () => {
    expect(ev('GitHub.Event_Name')).toBe('pull_request');
    expect(ev('ENV.build')).toBe('true');
  });

  it('filters an object or an array with `.*`', () => {
    const s = scope({
      contexts: {
        env: {},
        matrix: {
          fruits: [{ name: 'apple' }, { name: 'orange' }, { colour: 'red' }],
          map: { a: { x: 1 }, b: { x: 2 } },
        },
      },
    });
    expect(ev('matrix.fruits.*.name', s)).toEqual(['apple', 'orange']);
    expect(ev('matrix.map.*.x', s)).toEqual([1, 2]);
    expect(ev("contains(matrix.fruits.*.name, 'ORANGE')", s)).toBe(true);
  });
});

describe('operators', () => {
  it('negates by truthiness', () => {
    expect(ev('!inputs.skip')).toBe(true);
    expect(ev("!''")).toBe(true);
    expect(ev('!0')).toBe(true);
    expect(ev('!null')).toBe(true);
    expect(ev("!'false'")).toBe(false);
    expect(ev('!!github')).toBe(true);
  });

  it('gives an operand from && and ||, short-circuited', () => {
    expect(
      ev("github.event_name == 'merge_group' && format('queue · {0}', github.event.merge_group.head_ref) || ''"),
    ).toBe('');
    expect(ev("'a' && 'b'")).toBe('b');
    expect(ev("'' && 'b'")).toBe('');
    expect(ev("0 || 'x'")).toBe('x');
    expect(ev("'y' || fromJSON('not json')")).toBe('y');
    expect(ev("false && fromJSON('not json')")).toBe(false);
  });

  it('binds ! tighter than comparisons, comparisons than ==, == than &&, && than ||', () => {
    expect(ev('!false == true')).toBe(true);
    expect(ev('1 < 2 == true')).toBe(true);
    expect(ev("true || false && 'x' == 'y'")).toBe(true);
    expect(ev('(true || false) && false')).toBe(false);
  });

  it('compares as GitHub does', () => {
    expect(ev("'Main' == 'main'")).toBe(true);
    expect(ev("'a' != 'A'")).toBe(false);
    expect(ev("'1' == 1")).toBe(true);
    expect(ev("'' == 0")).toBe(true);
    expect(ev('null == 0')).toBe(true);
    expect(ev('null == false')).toBe(true);
    expect(ev('true == 1')).toBe(true);
    expect(ev("'true' == true")).toBe(false);
    expect(ev("'abc' == 0")).toBe(false);
    expect(ev("'abc' != 0")).toBe(true);
    expect(ev("secrets.MISSING != ''")).toBe(false);
    expect(ev("fromJSON('[]') == fromJSON('[]')")).toBe(false);
    expect(ev('env == env')).toBe(true);
    expect(ev("fromJSON('{}') == 0")).toBe(false);
    expect(ev('1 < 2')).toBe(true);
    expect(ev('2 <= 2')).toBe(true);
    expect(ev('3 > 2')).toBe(true);
    expect(ev('2 >= 3')).toBe(false);
    expect(ev("'a' < 'B'")).toBe(true);
    expect(ev("'10' > 9")).toBe(true);
    expect(ev("'x' < 1")).toBe(false);
    expect(ev("'x' >= 1")).toBe(false);
    expect(ev("fromJSON('[]') < 1")).toBe(false);
  });
});

describe('stringify', () => {
  it('writes values as GitHub writes them into text', () => {
    expect(stringify(null)).toBe('');
    expect(stringify(undefined)).toBe('');
    expect(stringify(true)).toBe('true');
    expect(stringify(3)).toBe('3');
    expect(stringify(-0)).toBe('0');
    expect(stringify(1.5)).toBe('1.5');
    expect(stringify([1])).toBe('Array');
    expect(stringify({ a: 1 })).toBe('Object');
  });
});

describe('functions', () => {
  it('contains a string ignoring case, or an item of an array by equality', () => {
    expect(ev("contains('Hello world', 'LLO')")).toBe(true);
    expect(ev("contains('Hello', 'x')")).toBe(false);
    expect(ev('contains(fromJSON(\'["release", "deploy"]\'), needs.kind.outputs.kind)')).toBe(false);
    expect(ev('contains(fromJSON(\'["release", "code"]\'), needs.kind.outputs.kind)')).toBe(true);
    expect(ev("contains(fromJSON('[1, 2]'), '2')")).toBe(true);
  });

  it('starts and ends with, ignoring case', () => {
    expect(ev("startsWith(github.ref, 'REFS/heads/')")).toBe(true);
    expect(ev("endsWith(github.ref, 'MAIN')")).toBe(true);
    expect(ev("endsWith(github.ref, 'x')")).toBe(false);
  });

  it('formats, with doubled braces and every value written as text', () => {
    expect(ev("format('refs/heads/{0}', 'main')")).toBe('refs/heads/main');
    expect(ev("format('{{a}} {1}{0} {2}', 'x', true, null)")).toBe('{a} truex ');
    expect(() => ev("format('{1}', 'x')")).toThrow(
      `${where.file}:${where.line}: format('{1}'): no argument for \`{1}\``,
    );
    expect(() => ev("format('a } b')")).toThrow('is not doubled');
  });

  it('joins an array, or gives a string as it is', () => {
    expect(ev('join(fromJSON(\'["a", 1, true]\'))')).toBe('a,1,true');
    expect(ev('join(fromJSON(\'["a", "b"]\'), \' | \')')).toBe('a | b');
    expect(ev("join('abc', '-')")).toBe('abc');
  });

  it('writes and reads JSON', () => {
    expect(ev('toJSON(needs.kind)')).toBe('{\n  "result": "success",\n  "outputs": {\n    "kind": "code"\n  }\n}');
    expect(ev('fromJSON(\'{"a": [1, true]}\').a[1]')).toBe(true);
    expect(ev("fromJSON('7')")).toBe(7);
    expect(() => ev("fromJSON('{nope')")).toThrow(`${where.file}:${where.line}: fromJSON('{nope')`);
  });

  it('hashes files where the scope can', () => {
    const s = scope({ hashFiles: (patterns) => `hash:${patterns.join('+')}` });
    expect(ev("hashFiles('a/Dockerfile', '**/x')", s)).toBe('hash:a/Dockerfile+**/x');
    expect(() => ev("hashFiles('a')")).toThrow('hashFiles is not available here');
  });

  it('answers the status functions from the scope', () => {
    expect(ev('success()')).toBe(true);
    expect(ev('failure()', scope({ status: failing }))).toBe(true);
    expect(ev('cancelled()', scope({ status: cancelled }))).toBe(true);
    expect(ev('always()', unconditional())).toBe(true);
    expect(() => ev('success()', unconditional())).toThrow(
      `${where.file}:${where.line}: success() is not available here`,
    );
  });

  it('takes function names ignoring case', () => {
    expect(ev("CONTAINS('abc', 'b')")).toBe(true);
    expect(ev("fromjson('1')")).toBe(1);
  });
});

describe('errors', () => {
  it('names an unsupported function when it parses', () => {
    expect(() => parse("toUpper('a')", where)).toThrow(
      `${where.file}:${where.line}: bad expression \`toUpper('a')\`: unsupported function toUpper`,
    );
  });

  it('names a wrong number of arguments when it parses', () => {
    expect(() => parse("contains('a')", where)).toThrow('contains takes 2 arguments, not 1');
    expect(() => parse('success(1)', where)).toThrow('success takes 0 arguments, not 1');
    expect(() => parse('format()', where)).toThrow('format takes at least 1 argument');
  });

  it('names an unknown context when it parses', () => {
    expect(() => parse('gitlab.ref', where)).toThrow(
      `${where.file}:${where.line}: bad expression \`gitlab.ref\`: unknown context gitlab`,
    );
  });

  it('names a context this place does not offer when it is evaluated', () => {
    expect(() => ev('jobs.x.result')).toThrow(`${where.file}:${where.line}: the context jobs is not available here`);
  });

  it('names bad syntax', () => {
    expect(() => parse("'a' ==", where)).toThrow('it ends too soon');
    expect(() => parse('github.ref github.sha', where)).toThrow('unexpected `github.sha`');
    expect(() => parse("'open", where)).toThrow('a string is not closed');
    expect(() => parse('a = b', where)).toThrow('unexpected `=`');
    expect(() => parse('(true', where)).toThrow('expected `)`');
  });

  it('names a template not closed', () => {
    expect(() => templates('x ${{ github.ref', where)).toThrow(`${where.file}:${where.line}: a \`\${{\` is not closed`);
  });
});

describe('templates', () => {
  it('finds each template, past a `}}` inside a string', () => {
    expect(templates("a ${{ github.ref }} b ${{ format('x}}y', 1) }}", where)).toEqual([
      ' github.ref ',
      " format('x}}y', 1) ",
    ]);
  });

  it('reads one spread over lines', () => {
    const text =
      "review-2-${{ github.event.workflow_run.head_repository.full_name || 'x' }}:${{\ngithub.event.workflow_run.head_branch }}";
    expect(templates(text, where)).toHaveLength(2);
    const s = scope({
      contexts: { github: { event: { workflow_run: { head_repository: { full_name: 'o/r' }, head_branch: 'b' } } } },
    });
    expect(interpolate(text, s)).toBe('review-2-o/r:b');
  });

  it('interpolates values as text', () => {
    expect(interpolate('k-${{ strategy.job-index }}-${{ inputs.skip }}-${{ github.nothing }}', scope())).toBe(
      'k-2-false-',
    );
    expect(interpolate('no template', scope())).toBe('no template');
  });

  it('gives the value of a text that is one template, uncoerced', () => {
    expect(value(" ${{ needs.kind.outputs.kind != 'code' }} ", scope())).toBe(false);
    expect(value('${{ strategy.job-index }}', scope())).toBe(2);
    expect(value('x-${{ strategy.job-index }}', scope())).toBe('x-2');
    expect(value('plain', scope())).toBe('plain');
  });
});

describe('conditions', () => {
  it('reads an if with or without a template', () => {
    expect(condition("env.BUILD == 'true'", scope())).toBe(true);
    expect(condition("${{ env.BUILD != 'true' }}", scope())).toBe(false);
  });

  it('adds success() to a condition that calls no status function', () => {
    expect(condition('true', scope({ status: failing }))).toBe(false);
    expect(condition('${{ !inputs.skip }}', scope({ status: failing }))).toBe(false);
    expect(condition('always()', scope({ status: failing }))).toBe(true);
    expect(condition('${{ !cancelled() }}', scope({ status: failing }))).toBe(true);
    expect(condition('${{ !cancelled() }}', scope({ status: cancelled }))).toBe(false);
    expect(condition('failure()', scope({ status: failing }))).toBe(true);
    expect(condition("${{ (failure() || cancelled()) && env.EMPTY != '' }}", scope({ status: failing }))).toBe(false);
  });

  it('takes a text that mixes a template with other text as true when not empty, as GitHub does', () => {
    expect(condition('${{ false }} ', scope())).toBe(false);
    expect(condition("x ${{ 'false' }}", scope())).toBe(true);
    expect(condition("x ${{ 'false' }}", scope({ status: failing }))).toBe(false);
  });

  it('says whether an expression calls a status function', () => {
    expect(usesStatus(parse("!cancelled() && x == 'y'".replace('x', 'env.X'), where))).toBe(true);
    expect(usesStatus(parse("contains(env.X, 'a')", where))).toBe(false);
  });
});

describe('references', () => {
  it('names the contexts and functions an expression uses', () => {
    const { contexts, functions } = references(
      '!cancelled() && !contains(fromJSON(\'["a"]\'), needs.kind.outputs[matrix.x]) && env.A',
      where,
    );
    expect([...contexts].sort()).toEqual(['env', 'matrix', 'needs']);
    expect([...functions].sort()).toEqual(['cancelled', 'contains', 'fromJSON']);
  });
});

describe('the real workflows', () => {
  const folder = fileURLToPath(new URL('../../../../../.github/workflows/', import.meta.url));
  const files = readdirSync(folder).filter((name) => name.endsWith('.yml'));
  let parsed = 0;

  it.each(files)('parses every expression in %s', (name) => {
    const file = `.github/workflows/${name}`;
    const document = parseYaml(readFileSync(`${folder}${name}`, 'utf8')) as Record<string, unknown>;
    const strings = (node: unknown): void => {
      if (typeof node === 'string') {
        for (const source of templates(node, { file, line: 0 })) {
          parse(source, { file, line: 0 });
          parsed++;
        }
      } else if (Array.isArray(node)) {
        node.forEach(strings);
      } else if (node && typeof node === 'object') {
        Object.values(node).forEach(strings);
      }
    };
    strings(document);
    const jobs = (document.jobs ?? {}) as Record<string, { if?: unknown; steps?: { if?: unknown }[] }>;
    for (const job of Object.values(jobs)) {
      for (const text of [job.if, ...(job.steps ?? []).map((step) => step.if)]) {
        if (typeof text === 'string' && !text.includes('${{')) {
          parse(text, { file, line: 0 });
          parsed++;
        }
      }
    }
    expect(document.jobs).toBeTruthy();
  });

  it('found the workflows’ expressions to parse', () => {
    expect(parsed).toBeGreaterThan(200);
  });
});
