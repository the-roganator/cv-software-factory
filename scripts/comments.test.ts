import { describe, expect, it } from 'vitest';
import { COMMENT_LINES, OVER } from '../policy/comments.ts';
import { longestComment, over } from './comments.ts';
import { SCRATCH_COPY } from './scratch-copy.ts';

describe('the limit on a block of comment (policy/comments.ts)', () => {
  // A scratch copy's set-ups add files of their own, which are no part of this repository's code.
  it.skipIf(SCRATCH_COPY)(
    'holds every file to the limit, or to its number, and no number is looser than its file',
    () => {
      expect(
        over(),
        `a block over ${COMMENT_LINES} lines is cut to what the code it sits on needs; a fall is written into policy/comments.ts`,
      ).toEqual(OVER);
    },
  );

  it('counts a block of comment by its lines, of either kind', () => {
    expect(longestComment('const a = 1;\n// one\n// two\nconst b = 2;\n')).toBe(2);
    expect(longestComment('/**\n * one\n * two\n */\nexport const c = 3; // not a block\n')).toBe(4);
    expect(longestComment('/* one line */\n// and one\nx();\n')).toBe(2);
  });

  it('counts a block of `#` lines, but for a shebang', () => {
    expect(longestComment('#!/usr/bin/env bash\n# one\n# two\nset -e # not a block\n', true)).toBe(2);
    expect(longestComment('a: 1\n  # one\n  # two\n  # three\nb: 2\n', true)).toBe(3);
  });
});
