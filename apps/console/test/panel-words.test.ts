import type { PublicEvent } from '@software-factory/events';
import { waitDays } from '@software-factory/policy/vulnerabilities';
import { describe, expect, it } from 'vitest';
import { own } from '../e2e/full.ts';
import { countsLabel, lastAttack, lastProof, runningWords, waitWords } from '../web/src/components/panel-words.ts';
import { patchingOf } from '../web/src/components/patching-view.ts';
import {
  failedOf,
  leftWords,
  lockfileName,
  routeWords,
  stateWords,
  wayOf,
  whyWords,
  withheld,
} from '../web/src/components/patching-words.ts';
import type { GuardrailRow, GuardrailsView } from '../web/src/projection/guardrails.ts';
import { project } from '../web/src/projection/index.ts';
import { dayView, type PatchingView, patchingView } from '../web/src/projection/patching.ts';
import { ATTACKS, ATTACKS_END, END, SAMPLES } from './projection/support.ts';

const ALL = () => true;
const read = (view: PatchingView) => {
  if (view.state !== 'read') throw new Error('no day read');
  return view;
};

describe('how many wait', () => {
  it('groups a count in thousands, and says one waits', () => {
    expect(waitWords(1200, true)).toBe('1,200 wait on you');
    expect(waitWords(1, false)).toBe('1 waits on Martin');
  });
});

describe('what the sense found running', () => {
  const day = read(patchingOf(project(SAMPLES, END, ALL)));

  it('names each kind that waits on Martin, as the sheet’s kicker does', () => {
    expect(runningWords(day)).toEqual(['1 unscanned image running']);
    const every = { ...day, running: { 'unlisted-image': 2, 'unscanned-digest': 1, 'not-running': 1200 } };
    expect(runningWords(every)).toEqual([
      '2 unscanned images running',
      '1 digest no scan read',
      '1,200 pins not running yet',
    ]);
  });
});

describe('a row of counts’ label', () => {
  const none = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 };

  it('is the row’s name, and “Nothing to clear” only when the moves clear nothing at all', () => {
    expect(countsLabel('All open', { ...none, high: 4 })).toEqual({ label: 'All open', nothing: false });
    expect(countsLabel('All open', undefined)).toEqual({ label: 'All open', nothing: false });
    expect(countsLabel('The moves clear', none)).toEqual({ label: 'Nothing to clear', nothing: true });
    expect(countsLabel('The moves clear', { ...none, low: 1 })).toEqual({ label: 'The moves clear', nothing: false });
  });

  it('says the findings of no rating, which no column draws, beside it, and counts them as something', () => {
    expect(countsLabel('The moves clear', { ...none, unknown: 3 })).toEqual({
      label: 'The moves clear · 3 unrated',
      nothing: false,
    });
    expect(countsLabel('All open', { ...none, high: 2, unknown: 1200 }).label).toBe('All open · 1,200 unrated');
  });
});

describe('the Guardrails summary’s last proof and attack', () => {
  const view = project(SAMPLES, END, ALL).guardrails;

  it('is the newest proof whatever it showed, so one that failed is still the last proof', () => {
    const newest = Math.max(...view.rows.flatMap((row) => (row.proof ? [row.proof.at] : [])));
    expect(lastProof(view)?.at).toBe(newest);
    const failed: GuardrailsView = {
      ...view,
      rows: view.rows.map(
        (row): GuardrailRow => (row.proof ? { ...row, state: 'not-held', proof: { ...row.proof, held: false } } : row),
      ),
    };
    expect(lastProof(failed)).toEqual({ at: newest, held: false });
  });

  it('is none before any proof', () => {
    expect(lastProof({ ...view, rows: view.rows.map((row) => ({ ...row, proof: undefined })) })).toBeUndefined();
  });

  it('names the attack launched last, and none where none has been', () => {
    expect(lastAttack(view)).toBeUndefined();
    const attacks = project(ATTACKS, ATTACKS_END, ALL).guardrails;
    expect(lastAttack(attacks)?.last.verdict).toBe('running');
  });
});

