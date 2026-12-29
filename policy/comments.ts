/**
 * The most lines a block of comment may run to, in any tracked TypeScript, CSS, YAML, TOML or shell file, a Makefile
 * or a Dockerfile (CONTRIBUTING.md#comments). `scripts/comments.test.ts` fails when a file holds a longer one, and
 * `node scripts/comments.ts` names it.
 */
export const COMMENT_LINES = 12;
