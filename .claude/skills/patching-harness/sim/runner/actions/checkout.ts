/**
 * `actions/checkout`, done as the action does it with git, against the bare repositories on disk: an emptied folder
 * under the workspace, `git init`, `origin` named `https://github.com/<repo>` as on GitHub, a fetch of the one commit
 * (or as deep as `fetch-depth` asks), the sparse paths set, and the commit checked out: a branch as that branch, a pull
 * request's merge commit detached as `refs/remotes/pull/<n>/merge`, anything else detached. Git's `url.insteadOf` turns
 * the `https://github.com/` URL into the bare repository's, and `file` is the only protocol it may use, so a checkout
 * never leaves the simulation.
 */
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { type ActionContext, ActionFailed, type NativeAction } from '../action.ts';
import { Bare, git, gitEnvironment } from '../git.ts';
import { flag, input, lines, local, within } from './inputs.ts';

const SHA = /^[0-9a-f]{40}$/i;

/** Git's environment for a checkout: the bare repositories in place of GitHub, `file` the only protocol. */
export function checkoutEnvironment(context: ActionContext): Record<string, string> {
  const root = context.gitRoot.replace(/\/+$/, '');
  return gitEnvironment({
    HOME: context.home,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.file://${root}/.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/',
  });
}

/** What to fetch and how to check it out. */
interface Target {
  /** The ref the output names: the input, or the run's ref. */
  ref: string;
  refspec: string;
  /** What `git checkout` is given: `-B <branch> <remote ref>` or a detached ref. */
  checkout: string[];
}

async function target(context: ActionContext, repository: string, bare: Bare): Promise<Target> {
  const asked = input(context, 'ref');
  let ref = asked;
  let sha: string | undefined;
  if (!asked) {
    if (repository === context.repo) {
      ref = context.ref;
      sha = context.sha;
    } else {
      ref = `refs/heads/${await bare.defaultBranch()}`;
    }
  } else if (SHA.test(asked)) {
    return { ref: asked, refspec: asked, checkout: ['--detach', asked] };
  } else if (!asked.startsWith('refs/')) {
    if (await bare.resolve(`refs/heads/${asked}`)) ref = `refs/heads/${asked}`;
    else if (await bare.resolve(`refs/tags/${asked}`)) ref = `refs/tags/${asked}`;
    else throw new ActionFailed(`A branch or tag with the name '${asked}' could not be found`);
  }
  if (!sha && !(await bare.resolve(ref)))
    throw new ActionFailed(`The ref '${ref}' could not be found in ${repository}`);
  const source = sha ?? ref;
  if (ref.startsWith('refs/heads/')) {
    const branch = ref.slice('refs/heads/'.length);
    return {
      ref: asked || ref,
      refspec: `+${source}:refs/remotes/origin/${branch}`,
      checkout: ['-B', branch, `refs/remotes/origin/${branch}`],
    };
  }
  if (ref.startsWith('refs/tags/'))
    return { ref: asked || ref, refspec: `+${source}:${ref}`, checkout: ['--detach', ref] };
  if (ref.startsWith('refs/pull/')) {
    const remote = `refs/remotes/pull/${ref.slice('refs/pull/'.length)}`;
    return { ref: asked || ref, refspec: `+${source}:${remote}`, checkout: ['--detach', remote] };
  }
  if (sha) return { ref: asked || ref, refspec: sha, checkout: ['--detach', sha] };
  const remote = `refs/remotes/${ref.slice('refs/'.length)}`;
  return { ref: asked || ref, refspec: `+${ref}:${remote}`, checkout: ['--detach', remote] };
}

