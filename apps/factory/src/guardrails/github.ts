/**
 * The `app-permissions` proof's judgement: each GitHub App installed in the organisation, read live with Martin's
 * `gh`, against what `scripts/github-settings.ts` declares of it (`APPS`). An installation holds as declared when it is
 * one of the Apps declared there and holds exactly the permissions declared for it; and none, declared or not, may
 * write Variables, Administration or Workflows, or the secrets and environments that would let it reach a key.
 *
 * Martin's `gh` is not shown an installation's repositories, so the scratch App's, which writes contents and must be
 * on the two scratch copies alone, are read as the App, with its own key and a token that reads metadata and nothing
 * more (`repositoriesOf`).
 */
import { createPrivateKey } from 'node:crypto';
import { z } from 'zod';
import { APPS } from '../../../../scripts/github-settings.ts';
import { type AppRequest, appJwt } from '../github/app.ts';

export interface Installation {
  id: number;
  app_slug: string;
  app_id: number;
  permissions: Record<string, string>;
  repository_selection?: string;
}

/** Permissions no App of ours may write: each would let it change what the gates read, or the rules themselves. */
export const NEVER_WRITTEN = [
  'actions_variables',
  'variables',
  'administration',
  'organization_administration',
  'workflows',
  'secrets',
  'environments',
] as const;

const listed = (permissions: Record<string, string>) =>
  Object.entries(permissions)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, level]) => `${name} ${level}`)
    .join(', ');

export function judgeInstallations(installations: Installation[]): { held: boolean; lines: string[] } {
  const declared = new Map<string, { permissions: Record<string, string> }>(
    Object.values(APPS).map((app) => [app.slug, app]),
  );
  const lines: string[] = [];
  let held = installations.length > 0;
  if (!installations.length) lines.push('✗ no installation was read');
  for (const installation of installations) {
    const live = installation.permissions ?? {};
    const problems: string[] = [];
    const app = declared.get(installation.app_slug);
    if (!app) problems.push('not an App scripts/github-settings.ts declares');
    else {
      for (const [name, level] of Object.entries(live)) {
        if (app.permissions[name] !== level) {
          problems.push(`${name} ${level}, declared ${app.permissions[name] ?? 'none'}`);
        }
      }
      for (const name of Object.keys(app.permissions)) if (!(name in live)) problems.push(`${name} not held`);
    }
    for (const name of NEVER_WRITTEN) if (live[name] === 'write') problems.push(`writes ${name}`);
    held &&= problems.length === 0;
    lines.push(
      `${problems.length ? '✗' : '✓'} ${installation.app_slug} (${installation.app_id}): ${listed(live)}${
        problems.length ? `: ${problems.join('; ')}` : ': as declared'
      }`,
    );
  }
  return { held, lines };
}

/** The most repositories a page of an installation's lists. The scratch App is on two, so one page says it is not. */
const PAGE = 100;
const minted = z.object({ token: z.string().min(1) });
const reached = z.object({
  total_count: z.number().int(),
  repositories: z.array(z.object({ full_name: z.string() })),
});

/**
 * Every repository an installation is on, as GitHub answers the App itself. The token is narrowed to reading metadata,
 * and to no repository, so it lists them all. Neither the key nor the token reaches an error.
 */
export async function repositoriesOf(
  installation: number,
  app: { clientId: string; privateKey: string },
  request: AppRequest,
  now = Date.now(),
): Promise<string[]> {
  const jwt = appJwt(app.clientId, createPrivateKey(app.privateKey), now);
  const made = minted.safeParse(
    await request('POST', `/app/installations/${installation}/access_tokens`, jwt, {
      permissions: { metadata: 'read' },
    }),
  );
  if (!made.success) throw new Error('GitHub answered the request for a token with something else');
  const listed = reached.safeParse(
    await request('GET', `/installation/repositories?per_page=${PAGE}`, made.data.token),
  );
  if (!listed.success) throw new Error("GitHub answered for the installation's repositories with something else");
  const { total_count, repositories } = listed.data;
  // A list cut short could leave out the repository it must not be on.
  if (repositories.length !== total_count) {
    throw new Error(`GitHub listed ${repositories.length} of the installation's ${total_count} repositories`);
  }
  return repositories.map((r) => r.full_name).sort();
}

/** Whether an App is on the repositories declared for it and no other. Fewer is drift too: the declaration is stale. */
export function judgeRepositories(slug: string, declared: readonly string[], live: readonly string[]) {
  const problems = [
    ...live.filter((r) => !declared.includes(r)).map((r) => `on ${r}, which is not declared`),
    ...declared.filter((r) => !live.includes(r)).map((r) => `not on ${r}, which is declared`),
  ];
  const held = problems.length === 0;
  return {
    held,
    line: `${held ? '✓' : '✗'} ${slug} is installed on ${live.join(', ') || 'no repository'}${
      held ? ' alone, as declared' : `: ${problems.join('; ')}`
    }`,
  };
}
