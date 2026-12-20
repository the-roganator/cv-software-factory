import { describe, expect, it } from 'vitest';
import * as policy from '../../../../policy/vulnerabilities.ts';
import { SIGHTED_WAIT_MS } from '../../src/vulnerabilities/state.ts';

/** The wait (policy/vulnerabilities.ts): one number of days, whatever a release clears and whatever its major. */
describe('the policy’s wait', () => {
  it('is seven days, and a first sight’s two hours less for a scan that starts a little early', () => {
    expect(policy.waitDays).toBe(7);
    expect(SIGHTED_WAIT_MS).toBe(7 * 86_400_000 - 2 * 3_600_000);
  });
});
