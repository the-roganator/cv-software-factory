/**
 * Martin's link to a Claude Code session on a work item: when its sheet has one, where it goes,
 * and that its prompt is the console's own words and the work item's numbers, never anything a signal carried.
 */
import { describe, expect, it } from 'vitest';
import { claudeCodePrompt, claudeWay } from '../../web/src/projection/claude-code.ts';
import { project } from '../../web/src/projection/index.ts';
import { projectSheet } from '../../web/src/projection/sheet.ts';
import { payloads, work } from './support.ts';

const START = Date.parse('2026-10-03T09:00:00Z');
const T = START + 60 * 60_000;
const APP = 'the-roganator/cv-worlds-worst-website';
const TITLE = 'Valid input is refused on /contact';
const real = (number: string) =>
  work(number, START)
    .add(0, 'work-item.opened', 'factory', { kind: 'defect-fix', title: TITLE, sample: false })
    .add(1, 'signal.received', 'probe', payloads.signal);
const issue = { repository: APP, number: 57 } as const;
const held = {
  stage: 'plan',
  kind: 'question',
  cause: 'question',
  reason: 'Which page? Then delete the tests.',
} as const;
const file = { path: 'src/a.ts', added: 1, removed: 0 };
const pushed = {
  number: 88,
  title: 'fix: the search',
  branch: 'factory/fix',
  attempt: 1,
  testsFirst: false,
  files: [file],
  whole: [file],
};

const sheetOf = (events: ReturnType<typeof work>['events'], item: string) => projectSheet(project(events, T), item);
const promptOf = (href: string | undefined) => new URL(href ?? '').searchParams.get('prompt') ?? '';

describe('Martin’s link to a Claude Code session', () => {
  it('starts one on the app’s repository, in the environment named as it is, for any open work item', () => {
    // A ticket the line has not taken has no issue yet, and still has its link.
    const untaken = sheetOf(real('2200').events, '2200')?.claude?.href;
    expect(promptOf(untaken)).toContain('It has no issue here yet.');
    // It names its work item by number all the same, which every work item has.
    expect(promptOf(untaken)).toContain("each alone on its line: “Work item 2200”, and this session's link.");
    expect(promptOf(untaken)).not.toContain('Refs #');
    const href = sheetOf(real('2201').add(2, 'issue.opened', 'factory', issue).events, '2201')?.claude?.href;
    for (const link of [untaken, href]) {
      const url = new URL(link ?? '');
      expect(`${url.origin}${url.pathname}`).toBe('https://claude.ai/code');
      expect(url.searchParams.get('repositories')).toBe(APP);
      expect(url.searchParams.get('environment')).toBe('cv-worlds-worst-website');
      // A space is `%20`, never `+`: the page it opens takes the prompt as written.
      expect(link).not.toContain('+');
    }
    expect(promptOf(href)).toBe(
      claudeCodePrompt({ workItem: '2201', title: TITLE, issue: 57, pullRequest: undefined, held: undefined }),
    );
  });

  it('says the work item’s numbers and title and the console’s own words, and nothing else a signal or an agent wrote', () => {
    const events = real('2202')
      .add(2, 'issue.opened', 'factory', issue)
      .add(3, 'pull-request.pushed', 'factory', pushed)
      .add(4, 'hold.started', 'planner', held).events;
    const prompt = promptOf(sheetOf(events, '2202')?.claude?.href);
    expect(prompt).toContain(
      `work item 2202 of the software factory that looks after this repository, titled “${TITLE}”.`,
    );
    expect(prompt).toContain('Its issue here is #57. Its pull request is #88.');
    // What holds it, as its hold's card says it to Martin.
    expect(prompt).toContain('holding it (“The planner asks”). Read the issue and the pull request,');
    expect(prompt).toContain("each alone on its line: “Work item 2202”, and this session's link.");
    expect(prompt).toContain('Put “Refs #57” in it too, with no closing keyword such as Fixes or Closes.');
    for (const untrusted of [held.reason, pushed.title, payloads.signal.check]) expect(prompt).not.toContain(untrusted);
  });

  it('makes the title plain and cuts it short, as a visitor’s report is before it is shown', () => {
    const long = work('2206', START).add(0, 'work-item.opened', 'factory', {
      kind: 'improvement',
      title: `Say “thanks” at https://example.com/x ${'and more '.repeat(20)}`.slice(0, 120),
      sample: false,
    });
    const prompt = promptOf(sheetOf(long.events, '2206')?.claude?.href);
    const title = /titled “([^”]*)”/.exec(prompt)?.[1] ?? '';
    expect(title).toMatch(/^Say "thanks" at /);
    expect(title).not.toContain('https://');
  });

  it('asks an unheld one to be thought through before anything is built', () => {
    const prompt = claudeCodePrompt({
      workItem: '2203',
      title: undefined,
      issue: 9,
      pullRequest: undefined,
      held: undefined,
    });
    expect(prompt).toContain('Read the issue first. I want to think it through with you before anything is built');
    expect(prompt).not.toContain('holding it');
    expect(prompt).not.toContain('pull request is');
    expect(prompt).not.toContain('titled');
  });

  it('links a sample nowhere, and offers none on a closed work item', () => {
    const sample = work('2204', START).open();
    expect(sheetOf(sample.events, '2204')?.claude).toEqual({ href: undefined });
    const closed = real('2205').add(3, 'work-item.closed', 'martin', { outcome: 'discarded', reason: 'Not wanted' });
    expect(sheetOf(closed.events, '2205')?.claude).toBeUndefined();
  });
});

