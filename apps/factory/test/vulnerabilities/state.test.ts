import { createServer } from 'node:http';
import { listenLocal } from '@software-factory/testing';
import { describe, expect, it } from 'vitest';
import { sightings } from '../../src/vulnerabilities/kinds/wait.ts';
import {
  bound,
  latest,
  MAX_SEALED_BYTES,
  newKey,
  open,
  openKept,
  readKey,
  realStateApi,
  type State,
  type StateApi,
  StateError,
  seal,
  sealJson,
} from '../../src/vulnerabilities/state.ts';
import { zipOf } from './zip-of.ts';

/** The state the scan keeps between runs (state.ts, ADR 0026): its seal, its shape, and how the last one is found. */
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
      lanes: { line: 1, worker: 0, cluster: 0, issue: 0, none: 0 },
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
        lane: 'line',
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

const sealedWith = (change: (state: Record<string, unknown>) => void) => {
  const state = structuredClone(STATE) as unknown as Record<string, unknown>;
  change(state);
  return sealJson(state, KEY, bound(String(state.repository), String(state.run)));
};
const finding = (state: Record<string, unknown>) => (state.findings as Record<string, unknown>[])[0] ?? {};
const move = (state: Record<string, unknown>) =>
  ((state.day as Record<string, unknown>).moves as Record<string, unknown>[])[0] ?? {};
/** The refusal of a state whose shape is wrong at these places. */
const wrongAt = (...places: string[]) => `the state is not the shape this reads (${places.join(', ')})`;

describe('the seal', () => {
  it('opens to the state it sealed, for its repository and run', () => {
    expect(open(seal(STATE, KEY), KEY, REPOSITORY, STATE.run)).toEqual(STATE);
  });

  it('shows nothing of a finding, and seals the same state differently each time', () => {
    const sealed = seal(STATE, KEY);
    for (const word of ['example-a', 'CVE-2099-20001', 'pnpm-lock.yaml'])
      expect(sealed.includes(Buffer.from(word))).toBe(false);
    expect(seal(STATE, KEY).equals(sealed)).toBe(false);
  });

  it('seals no state the next open would refuse, which would start every clock it keeps again', () => {
    expect(() => seal({ ...STATE, day: { ...STATE.day, judged: 'today' } }, KEY)).toThrow(
      'the state to keep is not the shape this reads (day.judged)',
    );
    // A key the scan leaves undefined is written as none, as JSON writes it.
    const moves = STATE.day.moves.map((each) => ({ ...each, deadline: undefined }));
    expect(open(seal({ ...STATE, day: { ...STATE.day, moves } }, KEY), KEY, REPOSITORY, STATE.run).day.moves).toEqual(
      moves.map(({ deadline: _, ...each }) => each),
    );
  });

  it('opens with no other key, for no other run and no other repository', () => {
    const sealed = seal(STATE, KEY);
    expect(() => open(sealed, readKey(newKey()), REPOSITORY, STATE.run)).toThrow(StateError);
    expect(() => open(sealed, KEY, REPOSITORY, '19234567891')).toThrow(StateError);
    expect(() => open(sealed, KEY, 'the-roganator/cv-worlds-worst-website', STATE.run)).toThrow(StateError);
  });

  it('refuses a file changed by a byte, cut short, too large, or that is no state', () => {
    const sealed = seal(STATE, KEY);
    const changed = Buffer.from(sealed);
    changed[changed.length - 1] = (changed[changed.length - 1] ?? 0) ^ 1;
    expect(() => open(changed, KEY, REPOSITORY, STATE.run)).toThrow(StateError);
    expect(() => open(sealed.subarray(0, 20), KEY, REPOSITORY, STATE.run)).toThrow('not a sealed state');
    expect(() => open(Buffer.from(JSON.stringify(STATE)), KEY, REPOSITORY, STATE.run)).toThrow('not a sealed state');
    expect(() => open(Buffer.alloc(MAX_SEALED_BYTES + 1), KEY, REPOSITORY, STATE.run)).toThrow('too large');
  });

  it('never repeats a key it cannot read', () => {
    expect(() => readKey('not-a-key')).toThrow('SCAN_STATE_KEY is not 32 bytes in base64');
    expect(() => readKey('')).toThrow(StateError);
    // Base64 Node would read and never write: unpadded, or with a character it drops.
    expect(() => readKey('A'.repeat(43))).toThrow(StateError);
    expect(() => readKey(`${newKey().slice(0, 20)} ${newKey().slice(20)}`)).toThrow(StateError);
    expect(readKey(`${newKey()}\n`)).toHaveLength(32);
  });
});

