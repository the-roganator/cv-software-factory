import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listenLocal } from '@software-factory/testing';
import { afterAll, afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { main, readLast } from '../../src/vulnerabilities/keep-state.ts';
import { MAX_STATE_BYTES, newKey, open, readKey, type State, seal } from '../../src/vulnerabilities/state.ts';
import { zipOf } from './zip-of.ts';

/** The steps that hold the state's key (keep-state.ts): the last state opened to a file, and the next one sealed. */
const REPOSITORY = 'the-roganator/cv-software-factory';
const KEY = readKey(newKey());

const ZERO = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 };
const STATE: State = {
  version: 3,
  repository: REPOSITORY,
  run: '19234567890',
  findings: [
    {
      advisory: 'CVE-2099-20001',
      package: 'example-a',
      installed: '1.0.0',
      file: 'pnpm-lock.yaml',
      line: 120,
      repository: 'pnpm-lock.yaml',
      type: 'pnpm',
      severity: 'HIGH',
      fixed: '1.0.1',
      seen: '2026-10-01T00:00:00Z',
      fix: { target: 'version 1.0.1', day: '2026-11-03T00:00:00Z' },
      item: 'lockfile pnpm-lock.yaml',
      label: 'pnpm-lock.yaml',
    },
    {
      advisory: 'CVE-2099-20002',
      package: 'libexample',
      installed: '1.0-1',
      file: '.devcontainer/Dockerfile',
      line: 2,
      repository: 'node',
      type: 'debian',
      severity: 'LOW',
      seen: '2026-11-10T04:30:00Z',
      item: 'dockerfile .devcontainer/Dockerfile',
      label: 'node:24.22.1-trixie-slim',
    },
  ],
  sighted: [],
  // The day's one move: the lockfile's, which clears the first finding.
  day: {
    judged: '2026-11-10T04:30:00Z',
    totals: {
      fixed: 1,
      moves: 1,
      noFix: 1,
      excepted: 0,
      overdue: 0,
      dueWithinDay: 0,
      newHighWithFix: 0,
      newHighWithoutFix: 0,
      open: { ...ZERO, HIGH: 1, LOW: 1 },
      routine: 0,
      lanes: { worker: 1, cluster: 0, issue: 0, none: 0 },
    },
    moves: [
      {
        repository: REPOSITORY,
        name: 'a package in `pnpm-lock.yaml`',
        pins: [{ file: 'pnpm-lock.yaml', line: 0 }],
        from: '',
        to: '',
        major: false,
        clears: { ...ZERO, HIGH: 1 },
        leaves: ZERO,
        deadline: '2026-11-06T00:00:00Z',
        newToday: 0,
        lane: 'worker',
        lockfile: true,
        withheld: {
          package: 'example-a',
          from: '1.0.0',
          to: 'version 1.0.1',
          pins: [{ file: 'pnpm-lock.yaml', line: 120 }],
        },
        findings: [
          {
            advisory: 'CVE-2099-20001',
            severity: 'HIGH',
            type: 'pnpm',
            package: 'example-a',
            installed: '1.0.0',
            file: 'pnpm-lock.yaml',
            line: 120,
            fixed: '1.0.1',
            fix: 'version 1.0.1',
            firstSeen: '2026-11-03T00:00:00Z',
          },
        ],
      },
    ],
    waiting: [],
    scanned: [],
  },
};

