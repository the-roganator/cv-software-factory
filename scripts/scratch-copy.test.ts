import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MARK } from './scratch-copy.ts';

const ROOT = resolve(import.meta.dirname, '..');
const SET_UP = '.claude/skills/patching-harness/staged/factory/16-a-workflow-pin.patch';

describe('a scratch copy', () => {
  it('is told by a file one set-up of every baseline adds', () => {
    const patch = readFileSync(resolve(ROOT, SET_UP), 'utf8');
    expect(patch).toContain(`diff --git a/${MARK} b/${MARK}\nnew file mode 100644\n`);
  });
});
