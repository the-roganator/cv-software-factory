import { execFile, execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { listenLocal } from '@software-factory/testing';
import { describe, expect, it } from 'vitest';
import { STATE_KEY } from '../apps/factory/src/vulnerabilities/state.ts';
import { SCAN_KEY_NAME, SCAN_TOKEN_NAME } from './scan-key.ts';

const HERE = import.meta.dirname;
const source = (file: string) => readFileSync(join(HERE, file), 'utf-8');
/** A module's import statements, in order, as it writes them. */
const imports = (text: string) => text.split('\n').filter((line) => /^import\b/.test(line));

describe('the scan’s state key and the job’s token leave the environment before anything else runs', () => {
  it('are read by a module that imports nothing, under the names the state’s key and the workflows’ token have', () => {
    expect(SCAN_KEY_NAME).toBe(STATE_KEY);
    expect(SCAN_TOKEN_NAME).toBe('GH_TOKEN');
    expect(imports(source('scan-key.ts'))).toEqual([]);
    expect(source('scan-key.ts')).not.toMatch(/\b(import|require)\(/);
  });

  it('is the first import of each script that takes them, which reads neither from the environment itself', () => {
    for (const script of ['moves.ts', 'pins.ts']) {
      const text = source(script);
      expect(imports(text)[0], script).toBe("import './scan-key.ts';");
      expect(text, script).not.toMatch(/process\.env\[STATE_KEY\]|process\.env\.SCAN_STATE_KEY/);
      expect(text, script).not.toMatch(/process\.env\.(GH|GITHUB)_TOKEN/);
    }
  });

  it('are gone from the environment when the next module imported is evaluated, and kept for the script', () => {
    const key = pathToFileURL(join(HERE, 'scan-key.ts')).href;
    // A dependency, evaluated after the module: it says what the environment holds for it.
    const dependency = `data:text/javascript,console.log(process.env.${STATE_KEY} ?? 'gone', process.env.GH_TOKEN ?? 'gone')`;
    const script = `import ${JSON.stringify(key)};\nimport ${JSON.stringify(dependency)};\nconst { SCAN_KEY, SCAN_TOKEN } = await import(${JSON.stringify(key)});\nconsole.log(SCAN_KEY, SCAN_TOKEN);`;
    const said = execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
      env: { ...process.env, [STATE_KEY]: 'a-key', GH_TOKEN: 'a-token' },
      encoding: 'utf-8',
    });
    expect(said.trim().split('\n')).toEqual(['gone gone', 'a-key a-token']);
  });

  it('leaves a tool the script starts neither, and the gate’s own run its token where no script took it', () => {
    const key = pathToFileURL(join(HERE, 'scan-key.ts')).href;
    const child = "console.log(process.env.GH_TOKEN ?? 'gone', process.env.SCAN_STATE_KEY ?? 'gone')";
    const script = `import ${JSON.stringify(key)};\nconst { execFileSync } = await import('node:child_process');\nprocess.stdout.write(execFileSync(process.execPath, ['--eval', ${JSON.stringify(child)}]));`;
    const said = execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
      env: { ...process.env, [STATE_KEY]: 'a-key', GH_TOKEN: 'a-token' },
      encoding: 'utf-8',
    });
    expect(said.trim()).toBe('gone gone');
    // scripts/review-gate.ts, run on its own, reads GH_TOKEN itself: it does not import the module.
    expect(imports(source('review-gate.ts')).join('\n')).not.toContain('scan-key');
    expect(source('review-gate.ts')).toContain("reading = process.env.GH_TOKEN ?? ''");
  });

  it('hands the token to the gate’s reads of GitHub, by hand as in the job', async () => {
    // GitHub's API, as far as the first read: it keeps what each request was authorised with, and has no such pull request.
    const asked: (string | undefined)[] = [];
    const server = createServer((request, response) => {
      asked.push(`${request.url} ${request.headers.authorization}`);
      response.writeHead(404).end('{}');
    });
    const { url } = await listenLocal(server);
    try {
      const run = promisify(execFile)(process.execPath, [join(HERE, 'moves.ts'), '--print', 'owner/name', '7'], {
        env: { PATH: process.env.PATH, GITHUB_API_URL: url, GH_TOKEN: 'a-token', [STATE_KEY]: 'a-key' },
      });
      await expect(run).rejects.toThrow(/GET \/repos\/owner\/name\/pulls\/7: 404/);
    } finally {
      server.close();
    }
    expect(asked).toEqual(['/repos/owner/name/pulls/7 Bearer a-token']);
  });
});
