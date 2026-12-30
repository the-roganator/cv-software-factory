/**
 * `factory line` from Martin's own command line: `take` (`make take-the-line`), what the line takes, set as the console's
 * Controls set it, through the same check, keeping every other control as it stands; `new-work` (`make new-work`), the
 * switch for new work, the same way; and `stop` on a new store.
 */
import { type NewEvent, VERSIONS } from '@software-factory/events';
import { DiskArtifacts, EventWriter, latestControls, nextWorkItem } from '@software-factory/store';
import { afterEach, beforeEach, describe, expect, inject, it, vi } from 'vitest';
import { type Database, freshDatabase } from '../../../../packages/store/test/database.ts';
import { controlsInForce } from '../../../../policy/line.ts';
import { CLOSE_REASON_CHARS } from '../../src/admin/close.ts';
import { closeAsked, newWorkAsked, run, takeAsked, USAGE } from '../../src/commands/line.ts';

describe('what take asks for', () => {
  it('is every ticket, the next few, or a work item added to Just one or taken back, and nothing else', () => {
    expect(takeAsked(['every'])).toEqual({ take: { kind: 'every' } });
    expect(takeAsked(['next', '3'])).toEqual({ take: { kind: 'next-few', count: 3 } });
    expect(takeAsked(['one', '1001'])).toEqual({ take: { kind: 'just-one', add: '1001' } });
    expect(takeAsked(['one', '#1001'])).toEqual({ take: { kind: 'just-one', add: '1001' } });
    expect(takeAsked(['drop', '#1001'])).toEqual({ take: { kind: 'just-one', remove: '1001' } });
    for (const args of [
      [],
      ['every', '3'],
      ['next'],
      ['next', 'three'],
      ['one'],
      ['one', '10a'],
      ['all'],
      ['one', '1', '2'],
      ['drop'],
      ['drop', 'x'],
    ]) {
      expect(takeAsked(args), JSON.stringify(args)).toBeUndefined();
    }
  });
});

describe('what new-work asks for', () => {
  it('is on or off, and nothing else', () => {
    expect(newWorkAsked(['on'])).toEqual({ newWork: true });
    expect(newWorkAsked(['off'])).toEqual({ newWork: false });
    for (const args of [[], ['true'], ['ON'], ['on', 'off']]) {
      expect(newWorkAsked(args), JSON.stringify(args)).toBeUndefined();
    }
  });
});

describe('the usage', () => {
  afterEach(() => void vi.restoreAllMocks());

  it.each(['take', 'new-work', 'close'])('lists %s as that command’s own usage does', async (command) => {
    const said = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await run([command])).toBe(2);
    // The command, without the note some have after three spaces.
    const own = String(said.mock.lastCall?.[0])
      .split('\n')[1]
      ?.split(/(?<=\S) {3}/)[0];
    expect(own).toMatch(`factory line ${command} `);
    expect(USAGE.split('\n')).toContain(own);
  });
});

