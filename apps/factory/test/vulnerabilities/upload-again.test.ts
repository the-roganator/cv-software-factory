import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Api } from '../../src/vulnerabilities/alerts.ts';
import { category } from '../../src/vulnerabilities/sarif.ts';
import { main } from '../../src/vulnerabilities/upload-again.ts';

const all = Array.from({ length: 20 }, (_, index) => ({ category: category(index), error: '' }));
// What code scanning kept of the scan of 31 December 2026: the fourth in error, and none after it.
const dropped = [...all.slice(0, 3), { category: category(3), error: 'Unknown Error' }];

describe('whether the scan uploads again', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'upload-again-'));
    for (const name of ['env', 'output']) writeFileSync(join(dir, name), '');
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  /** The step on the answers given, in order, the last one again from then on, or an API that fails. */
  async function step(...answers: unknown[]) {
    const asked: string[] = [];
    let waits = 0;
    const api: Api = {
      async get(path) {
        const answer = answers[Math.min(asked.length, answers.length - 1)];
        asked.push(path);
        if (answer instanceof Error) throw answer;
        return { body: answer };
      },
      patch: async () => ({}),
    };
    const env = {
      GH_TOKEN: 'token',
      SARIF_ID: 'this-upload',
      GITHUB_REPOSITORY: 'owner/name',
      GITHUB_OUTPUT: join(dir, 'output'),
      GITHUB_ENV: join(dir, 'env'),
      CODEQL_UPLOAD_SARIF_VULNERABILITIES_01__TRIVY: 'CODEQL_UPLOAD_SARIF_VULNERABILITIES_01__TRIVY',
      CODEQL_ACTION_VERSION: '4.39.7',
    };
    const code = await main(env, api, async () => void waits++);
    const read = (name: string) => readFileSync(join(dir, name), 'utf-8');
    return { asked, waits, code, output: read('output'), env: read('env') };
  }

  it('does at once on an error GitHub recorded, and clears only what upload-sarif refuses a category by', async () => {
    expect(await step(dropped)).toEqual({
      asked: ['/repos/owner/name/code-scanning/analyses?sarif_id=this-upload&per_page=100'],
      waits: 0,
      code: 0,
      output: 'again=true\n',
      env: 'CODEQL_UPLOAD_SARIF_VULNERABILITIES_01__TRIVY=\n',
    });
  });

  it('does on an error recorded while it waits', async () => {
    expect(await step([], all.slice(0, 2), dropped)).toMatchObject({ waits: 2, output: 'again=true\n' });
  });

  it('does not once every category is kept', async () => {
    expect(await step(all.slice(0, 5), all)).toMatchObject({ waits: 1, code: 0, output: '', env: '' });
  });

  it('does not on a category missing with no error, or an API that fails: alerts.ts judges those', async () => {
    expect(await step(all.slice(0, 5))).toMatchObject({ waits: 9, code: 0, output: '', env: '' });
    expect(await step(new Error('GET: 502'))).toMatchObject({ code: 0, output: '', env: '' });
  });
});
