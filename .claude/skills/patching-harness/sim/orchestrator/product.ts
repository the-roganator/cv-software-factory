/**
 * The factory's own code, as the simulation runs it in its own process: the GitHub worker's modules, loaded from a
 * checkout (this worktree by default, or a baseline's clone) by dynamic import, once the two repositories' names are
 * set as the factory reads them (`policy/repositories.ts`, `FACTORY_REPOSITORY` and `APP_REPOSITORY`), the scratch
 * copies' by default, as the harness's baselines name them.
 *
 * Those two settings are read once, as `apps/factory/src/repositories.ts` is first loaded: a process that loaded it
 * with other names cannot be given these, and is refused here, by name, rather than run with the wrong two. Nothing of
 * the product is imported by the orchestrator's modules but its types, so the names are set before any of it loads.
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** The scratch copies' names, the repositories the simulation's GitHub keeps. */
export const SCRATCH = {
  factory: 'the-roganator/cv-software-factory-scratch',
  app: 'the-roganator/cv-worlds-worst-website-scratch',
} as const;

/** This worktree's root, whose code the simulation runs unless told another checkout's. */
export const WORKTREE = resolve(import.meta.dirname, '../../../../..');

type Service = typeof import('../../../../../apps/factory/src/github/service.ts');
type Config = typeof import('../../../../../apps/factory/src/github/config.ts');
type SignaturesModule = typeof import('../../../../../apps/factory/src/github/signatures.ts');
type Pins = typeof import('../../../../../apps/factory/src/github/pins.ts');
type Actions = typeof import('../../../../../apps/factory/src/github/actions.ts');
type State = typeof import('../../../../../apps/factory/src/vulnerabilities/state.ts');
type Repositories = typeof import('../../../../../apps/factory/src/repositories.ts');

/** The product's modules the orchestrator runs, from one checkout. */
export interface Product {
  root: string;
  /** The two repositories, as the loaded code names them. */
  factory: string;
  app: string;
  /** The App's login the loaded code knows its own pull requests and issues by: the fake GitHub's App must have it. */
  appLogin: string;
  service: Service;
  config: Config;
  signatures: SignaturesModule;
  pins: Pins;
  state: State;
}

export interface ProductOptions {
  /** The checkout whose code runs (this worktree by default). */
  root?: string;
  /** The two repositories' names (the scratch copies' by default). */
  names?: { factory: string; app: string };
}

const load = <T>(root: string, path: string): Promise<T> =>
  import(pathToFileURL(resolve(root, path)).href) as Promise<T>;

/** Loads the product's modules from a checkout, with the two repositories named as the simulation names them. */
export async function loadProduct({ root = WORKTREE, names = SCRATCH }: ProductOptions = {}): Promise<Product> {
  process.env.FACTORY_REPOSITORY = names.factory;
  process.env.APP_REPOSITORY = names.app;
  const repositories = await load<Repositories>(root, 'apps/factory/src/repositories.ts');
  if (repositories.FACTORY_REPOSITORY !== names.factory || repositories.APP_REPOSITORY !== names.app)
    throw new Error(
      `This process loaded the factory's code with the repositories ${repositories.FACTORY_REPOSITORY} and ` +
        `${repositories.APP_REPOSITORY}, before the simulation could name ${names.factory} and ${names.app}: ` +
        'run the simulation in a process of its own, and import nothing of the product before it loads it.',
    );
  const [service, config, signatures, pins, actions, state] = await Promise.all([
    load<Service>(root, 'apps/factory/src/github/service.ts'),
    load<Config>(root, 'apps/factory/src/github/config.ts'),
    load<SignaturesModule>(root, 'apps/factory/src/github/signatures.ts'),
    load<Pins>(root, 'apps/factory/src/github/pins.ts'),
    load<Actions>(root, 'apps/factory/src/github/actions.ts'),
    load<State>(root, 'apps/factory/src/vulnerabilities/state.ts'),
  ]);
  if (typeof service.buildGitHubWorker !== 'function')
    throw new Error(
      `${root} has no buildGitHubWorker in apps/factory/src/github/service.ts: its worker cannot be run here.`,
    );
  return { root, ...names, appLogin: actions.APP_LOGIN, service, config, signatures, pins, state };
}
