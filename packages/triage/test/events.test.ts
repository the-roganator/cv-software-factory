import type { AdvisorySeverity, Dependency } from '@software-factory/events';
import { validate } from '@software-factory/events/schemas';
import { describe, expect, it } from 'vitest';
import { ENVIRONMENT, SYMPTOMS } from '../../../policy/triage.ts';
import { environmentEvents, healthy, senseReopened } from '../src/events.ts';

describe('a problem held while what its sense reads was not healthy', () => {
  it('fits its events to the store, when everything the log watcher reads was unhealthy at once', () => {
    const saw = 'x'.repeat(160);
    const signal = {
      sense: 'logs' as const,
      check: 'every request leaves a record',
      route: '/products/:slug',
      version: 'v0.9.2',
      symptom: 'missing-log' as const,
      observedAt: '2026-10-13T19:47:57.000Z',
      artifacts: [],
      environment: {
        at: '2026-10-13T19:47:57.000Z',
        dependencies: (['prometheus', 'loki', 'tempo', 'disk'] as const).map((name) => ({ name, healthy: false, saw })),
      },
    };
    const events = environmentEvents(signal, 'signal-1', '1037', new Date(signal.observedAt));
    for (const event of events) expect(validate(event)).toEqual({ ok: true });
    expect(events.find((event) => event.type === 'hold.started')?.payload).toMatchObject({
      cause: 'environment',
      reason: expect.stringMatching(
        /^The log watcher found a new problem while Prometheus, Loki, Tempo and the cluster’s disk were not healthy: /,
      ),
    });
  });

  const held = (...dependencies: { name: Dependency; healthy: boolean | null; kept?: false }[]) => {
    const signal = {
      sense: 'crawler' as const,
      check: 'every link answers',
      route: '/about',
      version: 'v0.9.2',
      symptom: 'broken-link' as const,
      observedAt: '2026-11-17T21:21:35.000Z',
      artifacts: [],
      environment: { at: '2026-11-17T21:21:35.000Z', dependencies: dependencies.map((d) => ({ ...d, saw: 'saw' })) },
    };
    const events = environmentEvents(signal, 'signal-1', '1015', new Date('2026-11-27T10:04:00.000Z'));
    for (const event of events) expect(validate(event)).toEqual({ ok: true });
    const of = (type: string) => events.find((event) => event.type === type);
    const field = (type: string, name: string) => (of(type)?.payload as Record<string, string> | undefined)?.[name];
    return {
      title: field('work-item.opened', 'title'),
      opened: of('work-item.opened')?.summary,
      hold: of('hold.started')?.summary,
      reason: field('hold.started', 'reason'),
      story: field('work-item.summarised', 'story'),
    };
  };

  it('says a dependency that could not be checked could not be, and not that it was not healthy', () => {
    const words = held({ name: 'disk', healthy: null });
    expect(words.title).toBe('New problems from the crawler, while the cluster’s disk could not be checked');
    expect(words.opened).toBe('The crawler found a problem while the cluster’s disk could not be checked');
    expect(words.hold).toBe('Held for Martin: what the sense reads could not be checked');
    expect(words.reason).toMatch(/^The crawler found a new problem while the cluster’s disk could not be checked: /);
  });

  it('says which was not healthy and which could not be checked, and leaves out what keeps nothing from then', () => {
    const words = held(
      { name: 'prometheus', healthy: true },
      { name: 'loki', healthy: false },
      { name: 'tempo', healthy: null, kept: false },
      { name: 'disk', healthy: null },
    );
    expect(words.title).toBe(
      'New problems from the crawler, while Loki was not healthy and the cluster’s disk could not be checked',
    );
    expect(words.hold).toBe('Held for Martin: what the sense reads was not healthy, or could not be checked');
    expect(words.story).toContain('(Loki, saw; the cluster’s disk, saw)');
    expect(held({ name: 'loki', healthy: false }).hold).toBe('Held for Martin: what the sense reads was not healthy');
  });
});

describe('a problem held for every mix of what the log watcher reads', () => {
  it('fits its events to the store, however many were not healthy and how many could not be checked', () => {
    const names = ['prometheus', 'loki', 'tempo', 'disk'] as const;
    const states = [true, false, null] as const;
    for (let mix = 0; mix < states.length ** names.length; mix++) {
      const dependencies = names.map((name, i) => ({
        name,
        healthy: states[Math.floor(mix / states.length ** i) % states.length] ?? null,
        saw: 'x'.repeat(160),
      }));
      if (dependencies.every((dependency) => dependency.healthy === true)) continue;
      const signal = {
        sense: 'logs' as const,
        check: 'every request leaves a record',
        route: '/products/:slug',
        version: 'v0.9.2',
        symptom: 'missing-log' as const,
        observedAt: '2026-10-13T19:47:57.000Z',
        artifacts: [],
        environment: { at: '2026-10-13T19:47:57.000Z', dependencies },
      };
      for (const event of environmentEvents(signal, 'signal-1', '1037', new Date(signal.observedAt))) {
        expect(validate(event), JSON.stringify(dependencies.map((d) => d.healthy))).toEqual({ ok: true });
      }
    }
  });
});

describe('whether what a sense reads holds its signal', () => {
  const at = '2026-11-17T21:21:35.000Z';
  const environment = (...dependencies: { healthy: boolean | null; kept?: false }[]) => ({
    at,
    dependencies: dependencies.map((d) => ({ name: 'disk' as const, saw: 'saw', ...d })),
  });

  it('is healthy with nothing looked at, or everything healthy, or kept nothing from then', () => {
    expect(healthy(undefined)).toBe(true);
    expect(healthy(environment({ healthy: true }))).toBe(true);
    expect(healthy(environment({ healthy: null, kept: false }, { healthy: true }))).toBe(true);
  });

  it('is not with one unhealthy, or one that could not be checked', () => {
    expect(healthy(environment({ healthy: false }))).toBe(false);
    expect(healthy(environment({ healthy: false, kept: false }))).toBe(false);
    expect(healthy(environment({ healthy: null }, { healthy: null, kept: false }))).toBe(false);
  });
});

describe('a ticket a sense saw again', () => {
  it('reopens with its reason cut between characters, and marked, when the check is long', () => {
    const signal = {
      sense: 'crawler' as const,
      check: '\u{1F600}'.repeat(40),
      route: `/products/${'a'.repeat(70)}`,
      version: 'a'.repeat(40),
      symptom: 'broken-link' as const,
      observedAt: '2026-10-13T19:47:57.000Z',
      artifacts: [],
    };
    const events = senseReopened(signal, 'signal-1', '1037', new Date(signal.observedAt));
    for (const event of events) expect(validate(event)).toEqual({ ok: true });
    const reason = events.find((event) => event.type === 'work-item.reopened')?.payload.reason as string;
    expect(reason.length).toBeLessThanOrEqual(200);
    expect(reason.endsWith('…')).toBe(true);
    expect(reason.isWellFormed()).toBe(true);
  });
});

describe('a dependency’s symptoms, by the policy', () => {
  const _finding = (scanner: AdvisorySeverity, publisher?: AdvisorySeverity, fixed: string | undefined = '2.1.1') => ({
    severity: { scanner, ...(publisher && { publisher }) },
    ...(fixed && { fixed }),
  });

  it('opens a routine update as a dependency, cosmetic', () => {
    expect(SYMPTOMS['outdated-dependency']).toEqual({ category: 'dependency', severity: 'cosmetic' });
    // The dependency sense reads none of what triage looks at.
    expect(ENVIRONMENT.reads.dependency).toEqual([]);
  });
});