describe('a state’s shape', () => {
  it.each([2, 1])('refuses a state of version %s, sealed for its repository and run', (version) => {
    expect(() =>
      open(
        sealedWith((s) => Object.assign(s, { version })),
        KEY,
        REPOSITORY,
        STATE.run,
      ),
    ).toThrow(`the state is version ${version}, not 3`);
  });

  it.each<[string, (state: Record<string, unknown>) => void, string]>([
    ['no findings', (s) => Object.assign(s, { findings: 'none' }), 'findings'],
    ['a finding with no package', (s) => Object.assign(finding(s), { package: '' }), 'findings.0.package'],
    [
      'a control character in a path',
      (s) => Object.assign(finding(s), { file: 'pnpm-lock.yaml\n' }),
      'findings.0.file',
    ],
    ['a finding with no type', (s) => Object.assign(finding(s), { type: undefined }), 'findings.0.type'],
    ['a severity that is none', (s) => Object.assign(finding(s), { severity: 'SEVERE' }), 'findings.0.severity'],
    ['a day that is no day', (s) => Object.assign(finding(s), { seen: 'yesterday' }), 'findings.0.seen'],
    [
      'a fix the grammar does not read',
      (s) => Object.assign(finding(s), { fix: { target: 'version 1.0.1; rm -rf', day: '2026-11-03T00:00:00Z' } }),
      'findings.0.fix.target',
    ],
    ['a field it does not know', (s) => Object.assign(finding(s), { move: 1 }), 'findings.0'],
    ['an item’s key that is not text', (s) => Object.assign(finding(s), { item: 7 }), 'findings.0.item'],
    ['no item', (s) => Object.assign(finding(s), { item: undefined }), 'findings.0.item'],
    [
      'a control character in a label',
      (s) => Object.assign(finding(s), { label: 'pnpm-lock.yaml\n' }),
      'findings.0.label',
    ],
    ['a title that is not text', (s) => Object.assign(finding(s), { title: ['a', 'list'] }), 'findings.0.title'],
    [
      'a publisher’s rating that is none',
      (s) => Object.assign(finding(s), { publisher: 'SEVERE' }),
      'findings.0.publisher',
    ],
    ['a score that is no number', (s) => Object.assign(finding(s), { score: '7.5' }), 'findings.0.score'],
    ['no day', (s) => Object.assign(s, { day: undefined }), 'day'],
    [
      'a move whose findings are not as many as it clears',
      (s) => Object.assign(move(s), { clears: { ...ZERO, HIGH: 2 } }),
      'day.moves.0',
    ],
    ['a lockfile’s move with nothing withheld', (s) => Object.assign(move(s), { withheld: undefined }), 'day.moves.0'],
    [
      'a move that is not a lockfile’s and withholds',
      (s) => Object.assign(move(s), { lockfile: false }),
      'day.moves.0',
    ],
    ['a day whose count of moves is not its list’s', (s) => Object.assign(s.day as object, { moves: [] }), 'day'],
  ])('refuses %s, naming its place alone', (_name, change, place) => {
    expect(() => open(sealedWith(change), KEY, REPOSITORY, STATE.run)).toThrow(wrongAt(place));
  });
});

describe('a state the scan wrote', () => {
  it('opens with a finding Trivy gave no installed version, as the scan writes it', () => {
    const sealed = sealedWith((s) => Object.assign(finding(s), { installed: '' }));
    expect(open(sealed, KEY, REPOSITORY, STATE.run).findings[0]?.installed).toBe('');
  });

  it('opens with what carries a finding, whatever an advisory’s own words hold', () => {
    const carries = {
      listed: 'pnpm-lock.yaml',
      publisher: 'CRITICAL',
      score: 9.8,
      path: 'opt/pnpm/dist/node_modules/example-a',
      title: 'example-a: a title\twith a tab, and “quotes”',
      url: 'https://example.test/CVE-2099-20001',
    };
    const sealed = sealedWith((s) => Object.assign(finding(s), carries));
    expect(open(sealed, KEY, REPOSITORY, STATE.run).findings[0]).toEqual({ ...STATE.findings[0], ...carries });
  });
});

