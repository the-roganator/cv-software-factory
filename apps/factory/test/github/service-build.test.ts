/**
 * The GitHub worker built and not started (`buildGitHubWorker`): its watches are on the poller and none runs, its
 * servers are not listening, and what a caller hands it (how it asks, how it checks a signature, its store) is what it
 * uses, in place of what it would make from its settings.
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import type { Sql } from 'postgres';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { configFromEnv } from '../../src/github/config.ts';
import { buildGitHubWorker } from '../../src/github/service.ts';

const API = 'http://github.invalid';
const GHCR = 'http://ghcr.invalid';

describe('the GitHub worker, built', () => {
  it('starts nothing, and asks, checks and reads through what it is handed', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const config = configFromEnv({
      GITHUB_APP_CLIENT_ID: 'Iv1.test',
      GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      ARTIFACTS_DIR: mkdtempSync(join(tmpdir(), 'github-')),
      GITHUB_API_URL: API,
      GHCR_URL: GHCR,
      GITHUB_POLL_SECONDS: '3600',
      PATCHING_PORT: '8090',
      // The level is read from the store: a store is wanted, and the one handed in is the one kept.
      PGHOST: 'store.invalid',
    });
    const asked: string[] = [];
    const fetcher = (async (input: string | URL | Request) => {
      asked.push(String(input instanceof Request ? input.url : input));
      return new Response('{}', { status: 503 });
    }) as typeof fetch;
    const signatures = { verify: vi.fn() };
    const store = {} as Sql;

    const built = buildGitHubWorker(config, pino({ level: 'silent' }), { fetch: fetcher, signatures, store });

    expect(built.mode).toBe('live');
    expect(built.poller.watching.length).toBeGreaterThan(0);
    // A started poller runs every watch at once, and a watch asks GitHub first: a built one has asked nothing.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(asked).toEqual([]);
    expect(built.server.listening).toBe(false);
    expect(built.patchingDoor?.listening).toBe(false);
    expect(built.signatures).toBe(signatures);
    expect(built.store).toBe(store);

    await built.github.read('the-roganator/example', 'pulls', z.unknown()).catch(() => undefined);
    await built.registry.tags('the-roganator/example').catch(() => undefined);
    expect(asked.some((url) => new URL(url).origin === API)).toBe(true);
    expect(asked.some((url) => new URL(url).origin === GHCR)).toBe(true);
  });
});
