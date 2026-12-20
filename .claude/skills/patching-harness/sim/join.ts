/**
 * The simulation's parts joined: the fake GitHub (`github/`), a world (`world/`) and the runner (`runner/`), each made
 * here and handed to the orchestrator's `Simulation` in the shapes it asks for (`orchestrator/needs.ts`). Every
 * adapter between them is in this one module, so no part names another's constructor and each is tested on its own.
 *
 * The copies are set up as `copies.sh` sets up the scratch copies: each repository made from its baseline's clone,
 * the factory's settings applied to both (rulesets, environments, the deploy label), the variables the copies carry
 * (`FACTORY_REPOSITORY`, `APP_REPOSITORY`, `SCRATCH_CONTENT_SEEN_DAYS_AGO`), the review App's key in each `review`
 * environment and each scan's key in its `scan-state` environment, the keys the GitHub worker holds.
 *
 * What reaches what: the runner's gateway stands for every host, the fake GitHub's (`api.github.com`, `github.com`,
 * `uploads.github.com`, the artifact host) and the world's, and refuses the rest. The fake GitHub hands a request for a
 * repository it does not hold to the world, which answers a release's (a tool's, k3s's) and refuses any other. The
 * simulation's own process reaches the same handlers through the gateway's in-process router, redirects followed as
 * `fetch` follows them. A push from a clone goes by `git push` to the bare repository, whose hooks ask the fake
 * through the gateway, with the pusher's token, as a push to GitHub meets its rules.
 */
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { factoryFrom } from './baseline.ts';
import type { GitHubState } from './github/github.ts';
import { FakeGitHub, MARTIN } from './github/index.ts';
import { baseInQueue, checkMs, standsOnBase } from './orchestrator/checks.ts';
import type { RunProcess } from './orchestrator/line.ts';
import type { BuiltImage, OrchestratorGitHub, OrchestratorRunner, OrchestratorWorld } from './orchestrator/needs.ts';
import type { Wiring } from './orchestrator/simulation.ts';
import type { GitHubEvent, HostHandler, SimClock } from './ports.ts';
import { type RunDetail, Runner } from './runner/index.ts';
import { RELEASE_PATH, releasesApi } from './world/hosts/releases.ts';
import type { Contents } from './world/model.ts';
import { parseReference } from './world/oci.ts';
import { signerOnMain } from './world/tools/cosign.ts';
import { spdxOf } from './world/tools/trivy.ts';
import type { World } from './world/world.ts';

const run = promisify(execFile);

/** The prepare pod's own tools, first on its `PATH`: its git, which keeps GitHub's URLs on the bare repositories. */
const POD_SHIMS = fileURLToPath(new URL('./runner/pod', import.meta.url));

/** How often the fake GitHub's own clock work runs (the merge queue's timeouts): every virtual minute. */
const GITHUB_TICK_MS = 60_000;

export interface JoinOptions {
  /** The world, on the simulation's clock: a recording (`World.load`) or a synthetic one. */
  world: (clock: SimClock) => World;
  /** Each repository's key for its scan's state, by `owner/name`, as each copy's `scan-state` environment holds it. */
  stateKeys: Map<string, Buffer>;
  /** `SCRATCH_CONTENT_SEEN_DAYS_AGO`, as `copies.sh reset` sets it on each copy: 14. Undefined leaves it unset. */
  contentSeenDaysAgo?: number | undefined;
  /** The run's folder (a temporary one by default, removed when the simulation stops). */
  root?: string;
  /** Where the runner says what it does, a line at a time. */
  log?: (line: string) => void;
  /**
   * Another run of the same simulation to take up, as it was kept (`opening.ts`): the fake GitHub's records and its
   * bare repositories, and the runner's runs and Actions' caches, in place of the copies set up afresh.
   */
  resume?: Resumed | undefined;
}

/** What the join takes up of a run kept (`JoinOptions.resume`). */
export interface Resumed {
  github: GitHubState;
  runs: RunDetail[];
  /** The kept run's `<root>/git`, every bare repository, and its runner's caches' folder. */
  git: string;
  caches: string;
}

