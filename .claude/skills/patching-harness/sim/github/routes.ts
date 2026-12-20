/**
 * The fake GitHub's REST routes for what is not a part of its own: the App's tokens, a repository and its settings,
 * git's data (refs, commits, trees, blobs), the contents API, commits and comparisons, branches, and the rulesets as
 * the API reads them back. Every answer about git comes from git (`git.ts`); every ref written goes through
 * `FakeGitHub.writeRef`, so a token's permissions and the rulesets hold for the API as for a push.
 *
 * The other parts add their own (`checks.ts`, `pulls.ts`, `actions.ts`, `scanning.ts`); `routes()` lists them all, in
 * an order where a longer path is tried before one it would also match.
 */
import { type Change, ZERO } from './git.ts';
import type { FakeGitHub } from './github.ts';
import { bodyOf, type Call, conditional, iso, json, noContent, notFound, paged, Refusal, type Route } from './http.ts';
import { appliesTo } from './rulesets.ts';
import * as shapes from './shapes.ts';
import type { Repository, RulesetRecord } from './state.ts';
import { MARTIN } from './tokens.ts';

const SHA = /^[0-9a-f]{40}$/;

export function routes(gh: FakeGitHub): Route[] {
  return [...gh.checks.routes(), ...gh.pulls.routes(), ...appRoutes(gh), ...repoRoutes(gh), ...gitRoutes(gh)];
}

/** The App's own calls, made with its JSON Web Token: its installation, and a token for it. */
function appRoutes(gh: FakeGitHub): Route[] {
  const asApp = (call: Call) => {
    if (call.caller.kind !== 'jwt') throw new Refusal(401, 'A JSON web token could not be decoded');
    return call.caller.app;
  };
  const installation = (app: ReturnType<typeof asApp>) => ({
    id: app.installationId,
    account: shapes.user({ login: 'the-roganator', id: 90_000_013, type: 'User' }),
    app_id: app.id,
    app_slug: app.slug,
    client_id: app.clientId,
    target_type: 'Organization',
    repository_selection: 'selected',
    permissions: app.permissions,
    events: [],
    created_at: '2025-01-01T00:00:00Z',
    updated_at: '2025-01-01T00:00:00Z',
    access_tokens_url: `${shapes.API}/app/installations/${app.installationId}/access_tokens`,
  });
  return [
    {
      method: 'GET',
      path: '/app',
      about: 'the App, as its key names it',
      handler: (call) => {
        const app = asApp(call);
        return json({
          ...shapes.app({ id: app.id, slug: app.slug, name: app.name }),
          client_id: app.clientId,
          permissions: app.permissions,
        });
      },
    },
    {
      method: 'GET',
      path: '/repos/{owner}/{repo}/installation',
      about: "the App's installation on a repository",
      handler: (call) => {
        const app = asApp(call);
        gh.repo(call.repo as string);
        return json(installation(app));
      },
    },
    {
      method: 'GET',
      path: '/orgs/{org}/installation',
      about: "the App's installation on the owner",
      handler: (call) => json(installation(asApp(call))),
    },
    {
      method: 'GET',
      path: '/users/{username}/installation',
      about: "the App's installation on the owner, as a user",
      handler: (call) => json(installation(asApp(call))),
    },
    {
      method: 'POST',
      path: '/app/installations/{installation_id}/access_tokens',
      about: 'an installation token',
      handler: (call) => {
        const app = asApp(call);
        if (Number(call.params.installation_id) !== app.installationId) throw notFound();
        const body = bodyOf(call);
        const names = Array.isArray(body.repositories) ? (body.repositories as string[]) : undefined;
        const repos = names?.map((name) => {
          const found = [...gh.repos.values()].find((r) => r.name === name || r.fullName === name);
          if (!found)
            throw new Refusal(
              422,
              `There is at least one repository that does not exist or is not accessible to the parent installation.`,
            );
          return found.fullName;
        });
        const asked = body.permissions as Record<string, 'read' | 'write'> | undefined;
        const made = gh.tokens.installationToken(app, repos, asked);
        return json(
          {
            token: made.token,
            expires_at: iso(made.expiresAt),
            permissions: made.permissions,
            repository_selection: repos ? 'selected' : 'all',
            ...(repos && { repositories: repos.map((r) => shapes.repository(gh.repo(r))) }),
          },
          201,
        );
      },
    },
    {
      method: 'DELETE',
      path: '/installation/token',
      about: 'revoke the installation token asked with',
      handler: (call) => {
        if (call.caller.kind !== 'installation') throw new Refusal(401, 'Bad credentials');
        gh.tokens.revoke(call.headers.get('authorization')?.split(/\s+/)[1] ?? '');
        return noContent();
      },
    },
  ];
}

