import { describe, expect, it } from 'vitest';
import * as policy from '../../../../policy/vulnerabilities.ts';

/** The wait (policy/vulnerabilities.ts): one number of days, whatever a release clears and whatever its major. */
describe('the policy’s wait', () => {
  it('is seven days', () => {
    expect(policy.waitDays).toBe(7);
  });
});