/** What the join made, for a scenario that reads past the orchestrator's ports. */
export interface Joined {
  github: FakeGitHub;
  world: World;
  runner: Runner;
  root: string;
  /**
   * Says the push of a repository's `main` as it stands, from its parent, as Martin's: the reset's push of a baseline,
   * which starts the scan the run stands on.
   */
  pushBaseline(repo: string): void;
  /** The runs of a workflow file in a repository, oldest first, as the runner ran them. */
  runsOf(repo: string, workflow: string): RunDetail[];
  /** A run's artifact's file, as text, or undefined. */
  artifactText(repo: string, runId: number, artifact: string, file: string): string | undefined;
  /**
   * Runs a process as the line's prepare pod, fenced as a step is (the runner's `toolEnvironment`): the gateway for
   * every host, the world's tools first on `PATH`, git's `insteadOf` to the bare repositories. The app's workers' `run`.
   */
  prepare: RunProcess;
}

/** The join: the `parts` the simulation is started with, and what it made, once it has. */
export function joinParts(options: JoinOptions): {
  parts: (wiring: Wiring) => Promise<{
    github: OrchestratorGitHub;
    world: OrchestratorWorld;
    runner: OrchestratorRunner;
  }>;
  joined: () => Joined;
} {
  let made: Joined | undefined;
  const parts = async (wiring: Wiring) => {
    const { clock, repos, baseline } = wiring;
    const ownRoot = options.root === undefined;
    const root = options.root ?? mkdtempSync(join(tmpdir(), 'sim-run-'));
    const world = options.world(clock);
    const github = new FakeGitHub({
      clock,
      root,
      foreign: foreignOf(world, actionPins([baseline.factory, baseline.app])),
    });

    if (options.resume) {
      // The copies as the kept run left them.
      cloneTree(options.resume.git, join(root, 'git'));
      github.restore(options.resume.github);
    } else {
      // The copies, as copies.sh sets them up.
      github.seed(repos.factory, baseline.factory);
      github.seed(repos.app, baseline.app);
      github.applySettings(repos.factory, repos.app);
      for (const repo of [repos.factory, repos.app]) {
        github.setVariable(repo, 'FACTORY_REPOSITORY', repos.factory);
        github.setVariable(repo, 'APP_REPOSITORY', repos.app);
        if (options.contentSeenDaysAgo !== undefined)
          github.setVariable(repo, 'SCRATCH_CONTENT_SEEN_DAYS_AGO', String(options.contentSeenDaysAgo));
        github.setSecret(repo, 'REVIEW_APP_PRIVATE_KEY', github.apps.review.privateKey, 'review');
        const key = options.stateKeys.get(repo);
        if (key) github.setSecret(repo, 'SCAN_STATE_KEY', key.toString('base64'), 'scan-state');
      }
    }

    const runner = new Runner({
      github,
      world,
      clock,
      root,
      hosts: github.handlers(),
      // A stubbed job's verdict is the scenario's, given as it starts, and it takes the time it takes in CI.
      stubs: async (job) => {
        const conclusion = wiring.checks.verdict({ repo: job.repo, check: job.name, event: job.event });
        const side = job.repo === repos.app ? 'app' : 'factory';
        await wiring.loop.sleep(checkMs(job, side), `${job.name} on ${job.repo} ${job.headSha.slice(0, 7)}`);
        // A release's or a deploy's `lint, types, tests` in the factory stands on its base's run in the merge queue,
        // as its script does: asked every fifteen seconds, it fails on the fifth that finds no run, and gives up after
        // 168 looks.
        const base =
          job.repo === repos.factory && job.workflowRepository === repos.factory ? standsOnBase(job) : undefined;
        if (conclusion !== 'success' || base === undefined) return { conclusion };
        let missing = 0;
        for (let look = 0; look < 168; look++) {
          const state = baseInQueue(
            base,
            runner.runs().filter((run) => run.repo === job.repo),
          );
          if (state === 'success' || state === 'failure')
            return { conclusion: state, log: `${base} in the merge queue: completed ${state}` };
          if (state === 'none' && ++missing >= 5)
            return { conclusion: 'failure', log: `${base} has no run in the merge queue` };
          await wiring.loop.sleep(15_000, `${job.name} on ${job.repo} ${job.headSha.slice(0, 7)}, its base's run`);
        }
        return { conclusion: 'failure', log: `${base} in the merge queue: not done in 42 minutes` };
      },
      ...(options.log ? { log: options.log } : {}),
      // Its runs, jobs and waits, as the loop counts a piece's strands: one asleep beside one awake holds the clock.
      strands: { fork: (work) => wiring.loop.fork(work), wait: (other) => wiring.loop.wait(other) },
    });
    if (options.resume) {
      runner.restore(options.resume.runs);
      cloneTree(options.resume.caches, runner.cacheFolder);
    }
    await runner.start();
    world.setGateway({ url: runner.gateway.url, token: runner.gateway.token });
    const tick = wiring.loop.every(GITHUB_TICK_MS, "the fake GitHub's clock", () => github.tick());

    const routed = following(runner.gateway.fetch);
    const port: OrchestratorGitHub = {
      handler: github.handler(),
      app: () => ({
        clientId: github.apps.factory.clientId,
        privateKey: github.apps.factory.privateKey,
        login: github.apps.factory.bot.login,
      }),
      token: (login) => github.tokenFor(login === 'martin' ? MARTIN.login : 'dependabot[bot]'),
      emit: (event) => emitOf(github, event),
      push: (login, repo, clone, refspec) =>
        pushFrom(
          clone,
          repo,
          refspec,
          runner.toolEnvironment('push', repo, {
            SIM_GIT_TOKEN: github.tokenFor(login === 'martin' ? MARTIN.login : 'dependabot[bot]'),
          }),
        ),
      gitDir: (repo) => github.gitDir(repo),
      settle: (repo) => github.settle(repo),
      onEvent: (listener) => github.onEvent(listener),
      jobToken: (repo, permissions, runId) => github.jobToken(repo, permissions, runId),
      createRun: (repo, r) => github.createRun(repo, r),
      startRun: (id) => github.startRun(id),
      createJob: (id, name) => github.createJob(id, name),
      completeJob: (id, conclusion, steps, log) => github.completeJob(id, conclusion, steps, log),
      completeRun: (id, conclusion) => github.completeRun(id, conclusion),
      annotate: (id, annotations) => github.annotate(id, annotations),
      uploadArtifact: (id, name, files) => github.uploadArtifact(id, name, files),
      artifact: (repo, id, name) => github.artifact(repo, id, name),
      uploadSarif: (repo, upload) => github.uploadSarif(repo, upload),
      setCheck: (repo, sha, check) => github.setCheck(repo, sha, check),
      secrets: (repo, environment) => github.secrets(repo, environment),
      variables: (repo) => github.variables(repo),
    };

    const orchestratorRunner: OrchestratorRunner = {
      fetch: routed,
      start: () => {
        // Every event the fake says, handed to the runner; each run it starts is work the loop waits for, a piece of
        // its own, asleep only while one of its own stubbed jobs is.
        const off = github.onEvent((event) => {
          void wiring.trackRun(`${event.name} on ${event.repo}`, () => runner.handle(event));
        });
        return () => {
          off();
          tick.cancel();
          void runner.stop().finally(() => {
            if (ownRoot) rmSync(root, { recursive: true, force: true });
          });
        };
      },
    };

    made = {
      github,
      world,
      runner,
      root,
      pushBaseline: (repo) => {
        const record = github.repo(repo);
        const head = record.git.resolve('refs/heads/main');
        if (!head) throw new Error(`${repo} has no main`);
        // The factory's reset is a force-push over a `main` a run moved, so its push builds our images, as on GitHub,
        // where the first deploy pull request after a reset is red by design: its `before` is the real main the
        // baseline starts from (baseline.env's `FACTORY_FROM`), not the baseline's last commit.
        const real = repo === repos.factory ? factoryFrom() : undefined;
        const parent = (real && record.git.resolve(real)) ?? record.git.resolve(`${head}^`) ?? '0'.repeat(40);
        github.emit('push', record, github.pushPayload(record, 'refs/heads/main', parent, head, MARTIN), MARTIN);
      },
      runsOf: (repo, workflow) =>
        runner.runs().filter((r) => r.repo === repo && r.workflow === `.github/workflows/${workflow}`),
      prepare: (command, args, { env, cwd, signal }) =>
        new Promise((resolve) => {
          execFile(
            command,
            [...args],
            {
              cwd,
              env: runner.toolEnvironment(
                `prepare-${basename(cwd)}`,
                repos.app,
                { ...env, SIM_GIT_ROOT: dirname(dirname(github.gitDir(repos.app))) },
                [POD_SHIMS],
              ),
              signal,
              maxBuffer: 256 * 1024 * 1024,
            },
            (error, stdout, stderr) => {
              const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
              resolve({ code, stdout: String(stdout), stderr: String(stderr) });
            },
          );
        }),
      artifactText: (repo, runId, artifact, file) => {
        const found = github
          .artifact(repo, runId, artifact)
          ?.find((f) => f.path === file || f.path.endsWith(`/${file}`));
        return found ? Buffer.from(found.bytes).toString('utf8') : undefined;
      },
    };
    return { github: port, world: worldPort(world), runner: orchestratorRunner };
  };
  return {
    parts,
    joined: () => {
      if (!made) throw new Error('The simulation has not joined its parts yet.');
      return made;
    },
  };
}

