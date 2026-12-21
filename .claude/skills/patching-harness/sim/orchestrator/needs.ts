/**
 * What the orchestrator asks of the other parts, beyond the contract they share (`../ports.ts`): the methods it calls
 * on the fake GitHub, the world and the runner, written here so it compiles and is tested against doubles of its own
 * before the parts are joined. Each is a proposal to that part; when a part offers the same in another shape, the join
 * adapts it here, and nothing in the orchestrator's modules changes.
 */
import type { GitHubEvent, HostHandler, RunnerGitHub, SimClock, WorldPort } from '../ports.ts';

/** A login of the fake GitHub's, for a scenario's own acts: Martin's, and Dependabot's. */
export type Login = 'martin' | 'dependabot';

/** The scratch App, as the fake GitHub knows it: what the worker in-process signs its JWT with. */
export interface SimApp {
  clientId: string;
  /** The App's private key, as PEM: a test key the fake GitHub made, never the real App's. */
  privateKey: string;
  /** Its login, `<slug>[bot]`. */
  login: string;
}

/** What the orchestrator asks of the fake GitHub. */
export interface OrchestratorGitHub extends RunnerGitHub {
  /** Takes a repository's refs as they stand on disk as seen, saying no push (a baseline's own commit, `pin.ts`). */
  settle?(repo: string): void;
  /**
   * Records a commit of `main`'s as a deploy pull request's squash that the App opened and the gate passed as an exact
   * pin, as GitHub shows one merged before the run; its number. The pin commit of the app's baseline is one.
   */
  recordDeploy?(
    repo: string,
    deploy: { commit: string; branch: string; title: string; label: string; review: (number: number) => string },
  ): number;
  /** `api.github.com`, as a handler (README.md, Hosts). */
  handler: HostHandler;
  /** The scratch App, for the worker's credentials. */
  app(): SimApp;
  /** A login's token, for a scenario's acts through the API, checked as GitHub checks a person's. */
  token(login: Login): string;
  /** Says an event GitHub makes by the clock and not by a request: `schedule`. */
  emit(event: GitHubEvent): void;
  /**
   * Pushes `refspec` from a clone, as `git push https://github.com/<repo> <refspec>` does with the login's credentials:
   * through the repository's rulesets, said as a `push` event, and as `synchronize` on a pull request of the branch.
   * Dependabot's branches (`dependabot.ts`) and a scenario's commits on `main` (`acts.ts`) are pushed so.
   */
  push(login: Login, repo: string, clone: string, refspec: string): Promise<void>;
}

/** An image of ours, as the simulation's build makes it from a commit (`build.ts`). */
export interface BuiltImage {
  /** Without a tag: `ghcr.io/<owner>/<repository>[/<image>]`. */
  image: string;
  /** The commit it was built from, which is also its tag. */
  commit: string;
  tags: string[];
  /** Its manifest's digest, `sha256:…`. */
  digest: string;
  /** The base image it was built on, with its digest, as the Dockerfile's `FROM` pins it. */
  base: string;
  /** What is in it, as the SBOM `build.yml` attests lists it: its lockfile's packages, and the base image's. */
  packages: { name: string; version: string; purl: string }[];
  /** When it was built: the clock's time of the push. */
  created: string;
  /** Whether `build.yml` signed it, which it does for a push to `main` alone. */
  signedOnMain: boolean;
}

/** What the orchestrator asks of the world, beyond what it offers the runner. */
export interface OrchestratorWorld extends WorldPort {
  /**
   * Puts an image of ours in the world's GHCR: its manifest, tags, config (with the revision label) and SBOM. Returns
   * the digest the registry serves it at, where that is the world's own and not the one proposed in `image.digest`.
   */
  publishImage(image: BuiltImage): string | undefined;
  /** An index's linux/amd64 manifest, as the registry serves it (the refusal record's unsigned image, `pin.ts`). */
  amd64?(digest: string): string | undefined;
  /**
   * An image of ours the recording holds, published again as built from `image.commit` and signed on main, its
   * contents the recorded one's (what its Dockerfile put in beside the lockfile: the runner's tools): `pin.ts`'s
   * build of the baseline. Its digest, or undefined where the world holds no such image.
   */
  republish?(from: string, image: BuiltImage): string | undefined;
  /**
   * What a third-party image holds, by its reference with its digest (a Dockerfile's `FROM`), as the SBOM of an image
   * built on it lists it (`build.ts`); undefined when the world has not recorded it.
   */
  imageContents?(reference: string): BuiltImage['packages'] | undefined;
  /** A release published now, by the clock, which the registry it belongs to then lists (a scenario's act). */
  publishRelease?(release: Release): void;
  /** An advisory the vulnerability databases give from now on (a scenario's act, as a drill stages one). */
  stageAdvisory?(advisory: Advisory): void;
}

/** A release a scenario publishes in the world. */
export interface Release {
  /** Where it is published: npm, an image registry, a chart repository, a tool's or k3s's releases, Node's index. */
  kind: 'npm' | 'image' | 'chart' | 'tool' | 'k3s' | 'node';
  /** The package, the image without its tag, the chart (`<repository>/<chart>`), the tool. */
  name: string;
  version: string;
  /** For an image: its digest; for a chart or a package, what it depends on, as the registry gives it. */
  digest?: string;
  dependencies?: Record<string, string>;
}

/** An advisory a scenario stages. */
export interface Advisory {
  id: string;
  /** As OSV names it: `npm`, `Go`, a distribution's. */
  ecosystem: string;
  package: string;
  /** The versions it affects, as a range (`<1.14.7`), and the first that fixes it, if any. */
  affected: string;
  fixed?: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
}

/** What the orchestrator hands the runner, and asks of it. */
export interface OrchestratorRunner {
  /** Every request a process in the simulation's own process makes, routed by host to the handlers, as `fetch`. */
  fetch: typeof fetch;
  /** Starts listening to the fake GitHub's events; returns what stops it. */
  start(): () => void;
}

/** What the runner is built with by the simulation. */
export interface RunnerWiring {
  clock: SimClock;
  /**
   * Each workflow run the runner starts, handed to the loop, which moves the clock on only once every run in flight
   * has ended (`loop.ts`).
   */
  track: <T>(name: string, work: Promise<T>) => Promise<T>;
  /**
   * The conclusion of each job the runner stubs (`../runner/stubs.ts`), by its check's name and the event it runs on:
   * a scenario's verdict (`checks.ts`). The runner posts the check; the images the build jobs would push are
   * `build.ts`'s.
   */
  verdict: (asked: { repo: string; check: string; event: GitHubEvent }) => 'success' | 'failure';
}
