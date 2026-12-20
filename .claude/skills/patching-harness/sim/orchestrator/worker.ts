/**
 * The GitHub worker, in the simulation's own process: the real worker of `apps/factory/src/github/service.ts`, built by
 * its `buildGitHubWorker` from a `GitHubConfig` the simulation writes, with the fakes handed to its constructors (the
 * in-process router as its `fetch`, the simulation's signatures, a connection to the run's store) and none read from
 * a setting.
 *
 * Its watches run when the loop says, never by the poller's own timer: one entry in the loop every `pollMs` runs the
 * poller's `tick()`, every watch once in order, which is what the poller's own loop does between its sleeps (a tick
 * takes real time and no virtual time, so the two keep the same beat). The pin watch's hourly pass (`pins.ts`'s
 * `PASS_MS`) is its own, read from `Date.now()`, which the simulation's clock answers (`clock.ts`'s `fakeDate`).
 *
 * A restart is a new worker, as a pod's is: everything it remembered (the pin watch's last pass, the conditional
 * answers, the heads it wrote) goes, and its first tick is at once. The harness restarts the cluster's worker so its
 * passes come now; a scenario calls `restart()` for the same.
 *
 * release-please (`releases.ts`) asks GitHub with a client of its own, which no `fetch` handed in reaches: the release
 * watches are taken off the poller before its first tick, so nothing the worker does can leave the process by them.
 */
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listenLocal } from '@software-factory/testing';
import type { GitHubConfig } from '../../../../../apps/factory/src/github/config.ts';
import type { Sql } from './deps.ts';
import type { Logs } from './logs.ts';
import type { EventLoop, Scheduled } from './loop.ts';
import type { SimApp } from './needs.ts';
import type { Product } from './product.ts';

/** The product's default poll: `GITHUB_POLL_SECONDS` unset. */
export const POLL_MS = 60_000;

/** GitHub's API and GHCR, as the worker asks them: the router answers each host from its fake. */
export const API = 'https://api.github.com';
export const GHCR = 'https://ghcr.io';

/** The watches whose client is not the worker's, and which the simulation therefore never runs. */
const OUTSIDE = /^releases in /;

export interface SimWorkerOptions {
  product: Product;
  /** The scratch App, whose key the fake GitHub knows. */
  app: SimApp;
  /** Every request the worker makes, routed in-process by host (the runner's router). */
  fetch: typeof fetch;
  /** What checks an image's signature (`signatures.ts`'s `SimSignatures`). */
  signatures: { verify: SimVerify };
  loop: EventLoop;
  logs: Logs;
  /** Each repository's key for its scan's state, by `owner/name`. */
  stateKeys: Map<string, Buffer>;
  /** The moves the pin watch takes, as `PIN_WATCH_ONLY` writes them: `*`, names separated by commas, or nothing. */
  pinWatchOnly?: string;
  /** The store as `factory_github`, for the autonomy level and the line's stop; without it, Supervised and stopped. */
  store?: Sql;
  /** The repositories it acts on (both, by default). */
  repositories?: string[];
  pollMs?: number;
  /** Where it keeps its refusals (a folder of its own, by default, removed by `stop()`). */
  artifactsDir?: string;
  /** What it signs each refusal with (a key of its own, by default). */
  refusalKey?: KeyObject;
  /**
   * Whether its HTTP door listens, on 127.0.0.1 and a port the system gives: the line pushes its branches through it
   * (`worker-client.ts`), given `doorUrl` as its `GITHUB_WORKER_URL`. Off by default.
   */
  door?: boolean;
  /** The worker's name in the logs (`github` by default). */
  name?: string;
}

type SimVerify = (image: string, digest: string, signer: { identity: string; issuer: string }) => Promise<void>;

/** What `buildGitHubWorker` returns. */
export type BuiltWorker = ReturnType<Product['service']['buildGitHubWorker']>;

export class SimWorker {
  #config: GitHubConfig;
  readonly #options: SimWorkerOptions;
  readonly #ownArtifacts: string | undefined;
  #built: BuiltWorker | undefined;
  #tick: Scheduled | undefined;
  #doorUrl: string | undefined;
  /** The door's port, once it has one: a restart listens on it again, as a pod's Service keeps its address. */
  #doorPort: number | undefined;
  /** How many times it has been started: a restart counts. */
  starts = 0;