describe('Patching’s view, shared by its summary and its sheet', () => {
  it('is worked out once for a drawn view, and is the same object while the day and the work items are', () => {
    const drawn = project(SAMPLES, END, ALL);
    const first = patchingOf(drawn);
    expect(patchingOf(drawn)).toBe(first);
    // Another drawn view, a minute on, with nothing new for Patching: the same view, so nothing renders.
    expect(patchingOf(project(SAMPLES, END + 60_000, ALL))).toBe(first);
  });

  it('is not given up for another caller’s day, so the order views are asked for in does not matter', () => {
    const first = patchingOf(project(SAMPLES, END, ALL));
    patchingOf(project(ATTACKS, ATTACKS_END, ALL));
    expect(patchingOf(project(SAMPLES, END + 120_000, ALL))).toBe(first);
  });

  it('is another for a new day', () => {
    const drawn = project(SAMPLES, END, ALL);
    const first = patchingOf(drawn);
    const day = SAMPLES.findLast((e) => e.type === 'patching.read');
    if (!day) throw new Error('the samples have no patching.read');
    const next = {
      ...day,
      id: 'a-new-day',
      seq: (SAMPLES.at(-1)?.seq ?? 0) + 1,
      ts: new Date(END + 1000).toISOString(),
    };
    const later = patchingOf(project([...SAMPLES, next], END + 60_000, ALL));
    expect(later).not.toBe(first);
    expect(read(later).at).toBe(END + 1000);
  });
});

