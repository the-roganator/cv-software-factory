/**
 * What the fake GitHub must answer: every REST path and GraphQL document the factory's code, its workflows' steps, the
 * scripts they run and the harness (its scripts, and the core's reads through its `Reader`) send to GitHub, found in their source as `--unlisted` finds a pin, so a call added
 * there and not taught here fails `inventory.test.ts` rather than a scenario.
 *
 * A path is read wherever a source writes `repos/<owner>/<name>/…` (a template, a `gh api` argument, a shell
 * string), and from the harness's `api(repo, '<path>')`, with each interpolation made a sample segment. A GraphQL
 * document is read from any string that begins `query` or `mutation`. What the fake answers is its route table
 * (`FakeGitHub.router`) and its GraphQL nodes: the table is the inventory.
 *
 * `EXCEPTIONS` names each path the fake does not answer and why: most are another repository's (a tool's releases,
 * k3s's), which the simulation's world answers, not its GitHub.
 */
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The sources that reach GitHub, from the checkout's root. */
export const SOURCES = [
  'apps/factory/src/github/**/*.ts',
  'apps/factory/src/vulnerabilities/*.ts',
  'apps/factory/src/gates/*.{ts,sh}',
  'apps/factory/src/line/**/*.ts',
  'apps/runner/src/*.ts',
  'packages/triage/src/**/*.ts',
  'scripts/*.{ts,sh}',
  '.github/workflows/*.yml',
  '.claude/skills/patching-harness/bin/*.{ts,sh}',
  '.claude/skills/patching-harness/core/*.ts',
];

/** Sources that name GitHub's paths without calling them: tests, and this simulation. */
const SKIP = [/\.test\.ts$/, /\/sim\//];

/**
 * Paths the fake does not answer, as the inventory normalises them, each with why. A path here that no source sends
 * any more fails the test too, so the list stays true.
 */
export const EXCEPTIONS: Record<string, string> = {
  '/repos/x/x/releases': "another repository's releases (a tool's, through aqua, or mise's): the world's, not ours",
  '/repos/k3s-io/k3s/releases/tags/x': "k3s's releases: the world's, not ours",
  '/repos/jdx/mise/releases': "mise's releases, read by `make upgrade-toolchain`, which the simulation never runs",
};

export interface Found {
  /** The path as sent, with each interpolation a sample segment `x`, without its query. */
  path: string;
  /** Where it was found, `file:line`. */
  where: string;
}

/**
 * A line with each placeholder made `x`: a template's `${…}` and a workflow's `${{ … }}` (with whatever they nest), a
 * shell's `$(…)`, `${VAR}` and `$VAR`.
 */
export function sampled(line: string): string {
  let out = '';
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    const next = line[i + 1];
    if (char === '$' && (next === '{' || next === '(')) {
      const open = next;
      const close = open === '{' ? '}' : ')';
      let depth = 0;
      let j = i + 1;
      for (; j < line.length; j++) {
        if (line[j] === open) depth++;
        else if (line[j] === close && --depth === 0) break;
      }
      // One that the line does not close (`at=$(gh api "…" \`) is a command around the path, not a placeholder in it.
      if (j >= line.length) {
        i += 1;
        continue;
      }
      out += 'x';
      i = j;
      continue;
    }
    if (char === '$' && next !== undefined && /[A-Za-z_0-9]/.test(next)) {
      let j = i + 1;
      while (j < line.length && /\w/.test(line[j] as string)) j++;
      out += 'x';
      i = j - 1;
      continue;
    }
    out += char;
  }
  return out;
}

/** The resources a repository's path goes on to, so a lone placeholder after `repos/` is read as `owner/name`. */
const RESOURCES =
  /^(pulls|issues|commits|compare|contents|git|actions|check-runs|check-suites|code-scanning|rulesets|rules|labels|branches|statuses|environments|installation|dependency-graph|releases|tags|activity|vulnerability-alerts|automated-security-fixes|private-vulnerability-reporting|deployments)$/;

/** Every path a line sends, each placeholder a sample segment `x`, without its query. */
export function pathsIn(line: string): string[] {
  const out: string[] = [];
  const text = sampled(line);
  const add = (owner: string[], rest: string) => {
    const segments = (rest.split(/[?"'`\s\\]/)[0] ?? '').split('/').filter((s) => s !== '');
    out.push(`/repos/${owner.join('/')}${segments.length ? `/${segments.join('/')}` : ''}`);
  };
  for (const match of text.matchAll(/(?<![\w.-])repos\/([\w.-]+)(?:\/([^\s"'`?\\]*))?/g)) {
    const first = match[1] as string;
    const [second = '', ...rest] = (match[2] ?? '').split('/');
    // `repos/${repo}${path}`: a helper's, whose callers' paths are read where they call it, below.
    if (first === 'xx') continue;
    // `repos/${repo}/pulls`: one placeholder for the owner and the name.
    if (first === 'x' && (second === '' || RESOURCES.test(second))) add(['x', 'x'], [second, ...rest].join('/'));
    else add([first, second], rest.join('/'));
  }
  // A helper's call with a path in the repository: `gh('GET', '/rulesets?per_page=100')`, `call('DELETE', `/actions/…`)`.
  for (const match of text.matchAll(
    /\(\s*['"](?:GET|POST|PUT|PATCH|DELETE)['"]\s*,\s*[`'"]\/([\w-]+)([^`'"]*)[`'"]/g,
  )) {
    if (RESOURCES.test(match[1] as string)) add(['x', 'x'], `${match[1]}${match[2]}`);
  }
  // The harness's own reads: `api(repo, 'pulls?state=open')` asks `repos/<repo>/pulls`.
  for (const match of text.matchAll(/\bapi(?:<[^>]*>)?\(\s*[\w.]+\s*,\s*[`'"]([^`'"]+)[`'"]/g)) {
    add(['x', 'x'], match[1] as string);
  }
  return out;
}

/** Every GraphQL document a text holds: a string that begins `query` or `mutation`. */
export function documentsIn(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(/([`'"])\s*((?:query|mutation)\s*(?:[A-Za-z_]\w*\s*)?[({][\s\S]*?)\1/g)) {
    const document = (match[2] as string).trim();
    // A template with an interpolation in the document is built at run time: `probeQuery`, read by the test itself.
    if (document.includes('${')) continue;
    if (!/\{[\s\S]*\}/.test(document)) continue;
    out.push(document);
  }
  return out;
}

/** Every path and document the sources send, with where. */
export function inventory(root: string): { paths: Found[]; documents: { document: string; where: string }[] } {
  const paths: Found[] = [];
  const documents: { document: string; where: string }[] = [];
  for (const pattern of SOURCES) {
    for (const file of globSync(pattern, { cwd: root })) {
      if (SKIP.some((s) => s.test(file))) continue;
      const lines = readFileSync(join(root, file), 'utf-8').split('\n');
      lines.forEach((line, i) => {
        for (const path of pathsIn(line)) paths.push({ path, where: `${file}:${i + 1}` });
      });
      const text = lines.join('\n');
      for (const document of documentsIn(text)) {
        const at = text.indexOf(document);
        documents.push({ document, where: `${file}:${text.slice(0, at).split('\n').length}` });
      }
    }
  }
  return { paths, documents };
}
