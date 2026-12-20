/**
 * Who may do what in the fake GitHub: its Apps and their keys, the tokens it makes, and the caller each token stands
 * for.
 *
 * Three kinds of token, as GitHub has them. An App's installation token, made for the JSON Web Token its key signs
 * (`POST /app/installations/{id}/access_tokens`), carries the App's permissions and the repositories it was narrowed
 * to, for an hour. A job's `GITHUB_TOKEN` carries the permissions its workflow and job name, on its repository alone,
 * for its run. A login's (Martin's, Dependabot's) is what a scenario acts with. Each is a random string; what it stands
 * for is here alone, and a token that has expired by the simulation's clock is refused as GitHub refuses one, 401.
 */
import { createPublicKey, createVerify, generateKeyPairSync, randomBytes } from 'node:crypto';
import type { Permission, SimClock } from '../ports.ts';
import { Refusal } from './http.ts';

/** A user or a bot, as GitHub's `user` objects name one. */
export interface Account {
  login: string;
  id: number;
  type: 'User' | 'Bot';
}

export interface AppRecord {
  /** The numeric App ID. */
  id: number;
  slug: string;
  name: string;
  clientId: string;
  /** The PEM of the key's public half, to check a JSON Web Token's signature. */
  publicKey: string;
  /** The PEM of the private key, which the fake makes and a scenario hands to the App's holder. */
  privateKey: string;
  /** What its installation tokens may do. */
  permissions: Record<string, Permission>;
  installationId: number;
  /** Its bot account, as GitHub names the App when it acts (`<slug>[bot]`). */
  bot: Account;
}

export type Caller =
  | { kind: 'anonymous' }
  | { kind: 'jwt'; app: AppRecord }
  | { kind: 'installation'; app: AppRecord; repos: string[] | undefined; permissions: Record<string, Permission> }
  | { kind: 'job'; repo: string; runId: number; permissions: Record<string, Permission> }
  | { kind: 'user'; account: Account };

/** The account a caller acts as: who GitHub names as the author of what it makes. */
export function actorOf(caller: Caller): Account | undefined {
  switch (caller.kind) {
    case 'installation':
    case 'jwt':
      return caller.app.bot;
    case 'job':
      return GITHUB_ACTIONS_BOT;
    case 'user':
      return caller.account;
    default:
      return undefined;
  }
}

export const GITHUB_ACTIONS_BOT: Account = { login: 'github-actions[bot]', id: 41898282, type: 'Bot' };
/** GitHub Actions as the App that posts a job's check runs. */
export const GITHUB_ACTIONS_APP = { id: 15368, slug: 'github-actions', name: 'GitHub Actions' };
export const DEPENDABOT_BOT: Account = { login: 'dependabot[bot]', id: 49699333, type: 'Bot' };
/** Dependabot as the App that pushes its branches. */
export const DEPENDABOT_APP = { id: 29110, slug: 'dependabot', name: 'Dependabot' };
export const MARTIN: Account = { login: 'mrogan', id: 6206459, type: 'User' };
/** GitHub's own committer of a commit made in the browser or by the API, and of a squash merge. */
export const WEB_FLOW: Account = { login: 'web-flow', id: 19864447, type: 'User' };

/** What each permission a token may hold covers, as GitHub's fine-grained permissions name them. */
export const PERMISSIONS = [
  'actions',
  'administration',
  'checks',
  'contents',
  'deployments',
  'environments',
  'issues',
  'metadata',
  'packages',
  'pages',
  'pull_requests',
  'repository_projects',
  'security_events',
  'statuses',
  'workflows',
  'id_token',
  'attestations',
  'variables',
  'secrets',
] as const;

const HOUR = 3_600_000;

/**
 * Each App's key, made once in a process and kept: making an RSA key costs a good part of a second, and a fake
 * GitHub is made for each test. A key that only ever signs for the fake needs to be no more than a key.
 */
const KEYS = new Map<number, string>();
function keyFor(id: number): string {
  let key = KEYS.get(id);
  if (!key) {
    key = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    }).privateKey as string;
    KEYS.set(id, key);
  }
  return key;
}

interface Held {
  caller: Caller;
  expiresAt: number;
}

/** The tokens held, as plain data: an App's caller names its App by id. */
export type TokensState = {
  token: string;
  expiresAt: number;
  caller: Exclude<Caller, { app: AppRecord }> | (Omit<Extract<Caller, { app: AppRecord }>, 'app'> & { app: number });
}[];

export class Tokens {
  readonly #clock: SimClock;
  readonly #tokens = new Map<string, Held>();
  readonly apps = new Map<number, AppRecord>();
  readonly #installations = new Map<number, AppRecord>();
  #nextInstallation = 100;

