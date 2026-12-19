/** What the fake tools' tests read: a lockfile as pnpm 12 writes one, and what an image holds. */
import type { Contents } from '../model.ts';

/** A lockfile as pnpm 12 writes one: the env lockfile's document, then the project's. */
export const LOCKFILE = `---
lockfileVersion: '9.0'

importers:

  .:
    configDependencies: {}
    packageManagerDependencies:
      pnpm:
        specifier: 12.26.0
        version: 12.26.0

packages:

  pnpm@12.26.0:
    resolution: {integrity: sha512-x}
    hasBin: true

snapshots:

  pnpm@12.26.0: {}

---
lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    dependencies:
      '@scope/web':
        specifier: ^1.0.0
        version: 1.0.0(lodash@4.17.20)
      lodash:
        specifier: 4.17.20
        version: 4.17.20
    devDependencies:
      left-pad:
        specifier: ^1.3.0
        version: 1.3.0

  packages/lib:
    dependencies:
      app:
        specifier: workspace:*
        version: link:../..

packages:

  '@scope/web@1.0.0':
    resolution: {integrity: sha512-a}
    peerDependencies:
      lodash: '*'

  is-number@7.0.0:
    resolution: {integrity: sha512-b}

  left-pad@1.3.0:
    resolution: {integrity: sha512-c}

  lodash@4.17.20:
    resolution: {integrity: sha512-d}

snapshots:

  '@scope/web@1.0.0(lodash@4.17.20)':
    dependencies:
      is-number: 7.0.0
      lodash: 4.17.20

  is-number@7.0.0: {}

  left-pad@1.3.0: {}

  lodash@4.17.20: {}
`;

export const IMAGE_CONTENTS: Contents = {
  os: { family: 'debian', name: '13.1' },
  results: [
    {
      target: 'ignored for the OS',
      class: 'os-pkgs',
      type: 'debian',
      packages: [{ name: 'openssl', version: '3.5.1-1' }],
    },
    {
      target: 'Node.js',
      class: 'lang-pkgs',
      type: 'node-pkg',
      packages: [{ name: 'lodash', version: '4.17.20', path: 'opt/app/node_modules/lodash/package.json' }],
    },
  ],
};