/** A repository, its settings, its rulesets, and what else a script asks of it that is not git's. */
function repoRoutes(gh: FakeGitHub): Route[] {
  const repoOf = (call: Call) => gh.repo(call.repo as string);
  /** Martin alone administers the repositories; the drift check's App reads their administration. */
  const admin = (call: Call, need: 'read' | 'write') => {
    const repo = repoOf(call);
    gh.demand(call.caller, repo, 'administration', need);
    return repo;
  };
  const isAdmin = (call: Call) => call.caller.kind === 'user' && call.caller.account.login === MARTIN.login;
  const rulesetShape = (repo: Repository, r: RulesetRecord, full: boolean, call: Call) => ({
    id: r.id,
    name: r.name,
    target: r.target,
    source_type: 'Repository',
    source: repo.fullName,
    enforcement: r.enforcement,
    node_id: shapes.nodeId('RRS', r.id),
    _links: {
      self: { href: `${shapes.API}/repos/${repo.fullName}/rulesets/${r.id}` },
      html: { href: `${shapes.WEB}/${repo.fullName}/rules/${r.id}` },
    },
    created_at: iso(r.createdAt),
    updated_at: iso(r.updatedAt),
    ...(full && {
      conditions: r.conditions,
      rules: r.rules,
      // GitHub shows who may bypass a ruleset only to a reader who may change it.
      ...(isAdmin(call) && { bypass_actors: r.bypass_actors, current_user_can_bypass: 'never' }),
    }),
  });
  /** The fields of a ruleset a request may write. */
  const RULESET_FIELDS = new Set<string>(['name', 'target', 'enforcement', 'conditions', 'bypass_actors', 'rules']);
  const rulesetBody = (call: Call): Omit<RulesetRecord, 'id' | 'createdAt' | 'updatedAt'> => {
    const body = bodyOf(call);
    if (typeof body.name !== 'string') throw new Refusal(422, 'Invalid request.\n\n"name" wasn\'t supplied.');
    return {
      name: body.name,
      target: (body.target as RulesetRecord['target']) ?? 'branch',
      enforcement: (body.enforcement as RulesetRecord['enforcement']) ?? 'disabled',
      conditions: (body.conditions as RulesetRecord['conditions']) ?? { ref_name: { include: [], exclude: [] } },
      bypass_actors: (body.bypass_actors as RulesetRecord['bypass_actors']) ?? [],
      rules: (body.rules as RulesetRecord['rules']) ?? [],
    };
  };
  return [
    {
      method: 'GET',
      path: '/repos/{owner}/{repo}',
      about: 'a repository',
      handler: (call) => {
        const repo = repoOf(call);
        gh.demand(call.caller, repo, 'metadata', 'read');
        return conditional(call, {
          ...shapes.repository(repo),
          ...(call.caller.kind !== 'anonymous' && {
            permissions: { admin: isAdmin(call), maintain: isAdmin(call), push: true, triage: true, pull: true },
          }),
        });
      },
    },
    {
      method: 'PATCH',
      path: '/repos/{owner}/{repo}',
      about: "a repository's settings",
      handler: (call) => {
        const repo = admin(call, 'write');
        const { name: _name, default_branch: _branch, ...rest } = bodyOf(call);
        Object.assign(repo.settings, rest);
        return json(shapes.repository(repo));
      },
    },
    ...['vulnerability-alerts', 'automated-security-fixes', 'private-vulnerability-reporting'].map(
      (setting): Route => ({
        method: 'PUT',
        path: `/repos/{owner}/{repo}/${setting}`,
        about: `turn on ${setting}`,
        handler: (call) => {
          admin(call, 'write').settings[setting] = true;
          return noContent();
        },
      }),
    ),
    {
      method: 'GET',
      path: '/repos/{owner}/{repo}/rulesets',
      about: "a repository's rulesets",
      handler: (call) => {
        const repo = repoOf(call);
        gh.demand(call.caller, repo, 'metadata', 'read');
        return paged(
          call,
          repo.rulesets.map((r) => rulesetShape(repo, r, false, call)),
        );
      },
    },
    {
      method: 'GET',
      path: '/repos/{owner}/{repo}/rulesets/rule-suites',
      about: "the rulesets' record of pushes",
      handler: (call) => {
        const repo = admin(call, 'read');
        const result = call.query.get('rule_suite_result');
        const week = gh.now() - 7 * 24 * 3_600_000;
        const suites = repo.ruleSuites
          .filter((s) => s.pushedAt >= week && (!result || result === 'all' || s.result === result))
          .reverse()
          .map((s) => ({
            id: s.id,
            actor_id: s.actorId,
            actor_name: s.actorName,
            before_sha: s.beforeSha,
            after_sha: s.afterSha,
            ref: s.ref,
            repository_id: repo.id,
            repository_name: repo.name,
            pushed_at: iso(s.pushedAt),
            result: s.result,
            evaluation_result: s.evaluationResult,
          }));
        return paged(call, suites);
      },
    },
    {
      method: 'GET',
      path: '/repos/{owner}/{repo}/rulesets/{ruleset_id}',
      about: 'one ruleset',
      handler: (call) => {
        const repo = repoOf(call);
        gh.demand(call.caller, repo, 'metadata', 'read');
        const found = repo.rulesets.find((r) => r.id === Number(call.params.ruleset_id));
        if (!found) throw notFound();
        return conditional(call, rulesetShape(repo, found, true, call));
      },
    },
    {
      method: 'POST',
      path: '/repos/{owner}/{repo}/rulesets',
      about: 'make a ruleset',
      handler: (call) => {
        const repo = admin(call, 'write');
        const made: RulesetRecord = { ...rulesetBody(call), id: gh.nextId(), createdAt: gh.now(), updatedAt: gh.now() };
        repo.rulesets.push(made);
        return json(rulesetShape(repo, made, true, call), 201);
      },
    },
    {
      method: 'PUT',
      path: '/repos/{owner}/{repo}/rulesets/{ruleset_id}',
      about: 'replace a ruleset',
      handler: (call) => {
        const repo = admin(call, 'write');
        const found = repo.rulesets.find((r) => r.id === Number(call.params.ruleset_id));
        if (!found) throw notFound();
        // As GitHub's update of a ruleset: each field given replaces that field, and the rest stay as they were
        // (`rulesets.sh` sends `enforcement` alone).
        const body = bodyOf(call);
        const given = (Object.keys(found) as (keyof RulesetRecord)[]).filter(
          (key) => RULESET_FIELDS.has(key) && body[key] !== undefined,
        );
        if (body.name !== undefined && (typeof body.name !== 'string' || body.name === ''))
          throw new Refusal(422, 'Invalid request.\n\n"name" must be a non-empty string.');
        Object.assign(found, Object.fromEntries(given.map((key) => [key, body[key]])), { updatedAt: gh.now() });
        return json(rulesetShape(repo, found, true, call));
      },
    },
    {
      method: 'DELETE',
      path: '/repos/{owner}/{repo}/rulesets/{ruleset_id}',
      about: 'delete a ruleset',
      handler: (call) => {
        const repo = admin(call, 'write');
        const at = repo.rulesets.findIndex((r) => r.id === Number(call.params.ruleset_id));
        if (at < 0) throw notFound();
        repo.rulesets.splice(at, 1);
        return noContent();
      },
    },
    {
      method: 'GET',
      path: '/repos/{owner}/{repo}/rules/branches/{branch+}',
      about: 'the rules that apply to a branch',
      handler: (call) => {
        const repo = repoOf(call);
        gh.demand(call.caller, repo, 'metadata', 'read');
        const ref = `refs/heads/${call.params.branch}`;
        const rules = repo.rulesets
          .filter((r) => appliesTo(r, ref, repo.defaultBranch))
          .flatMap((r) =>
            r.rules.map((rule) => ({
              ...rule,
              ruleset_source_type: 'Repository',
              ruleset_source: repo.fullName,
              ruleset_id: r.id,
            })),
          );
        return conditional(call, rules);
      },
    },
    {
      method: 'POST',
      path: '/repos/{owner}/{repo}/dependency-graph/snapshots',
      about: 'submit a dependency snapshot, which the fake keeps no graph of',
      handler: (call) => {
        const repo = repoOf(call);
        gh.demand(call.caller, repo, 'contents', 'write');
        return json(
          {
            id: gh.nextId(),
            created_at: iso(gh.now()),
            result: 'SUCCESS',
            message: 'Dependency results for the repo have been successfully updated.',
          },
          201,
        );
      },
    },
    {
      method: 'GET',
      path: '/repos/{owner}/{repo}/dependency-graph/compare/{basehead+}',
      about: 'what a change does to the dependency graph: nothing, as the fake keeps none',
      handler: (call) => {
        gh.demand(call.caller, repoOf(call), 'contents', 'read');
        return json([]);
      },
    },
  ];
}

