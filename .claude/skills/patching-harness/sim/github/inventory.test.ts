/**
 * Every path and GraphQL document the factory, its workflows' steps and the harness send to GitHub has an answer in
 * the fake (`inventory.ts`): a path a route of its table, a query an answer with no field it was not taught, a
 * mutation one of its own. A call added to the sources and not to the fake fails here, naming where it is.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { probeQuery } from '../../bin/decide.ts';
import { CHECKOUT, FACTORY, type World, world } from './fixture.ts';
import { parse } from './graphql-parse.ts';
import { documentsIn, EXCEPTIONS, inventory, pathsIn } from './inventory.ts';

let w: World;
let found: ReturnType<typeof inventory>;
let pull: number;

beforeAll(async () => {
  w = world();
  found = inventory(CHECKOUT);
  const martin = w.as(w.gh.tokenFor('mrogan'));
  const main = w.gh.repo(FACTORY).git.resolve('refs/heads/main') as string;
  await martin(`/repos/${FACTORY}/git/refs`, { method: 'POST', body: { ref: 'refs/heads/inventory', sha: main } });
  w.gh
    .repo(FACTORY)
    .git.updateRef(
      'refs/heads/inventory',
      w.gh.commitChanges(
        w.gh.repo(FACTORY),
        main,
        [{ path: 'README.md', content: 'more\n' }],
        'docs: more\n',
        w.gh.account('mrogan'),
      ),
    );
  w.gh.sync();
  const made = (await (
    await martin(`/repos/${FACTORY}/pulls`, {
      method: 'POST',
      body: { head: 'inventory', base: 'main', title: 'docs: more' },
    })
  ).json()) as { number: number };
  pull = made.number;
});
afterAll(() => w.close());

describe('the inventory', () => {
  it('reads paths as the sources write them', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a source's own words, read as text.
    expect(pathsIn('await github.read(repo, `/repos/${repo}/pulls/${number}?per_page=1`, PULL)')).toEqual([
      '/repos/x/x/pulls/x',
    ]);
    expect(pathsIn('gh api --paginate "repos/$repo/commits/$head/check-runs?check_name=$(jq -rn x)"')).toEqual([
      '/repos/x/x/commits/x/check-runs',
    ]);
    expect(pathsIn("const p = api(FACTORY, 'pulls?state=open&per_page=100');")).toEqual(['/repos/x/x/pulls']);
    expect(pathsIn("gh('GET', '/rulesets?per_page=100')")).toEqual(['/repos/x/x/rulesets']);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a source's own words, read as text.
    expect(pathsIn('fetch(`https://api.github.com/repos/k3s-io/k3s/releases/tags/${tag}`)')).toEqual([
      '/repos/k3s-io/k3s/releases/tags/x',
    ]);
    expect(
      documentsIn('graphql(R, \'query($owner: String!) { repository(owner: $owner, name: "x") { id } }\')'),
    ).toEqual(['query($owner: String!) { repository(owner: $owner, name: "x") { id } }']);
  });

  it('finds what the factory and the harness send', () => {
    const paths = new Set(found.paths.map((f) => f.path));
    for (const path of [
      '/repos/x/x/pulls/x',
      '/repos/x/x/actions/artifacts/x/zip',
      '/repos/x/x/code-scanning/alerts',
      '/repos/x/x/installation',
    ])
      expect(paths).toContain(path);
    expect(found.documents.some((d) => d.document.includes('createCommitOnBranch'))).toBe(true);
    expect(found.documents.some((d) => d.document.includes('mergeQueue(branch: "main")'))).toBe(true);
  });

  it('has a route for every path, but those it names as not its own', () => {
    const unanswered = found.paths
      .filter((f) => !(f.path in EXCEPTIONS))
      .filter((f) => w.gh.router.match('GET', f.path) === undefined)
      .map((f) => `${f.path} (${f.where})`);
    expect(unanswered).toEqual([]);
  });

  it('names no exception that no source sends', () => {
    const sent = new Set(found.paths.map((f) => f.path));
    expect(Object.keys(EXCEPTIONS).filter((path) => !sent.has(path))).toEqual([]);
  });

  it('answers every query with no field it was not taught, and knows every mutation', async () => {
    const known = new Set(w.gh.graphql.mutationNames());
    const main = w.gh.repo(FACTORY).git.resolve('refs/heads/main') as string;
    const [owner, name] = FACTORY.split('/');
    const variables = { owner, name, number: pull, n: pull, oid: main, path: 'README.md' };
    const token = w.gh.tokenFor('mrogan');
    const documents = [...found.documents, { document: probeQuery([pull]), where: 'bin/decide.ts probeQuery' }];
    const failures: string[] = [];
    for (const { document, where } of documents) {
      const operation = parse(document);
      if (operation.type === 'mutation') {
        for (const s of operation.selections)
          if (s.kind === 'field' && !known.has(s.name)) failures.push(`${where}: mutation ${s.name} is not answered`);
        continue;
      }
      const answer = (await (
        await w.as(token)('https://api.github.com/graphql', { method: 'POST', body: { query: document, variables } })
      ).json()) as { errors?: { message: string }[] };
      for (const e of answer.errors ?? []) failures.push(`${where}: ${e.message}`);
    }
    expect(failures).toEqual([]);
  });
});