  constructor(clock: SimClock) {
    this.#clock = clock;
  }

  /**
   * Registers an App, with a key the fake makes unless one is given (its PEM private key). Its installation covers every
   * repository of the fake.
   */
  registerApp(app: {
    id: number;
    slug: string;
    name?: string;
    clientId?: string;
    privateKey?: string;
    permissions: Record<string, Permission>;
    botId?: number;
  }): AppRecord {
    const privateKey = app.privateKey ?? keyFor(app.id);
    const publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString();
    const record: AppRecord = {
      id: app.id,
      slug: app.slug,
      name: app.name ?? app.slug,
      clientId: app.clientId ?? `Iv23sim${app.id}`,
      publicKey,
      privateKey,
      permissions: { metadata: 'read', ...app.permissions },
      installationId: this.#nextInstallation++,
      bot: { login: `${app.slug}[bot]`, id: app.botId ?? 300_000_000 + app.id, type: 'Bot' },
    };
    this.apps.set(record.id, record);
    this.#installations.set(record.installationId, record);
    return record;
  }

  appBySlug(slug: string): AppRecord | undefined {
    return [...this.apps.values()].find((a) => a.slug === slug);
  }

  installation(id: number): AppRecord | undefined {
    return this.#installations.get(id);
  }

  #issue(caller: Caller, lifetime: number, prefix: string): { token: string; expiresAt: number } {
    const token = `${prefix}_${randomBytes(18).toString('base64url')}`;
    const expiresAt = this.#clock.now() + lifetime;
    this.#tokens.set(token, { caller, expiresAt });
    return { token, expiresAt };
  }

  /** An installation token, narrowed to the repositories named (all the installation covers when none are). */
  installationToken(
    app: AppRecord,
    repos: string[] | undefined,
    permissions?: Record<string, Permission>,
  ): { token: string; expiresAt: number; permissions: Record<string, Permission> } {
    const granted = permissions ? narrow(app.permissions, permissions) : app.permissions;
    const made = this.#issue({ kind: 'installation', app, repos, permissions: granted }, HOUR, 'ghs');
    return { ...made, permissions: granted };
  }

  /**
   * A job's `GITHUB_TOKEN`: what its workflow and job name, on its repository, for six hours at most. A workflow names
   * a permission as `security-events`, the API as `security_events`: either is read.
   */
  jobToken(repo: string, permissions: Record<string, Permission>, runId: number): string {
    const named = Object.fromEntries(
      Object.entries(permissions).map(([name, level]) => [name.replace(/-/g, '_'), level]),
    );
    return this.#issue({ kind: 'job', repo, runId, permissions: { metadata: 'read', ...named } }, 6 * HOUR, 'ghs')
      .token;
  }

  /** A login's token, for a scenario's own acts, good until the run ends. */
  userToken(account: Account): string {
    return this.#issue({ kind: 'user', account }, 365 * 24 * HOUR, account.type === 'Bot' ? 'ghs' : 'gho').token;
  }

  /**
   * Every token held, an App named by its id where a caller has one, for `restore` in a fake whose Apps have the same
   * ids and keys.
   */
  snapshot(): TokensState {
    return [...this.#tokens].map(([token, held]) => ({
      token,
      expiresAt: held.expiresAt,
      caller: 'app' in held.caller ? { ...held.caller, app: held.caller.app.id } : held.caller,
    }));
  }

  /** Puts back the tokens `snapshot` gave, each App's caller its record here. */
  restore(state: TokensState): void {
    this.#tokens.clear();
    for (const { token, expiresAt, caller } of state) {
      const app = 'app' in caller ? this.apps.get(caller.app) : undefined;
      if ('app' in caller && !app) throw new Error(`a token of App ${caller.app}, which this fake does not have`);
      this.#tokens.set(token, { caller: (app ? { ...caller, app } : caller) as Caller, expiresAt });
    }
  }

  /** Takes back one token, as `DELETE /installation/token` does. */
  revoke(token: string): void {
    this.#tokens.delete(token);
  }

  /** Takes back every token a run's jobs hold, as GitHub does when the run ends. */
  revokeRun(runId: number): void {
    for (const [token, held] of this.#tokens) {
      if (held.caller.kind === 'job' && held.caller.runId === runId) this.#tokens.delete(token);
    }
  }

  /**
   * The caller a request's `Authorization` header stands for: no header is anonymous; a token the fake did not make,
   * or one past its time, is a 401 as GitHub answers it.
   */
  callerOf(authorization: string | null): Caller {
    if (!authorization) return { kind: 'anonymous' };
    const [scheme, value = ''] = authorization.split(/\s+/, 2);
    if (/^bearer$/i.test(scheme ?? '') && value.split('.').length === 3)
      return { kind: 'jwt', app: this.#verify(value) };
    if (!/^(token|bearer)$/i.test(scheme ?? '')) throw new Refusal(401, 'Bad credentials');
    const held = this.#tokens.get(value);
    if (!held || held.expiresAt <= this.#clock.now()) throw new Refusal(401, 'Bad credentials');
    return held.caller;
  }

  /** A JSON Web Token as GitHub checks one: signed by an App's key, issued by its ID or Client ID, for ten minutes. */
  #verify(jwt: string): AppRecord {
    const [header, claims, signature] = jwt.split('.') as [string, string, string];
    let parsed: { iss?: unknown; iat?: unknown; exp?: unknown };
    try {
      parsed = JSON.parse(Buffer.from(claims, 'base64url').toString());
    } catch {
      throw new Refusal(401, 'A JSON web token could not be decoded');
    }
    const app = [...this.apps.values()].find((a) => String(a.id) === String(parsed.iss) || a.clientId === parsed.iss);
    if (!app) throw new Refusal(401, "'Issuer' claim ('iss') must be an Integer");
    const signed = createVerify('RSA-SHA256')
      .update(`${header}.${claims}`)
      .verify(app.publicKey, Buffer.from(signature, 'base64url'));
    if (!signed) throw new Refusal(401, 'A JSON web token could not be decoded');
    const now = Math.floor(this.#clock.now() / 1000);
    const iat = Number(parsed.iat);
    const exp = Number(parsed.exp);
    if (!(exp > now) || exp - iat > 600 || iat > now + 60) {
      throw new Refusal(401, "'Expiration time' claim ('exp') is too far in the future");
    }
    return app;
  }
}

/** The permissions asked for, each no more than the App holds; asking for more is GitHub's 422. */
function narrow(held: Record<string, Permission>, asked: Record<string, Permission>): Record<string, Permission> {
  const out: Record<string, Permission> = {};
  const rank = { none: 0, read: 1, write: 2 } as const;
  for (const [name, level] of Object.entries(asked)) {
    if (rank[level] > rank[held[name] ?? 'none']) {
      throw new Refusal(422, `The permissions requested are not granted to this installation.`);
    }
    out[name] = level;
  }
  return { metadata: 'read', ...out };
}

/** What a caller may do with one permission on one repository: none, read or write. */
export function levelOf(caller: Caller, repo: string, permission: string, isPublic: boolean): Permission {
  switch (caller.kind) {
    case 'anonymous':
      return isPublic &&
        ['contents', 'metadata', 'pull_requests', 'issues', 'actions', 'checks', 'statuses'].includes(permission)
        ? 'read'
        : 'none';
    case 'jwt':
      return 'none';
    case 'installation':
      if (caller.repos && !caller.repos.includes(repo) && !caller.repos.includes(repo.split('/')[1] ?? ''))
        return 'none';
      return caller.permissions[permission] ?? (isPublic && permission !== 'security_events' ? 'read' : 'none');
    case 'job': {
      if (caller.repo !== repo) return isPublic ? 'read' : 'none';
      // What a public repository shows anyone, a job's token reads whatever its workflow names: GitHub's real gate
      // reads check runs with no `checks` permission (review.yml's `move` job).
      const named = caller.permissions[permission];
      if (named === 'write' || named === 'read') return named;
      return isPublic && permission !== 'security_events' ? 'read' : 'none';
    }
    case 'user':
      // Martin owns the repositories; anyone else's login is Dependabot's, which writes its own branches and pull
      // requests and reads the rest.
      if (caller.account.login === MARTIN.login) return 'write';
      return ['contents', 'pull_requests', 'issues', 'metadata'].includes(permission) ? 'write' : 'read';
  }
}

/** A permission at least `need`, or GitHub's 403 for an integration, as it words it. */
export function demand(
  caller: Caller,
  repo: string,
  permission: string,
  need: 'read' | 'write',
  isPublic: boolean,
): void {
  const level = levelOf(caller, repo, permission, isPublic);
  if (level === 'write' || (need === 'read' && level === 'read')) return;
  if (caller.kind === 'anonymous')
    throw new Refusal(need === 'write' ? 401 : 404, need === 'write' ? 'Requires authentication' : 'Not Found');
  // GitHub hides a private repository from a caller with no read of it; a public one refuses the write.
  if (need === 'read' && !isPublic) throw new Refusal(404, 'Not Found');
  throw new Refusal(403, 'Resource not accessible by integration');
}