describe('take and stop, against the store', () => {
  let database: Database;
  const said: string[] = [];
  beforeEach(async () => {
    database = await freshDatabase('take_command');
    const url = new URL(inject('databaseUrl'));
    url.pathname = `/${database.name}`;
    url.username = 'factory_operator';
    url.password = 'operator-test';
    vi.stubEnv('DATABASE_URL', url.toString());
    said.length = 0;
    vi.spyOn(console, 'log').mockImplementation((line: string) => void said.push(line));
    vi.spyOn(console, 'error').mockImplementation((line: string) => void said.push(line));
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await database?.end();
  });

  const changes = () =>
    database.owner<{ appended_by: string; summary: string; payload: { autonomy: string; take: unknown } }[]>`
      select appended_by, summary, payload from events where type = 'controls.changed' order by seq`;

  /** A ticket as triage opens one. */
  async function ticket(): Promise<string> {
    const workItem = await nextWorkItem(database.as.triage);
    const event = (type: 'work-item.opened' | 'ticket.opened', payload: object) =>
      ({
        id: crypto.randomUUID(),
        ts: new Date().toISOString(),
        work_item: workItem,
        type,
        version: VERSIONS[type],
        actor: 'triage',
        summary: `${type} for the test`,
        payload,
        artifacts: [],
      }) as NewEvent;
    await new EventWriter(database.as.triage, { kind: 'real', artifacts: new DiskArtifacts('/nonexistent') }).append([
      event('work-item.opened', { kind: 'defect-fix', title: 'Server errors', sample: false }),
      event('ticket.opened', {
        title: 'Server errors on /search',
        category: 'errors',
        severity: 'broken',
        fingerprint: { route: '/search', class: 'server-error' },
        traces: [],
      }),
    ]);
    return workItem;
  }

  it('sets the take as Martin’s, keeping every other control, and refuses one outside policy, changing nothing', async () => {
    expect(await run(['take', 'every'])).toBe(0);
    expect(said.at(-1)).toBe('The line takes that already: nothing changed.');
    expect(await changes()).toEqual([]);

    expect(await run(['take', 'next', '3'])).toBe(0);
    expect(said.at(-1)).toBe('Martin narrowed what the line takes to the next 3 from now.');
    const [next] = await changes();
    expect(next).toMatchObject({
      appended_by: 'factory_operator',
      payload: { autonomy: 'supervised', take: { kind: 'next-few', count: 3 } },
    });
    expect(controlsInForce(await latestControls(database.as.line)).take).toMatchObject({ kind: 'next-few', count: 3 });

    // Just one work item that has no open ticket is refused, as the console's is.
    expect(await run(['take', 'one', '999'])).toBe(2);
    expect(said.at(-1)).toBe('#999 has no open ticket or improvement for the line to take.');
    expect(await run(['take', 'next', '50'])).toBe(2);
    expect(said.at(-1)).toBe('That is outside policy: the next few are 1 to 20 work items.');
    expect(await changes()).toHaveLength(1);

    const workItem = await ticket();
    expect(await run(['take', 'one', workItem])).toBe(0);
    expect(said.at(-1)).toBe(`Martin narrowed what the line takes to just #${workItem}.`);
    expect(await run(['take', 'every'])).toBe(0);
    expect(said.at(-1)).toBe('Martin widened what the line takes to every ticket.');
    expect((await changes()).map((c) => c.appended_by)).toEqual(Array(3).fill('factory_operator'));
  });

  it('switches new work as Martin’s, keeping every other control, and says when it is so already', async () => {
    expect(await run(['new-work', 'on'])).toBe(0);
    expect(said.at(-1)).toBe('Agents take new work already: nothing changed.');
    expect(await run(['new-work', 'off'])).toBe(0);
    expect(said.at(-1)).toBe('Martin stopped agents taking new work.');
    expect(await run(['new-work', 'off'])).toBe(0);
    expect(said.at(-1)).toBe('Agents take no new work already: nothing changed.');
    expect(await run(['take', 'next', '2'])).toBe(0);
    expect(controlsInForce(await latestControls(database.as.line))).toMatchObject({
      newWork: false,
      take: { kind: 'next-few', count: 2 },
    });
    expect(await run(['new-work', 'on'])).toBe(0);
    expect(said.at(-1)).toBe('Martin let agents take new work again.');
    expect(controlsInForce(await latestControls(database.as.line))).toMatchObject({
      newWork: true,
      take: { kind: 'next-few', count: 2 },
    });
    expect((await changes()).map((c) => c.appended_by)).toEqual(Array(3).fill('factory_operator'));
    expect(await run(['new-work', 'maybe'])).toBe(2);
  });

  it('closes a work item as Martin’s discard, once, taken by the line or not, and refuses the rest', async () => {
    const closes = () =>
      database.owner<
        { appended_by: string; actor: string; summary: string; payload: { outcome: string; reason: string } }[]
      >`select appended_by, actor, summary, payload from events where type = 'work-item.closed' order by seq`;
    expect(closeAsked(['#12', '--reason', 'a try made it'])).toEqual({ workItem: '12', reason: 'a try made it' });
    expect(closeAsked(['12'])).toEqual({ workItem: '12', reason: undefined });
    expect(closeAsked(['12', '--reason', 'x'.repeat(CLOSE_REASON_CHARS)])).toBeDefined();
    for (const args of [[], ['twelve'], ['12', '13'], ['12', '--force'], ['12', '--reason', 'x'.repeat(181)]]) {
      expect(closeAsked(args), JSON.stringify(args)).toBeUndefined();
    }

    expect(await run(['close', '999'])).toBe(2);
    expect(said.at(-1)).toBe('#999 is not a work item in this store.');
    const workItem = await ticket();
    expect(await run(['take', 'one', workItem])).toBe(0);
    expect(await run(['close', workItem, '--reason', 'An invented report from a try'])).toBe(0);
    expect(said.slice(-2)).toEqual([
      `#${workItem} is closed: An invented report from a try. The line closes its pull request and issue, if it has them.`,
      `Just one has nothing open chosen but #${workItem}, so the line takes nothing new: make take-the-line ONLY=<another>, or EVERY=1.`,
    ]);
    expect(await closes()).toEqual([
      {
        appended_by: 'factory_operator',
        actor: 'martin',
        summary: 'Closed by Martin: An invented report from a try',
        payload: { outcome: 'discarded', reason: 'An invented report from a try' },
      },
    ]);
    expect(await run(['close', workItem])).toBe(2);
    expect(said.at(-1)).toBe(`#${workItem} is closed already.`);
    expect(await closes()).toHaveLength(1);

    // One the line has: closed all the same, as the console's Close closes it, and the line closes its issue.
    const line = new EventWriter(database.as.line, { kind: 'real', artifacts: new DiskArtifacts('/nonexistent') });
    const lines = (on: string, type: 'wait.started' | 'hold.started', payload: object) =>
      line.append([
        {
          id: crypto.randomUUID(),
          ts: new Date().toISOString(),
          work_item: on,
          type,
          version: VERSIONS[type],
          actor: 'factory',
          summary: `${type} for the test`,
          payload,
          artifacts: [],
        } as NewEvent,
      ]);
    const taken = await ticket();
    await lines(taken, 'wait.started', { on: [workItem], files: ['src/a.ts'], reason: 'waits on another' });
    expect(await run(['close', taken])).toBe(0);
    expect(said.at(-1)).toBe(`#${taken} is closed. The line closes its pull request and issue, if it has them.`);
    expect((await closes()).at(-1)).toEqual({
      appended_by: 'factory_operator',
      actor: 'martin',
      summary: 'Closed by Martin',
      payload: { outcome: 'discarded', reason: 'Martin closed it from his command line' },
    });

    // One held for him closes from its card.
    const held = await ticket();
    await lines(held, 'hold.started', { stage: 'plan', kind: 'question', cause: 'question', reason: 'A question' });
    expect(await run(['close', held])).toBe(2);
    expect(said.at(-1)).toBe(`#${held} is held for you: close it from its card, which says what closing does there.`);
    expect(await closes()).toHaveLength(2);
  });

  it('records no stop on a new store, whose line has not started, and stops one that has', async () => {
    const stops = () => database.owner`select 1 from events where type = 'line.stopped'`;
    expect(await run(['stop'])).toBe(0);
    expect(said.at(-1)).toBe(
      'The line has not started: there is nothing to stop. Workers take nothing until it starts.',
    );
    expect(await stops()).toHaveLength(0);
    expect(await run(['start', '--reason', 'The first run'])).toBe(0);
    expect(await run(['stop'])).toBe(0);
    expect(await stops()).toHaveLength(1);
  });

  it('says how to use it when asked for anything else', async () => {
    expect(await run(['take', 'all'])).toBe(2);
    expect(said.at(-1)).toContain('factory line take (every | next <how many> | one <work item> | drop <work item>)');
  });
});
