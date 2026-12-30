/**
 * What each repository deploys, and where (ADR 0005): the pin files its deploy pull request moves (`DEPLOYS`), the
 * images each pins, the pull request's branches and label, and which of the deploys the worker queues itself.
 */
import { APP_REPOSITORY, FACTORY_REPOSITORY } from '../repositories.ts';

/** One pin file of a deploy and the images it pins, which are built together from one commit. */
export interface Pin {
  /** What the title says it runs: `console`, `the factory`, or nothing for the app's one image. */
  what: string;
  /** The kustomization that pins the images. */
  file: string;
  /** Each image as kustomize names it, and where it is in GHCR. */
  images: { name: string; image: string }[];
  /**
   * The build workflow's jobs that build, push and sign its images, as GitHub's check runs on a commit name them: where
   * the watch looks for the job that failed when a build of it is not signed (`DeployBuild`). Only a deploy of one pin
   * file keeps that record.
   */
  jobs?: readonly string[];
}

/** A repository's deploy to one profile: its one branch, and the pin files its pull request moves. */
export interface DeployTarget {
  repo: string;
  profile: 'local';
  branch: string;
  /** In the order the title names them. */
  pins: Pin[];
}

export const DEPLOYS: DeployTarget[] = [
  {
    repo: FACTORY_REPOSITORY,
    profile: 'local',
    branch: 'deploy/local',
    pins: [
      {
        what: 'console',
        file: 'deploy/overlays/local/console-image/kustomization.yaml',
        images: [{ name: 'console', image: `${FACTORY_REPOSITORY}/console` }],
      },
      {
        what: 'the factory',
        file: 'deploy/overlays/local/factory-image/kustomization.yaml',
        images: [
          { name: 'factory', image: `${FACTORY_REPOSITORY}/factory` },
          { name: 'factory-browser', image: `${FACTORY_REPOSITORY}/factory-browser` },
          { name: 'factory-runner', image: `${FACTORY_REPOSITORY}/factory-runner` },
        ],
      },
    ],
  },
  {
    repo: APP_REPOSITORY,
    profile: 'local',
    branch: 'deploy/local',
    pins: [
      {
        what: '',
        file: 'deploy/overlays/local/image/kustomization.yaml',
        images: [{ name: 'website', image: APP_REPOSITORY }],
        jobs: ['build and push', 'SBOM', 'sign and attest'],
      },
    ],
  },
];

/** A deploy pull request, or an image a deploy pins, that is not one: asked of the worker, refused. */
export class DeployRefused extends Error {
  override name = 'DeployRefused';
}

/** The target a repository's branch is the deploy branch of; any other branch is refused. */
export function deployTarget(repo: string, branch: string): DeployTarget {
  const target = DEPLOYS.find((t) => t.repo === repo && t.branch === branch);
  if (!target) throw new DeployRefused(`${branch} is not a deploy branch of ${repo}.`);
  return target;
}

/** An image one of a repository's deploys pins, as GHCR names it; any other is refused. */
export function deployedImage(repo: string, image: string): string {
  if (!DEPLOYS.some((t) => t.repo === repo && t.pins.some((p) => p.images.some((i) => i.image === image)))) {
    throw new DeployRefused(`${image} is not an image ${repo} deploys.`);
  }
  return image;
}

/** Where a deploy's new pins are committed before its deploy branch moves to them. */
export const scratchBranch = (target: DeployTarget) => `factory/${target.branch}`;

/** The label that marks a deploy pull request apart from the release pull request and Martin's own. */
export const deployLabel = (target: DeployTarget) => `deploy: ${target.profile}`;

/**
 * The repository whose deploy branches and merge queue are the worker's watches' alone: this one's. In the app's the
 * line acts on the deploy pull request too, and adds it when it carries the line's fixes (`line/deploy.ts`).
 */
export const QUEUES_DEPLOYS_IN = FACTORY_REPOSITORY;

/**
 * The deploys the worker adds to the merge queue itself: each repository's local profile. The app's only when every
 * commit it deploys is a move of the App's (`movesOnlyWait`): anything else in it is the line's, or Martin's.
 */
export const QUEUED_DEPLOYS: readonly DeployTarget[] = DEPLOYS.filter((target) => target.profile === 'local');
