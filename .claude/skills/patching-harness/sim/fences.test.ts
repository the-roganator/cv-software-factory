/**
 * The fences between the simulation and the real thing (README.md, "The rule it keeps"): nothing real reaches a fake.
 * No file outside the harness's folder imports the simulation or names its gateway, preload or shims; no workflow does,
 * or names `.claude/` at all; no image copies `.claude/`; and the gateway listens on 127.0.0.1 alone and answers no
 * request without the run's token. Three files name the folder only to run and type-check it, each on known lines.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TOKEN_HEADER, URL_HEADER } from './ports.ts';
import { Gateway } from './runner/gateway.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: HERE, encoding: 'utf8' }).trim();
const HARNESS = '.claude/skills/patching-harness/';

/** What names the simulation: its folder, its environment's names, its gateway's forms, its preload and shims. */
const NAMES = [
  'patching-harness/sim',
  'skills/*/sim',
  'SIM_GATEWAY',
  'SIM_TOKEN',
  'SIM_CLOCK_OFFSET_MS',
  'SIM_COMPILE_CACHE',
  'x-sim-token',
  'x-sim-url',
  '/_sim/',
  'runner/preload',
  'runner/shims',
];

/** The lines that name the simulation's folder to run and type-check it, and nothing else, in the three files that do. */
const KNOWN: Record<string, string[]> = {
  'vitest.config.ts': [
    "'.claude/skills/*/sim/**/*.test.ts',",
    "'.claude/skills/*/sim/scenarios/**',",
    "// The patching simulation's scenarios (.claude/skills/patching-harness/sim/README.md): minutes, not seconds, so",
    "include: ['.claude/skills/*/sim/scenarios/**/*.test.ts', '.claude/skills/*/sim/**/*.db.test.ts'],",
    "'.claude/skills/*/sim/**/*.db.test.ts',",
    "globalSetup: ['.claude/skills/patching-harness/sim/inputs.ts', 'packages/store/test/postgres.ts'],",
  ],
  'tsconfig.json': ['".claude/skills/*/sim/**/*.ts",'],
  Makefile: [
    'sim: node_modules ## Run the patching simulation\'s scenarios (.claude/skills/patching-harness/sim), in minutes; TESTS="1 7a" runs those tests alone, CHANGED=1 those of the files changed, JOBS=4 at once; ARGS goes to vitest',
    '$(if $(TESTS)$(CHANGED),node .claude/skills/patching-harness/sim/run.ts $(if $(CHANGED),--changed) $(if $(JOBS),--jobs $(JOBS)) $(TESTS),pnpm exec vitest run --project simulation $(ARGS))',
  ],
};

/** Every file of the checkout git tracks or would, but those it ignores. */
function files(): string[] {
  const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return [...new Set(listed.split('\0').filter(Boolean))].filter((file) => existsSync(join(ROOT, file)));
}

/** A file's lines, or none for one that is not text or too large to be source. */
function lines(file: string): string[] {
  const path = join(ROOT, file);
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return [];
  const bytes = readFileSync(path);
  if (bytes.subarray(0, 8192).includes(0)) return [];
  return bytes.toString('utf8').split('\n');
}

/** Each line of a file that names any of the given words, as `file:line: text`. */
function naming(file: string, words: string[], skip: (line: string) => boolean = () => false): string[] {
  return lines(file).flatMap((line, index) =>
    !skip(line) && words.some((word) => line.includes(word)) ? [`${file}:${index + 1}: ${line.trim()}`] : [],
  );
}

describe('the fences', () => {
  it('no file outside the harness names the simulation or imports it', () => {
    const found = files()
      .filter((file) => !file.startsWith(HARNESS))
      .flatMap((file) => naming(file, NAMES, (line) => KNOWN[file]?.includes(line.trim()) ?? false));
    expect(found).toEqual([]);
  });

  it('the files that run and type-check it name it on their known lines alone', () => {
    for (const [file, known] of Object.entries(KNOWN)) {
      const found = naming(file, NAMES).map((place) => place.replace(/^[^:]+:\d+: /, ''));
      expect(
        found.filter((line) => !known.includes(line)),
        `${file} names the simulation where it is not known to`,
      ).toEqual([]);
      expect(found.length, `${file} no longer names the simulation where it is known to`).toBeGreaterThan(0);
    }
  });

  it('no workflow names the simulation, or runs anything of .claude/', () => {
    const workflows = files().filter((file) => file.startsWith('.github/workflows/'));
    expect(workflows.length).toBeGreaterThan(0);
    const found = workflows.flatMap((file) => [
      ...naming(file, NAMES),
      // `.claude/` in a comment is a word about the folder; anywhere else it is the folder used.
      ...naming(file, ['.claude'], (line) => line.trimStart().startsWith('#')),
    ]);
    expect(found).toEqual([]);
  });

  it('no image copies .claude/', () => {
    const dockerfiles = files().filter((file) => /^Dockerfile/.test(basename(file)) && !file.endsWith('.dockerignore'));
    expect(dockerfiles.length).toBeGreaterThan(0);
    const found: string[] = [];
    for (const file of dockerfiles) {
      const text = lines(file).join('\n').replace(/\\\n/g, ' ');
      text.split('\n').forEach((line, index) => {
        const rest = /^\s*(?:COPY|ADD)\s+(.*)$/i.exec(line)?.[1]?.trim();
        if (rest === undefined) return;
        const words = rest.startsWith('[') ? (JSON.parse(rest) as string[]) : rest.split(/\s+/);
        if (words.some((word) => word.startsWith('--from'))) return;
        const sources = words.filter((word) => !word.startsWith('--')).slice(0, -1);
        const place = `${file}:${index + 1}: ${line.trim()}`;
        if (sources.some((source) => source.includes('.claude'))) found.push(place);
        // The whole context copied is the whole repository unless the file's own ignore file lets in only what it names.
        if (sources.some((source) => ['.', './', '*', './*'].includes(source))) {
          const ignore = lines(`${file}.dockerignore`).map((ignored) => ignored.trim());
          if (!ignore.includes('*') || ignore.some((ignored) => ignored.startsWith('!.claude'))) found.push(place);
        }
      });
    }
    expect(found).toEqual([]);
  });

  it('no ignore file of an image lets .claude/ in', () => {
    const found = files()
      .filter((file) => file.endsWith('.dockerignore'))
      .flatMap((file) => naming(file, ['!.claude', '!/.claude']));
    expect(found).toEqual([]);
  });
});

describe("the gateway's fence", () => {
  const gateway = new Gateway({ handlers: new Map([['api.github.com', async () => new Response('the fake')]]) });
  beforeAll(() => gateway.start());
  afterAll(() => gateway.stop());

  it('listens on 127.0.0.1 alone', () => {
    expect(gateway.address.address).toBe('127.0.0.1');
  });

  it('answers no request without the run’s token', async () => {
    const without = await fetch(`${gateway.url}/`, { headers: { [URL_HEADER]: 'https://api.github.com/' } });
    expect(without.status).toBe(403);
    const path = await fetch(`${gateway.url}/_sim/not-the-token/api.github.com/`);
    expect(path.status).toBe(403);
    const withIt = await fetch(`${gateway.url}/`, {
      headers: { [URL_HEADER]: 'https://api.github.com/', [TOKEN_HEADER]: gateway.token },
    });
    expect(await withIt.text()).toBe('the fake');
  });
});