describe('what Patching’s rows say', () => {
  const MARTIN = { martin: true };
  const VISITOR = { martin: false };
  const FULL = SAMPLES.map((e) => own(e as never) as PublicEvent);
  const mine = read(patchingView(FULL, END));
  const theirs = read(patchingView(SAMPLES, END));
  const row = (view: Extract<PatchingView, { state: 'read' }>, name: string) => {
    const found = [...view.rows, ...view.done].find((r) => r.name === name);
    if (!found) throw new Error(`no row for ${name}`);
    return found;
  };

  it('says who moves each, with its number: Martin’s approval, Dependabot, the worker, an issue, his cluster', () => {
    const pill = (name: string, who = MARTIN) => [routeWords(row(mine, name), who), row(mine, name).pull?.number];
    expect(pill('example-logs')).toEqual(['Your approval', 1344]);
    expect(pill('example-logs', VISITOR)).toEqual(['Martin’s approval', 1344]);
    expect(pill('example/setup-tool')).toEqual(['Dependabot', 1350]);
    expect(pill('example/sidecar')).toEqual(['The worker', 1348]);
    expect(pill('example/ingress')).toEqual(['An issue', 1361]);
    expect(pill('k3s')).toEqual(['Your cluster', 1345]);
    expect(pill('@example/parser')).toEqual(['The worker', undefined]);
    expect(pill('example/node-base')).toEqual(['The worker', undefined]);
  });

  it('heads each row with its group’s word while it waits, and its own while it moves or is done', () => {
    const word = (name: string) => stateWords(row(mine, name), MARTIN)[0];
    expect(word('example-logs')).toBe('Approve');
    expect(word('example-metrics')).toBe('Held');
    expect(word('example/sidecar')).toBe('Stopped');
    expect(word('k3s')).toBe('By hand');
    expect(word('example/scanner-proxy')).toBe('Checks running');
    expect(word('example-dashboards')).toBe('In the merge queue');
    expect(word('example/cache')).toBe('Inside its wait');
    expect(word('example/old-sidecar')).toBe('Merged');
    expect(word('example/runtime')).toBe('No longer listed');
  });

  it('says what failed by its check’s name, its try and its run, a link built from the run’s id, never a log', () => {
    expect(failedOf(row(mine, 'example/sidecar'))).toEqual({
      label: 'What failed',
      lines: [
        {
          name: 'database tests',
          words: 'failed · try 3 of 3',
          href: 'https://github.com/the-roganator/cv-software-factory/actions/runs/19220481337',
        },
      ],
    });
    expect(failedOf(row(mine, 'example/store-cache'))?.label).toBe('Why no target');
    expect(whyWords(row(mine, 'example/sidecar'), MARTIN)).toBe(
      'The review gate passed #1348 as the scan’s move, and its required checks failed on each of its 3 tries, so the worker stopped trying this head. It writes the pull request again a day on, once main has moved. What failed is in the run.',
    );
  });

  it('says of a fix inside its wait that every release waits the same, when it is listed, and whose it is then', () => {
    const cache = row(mine, 'example/cache');
    const waits = `A fix exists, but its release is inside its wait. Every release waits ${waitDays === 7 ? 'seven' : waitDays} days before it is a move, whatever it clears, so one pulled soon after it is published never runs here. It is listed from `;
    expect(whyWords(cache, MARTIN).startsWith(waits)).toBe(true);
    expect(routeWords(cache, MARTIN)).toBe('After its wait');
    const told = {
      ...cache,
      pull: { kind: 'issue', number: 1400, issue: 'refused', refusal: 'young' } as typeof cache.pull,
    };
    expect(whyWords(told, MARTIN).startsWith(waits)).toBe(true);
    expect(whyWords(told, MARTIN)).toMatch(/ Issue #1400 says so, and asks nothing\.$/);
    expect(whyWords(told, MARTIN)).not.toContain('pin step');
    const k3s = { ...cache, source: { ...cache.source, cluster: true } as typeof cache.source };
    expect(routeWords(k3s, MARTIN)).toBe('Your cluster');
    expect(whyWords(k3s, VISITOR)).toMatch(
      / Nothing is asked of Martin until then; the move is then Martin’s, as only the cluster’s own command applies k3s\.$/,
    );
  });

  it('gives one way forward to GitHub for a row that waits, and what it does there', () => {
    expect(wayOf(row(mine, 'example-logs'))).toEqual({
      verb: 'Review',
      href: 'https://github.com/the-roganator/cv-software-factory/pull/1344',
      what: '#1344',
      does: 'Approve its head commit there: the worker then adds it to the merge queue.',
    });
    expect(wayOf(row(mine, 'example/devcontainer-base'))?.href).toBe(
      'https://github.com/the-roganator/cv-worlds-worst-website/issues/81',
    );
    expect(wayOf(row(mine, 'example/scanner-proxy'))).toBeUndefined();
  });

  it('says a refusal’s kind in the factory’s words, and what a move left as it is comes to', () => {
    expect(whyWords(row(mine, '@example/hooks'), MARTIN)).toContain('provenance downgrade');
    // A refusal that asks nothing says so, of whoever reads, with what ends it and nothing to open.
    const retry = row(mine, '@example/retry');
    expect(stateWords(retry, MARTIN)).toEqual(['Waits for a later scan', 'faint', 'ring']);
    expect(whyWords(retry, MARTIN)).toBe(
      'A routine update the pin step refused: a registry did not answer when the scan’s pin step asked it. The worker made it an issue, #1214, which says the kind of refusal, never the tool’s words. Nothing is asked of you: the worker makes the move on a later day’s scan, once the registry answers, and closes its issue.',
    );
    expect(wayOf(retry)).toBeUndefined();
    // A visitor's, alone among its repository's withheld: refused and asking nothing, with no number and no package.
    const day = SAMPLES.findLast((e): e is PublicEvent<'patching.read'> => e.type === 'patching.read');
    if (!day) throw new Error('the samples have no patching.read');
    const [factory, ...others] = day.payload.repositories;
    if (!factory) throw new Error('the samples’ day has no repository');
    const alone = {
      ...day.payload,
      rows: [],
      repositories: [
        {
          ...factory,
          moves: factory.moves.filter((move) => move.lockfile).slice(0, 1),
          waiting: [],
          pulls: factory.pulls.filter((pull) => pull.refusal === 'unanswered'),
        },
        ...others.map((r) => ({ ...r, moves: [], waiting: [], pulls: [] })),
      ],
    };
    const view = dayView(alone, END);
    if (view.state !== 'read') throw new Error('the day was not read');
    const [visitors] = view.rows;
    if (!visitors) throw new Error('the day has no row');
    expect(stateWords(visitors, VISITOR)[0]).toBe('Waits for a later scan');
    expect(whyWords(visitors, VISITOR)).toMatch(
      /: a registry did not answer when the scan’s pin step asked it\. Nothing is asked of Martin: the worker makes the move on a later day’s scan, once the registry answers, and closes its issue\. Its package is withheld, as every lockfile’s is until its move merges\. Martin sees it, signed in\.$/,
    );
    expect(whyWords(visitors, VISITOR)).not.toContain('#');
    expect(leftWords(row(mine, 'example-logs'))).toMatch(/^Left as it is, the scan fails from /);
    expect(leftWords(row(mine, 'example/setup-tool'))).toBe(
      'Left as it is, nothing comes due. Dependabot keeps it up to date.',
    );
    // A row stands by Dependabot's pull request only for a pin in a workflow that the scan lists.
    expect(whyWords(row(mine, 'example/setup-tool'), MARTIN)).toBe(
      'A routine update of a workflow’s pin: no finding asks for it. Dependabot opened #1350, and a workflow’s pin is yours to merge at every level.',
    );
    expect(leftWords(row(mine, '@example/tokens'))).toMatch(/, for it and the one it holds\.$/);
    expect(whyWords(row(mine, 'example-metrics'), VISITOR)).toMatch(/^Martin asked for changes on #1355/);
  });

  it('says of a visitor’s withheld lockfile row only that it waits on Martin, with no number and nothing of why', () => {
    const withheldRows = theirs.groups.find(({ group }) => group === 'martin')?.rows ?? [];
    expect(withheldRows.length).toBeGreaterThan(0);
    for (const r of withheldRows) {
      expect(withheld(r)).toBe(true);
      expect(lockfileName(r)).toBe('A package in the factory’s lockfile');
      expect(routeWords(r, VISITOR)).toBe('Martin’s approval');
      expect(stateWords(r, VISITOR)[0]).toBe('Waits on Martin');
      expect(wayOf(r)).toBeUndefined();
      expect(whyWords(r, VISITOR)).toBe(
        'Its package is withheld while it has an open finding, and so is what it waits for. Martin sees both, signed in.',
      );
    }
  });
});

describe('the words of a pull request or issue that holds a move', () => {
  const sample = SAMPLES.findLast((e) => e.type === 'patching.read');
  if (sample?.type !== 'patching.read') throw new Error('the samples have no patching.read');
  const factory = sample.payload.repositories[0];
  const move = factory?.moves.find((m) => m.name === 'example-traces');
  if (!factory || !move) throw new Error('the samples have no example-traces');
  type Pull = (typeof factory.pulls)[number];
  const rowOf = (fields: Partial<Pull>) => {
    const pull: Pull = {
      kind: 'pin',
      number: 1400,
      moves: [{ name: 'example-traces', lockfile: false }],
      opened: '2026-10-06T04:30:00.000Z',
      state: 'open',
      ...fields,
    };
    const day = {
      ...sample.payload,
      rows: [],
      repositories: [{ ...factory, moves: [move], waiting: [], pulls: [pull] }],
    };
    const view = read(dayView(day, END));
    const row = view.rows[0];
    if (!row) throw new Error('no row');
    return row;
  };
  const rowWith = (hold: 'held' | 'conflict' | 'unrecognised' | 'checks-spent', kind: 'pin' | 'dependabot' = 'pin') =>
    rowOf({ kind, rule: 'move', hold });

  it('leaves a held one for Martin to add to the queue, even once approved', () => {
    expect(wayOf(rowWith('held'))?.does).toBe(
      'Read it there, and add it to the merge queue yourself if it should go: a pull request the gate held is yours to add, even once you approve it.',
    );
  });

  it('says one that conflicts is made again on main by itself, and asks nothing', () => {
    const row = rowWith('conflict');
    expect(row.waits).toBe(false);
    expect(whyWords(row, { martin: true })).toBe(
      '#1400 conflicts with main, so the worker makes the move again on main’s head within the hour. Nothing is asked of you.',
    );
  });

  it('says one whose head the worker does not know is made again by itself, and asks nothing', () => {
    const row = rowWith('unrecognised');
    expect(row.waits).toBe(false);
    expect(whyWords(row, { martin: true })).toBe(
      'The worker does not know the commit on #1400 as one it wrote, so it queues nothing there until it has made the move again: on its next pass, or from the next scan. Nothing is asked of you.',
    );
  });

  it('says the worker writes its own pin pull request again a day on, once main has moved, and where to put the cause right', () => {
    const row = rowWith('checks-spent');
    expect(whyWords(row, { martin: true })).toBe(
      'The review gate passed #1400 as the scan’s move, and its required checks failed on every try, so the worker stopped trying this head. It writes the pull request again a day on, once main has moved. What failed is in the run.',
    );
    expect(wayOf(row)?.does).toBe(
      'Read the run. Run it again there if it was the runner, or put the cause right on main: the worker writes it again a day on, and queues it once its checks pass.',
    );
  });

  it('says one a person closed holds its moves until a target or its files’ moves change', () => {
    const row = rowOf({ state: 'closed', settled: '2026-10-06T04:50:00.000Z', closedByPerson: true });
    expect(whyWords(row, { martin: true })).toBe(
      'You closed #1400 without a merge, so the worker does not open it again for the same moves. A new target, or another move in the same files, opens it again.',
    );
  });

  it('says a move made with one Martin stopped waits for that one, whether he closed it or undid its merge', () => {
    const row = rowOf({ kind: 'issue', issue: 'with-reverted' });
    expect(whyWords(row, { martin: false })).toBe(
      'It is made together with a move Martin closed, or whose merge was undone on main, in the same files, so it waits until that move’s target changes. Issue #1400 says so.',
    );
    expect(wayOf(row)?.does).toMatch(/^Put that move’s merge back on main if it was undone, or move this one/);
  });

  it('says of Dependabot’s, which the worker never writes, only that it stopped trying', () => {
    const row = rowWith('checks-spent', 'dependabot');
    expect(whyWords(row, { martin: true })).toBe(
      'The review gate passed #1400 as the scan’s move, and its required checks failed on every try, so the worker stopped trying. What failed is in the run.',
    );
    expect(wayOf(row)?.does).toBe(
      'Read the run. Run it again there if it was the runner, or put the cause right on its branch: the worker queues it once its checks pass.',
    );
  });
});
