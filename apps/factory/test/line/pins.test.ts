import { describe, expect, it } from 'vitest';
import { AGENTS, CODED, handback, line, PATCH, ticket, withLineStore } from './harness.ts';

withLineStore();

const LOCKFILE =
  'diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml\n--- a/pnpm-lock.yaml\n+++ b/pnpm-lock.yaml\n@@ -1 +1 @@\n-  pino@10.4.0:\n+  pino@10.4.1:\n';

describe('the pin step after a coder’s step', () => {
  it('sends the lockfile it wrote beside the coder’s patch, and the push counts its files', async () => {
    await ticket();
    const { pass, github } = line({
      ...AGENTS,
      coder: () => ({ kind: 'handed-back', handback: handback(CODED, PATCH), lockfile: LOCKFILE }),
    });
    await pass(); // the issue, and the planner
    await pass(); // the coder
    const applied = github.acts.find((a) => a.action === 'applyPatch')?.args;
    expect(applied).toMatchObject({ patch: PATCH, lockfile: LOCKFILE });
    expect(applied).not.toHaveProperty('pins');
  });
});