describe('the scan’s first sight of each release, in a state', () => {
  const DIGEST = `sha256:${'b'.repeat(64)}`;
  const SIGHTED = [
    { what: DIGEST, seen: '2026-11-03T04:30:00Z' },
    { what: 'chart cert-manager v1.19.2', seen: '2026-11-09T04:30:00Z' },
  ];

  it('opens with what it saw and when, and never without the list', () => {
    expect(
      open(
        sealedWith((s) => Object.assign(s, { sighted: SIGHTED })),
        KEY,
        REPOSITORY,
        STATE.run,
      ).sighted,
    ).toEqual(SIGHTED);
    expect(() =>
      open(
        sealedWith((s) => delete s.sighted),
        KEY,
        REPOSITORY,
        STATE.run,
      ),
    ).toThrow(wrongAt('sighted'));
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['nothing seen', { what: '', seen: '2026-11-03T04:30:00Z' }, 'sighted.0.what'],
    ['a day that is no day', { what: DIGEST, seen: '2026-11-03' }, 'sighted.0.seen'],
    ['a field it does not know', { what: DIGEST, seen: '2026-11-03T04:30:00Z', target: 'x' }, 'sighted.0'],
  ])('refuses %s, naming its place alone', (_name, each, place) => {
    expect(() =>
      open(
        sealedWith((s) => Object.assign(s, { sighted: [each] })),
        KEY,
        REPOSITORY,
        STATE.run,
      ),
    ).toThrow(wrongAt(place));
  });

  describe('as the next state keeps it', () => {
    const NOW = Date.parse('2026-11-10T04:30:00Z');
    const HOUR = 3_600_000;

    it('counts a release from its first sight less two hours, and one first seen today from today', () => {
      const seen = sightings(SIGHTED, NOW);
      expect(seen.day(DIGEST)).toBe(Date.parse('2026-11-03T04:30:00Z') - 2 * HOUR);
      expect(seen.day('chart example 1.0.0')).toBe(NOW - 2 * HOUR);
    });

    it('keeps what was read today, and after a day a source did not answer what the last state kept too', () => {
      const read = () => {
        const seen = sightings(SIGHTED, NOW);
        seen.day(DIGEST);
        seen.day('chart example 1.0.0');
        return seen;
      };
      const today = [
        { what: 'chart example 1.0.0', seen: '2026-11-10T04:30:00Z' },
        { what: DIGEST, seen: '2026-11-03T04:30:00Z' },
      ];
      expect(read().kept(false)).toEqual(today);
      expect(read().kept(true)).toEqual([SIGHTED[1], ...today]);
    });
  });
});

describe('the last state kept', () => {
  const runsOf = (event: string) =>
    `/repos/${REPOSITORY}/actions/workflows/vulnerabilities.yml/runs?branch=main&event=${event}&per_page=100`;
  const EVENTS = ['schedule', 'push', 'workflow_dispatch'];
  const run = (id: number, over: Record<string, unknown> = {}) => ({
    id,
    status: 'completed',
    event: 'schedule',
    head_branch: 'main',
    head_repository: { full_name: REPOSITORY },
    ...over,
  });
  const archive = zipOf({ 'state.sealed': seal(STATE, KEY) });

  /** GitHub as the runs and their artifacts are: each run's artifacts by its id, and what was asked. */
  function github(runs: unknown[], artifacts: Record<number, unknown[]>, downloads: Record<number, Buffer> = {}) {
    const asked: string[] = [];
    const api: StateApi = {
      async json(path) {
        asked.push(path);
        // GitHub answers each event's runs alone: a pull request's are in none of the three asked for.
        const event = EVENTS.find((each) => path === runsOf(each));
        if (event) return { workflow_runs: (runs as { event?: string }[]).filter((run) => run.event === event) };
        const id = Number(/\/actions\/runs\/(\d+)\/artifacts\?name=state&per_page=10$/.exec(path)?.[1]);
        if (id) return { artifacts: artifacts[id] ?? [] };
        throw new Error(`GET ${path}: 404`);
      },
      async bytes(path) {
        asked.push(path);
        return downloads[Number(/\/actions\/artifacts\/(\d+)\/zip$/.exec(path)?.[1])];
      },
    };
    return { api, asked };
  }

  it('is the newest run’s before this one, on the default branch, by schedule, push or hand', async () => {
    const { api, asked } = github(
      [run(50), run(40, { event: 'pull_request' }), run(30, { event: 'push' }), run(20)],
      { 30: [{ id: 7, name: 'state', expired: false, size_in_bytes: archive.length }] },
      { 7: archive },
    );
    const kept = await latest(api, REPOSITORY, 'main', '50');
    expect(kept?.run).toBe('30');
    expect(asked).toEqual([
      ...EVENTS.map(runsOf),
      `/repos/${REPOSITORY}/actions/runs/30/artifacts?name=state&per_page=10`,
      `/repos/${REPOSITORY}/actions/artifacts/7/zip`,
    ]);
  });

  it('passes over a fork’s run, another branch’s, a run still going, a run that kept none, and a state that has expired', async () => {
    const { api } = github(
      [
        run(90, { head_repository: { full_name: 'someone/cv-software-factory' } }),
        run(80, { head_branch: 'feat/other' }),
        // Asked for with the finished ones, as GitHub's own filter on a run's status is not relied on.
        run(75, { status: 'in_progress' }),
        run(70),
        run(60),
        run(50),
      ],
      {
        75: [{ id: 2, name: 'state', expired: false }],
        70: [{ id: 3, name: 'moves' }],
        60: [{ id: 4, name: 'state', expired: true }],
        50: [{ id: 5, name: 'state', expired: false }],
      },
      { 5: archive },
    );
    expect((await latest(api, REPOSITORY, 'main'))?.run).toBe('50');
  });

  it('is none when no run kept one, or the one kept is gone', async () => {
    expect(await latest(github([run(50)], {}).api, REPOSITORY, 'main')).toBeUndefined();
    const gone = github([run(50)], { 50: [{ id: 5, name: 'state', expired: false }] });
    expect(await latest(gone.api, REPOSITORY, 'main')).toBeUndefined();
  });

  it('fails on an answer of GitHub’s that is not the list it asked for, and never reads one as no state', async () => {
    const answers = (runs: unknown, artifacts: unknown): StateApi => ({
      json: async (path) => (path.includes('/workflows/') ? runs : artifacts),
      bytes: async () => undefined,
    });
    await expect(latest(answers({ message: 'Not Found' }, {}), REPOSITORY, 'main')).rejects.toThrow(
      "GitHub answered the scan's runs with something other than a list",
    );
    await expect(latest(answers(null, {}), REPOSITORY, 'main')).rejects.toThrow('something other than a list');
    await expect(
      latest(answers({ workflow_runs: [run(50)] }, { artifacts: 'none' }), REPOSITORY, 'main'),
    ).rejects.toThrow("GitHub answered the scan's artifacts with something other than a list");
    // A run GitHub gives no id is passed over, as one that is not the scan's is.
    expect(
      await latest(answers({ workflow_runs: [null, { event: 'schedule' }] }, { artifacts: [] }), REPOSITORY, 'main'),
    ).toBeUndefined();
  });

  it('opens the one file of the archive for the run it was on, and refuses any other archive', () => {
    expect(openKept({ run: STATE.run, archive }, KEY, REPOSITORY)).toEqual(STATE);
    expect(() => openKept({ run: '30', archive }, KEY, REPOSITORY)).toThrow(StateError);
    expect(() => openKept({ run: STATE.run, archive: zipOf({ 'moves.json': '{}' }) }, KEY, REPOSITORY)).toThrow(
      'holds no state.sealed',
    );
    expect(() => openKept({ run: STATE.run, archive: Buffer.from('not a zip') }, KEY, REPOSITORY)).toThrow(
      'not a readable archive',
    );
  });
});