/**
 * A folder copied whole, as APFS clones files (`cp -c`), each copy's blocks shared until one is written, where the disk
 * allows it, and byte by byte where it does not. Nothing there yet is left: the copy is the folder.
 */
export function cloneTree(from: string, to: string): void {
  if (!existsSync(from)) return;
  rmSync(to, { recursive: true, force: true });
  mkdirSync(dirname(to), { recursive: true });
  try {
    execFileSync('cp', ['-c', '-R', from, to], { stdio: 'ignore' });
  } catch {
    rmSync(to, { recursive: true, force: true });
    cpSync(from, to, { recursive: true });
  }
}

/** A third-party action's `uses:` at a commit, in a workflow: its repository and the commit. */
const ACTION_PIN = /^\s*(?:-\s*)?uses:\s*([\w.-]+\/[\w.-]+)(?:\/[\w./-]+)?@([0-9a-f]{40})\b/gm;

/**
 * Each third-party action the copies' workflows pin by commit, as `owner/name` and the commit, from the clones the
 * repositories are made from. The factory's own workflows are the fake's, and not among them.
 */
export function actionPins(clones: readonly string[]): Map<string, Set<string>> {
  const pins = new Map<string, Set<string>>();
  for (const clone of clones) {
    const folder = join(clone, '.github', 'workflows');
    if (!existsSync(folder)) continue;
    for (const file of readdirSync(folder).filter((f) => /\.ya?ml$/.test(f)))
      for (const [, action = '', commit = ''] of readFileSync(join(folder, file), 'utf8').matchAll(ACTION_PIN)) {
        if (action.startsWith('the-roganator/')) continue;
        const key = action.toLowerCase();
        pins.set(key, (pins.get(key) ?? new Set()).add(commit));
      }
  }
  return pins;
}

