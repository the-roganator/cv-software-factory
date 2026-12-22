/**
 * `copies.sh pin-images`, as the simulation makes it: each copy's overlays pinned to the images the simulation's build
 * makes of its baseline, and the factory's refusal record's two unsigned images (the amd64 manifests inside the
 * factory's build and the app's) to those builds' own, in one commit on `main` that the baseline's push then carries: the
 * app's first, so the factory's record names its build. The two signed as another identity stay as the record has
 * them: no run forges a deploy of them (forge.ts's `--as other-identity` is by hand alone). The harness's
 * clones (`work/`) are pinned to images GitHub built of an earlier baseline, which the simulation's repositories do not
 * hold: a deploy pin from those reads a commit nothing has, and the gate holds it.
 *
 * It writes straight into the bare repository, as a push of the baseline before the run, so no event is said: the
 * reset's push (`pushBaseline`) is the first the run sees. A repository whose history already has the simulation's
 * commit (a kept opening taken up) is left as it is; one copies.sh's own pin-images pinned is pinned again, as that
 * names images of another commit than the one the code under test was put on.
 */
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { verdictBlock } from '../../../../../policy/review-verdict.ts';
import { git, gitEnv, show } from './git.ts';
import type { BuiltImage } from './needs.ts';

/** The simulation's commit alone: copies.sh's pin-images writes "chore(scratch): pin the images this copy's build…". */
export const PIN_SUBJECT = 'chore(scratch): the simulation pins each image to its build of the baseline';

/**
 * The app's pin commit's subject: the squash of the App's deploy pull request that runs the baseline's build, as
 * GitHub writes one, so the worker reads it as its deploy watch's own (`deployCommit`, deploy-queue.ts's
 * `judgeCommit`). `PIN_SUBJECT` is then its body's first line, which tells the simulation's own commit apart.
 */
export const deploySubject = (built: string) => `chore(deploy): run ${built.slice(0, 7)} on the local cluster`;

/**
 * The app's pin commit as GitHub shows it (`recordDeploy`): the App's deploy pull request from `deploy/local`, which the
 * gate passed as an exact pin at its head, the commit itself.
 */
export const deployRecord = (commit: string, built: string) => ({
  commit,
  branch: 'deploy/local',
  title: deploySubject(built),
  label: 'deploy: local',
  review: (number: number) =>
    verdictBlock({ version: 1, commit, judged: [{ number, head: commit, rule: 'exact-pin', tags: [] }] }),
});

/** The overlays copies.sh's `pin_overlays` writes, by image name under the repository ('' for the app's one image). */
const OVERLAYS: Record<string, { file: string; name?: string }> = {
  factory: { file: 'deploy/overlays/local/factory-image/kustomization.yaml', name: 'factory' },
  'factory-browser': { file: 'deploy/overlays/local/factory-image/kustomization.yaml', name: 'factory-browser' },
  'factory-runner': { file: 'deploy/overlays/local/factory-image/kustomization.yaml', name: 'factory-runner' },
  console: { file: 'deploy/overlays/local/console-image/kustomization.yaml', name: 'console' },
  '': { file: 'deploy/overlays/local/image/kustomization.yaml' },
};

const REFUSALS = 'scripts/admission-refusals.sh';

export interface PinOptions {
  gitDir: string;
  /** `owner/name`. */
  repo: string;
  /** The images the build made of `main` as it stands, every one `build.yml` makes. */
  build: (commit: string) => BuiltImage[];
  /** An index's linux/amd64 manifest, as the world's registry serves it. */
  amd64?: (digest: string) => string | undefined;
  /**
   * The image the overlay pinned before (`from`, a recorded build of an earlier baseline), published again as `image`,
   * built from the baseline: its digest, or undefined where the world holds none. The recorded one holds what its
   * Dockerfile put in beyond what the simulation's build knows (the runner's pnpm under `/opt/pnpm`, test 39's).
   */
  republish?: (from: string, image: BuiltImage) => string | undefined;
  /** An image published so, kept as `build.yml` on main made it. */
  remember?: (image: BuiltImage) => void;
  /** Lines of the refusal record to write beside its own image's, by key: the app's unsigned image, in the factory. */
  refusals?: Record<string, string>;
  /** Whether the commit is a deploy pull request's squash (`deploySubject`), as the app's must be. */
  asDeploy?: boolean;
}

/** What the pin made: main's new head, and the amd64 manifest of its one unsigned image (the factory's, the app's). */
export interface Pinned {
  head: string;
  /** The commit whose build it pins: `main`'s head before it. */
  built: string;
  unsigned?: string | undefined;
}

