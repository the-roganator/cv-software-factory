/**
 * Patching's budgets: each file's lines, its longest function and its most complex, as Biome measures them
 * (`noExcessiveLinesPerFunction`, `noExcessiveCognitiveComplexity`), and its longest block of comment.
 * `scripts/budgets.test.ts` fails when a file's number rises above its budget, and when a budget is looser than the
 * file: a budget only ever comes down, to the number the file has. `node scripts/budgets.ts` prints them.
 *
 * Every source file under `apps/factory/src/vulnerabilities/` and `apps/factory/src/patching/` has one, and so does
 * each file beyond them that makes, proves or reads a move.
 */
export interface Budget {
  lines: number;
  function: number;
  complexity: number;
  comment: number;
}

export const BUDGETS: Record<string, Budget> = {
  'apps/factory/src/github/made.ts': { lines: 436, function: 43, complexity: 31, comment: 12 },
  'apps/factory/src/github/pin-words.ts': { lines: 560, function: 45, complexity: 27, comment: 8 },
  'apps/factory/src/github/pin-guard.ts': { lines: 480, function: 27, complexity: 33, comment: 12 },
  'apps/factory/src/github/pins.ts': { lines: 1404, function: 671, complexity: 28, comment: 8 },
  'apps/factory/src/patching/compare.ts': { lines: 144, function: 49, complexity: 22, comment: 12 },
  'apps/factory/src/patching/day.ts': { lines: 239, function: 18, complexity: 7, comment: 12 },
  'apps/factory/src/patching/move-of.ts': { lines: 71, function: 17, complexity: 10, comment: 7 },
  'apps/factory/src/patching/running.ts': { lines: 134, function: 32, complexity: 32, comment: 10 },
  'apps/factory/src/patching/schedule.ts': { lines: 59, function: 11, complexity: 3, comment: 7 },
  'apps/factory/src/patching/sense.ts': { lines: 302, function: 73, complexity: 24, comment: 12 },
  'apps/factory/src/patching/worker.ts': { lines: 64, function: 25, complexity: 10, comment: 6 },
  'apps/factory/src/vulnerabilities/alerts.ts': { lines: 181, function: 18, complexity: 14, comment: 11 },
  'apps/factory/src/vulnerabilities/api-versions.ts': { lines: 28, function: 10, complexity: 3, comment: 6 },
  'apps/factory/src/vulnerabilities/coverage.ts': { lines: 238, function: 84, complexity: 24, comment: 12 },
  'apps/factory/src/vulnerabilities/deadlines.ts': { lines: 1688, function: 189, complexity: 34, comment: 12 },
  'apps/factory/src/vulnerabilities/exceptions.ts': { lines: 170, function: 44, complexity: 26, comment: 7 },
  'apps/factory/src/vulnerabilities/fixes.ts': { lines: 156, function: 16, complexity: 11, comment: 12 },
  'apps/factory/src/vulnerabilities/graph.ts': { lines: 404, function: 116, complexity: 37, comment: 12 },
  'apps/factory/src/vulnerabilities/inventory.ts': { lines: 683, function: 34, complexity: 27, comment: 12 },
  'apps/factory/src/vulnerabilities/keep-state.ts': { lines: 167, function: 16, complexity: 8, comment: 10 },
  'apps/factory/src/vulnerabilities/kinds/answers.ts': { lines: 262, function: 73, complexity: 15, comment: 11 },
  'apps/factory/src/vulnerabilities/kinds/chart.ts': { lines: 163, function: 102, complexity: 11, comment: 12 },
  'apps/factory/src/vulnerabilities/kinds/image.ts': { lines: 324, function: 167, complexity: 30, comment: 12 },
  'apps/factory/src/vulnerabilities/kinds/k3s.ts': { lines: 174, function: 98, complexity: 10, comment: 12 },
  'apps/factory/src/vulnerabilities/kinds/kinds.ts': { lines: 176, function: 86, complexity: 28, comment: 8 },
  'apps/factory/src/vulnerabilities/kinds/node.ts': { lines: 82, function: 39, complexity: 29, comment: 12 },
  'apps/factory/src/vulnerabilities/kinds/package.ts': { lines: 185, function: 94, complexity: 23, comment: 12 },
  'apps/factory/src/vulnerabilities/kinds/release.ts': { lines: 38, function: 0, complexity: 0, comment: 10 },
  'apps/factory/src/vulnerabilities/kinds/tool.ts': { lines: 89, function: 29, complexity: 7, comment: 12 },
  'apps/factory/src/vulnerabilities/kinds/wait.ts': { lines: 263, function: 30, complexity: 15, comment: 11 },
  'apps/factory/src/vulnerabilities/kinds/worth.ts': { lines: 88, function: 30, complexity: 10, comment: 7 },
  'apps/factory/src/vulnerabilities/memo.ts': { lines: 153, function: 37, complexity: 9, comment: 12 },
  'apps/factory/src/vulnerabilities/moves.ts': { lines: 703, function: 48, complexity: 23, comment: 12 },
  'apps/factory/src/vulnerabilities/node.ts': { lines: 222, function: 59, complexity: 30, comment: 10 },
  'apps/factory/src/vulnerabilities/pages.ts': { lines: 47, function: 17, complexity: 9, comment: 4 },
  'apps/factory/src/vulnerabilities/proof.ts': { lines: 13, function: 0, complexity: 0, comment: 6 },
  'apps/factory/src/vulnerabilities/read-moves.ts': { lines: 378, function: 20, complexity: 17, comment: 7 },
  'apps/factory/src/vulnerabilities/reference.ts': { lines: 91, function: 12, complexity: 4, comment: 10 },
  'apps/factory/src/vulnerabilities/registry.ts': { lines: 341, function: 22, complexity: 22, comment: 7 },
  'apps/factory/src/vulnerabilities/run-trivy.ts': { lines: 59, function: 13, complexity: 9, comment: 5 },
  'apps/factory/src/vulnerabilities/sarif.ts': { lines: 383, function: 50, complexity: 17, comment: 12 },
  'apps/factory/src/vulnerabilities/sbom.ts': { lines: 120, function: 15, complexity: 12, comment: 9 },
  'apps/factory/src/vulnerabilities/scan.ts': { lines: 1053, function: 94, complexity: 39, comment: 12 },
  'apps/factory/src/vulnerabilities/state.ts': { lines: 406, function: 30, complexity: 7, comment: 12 },
  'apps/factory/src/vulnerabilities/trivy-pin.ts': { lines: 11, function: 0, complexity: 0, comment: 4 },
  'apps/factory/src/vulnerabilities/upload-again.ts': { lines: 57, function: 12, complexity: 6, comment: 9 },
  'apps/factory/src/vulnerabilities/versions.ts': { lines: 124, function: 11, complexity: 14, comment: 7 },
  'apps/factory/src/vulnerabilities/zip.ts': { lines: 81, function: 41, complexity: 34, comment: 9 },
  'apps/runner/src/pins.ts': { lines: 1098, function: 65, complexity: 27, comment: 12 },
  'policy/vulnerabilities.ts': { lines: 147, function: 7, complexity: 5, comment: 12 },
  'scripts/derive-in-sandbox.ts': { lines: 193, function: 13, complexity: 7, comment: 6 },
  'scripts/derive.ts': { lines: 174, function: 42, complexity: 11, comment: 8 },
  'scripts/move.ts': { lines: 355, function: 30, complexity: 26, comment: 12 },
  'scripts/moves.ts': { lines: 246, function: 24, complexity: 6, comment: 12 },
  'scripts/pins.ts': { lines: 197, function: 32, complexity: 6, comment: 12 },
  'scripts/read-checkout.ts': { lines: 40, function: 14, complexity: 4, comment: 4 },
  'scripts/review-gate.ts': { lines: 1171, function: 120, complexity: 28, comment: 12 },
  'scripts/sides.ts': { lines: 158, function: 51, complexity: 15, comment: 8 },
};
