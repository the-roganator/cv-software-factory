/**
 * Test X2 on a baseline of its own, as the harness's `STAGED_EXTRA=x2` builds one: ejs staged at 2.7.4, a Critical by
 * Trivy's own rating that only the next major clears (`staged/factory-x2/`), on the harness's built baseline less its
 * local set-up of young releases (`99-young`), as a baseline built for X2 has none. The pin watch takes X2's move and
 * those it rides with (`alsoTakes`); its pull request must pass the gate as `move`, not `major`, and merge and deploy at
 * Guarded. Judged by the core, as the harness judges it (TESTS.md, X2).
 *
 * The world was recorded on the shared baseline, which has no ejs, so its advisories hold none of ejs's, though npm's
 * documents of ejs and of everything its 3.x releases bring are in it. The two the staged patch names are put in, as
 * Trivy's database has them and a recording on this baseline would have held them: CVE-2022-29078, Critical, fixed in
 * 3.1.7, and CVE-2024-33883, Moderate, fixed in 3.1.10.
 */
import { join } from 'node:path';
import { SKILL } from '../../bin/paths.ts';
import { simBaseline } from '../baseline.ts';
import type { World } from '../world/world.ts';
import { factoryScenario } from './scenario.ts';

/** ejs's advisories as Trivy's database has them, by the ids and fixes the staged patch names. */
function ejsAdvisories(world: World) {
  const ghsa = {
    ID: 'ghsa',
    Name: 'GitHub Security Advisory npm',
    URL: 'https://github.com/advisories?query=type%3Areviewed+ecosystem%3Anpm',
  };
  world.stageAdvisory({
    id: 'CVE-2022-29078',
    title: 'ejs: server side template injection',
    url: 'https://avd.aquasec.com/nvd/cve-2022-29078',
    severity: 'CRITICAL',
    dataSource: ghsa,
    vendorSeverity: { ghsa: 4, nvd: 4 },
    affected: [{ ecosystem: 'npm', package: 'ejs', ranges: [{ fixed: '3.1.7' }], fixed: ['3.1.7'] }],
  });
  world.stageAdvisory({
    id: 'CVE-2024-33883',
    title: 'ejs: lacks certain pollution protection',
    url: 'https://avd.aquasec.com/nvd/cve-2024-33883',
    severity: 'MEDIUM',
    dataSource: ghsa,
    vendorSeverity: { ghsa: 2, nvd: 2 },
    affected: [{ ecosystem: 'npm', package: 'ejs', ranges: [{ fixed: '3.1.10' }], fixed: ['3.1.10'] }],
  });
}

factoryScenario('passes test X2: a major that clears a Critical merges at Guarded', ['X2'], {
  baseline: simBaseline({
    unstaged: ['99-young'],
    staged: [join(SKILL, 'staged', 'factory-x2', '17-ejs-a-major-that-clears-a-critical.patch')],
  }),
  stage: ejsAdvisories,
});