  constructor(options: SimWorkerOptions) {
    this.#options = options;
    this.#ownArtifacts = options.artifactsDir ? undefined : mkdtempSync(join(tmpdir(), 'sim-github-worker-'));
    const { product } = options;
    this.#config = {
      credentials: { clientId: options.app.clientId, privateKey: options.app.privateKey },
      dryRun: false,
      artifactsDir: options.artifactsDir ?? this.#ownArtifacts,
      refusalKey: options.refusalKey ?? generateKeyPairSync('ed25519').privateKey,
      stateKeys: options.stateKeys,
      dryRunTimes: { checksAfterMs: 120_000, mergeAfterMs: 1_200_000 },
      repositories: options.repositories ?? [product.factory, product.app],
      pollMs: options.pollMs ?? POLL_MS,
      api: API,
      ghcr: GHCR,
      tufCacheDir: undefined,
      attackPort: undefined,
      patchingPort: undefined,
      pinWatchOnly: product.pins.readPinScope(options.pinWatchOnly),
      readsLevel: Boolean(options.store),
      port: 0,
      host: '127.0.0.1',
    };
  }

  /** The configuration it is built from, as the cluster's Deployment and secrets give it. */
  get config(): GitHubConfig {
    return this.#config;
  }

  /**
   * The moves the pin watch takes from its next start, as `PIN_WATCH_ONLY` is changed on the cluster's Deployment, which
   * starts its pod again: the harness holds the watch at no move through a reset, and gives it the batch's once the
   * scan the run stands on is in. `restart()` then starts it with them.
   */
  watchOnly(pinWatchOnly: string): void {
    this.#config = { ...this.#config, pinWatchOnly: this.#options.product.pins.readPinScope(pinWatchOnly) };
  }

  /** The worker as built: its client, actions, reads and poller. Started first. */
  get built(): BuiltWorker {
    if (!this.#built) throw new Error('The worker has not been started.');
    return this.#built;
  }

  /** The door's URL, `http://127.0.0.1:<port>`, while it listens. */
  get doorUrl(): string | undefined {
    return this.#doorUrl;
  }

  /** The watches it runs, by name. */
  get watching(): string[] {
    return this.#built?.poller.watching ?? [];
  }

  /** Builds the worker and puts its first tick in the loop now, and one every `pollMs` after. */
  async start(): Promise<void> {
    if (this.#built) throw new Error('The worker is already started.');
    const o = this.#options;
    const log = o.logs.logger(o.name ?? 'github');
    const built = o.product.service.buildGitHubWorker(this.config, log, {
      fetch: o.fetch,
      signatures: o.signatures,
      ...(o.store ? { store: o.store } : {}),
    });
    for (const name of built.poller.watching) if (OUTSIDE.test(name)) built.poller.unwatch(name);
    this.#built = built;
    this.starts++;
    if (o.door) {
      const listening =
        this.#doorPort === undefined ? await listenLocal(built.server) : await listenAt(built.server, this.#doorPort);
      this.#doorPort = listening.port;
      this.#doorUrl = listening.url;
    }
    this.#tick = o.loop.every(this.config.pollMs, `${o.name ?? 'github'} worker's poll`, () => built.poller.tick());
  }

  /** Runs every watch once, now, outside the loop's beat (a test's, or a scenario's that waits for nothing). */
  tick(): Promise<void> {
    return this.built.poller.tick();
  }

  /** As a pod restarts: the worker made anew, remembering nothing, its first tick at once. */
  async restart(): Promise<void> {
    await this.#halt();
    await this.start();
  }

  /**
   * As its Deployment scaled to none (`copies.sh worker 0`): no pod, so no tick, until `start` or `restart` makes it
   * anew, remembering nothing. Its files are kept for that, as `stop` does not keep them.
   */
  pause(): Promise<void> {
    return this.#halt();
  }

  /** Takes its ticks out of the loop and closes its door; the store is the caller's, and stays open. */
  async stop(): Promise<void> {
    await this.#halt();
    if (this.#ownArtifacts) rmSync(this.#ownArtifacts, { recursive: true, force: true });
  }

  async #halt(): Promise<void> {
    this.#tick?.cancel();
    this.#tick = undefined;
    const built = this.#built;
    this.#built = undefined;
    this.#doorUrl = undefined;
    if (built?.server.listening) await close(built.server);
  }
}

/** Listens on 127.0.0.1 at a port the door had before, so whoever was given its URL reaches the worker started again. */
function listenAt(server: Server, port: number): Promise<{ url: string; port: number }> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve({ url: `http://127.0.0.1:${port}`, port });
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeIdleConnections();
  });
}
