/**
 * The reader of `moves.json` written out in src/vulnerabilities/read-moves.ts, held to the Zod schema it is written
 * from (read-moves.schema.ts): both are given the same files, sound and damaged, and must give one answer of each. A
 * file one takes and the other refuses fails the test, whichever is the laxer.
 *
 * The damage is made from the files themselves, the same on every run: at every place in a file, each way a value
 * there can be wrong (gone, another type, out of its range, not its grammar's, twice), then pairs of them picked by a
 * seeded generator.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readMovesFile } from '../../src/vulnerabilities/read-moves.ts';
import { MOVES_FILE_SCHEMA } from './read-moves.schema.ts';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Place = (string | number)[];

const fixture = (path: string): Json => JSON.parse(readFileSync(join(import.meta.dirname, path), 'utf-8'));

const DIGEST = (digit: string) => `sha256:${digit.repeat(64)}`;
const NONE = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 };

/** A file with every key moves.ts may leave out, and a pin that waits for each reason one can. */
function full(): Json {
  const file = fixture('../github/fixtures/scanning/moves.json') as { [key: string]: Json };
  const totals = file.totals as { [key: string]: Json };
  Object.assign(totals, { open: { ...NONE, HIGH: 3, LOW: 1 }, routine: 0, routineUnread: 1 });
  const [first] = file.moves as { [key: string]: Json }[];
  Object.assign(first as object, { forMajor: { ...NONE, MEDIUM: 1 }, bench: true, days: 3 });
  file.waiting = [
    {
      name: 'docker.io/example/sidecar',
      pins: [{ file: 'deploy/values.yaml', line: 17 }],
      from: '2.0.1',
      lockfile: false,
      why: 'content',
      to: `image 2.0.2@${DIGEST('7')}`,
      until: '2026-11-11T06:00:00Z',
      clears: { ...NONE, HIGH: 1 },
      leaves: { ...NONE, LOW: 2 },
      deadline: '2026-11-20T06:00:00Z',
    },
    {
      name: 'ghcr.io/example/other',
      pins: [{ file: 'Dockerfile', line: 9 }],
      from: '4.1.0',
      lockfile: false,
      why: 'no-better',
      clears: { ...NONE, CRITICAL: 1 },
    },
    {
      name: 'example-chart',
      pins: [{ file: 'deploy/app.yaml', line: 12 }],
      from: '1.0.0',
      lockfile: false,
      why: 'content',
      to: 'chart example-chart 1.1.0',
      until: '2026-11-12T06:00:00Z',
      clears: NONE,
      routine: true,
    },
  ];
  return file;
}

const FILES: Record<string, Json> = {
  'the scan’s fixture': fixture('fixtures/moves.json'),
  'the worker’s fixture': fixture('../github/fixtures/scanning/moves.json'),
  'a file with every key': full(),
};

/** Every place in a value: itself, then each key's and each entry's. */
function places(value: Json, at: Place = []): Place[] {
  if (typeof value !== 'object' || value === null) return [at];
  const inside = Array.isArray(value)
    ? value.flatMap((each, index) => places(each, [...at, index]))
    : Object.entries(value).flatMap(([key, each]) => places(each, [...at, key]));
  return [at, ...inside];
}

const valueAt = (file: Json, at: Place): Json =>
  at.reduce<Json>((value, key) => (value as Record<string | number, Json>)[key] as Json, file);

/** A copy of a file with the value at a place replaced, or with `change` made on what holds it. */
function damaged(file: Json, at: Place, change: (holder: Record<string | number, Json>, key: string | number) => void) {
  const copy = { file: structuredClone(file) } as Record<string | number, Json>;
  const path = ['file', ...at];
  const key = path.pop() as string | number;
  change(valueAt(copy, path) as Record<string | number, Json>, key);
  return copy.file as Json;
}

