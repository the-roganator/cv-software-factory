/**
 * `actions/create-github-app-token`, as the action makes one, against the simulated GitHub alone: a JSON Web Token
 * signed with the App's private key and dated by the simulation's clock, the App's installation on the repository (or
 * on its owner) asked for with it, and an installation token made for the repositories and permissions the step names.
 * The requests go to the fakes in this process, never to the network; the simulated GitHub checks the signature
 * against the App's public key, as GitHub does.
 */
import { createPrivateKey, sign } from 'node:crypto';
import { type ActionContext, ActionFailed, type NativeAction } from '../action.ts';
import { input } from './inputs.ts';

/** Every permission an App's token can be asked for, each an input `permission-<name>`. */
const PERMISSIONS = [
  'actions',
  'administration',
  'checks',
  'codespaces',
  'contents',
  'dependabot-secrets',
  'deployments',
  'email-addresses',
  'environments',
  'followers',
  'git-ssh-keys',
  'gpg-keys',
  'interaction-limits',
  'issues',
  'members',
  'metadata',
  'organization-administration',
  'organization-announcement-banners',
  'organization-copilot-seat-management',
  'organization-custom-org-roles',
  'organization-custom-properties',
  'organization-custom-roles',
  'organization-events',
  'organization-hooks',
  'organization-packages',
  'organization-personal-access-token-requests',
  'organization-personal-access-tokens',
  'organization-plan',
  'organization-projects',
  'organization-secrets',
  'organization-self-hosted-runners',
  'organization-user-blocking',
  'packages',
  'pages',
  'profile',
  'pull-requests',
  'repository-custom-properties',
  'repository-hooks',
  'repository-projects',
  'secret-scanning-alerts',
  'secrets',
  'security-events',
  'single-file',
  'starring',
  'statuses',
  'team-discussions',
  'vulnerability-alerts',
  'workflows',
];

const base64url = (data: Buffer | string) => Buffer.from(data).toString('base64url');

/** The App's JSON Web Token, RS256, issued a minute back for clock drift and good for nine more, as the action's. */
export function appJwt(issuer: string, privateKey: string, nowMs: number): string {
  let key: ReturnType<typeof createPrivateKey>;
  try {
    key = createPrivateKey(privateKey.replace(/\\n/g, '\n'));
  } catch (error) {
    throw new ActionFailed(`The private key is not a key: ${(error as Error).message}`);
  }
  const now = Math.floor(nowMs / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: issuer }));
  const signature = base64url(sign('sha256', Buffer.from(`${header}.${payload}`), key));
  return `${header}.${payload}.${signature}`;
}

async function call(context: ActionContext, url: string, jwt: string, body?: unknown) {
  const response = await context.fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      authorization: `Bearer ${jwt}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) throw new ActionFailed(`${body === undefined ? 'GET' : 'POST'} ${url}: ${response.status} ${text}`);
  return JSON.parse(text) as Record<string, unknown>;
}

export const appToken: NativeAction = {
  inputs: [
    'app-id',
    'client-id',
    'private-key',
    'owner',
    'repositories',
    'skip-token-revoke',
    'github-api-url',
    ...PERMISSIONS.map((name) => `permission-${name}`),
  ],
  async run(context) {
    const issuer = input(context, 'client-id') || input(context, 'app-id');
    if (!issuer) throw new ActionFailed("Input required and not supplied: either 'client-id' or 'app-id'");
    const privateKey = input(context, 'private-key');
    if (!privateKey) throw new ActionFailed('Input required and not supplied: private-key');
    const api = input(context, 'github-api-url', 'https://api.github.com').replace(/\/+$/, '');
    const [ownOwner = '', ownName = ''] = context.repo.split('/');
    const owner = input(context, 'owner');
    const repositories = input(context, 'repositories')
      .split(/[\n,]+/)
      .map((name) => name.trim())
      .filter(Boolean);
    const permissions: Record<string, string> = {};
    for (const [name, value] of Object.entries(context.inputs)) {
      if (name.startsWith('permission-') && value.trim()) {
        permissions[name.slice('permission-'.length).replace(/-/g, '_')] = value.trim();
      }
    }
    const jwt = appJwt(issuer, privateKey, context.clock.now());
    let installation: Record<string, unknown>;
    let names: string[] | undefined;
    if (owner && repositories.length === 0) {
      try {
        installation = await call(context, `${api}/orgs/${owner}/installation`, jwt);
      } catch {
        installation = await call(context, `${api}/users/${owner}/installation`, jwt);
      }
    } else {
      const repoOwner = owner || ownOwner;
      names = repositories.length > 0 ? repositories : [ownName];
      installation = await call(context, `${api}/repos/${repoOwner}/${names[0]}/installation`, jwt);
    }
    const id = installation.id;
    if (typeof id !== 'number' && typeof id !== 'string') throw new ActionFailed('The installation has no id');
    const body: Record<string, unknown> = {};
    if (names) body.repositories = names;
    if (Object.keys(permissions).length > 0) body.permissions = permissions;
    const made = await call(context, `${api}/app/installations/${id}/access_tokens`, jwt, body);
    const token = made.token;
    if (typeof token !== 'string' || !token) throw new ActionFailed('The installation token answer has no token');
    context.mask(token);
    context.log(`An installation token for ${names ? names.join(', ') : `${owner}'s installation`} was made.`);
    return {
      token,
      'installation-id': String(id),
      'app-slug': typeof installation.app_slug === 'string' ? installation.app_slug : '',
    };
  },
};
