/**
 * Whether this checkout is one of the patching harness's scratch copies (.claude/skills/patching-harness/SKILL.md): a
 * baseline of the factory with the harness's set-ups on it, told by the workflow one of them adds on every baseline
 * (`staged/factory/16-a-workflow-pin.patch`). A set-up adds lines and steps for a test to stand on, so a test that
 * holds this repository's own code or workflows to a number or a list does not run there.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
/** The file a set-up adds to every baseline of the factory, and nothing else does. */
export const MARK = '.github/workflows/held-pin.yml';
export const SCRATCH_COPY = existsSync(resolve(ROOT, MARK));