/** Git's data, the contents API, commits, comparisons and branches. */
function gitRoutes(gh: FakeGitHub): Route[] {
  const read = (call: Call) => {
    const repo = gh.repo(call.repo as string);
    gh.demand(call.caller, repo, 'contents', 'read');
    return repo;
  };
  /** A commit-ish as GitHub takes one in a path or a query: a sha, a branch, a tag, or a full ref. */
  const commitOf = (repo: Repository, ref: string): string => {
    const sha = SHA.test(ref)
      ? repo.git.commit(ref) && ref
      : (repo.git.resolve(ref.startsWith('refs/') ? ref : `refs/heads/${ref}`) ??
        repo.git.resolve(`refs/tags/${ref}`) ??
        (/^[0-9a-f]{7,39}$/.test(ref) ? repo.git.resolve(ref) : undefined));
    if (!sha) throw new Refusal(422, `No commit found for SHA: ${ref}`);
    return sha;
  };
  const refShape = (repo: Repository, ref: string, sha: string) => ({
    ref,
    node_id: shapes.nodeId('REF', `${repo.id}:${ref}`),
    url: `${shapes.API}/repos/${repo.fullName}/git/${ref}`,
    object: {
      sha,
      type: repo.git.text(['cat-file', '-t', sha]).trim(),
      url: `${shapes.API}/repos/${repo.fullName}/git/commits/${sha}`,
    },
  });
  const commitShape = (repo: Repository, sha: string) =>
    shapes.commit(repo, gh.commitOf(repo, sha), gh.signed.has(sha), gh.match);
  const withFiles = (repo: Repository, sha: string) => {
    const commit = gh.commitOf(repo, sha);
    const parent = commit.parents[0] ?? repo.git.treeWith(undefined, []);
    const files = repo.git.diff(parent, sha);
    return {
      ...commitShape(repo, sha),
      stats: {
        total: files.reduce((n, f) => n + f.changes, 0),
        additions: files.reduce((n, f) => n + f.additions, 0),
        deletions: files.reduce((n, f) => n + f.deletions, 0),
      },
      files: files.slice(0, 300).map((f) => shapes.file(repo, f, sha)),
    };
  };
  const contentEntry = (
    repo: Repository,
    ref: string,
    entry: { mode: string; type: string; sha: string; path: string; size?: number },
  ) => {
    const type =
      entry.type === 'tree'
        ? 'dir'
        : entry.type === 'commit'
          ? 'submodule'
          : entry.mode === '120000'
            ? 'symlink'
            : 'file';
    const name = entry.path.split('/').at(-1) ?? entry.path;
    const url = `${shapes.API}/repos/${repo.fullName}/contents/${entry.path}?ref=${ref}`;
    return {
      type,
      name,
      path: entry.path,
      sha: entry.sha,
      size: entry.size ?? 0,
      url,
      html_url: `${shapes.WEB}/${repo.fullName}/${type === 'dir' ? 'tree' : 'blob'}/${ref}/${entry.path}`,
      git_url: `${shapes.API}/repos/${repo.fullName}/git/${type === 'dir' ? 'trees' : 'blobs'}/${entry.sha}`,
      download_url: type === 'file' ? `https://raw.githubusercontent.com/${repo.fullName}/${ref}/${entry.path}` : null,
      _links: { self: url, git: '', html: '' },
    };
  };
  /** A blob's base64 as GitHub sends it: broken into lines of sixty characters. */
  const base64 = (bytes: Buffer) =>
    (bytes.toString('base64').match(/.{1,60}/g) ?? []).join('\n') + (bytes.length ? '\n' : '');
  const contents = (call: Call) => {
    const repo = read(call);
    const ref = call.query.get('ref') ?? repo.defaultBranch;
    const sha = commitOf(repo, ref);
    let path = (call.params.path ?? '').replace(/^\/+|\/+$/g, '');
    let found = repo.git.at(sha, path);
    // A link to a file in the repository is answered with the file, as GitHub's contents API does.
    if (found?.type === 'blob' && found.entry.mode === '120000') {
      const target = joinPath(path, found.bytes.toString('utf-8'));
      const followed = target === undefined ? undefined : repo.git.at(sha, target);
      if (followed?.type === 'blob') {
        path = target as string;
        found = followed;
      }
    }
    if (!found) throw notFound();
    const accept = call.headers.get('accept') ?? '';
    if (found.type === 'tree')
      return conditional(
        call,
        found.entries.map((e) => contentEntry(repo, ref, { ...e, path: path ? `${path}/${e.path}` : e.path })),
      );
    if (accept.includes('raw')) {
      return new Response(new Uint8Array(found.bytes), {
        status: 200,
        headers: { 'content-type': 'application/vnd.github.raw', 'content-length': String(found.bytes.length) },
      });
    }
    const big = found.bytes.length > 1024 * 1024;
    return conditional(call, {
      ...contentEntry(repo, ref, { ...found.entry, size: found.bytes.length }),
      encoding: big ? 'none' : 'base64',
      content: big ? '' : base64(found.bytes),
    });
  };
  const refPath = (call: Call) => `refs/${call.params.ref}`;
  return [
    {
      method: 'GET',
      path: '/repos/{owner}/{repo}/git/ref/{ref+}',
      about: 'one ref',
      handler: (call) => {
        const repo = read(call);
        const ref = refPath(call);
        const sha = repo.git.refs(ref).get(ref);
        if (!sha) throw notFound();
        return conditional(call, refShape(repo, ref, sha));
      },
    },
    {
      method: 'GET',
      path: '/repos/{owner}/{repo}/git/refs/{ref+}',
      about: 'one ref, by its older path',
      handler: (call) => {
        const repo = read(call);
        const ref = refPath(call);
        const sha = repo.git.refs(ref).get(ref);
        if (!sha) throw notFound();
        return conditional(call, refShape(repo, ref, sha));
      },
    },
    {
      method: 'GET',
      path: '/repos/{owner}/{repo}/git/matching-refs/{ref+}',
      about: 'refs that begin with a prefix',
      handler: (call) => {
        const repo = read(call);
        const prefix = refPath(call);
        const refs = [...repo.git.refs(prefix.replace(/[^/]*$/, ''))].filter(([name]) => name.startsWith(prefix));
        return paged(
          call,
          refs.map(([name, sha]) => refShape(repo, name, sha)),
        );
      },
    },
    {
      method: 'POST',
      path: '/repos/{owner}/{repo}/git/refs',
      about: 'make a ref',
      handler: (call) => {
        const repo = gh.repo(call.repo as string);
        const body = bodyOf(call);
        const ref = String(body.ref ?? '');
        const sha = String(body.sha ?? '');
        if (!/^refs\/(heads|tags)\/.+/.test(ref))
          throw new Refusal(422, "Reference name must start with 'refs/' and have at least two slashes.");
        if (repo.git.refs(ref).has(ref)) throw new Refusal(422, 'Reference already exists');
        gh.writeRef(repo, ref, sha, call.caller, { expected: ZERO, via: 'rest' });
        return json(refShape(repo, ref, sha), 201);
      },
    },
    {
      method: 'PATCH',
      path: '/repos/{owner}/{repo}/git/refs/{ref+}',
      about: 'move a ref',
      handler: (call) => {
        const repo = gh.repo(call.repo as string);
        const ref = refPath(call);
        const body = bodyOf(call);
        const sha = String(body.sha ?? '');
        if (!repo.git.refs(ref).has(ref)) throw new Refusal(422, 'Reference does not exist');
        gh.writeRef(repo, ref, sha, call.caller, { force: body.force === true, via: 'rest' });
        return json(refShape(repo, ref, sha));
      },
    },
    {
      method: 'DELETE',
      path: '/repos/{owner}/{repo}/git/refs/{ref+}',
      about: 'delete a ref',
      handler: (call) => {
        const repo = gh.repo(call.repo as string);
        const ref = refPath(call);
        if (!repo.git.refs(ref).has(ref)) throw new Refusal(422, 'Reference does not exist');
        gh.writeRef(repo, ref, null, call.caller, { via: 'rest' });
        return noContent();
      },
    },
    {
      method: 'GET',
      path: '/repos/{owner}/{repo}/git/commits/{commit_sha}',
      about: 'a commit, as git has it',
      handler: (call) => {
        const repo = read(call);
        const sha = call.params.commit_sha as string;
        const commit = repo.git.commit(sha);
        if (!commit) throw notFound();
        return conditional(call, shapes.gitCommit(repo, commit, gh.signed.has(sha)));
      },
    },
    {
      method: 'POST',
      path: '/repos/{owner}/{repo}/git/commits',
      about: 'make a commit of a tree',
      handler: (call) => {
        const repo = gh.repo(call.repo as string);
        gh.demand(call.caller, repo, 'contents', 'write');
        const body = bodyOf(call);
        const tree = String(body.tree ?? '');
        if (!repo.git.has(tree)) throw new Refusal(422, 'Tree SHA does not exist');
        const parents = ((body.parents as string[] | undefined) ?? []).map((p) => {
          if (!repo.git.commit(p)) throw new Refusal(422, 'Parent SHA does not exist or is not a commit object');
          return p;
        });
        const sha = gh.makeCommit(repo, tree, parents, `${String(body.message ?? '')}\n`, gh.actorOf(call.caller));
        return json(shapes.gitCommit(repo, gh.commitOf(repo, sha), true), 201);
      },
    },
    {
      method: 'GET',
      path: '/repos/{owner}/{repo}/git/trees/{tree_sha}',
      about: "a tree, or a commit's",
      handler: (call) => {
        const repo = read(call);
        const given = call.params.tree_sha as string;
        let tree = given;
        if (!SHA.test(given) || repo.git.text(['cat-file', '-t', given]).trim() !== 'tree') {
          const commit = repo.git.commit(SHA.test(given) ? given : (repo.git.resolve(given) ?? ''));
          if (!commit) throw notFound();
          tree = commit.tree;
        }
        const recursive =
          call.query.has('recursive') && call.query.get('recursive') !== 'false' && call.query.get('recursive') !== '0';
        const entries = repo.git.tree(tree, recursive);
        return conditional(call, {
          sha: tree,
          url: `${shapes.API}/repos/${repo.fullName}/git/trees/${tree}`,
          tree: entries.map((e) => ({
            path: e.path,
            mode: e.mode,
            type: e.type,
            sha: e.sha,
            ...(e.size !== undefined && { size: e.size }),
            url: `${shapes.API}/repos/${repo.fullName}/git/${e.type === 'tree' ? 'trees' : 'blobs'}/${e.sha}`,
          })),
          truncated: false,
        });
      },
    },
    {
      method: 'POST',
      path: '/repos/{owner}/{repo}/git/trees',
      about: 'make a tree',
      handler: (call) => {
        const repo = gh.repo(call.repo as string);
        gh.demand(call.caller, repo, 'contents', 'write');
        const body = bodyOf(call);
        const items =
          (body.tree as { path: string; mode?: string; type?: string; sha?: string | null; content?: string }[]) ?? [];
        const changes: Change[] = items.map((i) => ({
          path: i.path,
          mode: i.mode ?? '100644',
          content:
            i.content !== undefined
              ? i.content
              : i.sha === null
                ? null
                : (repo.git.blob(String(i.sha)) ?? Buffer.alloc(0)),
        }));
        const tree = repo.git.treeWith(body.base_tree ? String(body.base_tree) : undefined, changes);
        return json(
          {
            sha: tree,
            url: `${shapes.API}/repos/${repo.fullName}/git/trees/${tree}`,
            tree: repo.git.tree(tree),
            truncated: false,
          },
          201,
        );
      },
    },
    {
      method: 'GET',
      path: '/repos/{owner}/{repo}/git/blobs/{file_sha}',
      about: 'a blob',
      handler: (call) => {
        const repo = read(call);
        const bytes = repo.git.blob(call.params.file_sha as string);
        if (!bytes) throw notFound();
        return conditional(call, {
          sha: call.params.file_sha,
          node_id: shapes.nodeId('B', call.params.file_sha as string),
          size: bytes.length,
          url: `${shapes.API}/repos/${repo.fullName}/git/blobs/${call.params.file_sha}`,
          content: base64(bytes),
          encoding: 'base64',
        });
      },
    },
    {
      method: 'POST',
      path: '/repos/{owner}/{repo}/git/blobs',
      about: 'make a blob',
      handler: (call) => {
        const repo = gh.repo(call.repo as string);
        gh.demand(call.caller, repo, 'contents', 'write');
        const body = bodyOf(call);
        const content = String(body.content ?? '');
        const sha = repo.git.writeBlob(body.encoding === 'base64' ? Buffer.from(content, 'base64') : content);
        return json({ sha, url: `${shapes.API}/repos/${repo.fullName}/git/blobs/${sha}` }, 201);
      },
    },
    { method: 'GET', path: '/repos/{owner}/{repo}/contents', about: "the repository's top folder", handler: contents },
    { method: 'GET', path: '/repos/{owner}/{repo}/contents/{path+}', about: 'a file or a folder', handler: contents },
    {
      method: 'PUT',
      path: '/repos/{owner}/{repo}/contents/{path+}',
      about: 'write a file, as a commit on a branch',
      handler: (call) => {
        const repo = gh.repo(call.repo as string);
        gh.demand(call.caller, repo, 'contents', 'write');
        const body = bodyOf(call);
        const branch = String(body.branch ?? repo.defaultBranch);
        const ref = `refs/heads/${branch}`;
        const head = repo.git.resolve(ref);
        if (!head) throw new Refusal(404, `Branch ${branch} not found`);
        const path = call.params.path as string;
        const existing = repo.git.at(head, path);
        if (existing && existing.entry.sha !== body.sha) {
          throw new Refusal(409, `${path} does not match ${String(body.sha ?? '')}`);
        }
        const sha = gh.commitChanges(
          repo,
          head,
          [{ path, content: Buffer.from(String(body.content ?? ''), 'base64') }],
          `${String(body.message ?? '')}\n`,
          gh.actorOf(call.caller),
        );
        gh.writeRef(repo, ref, sha, call.caller, { expected: head, via: 'rest' });
        const written = repo.git.at(sha, path);
        return json(
          {
            content: written ? contentEntry(repo, branch, written.entry) : null,
            commit: shapes.gitCommit(repo, gh.commitOf(repo, sha), true),
          },
          existing ? 200 : 201,
        );
      },
    },
    {
      method: 'GET',
      path: '/repos/{owner}/{repo}/commits',
      about: "a branch's commits",
      handler: (call) => {
        const repo = read(call);
        const head = commitOf(repo, call.query.get('sha') ?? repo.defaultBranch);
        const since = call.query.get('since');
        const until = call.query.get('until');
        const shas = repo.git.log(head, {
          limit: 10_000,
          ...(call.query.get('path') && { path: call.query.get('path') as string }),
          ...(since && { since: Date.parse(since) }),
          ...(until && { until: Date.parse(until) }),
        });
        return paged(
          call,
          shas.map((sha) => commitShape(repo, sha)),
        );
      },
    },
    {
      method: 'GET',
      path: '/repos/{owner}/{repo}/commits/{ref+}',
      about: 'one commit, with what it changed',
      handler: (call) => {
        const repo = read(call);
        return conditional(call, withFiles(repo, commitOf(repo, call.params.ref as string)));
      },
    },
    {
      method: 'GET',
      path: '/repos/{owner}/{repo}/compare/{basehead+}',
      about: 'how two commits compare',
      handler: (call) => {
        const repo = read(call);
        const spec = call.params.basehead as string;
        const [baseSpec, headSpec] = spec.includes('...') ? spec.split('...') : spec.split('..');
        if (!baseSpec || !headSpec) throw notFound();
        const strip = (s: string) => (s.includes(':') ? s.slice(s.indexOf(':') + 1) : s);
        let base: string;
        let head: string;
        try {
          base = commitOf(repo, strip(baseSpec));
          head = commitOf(repo, strip(headSpec));
        } catch {
          throw notFound();
        }
        const mergeBase = repo.git.mergeBase(base, head);
        if (!mergeBase) throw notFound();
        const ahead = repo.git.between(mergeBase, head);
        const behind = repo.git.between(mergeBase, base);
        const status =
          !ahead.length && !behind.length
            ? 'identical'
            : !behind.length
              ? 'ahead'
              : !ahead.length
                ? 'behind'
                : 'diverged';
        const { perPage, page } = {
          perPage: Math.min(250, Number(call.query.get('per_page') ?? 250) || 250),
          page: Math.max(1, Number(call.query.get('page') ?? 1) || 1),
        };
        const commits =
          call.query.has('page') || call.query.has('per_page')
            ? ahead.slice((page - 1) * perPage, page * perPage)
            : ahead.slice(-250);
        const files = repo.git.diff(mergeBase, head).slice(0, 300);
        return conditional(call, {
          url: `${shapes.API}/repos/${repo.fullName}/compare/${spec}`,
          html_url: `${shapes.WEB}/${repo.fullName}/compare/${spec}`,
          permalink_url: `${shapes.WEB}/${repo.fullName}/compare/${base}...${head}`,
          diff_url: `${shapes.WEB}/${repo.fullName}/compare/${spec}.diff`,
          patch_url: `${shapes.WEB}/${repo.fullName}/compare/${spec}.patch`,
          base_commit: commitShape(repo, base),
          merge_base_commit: commitShape(repo, mergeBase),
          status,
          ahead_by: ahead.length,
          behind_by: behind.length,
          total_commits: ahead.length,
          commits: commits.map((sha) => commitShape(repo, sha)),
          files: files.map((f) => shapes.file(repo, f, head)),
        });
      },
    },
    {
      method: 'GET',
      path: '/repos/{owner}/{repo}/branches',
      about: "the repository's branches",
      handler: (call) => {
        const repo = read(call);
        const branches = [...repo.git.refs('refs/heads/')].map(([ref, sha]) => ({
          name: ref.slice('refs/heads/'.length),
          commit: { sha, url: `${shapes.API}/repos/${repo.fullName}/commits/${sha}` },
          protected: repo.rulesets.some((r) => appliesTo(r, ref, repo.defaultBranch)),
        }));
        return paged(call, branches);
      },
    },
    {
      method: 'GET',
      path: '/repos/{owner}/{repo}/branches/{branch+}',
      about: 'one branch',
      handler: (call) => {
        const repo = read(call);
        const ref = `refs/heads/${call.params.branch}`;
        const sha = repo.git.resolve(ref);
        if (!sha) throw new Refusal(404, 'Branch not found');
        return conditional(call, {
          name: call.params.branch,
          commit: commitShape(repo, sha),
          _links: {
            self: `${shapes.API}/repos/${repo.fullName}/branches/${call.params.branch}`,
            html: `${shapes.WEB}/${repo.fullName}/tree/${call.params.branch}`,
          },
          protected: repo.rulesets.some((r) => appliesTo(r, ref, repo.defaultBranch)),
          protection: {
            enabled: false,
            required_status_checks: { enforcement_level: 'off', contexts: [], checks: [] },
          },
          protection_url: `${shapes.API}/repos/${repo.fullName}/branches/${call.params.branch}/protection`,
        });
      },
    },
  ];
}

/** A link's target from the folder of the link, or undefined when it leaves the repository. */
function joinPath(link: string, target: string): string | undefined {
  const parts = link.split('/').slice(0, -1);
  for (const part of target.split('/')) {
    if (part === '..') {
      if (!parts.length) return undefined;
      parts.pop();
    } else if (part !== '.' && part !== '') parts.push(part);
  }
  return parts.join('/');
}