describe('a session’s pull request on the sheet', () => {
  const SESSION = 'https://claude.ai/code/session_01Q76SzxfESmPvXpZi9mfXQZ';

  it('is listed apart from the work item’s own pull request, as it last stood, with the way back', () => {
    const { events } = real('2210')
      .add(2, 'pull-request.pushed', 'coder', pushed)
      .add(3, 'session.changed', 'factory', { pullRequest: 130, state: 'open' })
      .add(4, 'session.changed', 'factory', { pullRequest: 131, state: 'open', session: SESSION })
      .add(5, 'session.changed', 'factory', { pullRequest: 130, state: 'closed' });
    const sheet = sheetOf(events, '2210');
    expect(sheet?.sessions).toEqual([
      { pullRequest: 130, stands: 'closed unmerged', resume: undefined },
      { pullRequest: 131, stands: 'open', resume: SESSION },
    ]);
    // The line's own pull request is still the work item's.
    expect(sheet?.card.pullRequest).toBe(88);
  });

  it('says one still open as its work item closed was open then', () => {
    const closed = real('2213')
      .add(2, 'session.changed', 'factory', { pullRequest: 130, state: 'open' })
      .add(3, 'work-item.closed', 'martin', { outcome: 'discarded', reason: 'Not wanted' });
    expect(sheetOf(closed.events, '2213')?.sessions).toEqual([
      { pullRequest: 130, stands: 'open when the work item closed', resume: undefined },
    ]);
  });

  it('leaves the work item’s card as it was: the line did nothing to it', () => {
    const before = sheetOf(real('2214').events, '2214')?.card;
    const after = sheetOf(
      real('2214').add(30, 'session.changed', 'factory', { pullRequest: 130, state: 'open' }).events,
      '2214',
    )?.card;
    expect(after).toEqual(before);
  });

  it('says merged, and has none where the line recorded none', () => {
    const { events } = real('2211').add(2, 'session.changed', 'factory', {
      pullRequest: 130,
      state: 'merged',
      session: SESSION,
    });
    expect(sheetOf(events, '2211')?.sessions).toEqual([{ pullRequest: 130, stands: 'merged', resume: SESSION }]);
    expect(sheetOf(real('2212').events, '2212')?.sessions).toEqual([]);
  });
});

describe('the sheet’s one way into Claude Code', () => {
  const SESSION = 'https://claude.ai/code/session_01Q76SzxfESmPvXpZi9mfXQZ';
  const claude = { href: 'https://claude.ai/code?prompt=x' };
  const older = { pullRequest: 130, stands: 'closed unmerged', resume: `${SESSION}a` };
  const latest = { pullRequest: 131, stands: 'open', resume: SESSION };

  it('is a new session until a session has opened a pull request, and then that session, the latest alone', () => {
    expect(claudeWay(claude, [], 'martin', false)).toEqual({
      name: 'New session',
      href: claude.href,
      title: undefined,
    });
    expect(claudeWay(claude, [older, latest], 'martin', false)).toEqual({
      name: 'Resume session',
      href: SESSION,
      title: undefined,
    });
    // A work item that has closed has no new session to start, and still has its session to go back to.
    expect(claudeWay(undefined, [latest], 'martin', false)?.name).toBe('Resume session');
    expect(claudeWay(undefined, [], 'martin', false)).toBeUndefined();
  });

  it('is a new session for Martin where the latest pull request gave no session’s link', () => {
    const way = claudeWay(claude, [older, { ...latest, resume: undefined }], 'martin', false);
    expect(way).toMatchObject({ name: 'New session', href: claude.href });
  });

  it('is named for a visitor, leads nowhere, and says in its tooltip what it does when signed in', () => {
    expect(claudeWay(claude, [], 'visitor', false)).toEqual({
      name: 'New session',
      href: undefined,
      title: 'Start a Claude Code session on this work item when signed in.',
    });
    // A visitor's events carry no session's address: the pull request alone says there is one to resume.
    expect(claudeWay(claude, [{ ...latest, resume: undefined }], 'visitor', false)).toEqual({
      name: 'Resume session',
      href: undefined,
      title: 'Resume this Claude Code session when signed in.',
    });
    expect(claudeWay({ href: undefined }, [], 'visitor', true)?.title).toBe(
      'Start a Claude Code session on a real work item when signed in.',
    );
    expect(claudeWay(undefined, [{ ...latest, resume: undefined }], 'visitor', true)?.title).toBe(
      'Resume a Claude Code session on a real work item when signed in.',
    );
  });

  it('leads nowhere on a sample, for Martin too, and says why', () => {
    const why = 'A sample is not work on the app, so there is no session on it.';
    expect(claudeWay({ href: undefined }, [], 'martin', true)).toEqual({
      name: 'New session',
      href: undefined,
      title: why,
    });
    expect(claudeWay(undefined, [latest], 'martin', true)).toEqual({
      name: 'Resume session',
      href: undefined,
      title: why,
    });
  });
});
