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
  'apps/factory/src/github/made.ts': { lines: 513, function: 44, complexity: 34, comment: 23 },
  'apps/factory/src/github/pin-guard.ts': { lines: 515, function: 123, complexity: 97, comment: 42 },
  'apps/factory/src/github/pins.ts': { lines: 1878, function: 788, complexity: 255, comment: 86 },
  'apps/factory/src/line/moves.ts': { lines: 435, function: 40, complexity: 28, comment: 9 },
  'apps/factory/src/patching/compare.ts': { lines: 152, function: 49, complexity: 22, comment: 20 },
  'apps/factory/src/patching/day.ts': { lines: 242, function: 20, complexity: 7, comment: 12 },
  'apps/factory/src/patching/move-of.ts': { lines: 76, function: 17, complexity: 10, comment: 9 },
  'apps/factory/src/patching/running.ts': { lines: 134, function: 32, complexity: 32, comment: 10 },
  'apps/factory/src/patching/schedule.ts': { lines: 59, function: 11, complexity: 3, comment: 7 },
  'apps/factory/src/patching/sends.ts': { lines: 256, function: 65, complexity: 26, comment: 21 },
  'apps/factory/src/patching/sense.ts': { lines: 363, function: 87, complexity: 33, comment: 22 },
  'apps/factory/src/patching/worker.ts': { lines: 67, function: 27, complexity: 10, comment: 6 },
  'apps/factory/src/vulnerabilities/alerts.ts': { lines: 186, function: 21, complexity: 14, comment: 15 },
  'apps/factory/src/vulnerabilities/api-versions.ts': { lines: 28, function: 10, complexity: 3, comment: 6 },
  'apps/factory/src/vulnerabilities/coverage.ts': { lines: 240, function: 84, complexity: 24, comment: 14 },
  'apps/factory/src/vulnerabilities/deadlines.ts': { lines: 1848, function: 226, complexity: 59, comment: 70 },
  'apps/factory/src/vulnerabilities/exceptions.ts': { lines: 170, function: 44, complexity: 26, comment: 7 },
  'apps/factory/src/vulnerabilities/fixes.ts': { lines: 167, function: 16, complexity: 11, comment: 23 },
  'apps/factory/src/vulnerabilities/graph.ts': { lines: 404, function: 116, complexity: 47, comment: 21 },
  'apps/factory/src/vulnerabilities/inventory.ts': { lines: 685, function: 144, complexity: 73, comment: 36 },
  'apps/factory/src/vulnerabilities/kinds/answers.ts': { lines: 273, function: 78, complexity: 15, comment: 11 },
  'apps/factory/src/vulnerabilities/kinds/chart.ts': { lines: 194, function: 120, complexity: 36, comment: 19 },
  'apps/factory/src/vulnerabilities/kinds/image.ts': { lines: 453, function: 224, complexity: 42, comment: 35 },
  'apps/factory/src/vulnerabilities/kinds/k3s.ts': { lines: 188, function: 103, complexity: 25, comment: 17 },
  'apps/factory/src/vulnerabilities/kinds/kinds.ts': { lines: 187, function: 86, complexity: 28, comment: 8 },
  'apps/factory/src/vulnerabilities/kinds/ledger.ts': { lines: 333, function: 132, complexity: 33, comment: 31 },
  'apps/factory/src/vulnerabilities/kinds/node.ts': { lines: 96, function: 49, complexity: 29, comment: 16 },
  'apps/factory/src/vulnerabilities/kinds/package.ts': { lines: 249, function: 125, complexity: 27, comment: 22 },
  'apps/factory/src/vulnerabilities/kinds/release.ts': { lines: 102, function: 6, complexity: 3, comment: 12 },
  'apps/factory/src/vulnerabilities/kinds/tool.ts': { lines: 112, function: 35, complexity: 9, comment: 14 },
  'apps/factory/src/vulnerabilities/kinds/wait.ts': { lines: 172, function: 84, complexity: 43, comment: 26 },
  'apps/factory/src/vulnerabilities/kinds/worth.ts': { lines: 86, function: 33, complexity: 10, comment: 7 },
  'apps/factory/src/vulnerabilities/memo.ts': { lines: 156, function: 38, complexity: 9, comment: 13 },
  'apps/factory/src/vulnerabilities/moves.ts': { lines: 848, function: 105, complexity: 45, comment: 57 },
  'apps/factory/src/vulnerabilities/node.ts': { lines: 222, function: 59, complexity: 30, comment: 10 },
  'apps/factory/src/vulnerabilities/proof.ts': { lines: 13, function: 0, complexity: 0, comment: 6 },
  'apps/factory/src/vulnerabilities/read-moves.ts': { lines: 680, function: 57, complexity: 29, comment: 21 },
  'apps/factory/src/vulnerabilities/reference.ts': { lines: 91, function: 12, complexity: 4, comment: 10 },
  'apps/factory/src/vulnerabilities/registry.ts': { lines: 341, function: 63, complexity: 73, comment: 8 },
  'apps/factory/src/vulnerabilities/routine.ts': { lines: 164, function: 35, complexity: 12, comment: 26 },
  'apps/factory/src/vulnerabilities/sarif.ts': { lines: 393, function: 50, complexity: 17, comment: 22 },
  'apps/factory/src/vulnerabilities/scan.ts': { lines: 1148, function: 94, complexity: 39, comment: 61 },
  'apps/factory/src/vulnerabilities/state.ts': { lines: 626, function: 72, complexity: 120, comment: 23 },
  'apps/factory/src/vulnerabilities/trivy-pin.ts': { lines: 11, function: 0, complexity: 0, comment: 4 },
  'apps/factory/src/vulnerabilities/versions.ts': { lines: 125, function: 23, complexity: 24, comment: 16 },
  'apps/factory/src/vulnerabilities/zip.ts': { lines: 81, function: 41, complexity: 34, comment: 9 },
  'apps/runner/src/pins.ts': { lines: 1394, function: 105, complexity: 53, comment: 46 },
  'policy/vulnerabilities.ts': { lines: 299, function: 7, complexity: 5, comment: 13 },
  'scripts/derive.ts': { lines: 188, function: 42, complexity: 11, comment: 25 },
  'scripts/move.ts': { lines: 409, function: 109, complexity: 59, comment: 32 },
  'scripts/moves.ts': { lines: 318, function: 50, complexity: 6, comment: 38 },
  'scripts/pins.ts': { lines: 208, function: 55, complexity: 15, comment: 25 },
  'scripts/review-gate.ts': { lines: 1211, function: 124, complexity: 46, comment: 43 },
};