/**
 * A third-party action's commit, as GitHub's API gives one, for a commit the copies pin: the commit, and a parent of
 * the simulation's making, named from it. The world records no action's history, and the one reader of it is the
 * harness's forge, which moves an action's pin to its commit's parent (N8a): a parent no real action has is no less a
 * change of a third-party action's line, which the gate holds for whoever opened it.
 */
export function actionCommit(action: string, commit: string): Record<string, unknown> {
  const parent = createHash('sha1').update(`the parent of ${action}@${commit}`).digest('hex');
  const url = `https://api.github.com/repos/${action}/commits`;
  return {
    sha: commit,
    url: `${url}/${commit}`,
    commit: { message: `A commit of ${action}, as the simulation stands it in` },
    parents: [{ sha: parent, url: `${url}/${parent}` }],
  };
}

/**
 * What answers for a repository the fake GitHub does not hold: the world's releases, its downloads on github.com, and
 * the commits of third-party actions the copies pin (`actionCommit`).
 */
function foreignOf(world: World, actions: Map<string, Set<string>>): HostHandler {
  return async (request) => {
    const url = new URL(request.url);
    if (url.host === 'api.github.com' && RELEASE_PATH.test(url.pathname)) return releasesApi(world)(request);
    const commit = /^\/repos\/([\w.-]+\/[\w.-]+)\/commits\/([0-9a-f]{40})$/.exec(url.pathname);
    if (url.host === 'api.github.com' && commit && actions.get((commit[1] ?? '').toLowerCase())?.has(commit[2] ?? ''))
      return new Response(JSON.stringify(actionCommit(commit[1] ?? '', commit[2] ?? '')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const handler = url.host === 'api.github.com' ? undefined : world.handlers().get(url.host);
    if (handler) return handler(request);
    return new Response(JSON.stringify({ message: 'Not Found', status: '404' }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  };
}

/** An event the orchestrator says by the clock: the fake GitHub's `schedule`, which is the one such event. */
function emitOf(github: FakeGitHub, event: GitHubEvent): void {
  if (event.name !== 'schedule')
    throw new Error(`The orchestrator says only schedule events by the clock; ${event.name} is the fake GitHub's own.`);
  github.schedule(event.repo, String(event.payload.schedule ?? ''));
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** A router's `fetch`, redirects followed as `fetch` follows them: an artifact's download goes to its storage. */
export function following(
  route: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  return async (input, init) => {
    const first = new Request(input, init);
    const body = first.method === 'GET' || first.method === 'HEAD' ? undefined : await first.arrayBuffer();
    let request = new Request(first.url, { method: first.method, headers: first.headers, body: body ?? null });
    for (let hops = 0; ; hops += 1) {
      const response = await route(request);
      const location = response.headers.get('location');
      if (!REDIRECTS.has(response.status) || !location || first.redirect === 'manual') return response;
      if (first.redirect === 'error') throw new TypeError('fetch failed', { cause: new Error('a redirect') });
      if (hops >= 20) throw new TypeError('fetch failed', { cause: new Error('redirect count exceeded') });
      const next = new URL(location, request.url);
      const headers = new Headers(request.headers);
      // As fetch does: a credential is not carried to another origin.
      if (next.origin !== new URL(request.url).origin) headers.delete('authorization');
      const asGet =
        response.status === 303 || ((response.status === 301 || response.status === 302) && request.method === 'POST');
      request = asGet
        ? new Request(next, { method: request.method === 'HEAD' ? 'HEAD' : 'GET', headers })
        : new Request(next, { method: request.method, headers, body: body ?? null });
    }
  };
}

/**
 * `git push https://github.com/<repo> <refspec>` from a clone, with a login's token, in a process fenced as a step is
 * (the runner's `toolEnvironment`): the bare repository read for GitHub's URL, and its hooks reaching the fake through
 * the gateway, so the push meets the rulesets as on GitHub and is said as a `push` event. Run asynchronously: the
 * hooks ask this process, which must be free to answer.
 */
async function pushFrom(clone: string, repo: string, refspec: string, env: Record<string, string>): Promise<void> {
  try {
    await run('git', ['-C', clone, 'push', '--quiet', `https://github.com/${repo}`, refspec], { env });
  } catch (error) {
    const said = String((error as { stderr?: unknown }).stderr ?? error).trim();
    throw new Error(`git push ${refspec} to ${repo} was refused: ${said}`);
  }
}

/** The world as the orchestrator asks it: its ports, an image of ours published and signed, a base image's contents. */
export function worldPort(world: World): OrchestratorWorld {
  const contentsOf = (reference: string): Contents | undefined => {
    const digest = world.digestOf(reference);
    const manifest = digest && world.platformManifest(digest);
    return manifest ? world.contentsOf(manifest, digest) : undefined;
  };
  return {
    handlers: () => world.handlers(),
    shimDir: () => world.shimDir(),
    imageContents: (reference) => {
      const contents = contentsOf(reference);
      if (!contents) return undefined;
      const sbom = spdxOf(contents, nodeOf(world, reference) ?? '', 'base') as {
        packages?: { name: string; versionInfo?: string; externalRefs?: { referenceLocator?: string }[] }[];
      };
      return (sbom.packages ?? []).map((p) => ({
        name: p.name,
        version: p.versionInfo ?? '',
        purl: p.externalRefs?.find((r) => r.referenceLocator?.startsWith('pkg:'))?.referenceLocator ?? '',
      }));
    },
    amd64: (digest) => world.platformManifest(digest),
    republish: (from, image) => {
      const recorded = contentsOf(`${image.image}@${from}`);
      if (!recorded) return undefined;
      // What the recorded build installed from its own lockfile (`repo/node_modules/`) is the older baseline's: in its
      // place, what this baseline's lockfile installs, as the simulation's build works it out (its packages but the
      // base image's). The rest is the recorded build's own: its system, and what its Dockerfile put in (/opt/pnpm).
      const base = new Set(
        (image.base ? (contentsOf(image.base)?.results ?? []) : []).flatMap((r) =>
          (r.packages ?? []).map((p) => `${p.name}@${p.version}`),
        ),
      );
      const installed = image.packages
        .filter((p) => p.purl.startsWith('pkg:npm/') && !base.has(`${p.name}@${p.version}`))
        .map((p) => ({ name: p.name, version: p.version, path: installedAt(p.name, p.version) }));
      const node = recordedNode(world, `${image.image}@${from}`, from);
      const contents: Contents = {
        ...recorded,
        results: [
          ...recorded.results.map((r) =>
            r.class === 'lang-pkgs' && r.target === 'Node.js'
              ? {
                  ...r,
                  packages: (r.packages ?? []).filter((p) => !String(p.path ?? '').startsWith('repo/node_modules/')),
                }
              : r,
          ),
          { target: 'Node.js', class: 'lang-pkgs', type: 'node-pkg', packages: installed },
        ],
      };
      const repository = parseReference(image.image).repository;
      const name = repository.split('/').at(-1) ?? repository;
      const owner = image.image.split('/').slice(1, 3).join('/');
      return world.buildOurs(`${image.image}:${image.commit}`, {
        contents,
        node,
        revision: image.commit,
        sboms: [spdxOf(contents, node, name, image.created)],
        labels: {
          'org.opencontainers.image.title': name,
          'org.opencontainers.image.source': `https://github.com/${owner}`,
        },
        signer: signerOnMain(owner, image.commit),
      }).digest;
    },
    publishImage: (image: BuiltImage) => {
      const base = image.base ? contentsOf(image.base) : undefined;
      const node =
        (image.base && (nodeOf(world, image.base) ?? nodeInLayers(world, image.base))) ||
        attestedNode(world, image.image) ||
        '';
      const contents: Contents = {
        ...(base?.os ? { os: base.os } : {}),
        results: [
          ...(base?.results ?? []).filter((r) => r.class === 'os-pkgs'),
          {
            target: 'Node.js',
            class: 'lang-pkgs',
            type: 'node-pkg',
            packages: image.packages
              .filter((p) => p.purl.startsWith('pkg:npm/'))
              .map((p) => ({ name: p.name, version: p.version, path: installedAt(p.name, p.version) })),
          },
        ],
      };
      const repository = parseReference(image.image).repository;
      const name = repository.split('/').at(-1) ?? repository;
      const owner = image.image.split('/').slice(1, 3).join('/');
      const made = world.buildOurs(`${image.image}:${image.commit}`, {
        contents,
        node,
        revision: image.commit,
        sboms: [spdxOf(contents, node, name, image.created)],
        labels: {
          'org.opencontainers.image.title': name,
          'org.opencontainers.image.source': `https://github.com/${owner}`,
        },
        ...(image.signedOnMain ? { signer: signerOnMain(owner, image.commit) } : {}),
      });
      return made.digest;
    },
  };
}

/**
 * Where an image of ours holds a package, as pnpm installs it into the image's `node_modules`: in its own folder of the
 * virtual store, by name and version, so two versions of one package (a direct and an indirect one) are two packages,
 * as the image the real build makes has them, and neither hides the other.
 */
export const installedAt = (name: string, version: string) =>
  `app/node_modules/.pnpm/${name.replace('/', '+')}@${version}/node_modules/${name}/package.json`;

/** Where Node's own builds name their release, in the binary: `process.release`'s URL. */
const RELEASE_URL = /https:\/\/nodejs\.org\/download\/release\/v(\d+\.\d+\.\d+)\//;

/**
 * The Node a base image runs where its configuration names none (distroless's): the release its `bin/node` names, in
 * the last of its layers the world holds that has one, as the scan's `nodeInImage` reads it. A build on that base runs
 * that Node, whatever the image of ours built before it ran.
 */
export function nodeInLayers(world: World, reference: string): string | undefined {
  const digest = world.digestOf(reference);
  const manifest = digest && world.platformManifest(digest);
  const layers = ((manifest ? world.manifest(manifest)?.json : undefined)?.layers ?? []) as {
    digest?: string;
    mediaType?: string;
  }[];
  for (const layer of [...layers].reverse()) {
    const bytes = layer.digest ? world.blobs.get(layer.digest) : undefined;
    if (!bytes) continue;
    const tar = /gzip$/.test(layer.mediaType ?? '') ? gunzipSync(bytes) : bytes;
    // Each entry: a 512-byte header (its name, then its size in octal at 124), its bytes, padded to 512.
    for (let at = 0; at + 512 <= tar.length; ) {
      const header = tar.subarray(at, at + 512);
      if (header.every((byte) => byte === 0)) break;
      const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
      const size = Number.parseInt(header.subarray(124, 136).toString('utf8').replace(/\0.*$/s, '').trim() || '0', 8);
      if (/(^|\/)bin\/node$/.test(name)) {
        const found = RELEASE_URL.exec(tar.subarray(at + 512, at + 512 + size).toString('latin1'))?.[1];
        if (found) return found;
      }
      at += 512 + Math.ceil(size / 512) * 512;
    }
  }
  return undefined;
}

/** The Node a recorded image of ours runs: its configuration's, or the one its own attested SBOM names. */
function recordedNode(world: World, reference: string, digest: string): string {
  const attested = (world.data.signed[digest]?.attestations ?? [])
    .map((a) => world.blobs.json<{ packages?: { name?: string; versionInfo?: string }[] }>(a.predicate))
    .flatMap((sbom) => sbom?.packages ?? [])
    .find((p) => p.name === 'node')
    ?.versionInfo?.replace(/^v/, '');
  return nodeOf(world, reference) ?? attested ?? '';
}

/**
 * The Node a recorded image of ours runs, as the SBOM its build attested lists it: an image built again on the same
 * base runs the same Node, where the base says none of its own (distroless's, whose Node is in a layer).
 */
function attestedNode(world: World, image: string): string | undefined {
  const ref = parseReference(`${image}:latest`);
  const served = world.repository(ref.host, ref.repository)?.manifests ?? [];
  for (const digest of served) {
    for (const attestation of world.data.signed[digest]?.attestations ?? []) {
      const sbom = world.blobs.json<{ packages?: { name?: string; versionInfo?: string }[] }>(attestation.predicate);
      const node = sbom?.packages?.find((p) => p.name === 'node')?.versionInfo;
      if (node) return node.replace(/^v/, '');
    }
  }
  return undefined;
}

/**
 * The Node an image runs, as its configuration's `NODE_VERSION` says on linux/amd64, or, for Node's own image, as its
 * tag names it.
 */
function nodeOf(world: World, reference: string): string | undefined {
  const digest = world.digestOf(reference);
  const manifest = digest && world.platformManifest(digest);
  const json = manifest ? world.manifest(manifest)?.json : undefined;
  const config = (json?.config as { digest?: string } | undefined)?.digest;
  const env = config ? (world.blobs.json<{ config?: { Env?: string[] } }>(config)?.config?.Env ?? []) : [];
  const named = env
    .find((e) => e.startsWith('NODE_VERSION='))
    ?.slice('NODE_VERSION='.length)
    .replace(/^v/, '');
  if (named) return named;
  const ref = parseReference(reference);
  return ref.repository === 'library/node' ? /^(\d+\.\d+\.\d+)\b/.exec(ref.tag ?? '')?.[1] : undefined;
}
