import { describe, expect, it } from 'vitest';
import * as policy from '../../../../policy/vulnerabilities.ts';

/** The waits (policy/vulnerabilities.ts): one table of days, and the days a move waits by what it clears. */
describe('the policy’s waits', () => {
  it('is one table: a Critical’s fix a day, a High’s three, anything else seven, a major fourteen', () => {
    expect(policy.WAITS).toEqual({ critical: 1, high: 3, other: 7, major: 14, slackHours: 2 });
    expect(policy.waitDays(['CRITICAL', 'LOW'], false)).toBe(1);
    expect(policy.waitDays(['HIGH', 'MEDIUM'], false)).toBe(3);
    expect(policy.waitDays(['MEDIUM'], false)).toBe(7);
    expect(policy.waitDays(['LOW', 'UNKNOWN'], false)).toBe(7);
    // A routine update clears nothing.
    expect(policy.waitDays([], false)).toBe(7);
    // Across a major, only a Critical shortens the wait.
    expect(policy.waitDays([], true)).toBe(14);
    expect(policy.waitDays(['HIGH'], true)).toBe(14);
    expect(policy.waitDays(['CRITICAL'], true)).toBe(1);
  });

  it('reads the table it is given', () => {
    const waits = { critical: 2, high: 4, other: 9, major: 21, slackHours: 1 };
    expect(policy.waitDays(['CRITICAL'], true, waits)).toBe(2);
    expect(policy.waitDays(['HIGH'], false, waits)).toBe(4);
    expect(policy.waitDays(['HIGH'], true, waits)).toBe(21);
    expect(policy.waitDays([], false, waits)).toBe(9);
  });

  it('orders its waits, and keeps its slack far under the shortest', () => {
    const { critical, high, other, major, slackHours } = policy.WAITS;
    for (const days of [critical, high, other, major]) expect(Number.isInteger(days) && days >= 1).toBe(true);
    expect(critical <= high && high <= other && other <= major).toBe(true);
    // The slack is for a scan that starts a little early: hours, and far less than the shortest wait.
    expect(slackHours).toBeGreaterThanOrEqual(0);
    expect(slackHours).toBeLessThanOrEqual(6);
    expect(slackHours < critical * 24).toBe(true);
  });

  it('keeps the older code’s numbers as they were', () => {
    // The app's scan runs the code of the commit it pins on main's policy: that code reads these, at these values.
    expect(policy.ROUTINE).toMatchObject({ days: 3, majorDays: 7, settleDays: 14, contentDays: 1, slackHours: 2 });
  });
});