describe('the steps that hold the key', () => {
  const dir = mkdtempSync(join(tmpdir(), 'state-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const at = (name: string) => join(dir, name);
  const SECRET = newKey();
  const ENV = {
    SCAN_STATE_KEY: SECRET,
    GITHUB_RUN_ID: STATE.run,
    GITHUB_REPOSITORY: REPOSITORY,
    GH_TOKEN: 'the-job-token',
  };
  let log: MockInstance<typeof console.log>;
  let error: MockInstance<typeof console.error>;
  beforeEach(() => {
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());
  const said = () => [...log.mock.calls, ...error.mock.calls].flat().join('\n');

  describe('sealing the next', () => {
    const next = (text: string) => {
      writeFileSync(at('next.json'), text);
      return at('next.json');
    };

    it('seals the plain state the scan wrote, for its repository and run', async () => {
      expect(await main(['seal', next(JSON.stringify(STATE)), at('state.sealed')], ENV)).toBe(0);
      expect(open(readFileSync(at('state.sealed')), readKey(SECRET), REPOSITORY, STATE.run)).toEqual(STATE);
      expect(said()).toBe(
        "State kept for the next run: 2 findings, 0 releases first seen and the day's 1 moves, sealed.",
      );
    });

    it.each<[string, string, string]>([
      ['not JSON', 'the-secret-words', 'the state to keep is not JSON'],
      ['nothing', 'null', 'the state to keep has no version'],
      ['a version in words', '{"version":"the-secret-words"}', 'the state to keep has no version'],
      ['another run’s', JSON.stringify({ ...STATE, run: '1' }), 'not the shape this reads (run)'],
      [
        'another repository’s',
        JSON.stringify({ ...STATE, repository: 'the-secret-words' }),
        'not the shape this reads (repository)',
      ],
      [
        'a key it does not know',
        JSON.stringify({ ...STATE, 'the-secret-words': 1 }),
        'not the shape this reads ((the state))',
      ],
    ])('refuses %s, and quotes none of it', async (_name, text, why) => {
      rmSync(at('state.sealed'), { force: true });
      expect(await main(['seal', next(text), at('state.sealed')], ENV)).toBe(1);
      expect(said()).toContain(why);
      expect(said()).toContain('The run fails, and nothing is uploaded.');
      expect(said()).not.toContain('the-secret-words');
      expect(() => readFileSync(at('state.sealed'))).toThrow('ENOENT');
    });

    it('reads a regular file alone, of a size a state may be', async () => {
      symlinkSync(next(JSON.stringify(STATE)), at('link.json'));
      mkdirSync(at('folder.json'));
      execFileSync('mkfifo', [at('pipe.json')]);
      writeFileSync(at('large.json'), '');
      truncateSync(at('large.json'), MAX_STATE_BYTES + 1);
      for (const [name, why] of [
        ['link.json', 'cannot be opened (ELOOP)'],
        ['none.json', 'cannot be opened (ENOENT)'],
        ['folder.json', 'is not a regular file'],
        ['pipe.json', 'is not a regular file'],
        ['large.json', 'is too large'],
      ] as const) {
        error.mockClear();
        expect(await main(['seal', at(name), at('state.sealed')], ENV), name).toBe(1);
        expect(said(), name).toContain(`the state to keep ${why}`);
      }
    });
  });

  describe('opening the last', () => {
    const LAST = { ...STATE, run: '30' };
    const ours = zipOf({ 'state.sealed': seal(LAST, readKey(SECRET)) });

    /** GitHub with one scheduled run, 30, which kept the archive given; or one answer to everything. */
    async function github(archive: Buffer | undefined, status = 200) {
      let asked = 0;
      const server = createServer((request, response) => {
        asked++;
        const url = request.url ?? '';
        if (status !== 200) return void response.writeHead(status).end('the-secret-words');
        if (url.endsWith('/zip')) return void response.writeHead(200).end(archive);
        const run = {
          id: 30,
          status: 'completed',
          event: 'schedule',
          head_branch: 'main',
          head_repository: { full_name: REPOSITORY },
        };
        const body = url.includes('/workflows/')
          ? { workflow_runs: url.includes('event=schedule') ? [run] : [] }
          : { artifacts: archive ? [{ id: 7, name: 'state', expired: false }] : [] };
        response.writeHead(200).end(JSON.stringify(body));
      });
      const { url } = await listenLocal(server);
      return {
        env: { ...ENV, GITHUB_API_URL: url },
        asked: () => asked,
        [Symbol.asyncDispose]: async () => void server.close(),
      };
    }
    const wait = async () => {};

    it('writes it opened, for the scan to read with no key', async () => {
      await using api = await github(ours);
      expect(await main(['last', 'main', at('kept/last.json')], api.env, wait)).toBe(0);
      expect(readLast(at('kept/last.json'), REPOSITORY)).toEqual({ state: LAST });
      expect(said()).toBe('');
    });

    it('writes why there is none, where no run kept one, or the one kept does not open', async () => {
      await using none = await github(undefined);
      expect(await main(['last', 'main', at('last.json')], none.env, wait)).toBe(0);
      expect(JSON.parse(readFileSync(at('last.json'), 'utf-8'))).toEqual({
        state: null,
        none: 'no earlier run kept one that is still there',
      });
      await using others = await github(zipOf({ 'state.sealed': seal(LAST, KEY) }));
      expect(await main(['last', 'main', at('last.json')], others.env, wait)).toBe(0);
      expect(readLast(at('last.json'), REPOSITORY)).toEqual({
        none: `the state does not open with this key for run 30 of ${REPOSITORY}`,
      });
    });

    it('stops the run, with nothing written, where GitHub does not answer, and says its status alone', async () => {
      await using api = await github(undefined, 403);
      expect(await main(['last', 'main', at('unread.json')], api.env, wait)).toBe(1);
      expect(said()).toBe(
        "::error::The last state could not be read: the scan's runs answered 403. The run fails, and nothing is uploaded.",
      );
      expect(() => readFileSync(at('unread.json'))).toThrow('ENOENT');
    });

    it.each<[string, Record<string, string | undefined>, string]>([
      ['no key', { SCAN_STATE_KEY: '' }, 'SCAN_STATE_KEY is not 32 bytes in base64'],
      ['a key it cannot read', { SCAN_STATE_KEY: 'not-a-key' }, 'SCAN_STATE_KEY is not 32 bytes in base64'],
      ['no run', { GITHUB_RUN_ID: undefined }, 'GITHUB_RUN_ID names no run'],
      ['no repository', { GITHUB_REPOSITORY: undefined }, 'GITHUB_REPOSITORY names no repository'],
      ['no token', { GH_TOKEN: undefined }, 'no token to read the last state with'],
    ])('stops before anything is asked with %s', async (_name, env, why) => {
      await using api = await github(ours);
      expect(await main(['last', 'main', at('unread.json')], { ...api.env, ...env }, wait)).toBe(1);
      expect(said()).toContain(why);
      expect(said()).not.toContain('not-a-key');
      expect(api.asked()).toBe(0);
    });

    it('is never read as no state where the file is not what was written', () => {
      const reads = (text: string) => {
        writeFileSync(at('other.json'), text);
        return () => readLast(at('other.json'), REPOSITORY);
      };
      expect(reads('the-secret-words')).toThrow('the last state is not JSON');
      for (const text of ['null', '{}', '{"state":null}', '{"none":"no run"}'])
        expect(reads(text)).toThrow('the last state is neither a state nor why there is none');
      expect(reads(JSON.stringify({ state: { ...LAST, repository: 'someone/else' } }))).toThrow('(repository)');
    });
  });

  it('says how it is used with a command, a branch or a file missing', async () => {
    for (const args of [[], ['open'], ['last', '', at('last.json')], ['last', 'main'], ['seal', at('next.json')]])
      expect(await main(args, ENV)).toBe(2);
  });
});
