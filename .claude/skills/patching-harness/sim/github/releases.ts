/**
 * A repository's tags, releases and activity, as release-please makes releases from merges, the harness's reset takes
 * them away, and the reset reads when `main` was last put at its baseline (`/activity`). A release's tag is a real tag
 * in git: making a release on a tag that is not there makes it, at the commit it names, as GitHub does.
 */
import { ZERO } from './git.ts';
import type { FakeGitHub } from './github.ts';
import { bodyOf, type Call, conditional, iso, json, noContent, notFound, paged, Refusal, type Route } from './http.ts';
import * as shapes from './shapes.ts';
import type { Release, Repository } from './state.ts';

export function releaseRoutes(gh: FakeGitHub): Route[] {
  const read = (call: Call) => {
    const repo = gh.repo(call.repo as string);
    gh.demand(call.caller, repo, 'contents', 'read');
    return repo;
  };
  const write = (call: Call) => {
    const repo = gh.repo(call.repo as string);
    gh.demand(call.caller, repo, 'contents', 'write');
    return repo;
  };
  const shape = (repo: Repository, r: Release) => ({
    url: `${shapes.API}/repos/${repo.fullName}/releases/${r.id}`,
    html_url: `${shapes.WEB}/${repo.fullName}/releases/tag/${r.tagName}`,
    id: r.id,
    node_id: r.nodeId,
    tag_name: r.tagName,
    target_commitish: r.targetCommitish,
    name: r.name,
    body: r.body,
    draft: r.draft,
    prerelease: r.prerelease,
    author: shapes.user(r.author),
    created_at: iso(r.createdAt),
    published_at: r.publishedAt === null ? null : iso(r.publishedAt),
    assets: [],
    tarball_url: `${shapes.API}/repos/${repo.fullName}/tarball/${r.tagName}`,
    zipball_url: `${shapes.API}/repos/${repo.fullName}/zipball/${r.tagName}`,
  });
  const byId = (repo: Repository, id: string) => {
    const found = repo.releases.find((r) => r.id === Number(id));
    if (!found) throw notFound();
    return found;
  };
  return [
    {
      method: 'GET',
      path: '/repos/{owner}/{repo}/tags',
      about: "the repository's tags",
      handler: (call) => {
        const repo = read(call);
        const tags = [...repo.git.refs('refs/tags/')].map(([ref, sha]) => {
          const name = ref.slice('refs/tags/'.length);
          const commit = repo.git.resolve(ref) ?? sha;
          return {
            name,
            commit: { sha: commit, url: `${shapes.API}/repos/${repo.fullName}/commits/${commit}` },
            zipball_url: `${shapes.API}/repos/${repo.fullName}/zipball/refs/tags/${name}`,
            tarball_url: `${shapes.API}/repos/${repo.fullName}/tarball/refs/tags/${name}`,
            node_id: shapes.nodeId('REF', `${repo.id}:${ref}`),
          };
        });
        return paged(call, tags);
      },
    },
    {
      method: 'GET',
      path: '/repos/{owner}/{repo}/releases',
      about: "the repository's releases",
      handler: (call) => {
        const repo = read(call);
        return paged(
          call,
          [...repo.releases].reverse().map((r) => shape(repo, r)),
        );
      },
    },
    {
      method: 'GET',
      path: '/repos/{owner}/{repo}/releases/latest',
      about: 'the latest release',
      handler: (call) => {
        const repo = read(call);
        const latest = repo.releases.findLast((r) => !r.draft && !r.prerelease);
        if (!latest) throw notFound();
        return conditional(call, shape(repo, latest));
      },
    },
    {
      method: 'GET',
      path: '/repos/{owner}/{repo}/releases/tags/{tag}',
      about: "a tag's release",
      handler: (call) => {
        const repo = read(call);
        const found = repo.releases.find((r) => r.tagName === call.params.tag);
        if (!found) throw notFound();
        return conditional(call, shape(repo, found));
      },
    },
    {
      method: 'GET',
      path: '/repos/{owner}/{repo}/releases/{release_id}',
      about: 'one release',
      handler: (call) => {
        const repo = read(call);
        return conditional(call, shape(repo, byId(repo, call.params.release_id as string)));
      },
    },
    {
      method: 'POST',
      path: '/repos/{owner}/{repo}/releases',
      about: 'make a release, and its tag if it is not there',
      handler: (call) => {
        const repo = write(call);
        const body = bodyOf(call);
        const tag = String(body.tag_name ?? '');
        if (!tag)
          throw new Refusal(422, 'Validation Failed', [
            { resource: 'Release', code: 'missing_field', field: 'tag_name' },
          ]);
        if (repo.releases.some((r) => r.tagName === tag)) {
          throw new Refusal(422, 'Validation Failed', [
            { resource: 'Release', code: 'already_exists', field: 'tag_name' },
          ]);
        }
        const target = String(body.target_commitish ?? repo.defaultBranch);
        const ref = `refs/tags/${tag}`;
        if (!repo.git.resolve(ref)) {
          const sha = repo.git.resolve(target) ?? repo.git.resolve(`refs/heads/${target}`);
          if (!sha)
            throw new Refusal(422, 'Validation Failed', [
              { resource: 'Release', code: 'invalid', field: 'target_commitish' },
            ]);
          gh.writeRef(repo, ref, sha, call.caller, { expected: ZERO, via: 'rest' });
        }
        const id = gh.nextId();
        const draft = body.draft === true;
        const release: Release = {
          id,
          nodeId: shapes.nodeId('RE', id),
          tagName: tag,
          targetCommitish: target,
          name: (body.name as string | undefined) ?? tag,
          body: (body.body as string | undefined) ?? null,
          draft,
          prerelease: body.prerelease === true,
          author: gh.actorOf(call.caller),
          createdAt: gh.now(),
          publishedAt: draft ? null : gh.now(),
        };
        repo.releases.push(release);
        return json(shape(repo, release), 201);
      },
    },
    {
      method: 'PATCH',
      path: '/repos/{owner}/{repo}/releases/{release_id}',
      about: 'change a release',
      handler: (call) => {
        const repo = write(call);
        const release = byId(repo, call.params.release_id as string);
        const body = bodyOf(call);
        if (typeof body.name === 'string') release.name = body.name;
        if (body.body !== undefined) release.body = body.body as string | null;
        if (typeof body.draft === 'boolean') {
          release.draft = body.draft;
          release.publishedAt = body.draft ? null : (release.publishedAt ?? gh.now());
        }
        if (typeof body.prerelease === 'boolean') release.prerelease = body.prerelease;
        return json(shape(repo, release));
      },
    },
    {
      method: 'DELETE',
      path: '/repos/{owner}/{repo}/releases/{release_id}',
      about: 'delete a release, leaving its tag',
      handler: (call) => {
        const repo = write(call);
        const release = byId(repo, call.params.release_id as string);
        repo.releases.splice(repo.releases.indexOf(release), 1);
        return noContent();
      },
    },
    {
      method: 'GET',
      path: '/repos/{owner}/{repo}/activity',
      about: "the repository's changes of branches and tags, newest first",
      handler: (call) => {
        const repo = read(call);
        const ref = call.query.get('ref');
        const wanted = ref && !ref.startsWith('refs/') ? `refs/heads/${ref}` : ref;
        const activity = repo.activity
          .filter((a) => !wanted || a.ref === wanted)
          .reverse()
          .map((a) => ({
            id: a.id,
            node_id: shapes.nodeId('PA', a.id),
            before: a.before,
            after: a.after,
            ref: a.ref,
            timestamp: iso(a.timestamp),
            activity_type: a.type,
            actor: shapes.user(a.actor),
          }));
        return paged(call, activity);
      },
    },
  ];
}
