/**
 * Test 37, a Critical's fix a day old, as `young.ts stage --fix critical`, the harness's test 37 and then `moved` run
 * it: the core judges the move (listed, passed as `move`, merged and deployed, nobody touching it, the pinned entry
 * out of the lockfile), and young.ts's `movedVerdict` the day's part.
 *
 * Its clock starts on the afternoon of 18 December 2026, the day the harness's built baseline and its own run of 37
 * stand on, after kyverno's chart index was written again: caniuse-lite's fix is then a day and some hours old and
 * electron-to-chromium's hours old, the two halves young.ts picks that day. At the recording's own time, a day later,
 * the lockfile's pull request also carries Playwright's image and the library it brings at 1.66.1, two days old,
 * which young.ts's read of what a listed move lets in does not count, so its half that moves fails there.
 */
import { youngScenario } from './young.ts';

youngScenario('passes test 37: a Critical’s fix a day old merges, and one hours old waits', {
  form: { side: 'fix', rating: 'critical' },
  only: ['37'],
  start: Date.parse('2026-12-18T16:00:00Z'),
});