/** Text that is wrong somewhere, and text that is right somewhere else: each is tried at every string. */
const WORDS: string[] = [
  '',
  'a'.repeat(513),
  'a'.repeat(1025),
  'a'.repeat(5000),
  'two\nlines',
  'a\u0000b',
  'tab\there',
  '../up',
  'a/../b',
  'a/..',
  '/rooted',
  '..',
  'a..b',
  'sha256:short',
  `sha512:${'0'.repeat(128)}`,
  `sha256:${'A'.repeat(64)}`,
  DIGEST('9'),
  `${DIGEST('9')}\n`,
  'later',
  'lockfile',
  'ours',
  'none',
  'content',
  'no-better',
  'somewhere',
  'version 1.0.1',
  'versions 1.0.1 and 2.0.0',
  `image 3.0.0@${DIGEST('8')}`,
  'image 3.0.0',
  'k3s v1.37.2+k3s1',
  '2026-11-10T06:15:00Z',
  '2026-11-10T06:15:00.000Z',
  '2026-11-10',
  '12',
  '-12',
  '1e3',
  'Example/Base',
  'ghcr.io/example/base:1.2.0 && true',
  `ghcr.io/example/base@${DIGEST('9')}`,
  `ghcr.io/example/base:1.2.0@${DIGEST('2')}`,
  'localhost:5000/base:1',
];
const NUMBERS: number[] = [0, 1, -1, 1.5, -0, 2 ** 53, 1e308, Number.MAX_SAFE_INTEGER, 2, 1e21];
const OTHERS: Json[] = ['text', 7, true, false, null, [], {}, [1], { a: 1 }];

/** Every damaged copy of a file made at one place: each with what was done, for the test to say. */
function damageAt(file: Json, at: Place): { how: string; copy: Json }[] {
  const out: { how: string; copy: Json }[] = [];
  const value = valueAt(file, at);
  const set = (how: string, to: Json) =>
    out.push({ how, copy: at.length ? damaged(file, at, (holder, key) => (holder[key] = to)) : structuredClone(to) });
  for (const other of OTHERS) set(`as ${JSON.stringify(other)}`, other);
  if (typeof value === 'string') for (const word of WORDS) set(`as ${JSON.stringify(word.slice(0, 40))}`, word);
  if (typeof value === 'string') set('with a control character', `${value}\u0007`);
  if (typeof value === 'string') set('longer', value + 'a'.repeat(1024));
  if (typeof value === 'number') for (const number of NUMBERS) set(`as ${number}`, number);
  if (typeof value === 'boolean') set('the other way', !value);
  if (Array.isArray(value)) {
    set('empty', []);
    if (value.length) {
      set('with its first entry twice', [...value, structuredClone(value[0] as Json)]);
      const [first] = value;
      // The same entry with its keys in another order: the same entry still.
      if (typeof first === 'object' && first !== null && !Array.isArray(first))
        set('with its first entry twice, its keys turned', [
          ...value,
          Object.fromEntries(Object.entries(first).reverse()),
        ]);
      set('without its first entry', value.slice(1));
    }
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    set('with a key no one knows', { ...value, unknown: 1 });
    const rest = JSON.stringify(value).slice(1);
    // An object with no key of its own, as an earlier damage of a pair leaves one, has nothing after the comma.
    set('with a key named as a prototype is', JSON.parse(`{"__proto__":1${rest === '}' ? '' : ','}${rest}`));
    set('with its keys turned', Object.fromEntries(Object.entries(value).reverse()));
    if ('CRITICAL' in value) {
      set('counting nothing', NONE);
      set('counting one', { ...NONE, LOW: 1 });
    }
    // What a pin that waits may say, said where it may not be.
    for (const [key, word] of Object.entries({
      routine: true,
      bench: true,
      days: 7,
      why: 'content',
      until: '2026-11-12T06:00:00Z',
    }))
      set(`with ${key} said`, { ...value, [key]: word });
    set('a routine wait of nothing', { ...value, routine: true, why: 'content', clears: NONE });
    set('a routine wait of nothing, for its own reason', { ...value, routine: true, clears: NONE });
  }
  if (at.length) {
    const key = at.at(-1);
    out.push({
      how: 'gone',
      copy: damaged(file, at, (holder, k) =>
        Array.isArray(holder) ? holder.splice(k as number, 1) : delete holder[k],
      ),
    });
    if (typeof key === 'string')
      out.push({ how: 'with a key beside it', copy: damaged(file, at, (holder) => (holder[`${key}Too`] = value)) });
  }
  return out;
}

/** A generator of numbers below one, the same on every run (mulberry32). */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** How many copies carry two damages, for each file. */
const PAIRS = 400;