export const checkout: NativeAction = {
  inputs: [
    'repository',
    'ref',
    'token',
    'ssh-key',
    'ssh-known-hosts',
    'ssh-strict',
    'ssh-user',
    'persist-credentials',
    'path',
    'clean',
    'filter',
    'sparse-checkout',
    'sparse-checkout-cone-mode',
    'fetch-depth',
    'fetch-tags',
    'show-progress',
    'lfs',
    'submodules',
    'set-safe-directory',
    'github-server-url',
  ],
  async run(context) {
    for (const name of ['ssh-key', 'ssh-known-hosts']) {
      if (input(context, name)) throw new ActionFailed(`the runner does not check out over SSH: \`${name}\``);
    }
    const submodules = input(context, 'submodules', 'false');
    if (submodules !== 'false')
      throw new ActionFailed(`the runner does not check out submodules: \`submodules: ${submodules}\``);
    if (flag(context, 'lfs', false)) throw new ActionFailed('the runner does not fetch Git LFS objects: `lfs: true`');
    const server = input(context, 'github-server-url');
    if (server && server.replace(/\/+$/, '') !== 'https://github.com') {
      throw new ActionFailed(
        `the runner checks out from https://github.com alone, not \`github-server-url: ${server}\``,
      );
    }

    const repository = input(context, 'repository', context.repo);
    const gitDir = context.github.gitDir(repository);
    if (!existsSync(gitDir)) throw new ActionFailed(`Repository not found: ${repository}`);
    const bare = new Bare(gitDir);

    const destination = local(context, input(context, 'path', '.'));
    if (!within(context.workspace, destination)) {
      throw new ActionFailed(`Repository path '${destination}' is not under '${context.workspace}'`);
    }
    const depthText = input(context, 'fetch-depth', '1');
    const depth = Number(depthText);
    if (!Number.isInteger(depth) || depth < 0) throw new ActionFailed(`fetch-depth is not a number: ${depthText}`);
    const fetchTags = flag(context, 'fetch-tags', false);
    const sparse = lines(context, 'sparse-checkout');
    const cone = flag(context, 'sparse-checkout-cone-mode', true);
    const persist = flag(context, 'persist-credentials', true);
    flag(context, 'clean', true);
    if (input(context, 'filter'))
      context.log(`The filter '${input(context, 'filter')}' changes no file checked out: all objects fetched.`);

    const wanted = await target(context, repository, bare);
    if (existsSync(destination)) {
      for (const entry of readdirSync(destination)) rmSync(join(destination, entry), { recursive: true, force: true });
    } else mkdirSync(destination, { recursive: true });
    const env = checkoutEnvironment(context);
    const run = (args: string[]) => git(args, { cwd: destination, env });

    await run(['init', '--quiet', '--initial-branch=main', destination]);
    await run(['remote', 'add', 'origin', `https://github.com/${repository}`]);
    const fetch = ['-c', 'protocol.version=2', 'fetch', fetchTags || depth === 0 ? '--tags' : '--no-tags'];
    fetch.push('--prune', '--no-recurse-submodules', '--quiet');
    if (depth > 0) fetch.push(`--depth=${depth}`);
    try {
      // Everything first at fetch-depth 0, then the commit asked for, which may be on no branch.
      if (depth === 0)
        await run([...fetch, 'origin', '+refs/heads/*:refs/remotes/origin/*', '+refs/tags/*:refs/tags/*']);
      await run([...fetch, 'origin', wanted.refspec]);
    } catch (error) {
      throw new ActionFailed(`The fetch of ${wanted.refspec} from ${repository} failed: ${(error as Error).message}`);
    }
    context.log(
      `Fetched ${wanted.refspec} from https://github.com/${repository}${depth > 0 ? `, ${depth} deep` : ''}.`,
    );
    if (sparse.length > 0) {
      await run(['sparse-checkout', 'set', cone ? '--cone' : '--no-cone', ...sparse]);
      context.log(`Sparse checkout (${cone ? 'cone' : 'no cone'}): ${sparse.join(', ')}.`);
    }
    await run(['checkout', '--quiet', '--force', ...wanted.checkout]);
    if (persist) {
      const token = input(context, 'token', context.token);
      const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
      context.mask(basic);
      await run(['config', '--local', 'http.https://github.com/.extraheader', `AUTHORIZATION: basic ${basic}`]);
    }
    const commit = (await run(['rev-parse', 'HEAD'])).trim();
    context.log(`Checked out ${repository} at ${commit} in ${destination}.`);
    return { ref: wanted.ref, commit };
  },
};