describe('the API, when GitHub is busy', () => {
  /** A server that gives each answer in turn, then the last for good, and how many times it was asked. */
  async function answering(answers: { status: number; body: string }[]) {
    let asked = 0;
    const server = createServer((_, response) => {
      const answer = answers[Math.min(asked++, answers.length - 1)] ?? { status: 500, body: '' };
      response.writeHead(answer.status).end(answer.body);
    });
    const { url } = await listenLocal(server);
    const waits: number[] = [];
    const api = realStateApi('t', url, async (ms) => {
      waits.push(ms);
    });
    return { api, waits, asked: () => asked, [Symbol.asyncDispose]: async () => void server.close() };
  }
  const busy = { status: 503, body: 'ServerBusy: Egress is over the account limit' };

  it('asks for an archive again after a 503, and gives it', async () => {
    await using github = await answering([busy, busy, { status: 200, body: 'zip' }]);
    expect((await github.api.bytes('/zip'))?.toString()).toBe('zip');
    expect(github.waits).toEqual([15_000, 45_000]);
  });

  it('asks again for an archive whose connection dropped part way through its body', async () => {
    let asked = 0;
    const server = createServer((_, response) => {
      if (asked++ > 0) return void response.writeHead(200).end('zip');
      response.writeHead(200, { 'content-length': '1000' });
      response.write('zi', () => response.destroy());
    });
    const { url } = await listenLocal(server);
    try {
      expect((await realStateApi('t', url, async () => {}).bytes('/zip'))?.toString()).toBe('zip');
      expect(asked).toBe(2);
    } finally {
      server.close();
    }
  });

  it('asks four times and no more, and says the last answer', async () => {
    await using github = await answering([busy]);
    await expect(github.api.json('/runs')).rejects.toThrow('GET /runs: 503 ServerBusy');
    expect(github.asked()).toBe(4);
  });

  it('asks once where asking again changes nothing: a refusal, or an archive that is gone', async () => {
    await using refused = await answering([{ status: 403, body: 'no' }]);
    await expect(refused.api.json('/runs')).rejects.toThrow('GET /runs: 403');
    expect(refused.asked()).toBe(1);
    await using gone = await answering([{ status: 410, body: '' }]);
    expect(await gone.api.bytes('/zip')).toBeUndefined();
    expect(gone.asked()).toBe(1);
  });
});