/** Every damaged copy of a file: one damage at each place, then pairs of them, the second made on the first's copy. */
function copiesOf(name: string, file: Json, seed: number): { how: string; copy: Json }[] {
  const single = places(file).flatMap((at) =>
    damageAt(file, at).map(({ how, copy }) => ({ how: `${name}: ${at.join('.') || '(file)'} ${how}`, copy })),
  );
  const random = seeded(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;
  const pairs = Array.from({ length: PAIRS }, () => {
    const first = pick(single);
    const at = pick(places(first.copy));
    const second = pick(damageAt(first.copy, at));
    return { how: `${first.how}; then ${at.join('.') || '(file)'} ${second.how}`, copy: second.copy };
  });
  return [...single, ...pairs];
}

/** What each reader says of a file: what it read, key for key in the order it gives them, or the places it refused. */
function answers(copy: Json) {
  const schema = MOVES_FILE_SCHEMA.safeParse(structuredClone(copy));
  const reader = readMovesFile(structuredClone(copy));
  return {
    schema: schema.success
      ? { read: JSON.stringify(schema.data) }
      : { wrong: schema.error.issues.map((issue) => issue.path.join('.') || '(file)') },
    reader: 'wrong' in reader ? { wrong: reader.wrong } : { read: JSON.stringify(reader.file) },
  };
}

describe('moves.json’s reader, written out, beside the schema it is written from', () => {
  it('reads each sound file as the schema does, key for key', () => {
    for (const [name, file] of Object.entries(FILES)) {
      const said = answers(file);
      expect(said.reader, name).toEqual(said.schema);
      expect(said.reader, name).toHaveProperty('read');
      const read = readMovesFile(file);
      expect('file' in read && read.file, name).toEqual(file);
    }
  });

  it('takes and refuses every damaged copy as the schema does, and reads what it takes the same', () => {
    const differ: string[] = [];
    let taken = 0;
    let refused = 0;
    for (const [index, [name, file]] of Object.entries(FILES).entries())
      for (const { how, copy } of copiesOf(name, file, 20261215 + index)) {
        const said = answers(copy);
        if ('read' in said.schema) taken++;
        else refused++;
        if ('read' in said.schema !== 'read' in said.reader)
          differ.push(`${how}: the schema ${'read' in said.schema ? 'takes' : 'refuses'} it, the reader does not`);
        else if ('read' in said.schema && said.schema.read !== said.reader.read)
          differ.push(`${how}: read differently`);
        // A refusal names a place the schema refuses at, its first three among them.
        else if ('wrong' in said.schema && 'wrong' in said.reader) {
          const [first] = said.reader.wrong;
          if (first === undefined || !said.reader.wrong.every((place) => said.schema.wrong?.includes(place)))
            differ.push(`${how}: refused at ${said.reader.wrong.join(', ')}, the schema at ${said.schema.wrong}`);
        }
      }
    expect(differ).toEqual([]);
    // Enough of each that the comparison says something of both answers.
    expect(refused).toBeGreaterThan(1000);
    expect(taken).toBeGreaterThan(100);
  });

  it('says where a file is wrong: the place, a key no one knows at what holds it, and the file itself', () => {
    const file = FILES['a file with every key'] as { [key: string]: Json };
    const wrongOf = (copy: Json) => {
      const read = readMovesFile(copy);
      return 'wrong' in read ? read.wrong : [];
    };
    expect(wrongOf({ ...file, version: 2 })).toEqual(['version']);
    expect(wrongOf({ ...file, extra: true })).toEqual(['(file)']);
    expect(wrongOf(damaged(file, ['totals', 'lanes', 'line'], (holder, key) => (holder[key] = -1)))).toEqual([
      'totals.lanes.line',
    ]);
    expect(wrongOf(damaged(file, ['waiting', 1, 'why'], (holder, key) => (holder[key] = 'content')))).toEqual([
      'waiting.1',
    ]);
    // A move's days are a whole number of them, where the scan wrote them: none, for a table that waits none.
    for (const days of [1.5, -1, '7', null])
      expect(wrongOf(damaged(file, ['moves', 0, 'days'], (holder, key) => (holder[key] = days)))).toEqual([
        'moves.0.days',
      ]);
    for (const days of [0, 14])
      expect(wrongOf(damaged(file, ['moves', 0, 'days'], (holder, key) => (holder[key] = days)))).toEqual([]);
    expect(wrongOf(damaged(file, ['moves', 0, 'days'], (holder, key) => delete holder[key]))).toEqual([]);
    expect(wrongOf([])).toEqual(['(file)']);
    expect(wrongOf(null)).toEqual(['(file)']);
  });
});