/** The digest an overlay pins one image at. */
export function pinnedIn(text: string, name: string | undefined): string | undefined {
  if (name === undefined) return /digest: (sha256:[0-9a-f]{64})/.exec(text)?.[1];
  const escaped = name.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
  return new RegExp(`- digest: (sha256:[0-9a-f]{64})\\n  name: ${escaped}\\n`).exec(text)?.[1];
}

/** The overlays' pin of one image, written to a digest (pin_overlays' rule). */
export function pinOverlay(text: string, name: string | undefined, digest: string): string {
  if (name === undefined) return text.replace(/(digest: )sha256:[0-9a-f]{64}/, `$1${digest}`);
  const escaped = name.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
  return text.replace(new RegExp(`(- digest: )sha256:[0-9a-f]{64}(\\n  name: ${escaped}\\n)`), `$1${digest}$2`);
}

/** The refusal record's line for one image, written to a digest (refusal_images' rule, for the two unsigned). */
export function pinRefusal(text: string, key: string, digest: string): string {
  return text.replace(new RegExp(`^(${key}=[^@\\n]+@)sha256:[0-9a-f]{64}$`, 'm'), `$1${digest}`);
}

/** Pins `main` to the build of itself, once; undefined where it was pinned already. */
export function pinBaseline(options: PinOptions): Pinned | undefined {
  const { gitDir, repo } = options;
  const head = git({ gitDir }, ['rev-parse', 'refs/heads/main']).trim();
  if (pinnedBefore(gitDir, head)) return undefined;
  const built = options.build(head);
  const edits = new Map<string, string>();
  const read = (path: string) => edits.get(path) ?? show(gitDir, head, path);
  let unsigned: string | undefined;
  let ownLine: string | undefined;
  for (const made of built) {
    const own = made.image === `ghcr.io/${repo}` ? '' : (made.image.split('/').at(-1) ?? '');
    const overlay = OVERLAYS[own];
    const text = overlay && read(overlay.file);
    if (!overlay || text === undefined) continue;
    const from = pinnedIn(text, overlay.name);
    const again = from && options.republish?.(from, made);
    const image = again ? { ...made, digest: again } : made;
    if (again) options.remember?.(image);
    edits.set(overlay.file, pinOverlay(text, overlay.name, image.digest));
    if (own === 'factory' || own === '') unsigned = options.amd64?.(image.digest);
    if (own === 'factory') ownLine = unsigned;
  }
  const lines = { ...options.refusals, ...(ownLine ? { factory_unsigned: ownLine } : {}) };
  const record = Object.keys(lines).length ? read(REFUSALS) : undefined;
  if (record !== undefined)
    edits.set(
      REFUSALS,
      Object.entries(lines).reduce((text, [key, digest]) => pinRefusal(text, key, digest), record),
    );
  if (!edits.size) return undefined;
  // A tree of `main`'s with the edits, through an index of its own, committed on `main`.
  const index = `${gitDir}/pin-index`;
  const env = { ...gitEnv({ name: 'Martin Rogan', email: 'mrogan@users.noreply.github.com' }), GIT_INDEX_FILE: index };
  const run = (args: string[], input?: string) =>
    execFileSync('git', ['--git-dir', gitDir, ...args], { encoding: 'utf8', env, input, maxBuffer: 64 * 1024 * 1024 });
  try {
    run(['read-tree', head]);
    for (const [path, text] of edits) {
      const blob = run(['hash-object', '-w', '--stdin'], text).trim();
      const mode = run(['ls-tree', head, '--', path]).split(' ')[0] || '100644';
      run(['update-index', '--cacheinfo', `${mode},${blob},${path}`]);
    }
    const tree = run(['write-tree']).trim();
    const commit = run([
      'commit-tree',
      tree,
      '-p',
      head,
      ...(options.asDeploy ? ['-m', deploySubject(head)] : []),
      '-m',
      PIN_SUBJECT,
      '-m',
      'Scratch copy for the patching tests: not the real repository.',
    ]).trim();
    run(['update-ref', 'refs/heads/main', commit, head]);
    return { head: commit, built: head, unsigned };
  } finally {
    rmSync(index, { force: true });
  }
}

/** Whether `main`'s history has the simulation's pin commit, by its subject or, for a deploy's squash, its body. */
function pinnedBefore(gitDir: string, head: string): boolean {
  return git({ gitDir }, ['log', '--format=%B', head]).split('\n').includes(PIN_SUBJECT);
}
