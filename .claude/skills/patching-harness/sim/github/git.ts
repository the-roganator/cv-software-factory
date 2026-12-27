/**
 * A repository of the fake GitHub, as git holds it: a bare repository on disk, read and written by git's own plumbing,
 * so whatever the API answers about a commit, a tree, a file or a ref is what a process that clones it over `file://`
 * sees.
 *
 * Every commit made here is dated by the simulation's clock, never the real one: its author's and committer's dates are
 * the clock's time, given to git as `GIT_AUTHOR_DATE` and `GIT_COMMITTER_DATE`. A commit, a tree and a blob never
 * change once named, so what is read of one is kept, and so is whatever is worked out from commits named by their sha
 * alone (a merge base, an ancestry, a range, a log, a diff, a merge's tree): nothing can change it. A ref is read from
 * git each time, since a push by another process moves it, and an answer asked by a ref's name is never kept. Git runs
 * synchronously here, holding this process (and the gateway with it) while it runs, so the commits a listing names are
 * read in one `cat-file --batch`, not a process each.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, type Dirent, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SimClock } from '../ports.ts';
import { timedSync } from '../profile.ts';

export interface Person {
  name: string;
  email: string;
  /** Milliseconds since the epoch. */
  date: number;
}

export interface Commit {
  sha: string;
  tree: string;
  parents: string[];
  author: Person;
  committer: Person;
  message: string;
  /** The signature's armour, when the commit carries one (`gpgsig`). */
  signature: string | undefined;
}

export interface TreeEntry {
  mode: string;
  type: 'blob' | 'tree' | 'commit';
  sha: string;
  path: string;
  /** A blob's size in bytes. */
  size?: number;
}

/** A file to write into a tree: its bytes, or null to take it out. */
export interface Change {
  path: string;
  content: Uint8Array | string | null;
  mode?: string;
}

export interface FileChange {
  filename: string;
  status: 'added' | 'removed' | 'modified' | 'renamed' | 'copied' | 'changed' | 'unchanged';
  previous_filename?: string;
  additions: number;
  deletions: number;
  changes: number;
  /** The blob at the head, or the base's for a file taken out. */
  sha: string;
  /** The unified diff of the file's hunks, without its header, as GitHub sends it; none for a binary file. */
  patch?: string;
}

export const ZERO = '0'.repeat(40);

/** Git with nothing of the user's: no global or system configuration, no hooks but the repository's own. */
const BASE_ENV: Record<string, string> = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  LC_ALL: 'C',
};

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tmpdir(), ...BASE_ENV, ...extra };
  return env;
}

export function git(
  args: string[],
  options: { cwd?: string; input?: string | Uint8Array; env?: Record<string, string> } = {},
) {
  return timedSync('git (in this process)', commandOf(args), () =>
    execFileSync('git', args, {
      cwd: options.cwd,
      input: options.input,
      env: cleanEnv(options.env),
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    }),
  );
}

/** Git's command in its arguments, past `--git-dir <dir>` and `-c <setting>`: what the profile counts it as. */
function commandOf(args: string[]): string {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === '--git-dir' || arg === '-c' || arg === '-C') i++;
    else if (!arg.startsWith('-')) return arg;
  }
  return args[0] ?? '';
}

/** Git's date format for its environment: seconds since the epoch and a zone. */
export const gitDate = (ms: number) => `@${Math.floor(ms / 1000)} +0000`;

export class GitRepo {
  readonly dir: string;
  readonly #clock: SimClock;
  readonly #commits = new Map<string, Commit>();
  readonly #trees = new Map<string, TreeEntry[]>();
  readonly #blobs = new Map<string, Buffer>();
  readonly #indexes = new Map<string, Map<string, TreeEntry>>();
  /** What was worked out from commits named by sha alone, by the question and its shas: never different again. */
  readonly #worked = new Map<string, unknown>();
  /** Each object's type, by its sha, once known. */
  readonly #types = new Map<string, string>();

  constructor(dir: string, clock: SimClock) {
    this.dir = dir;
    this.#clock = clock;
  }

  /**
   * Makes the bare repository from a local clone: `main` at the commit `ref` names there (its HEAD unless told), and
   * each of `tags` as the clone has it. Nothing else of the clone comes: its other branches are the real repository's.
   */
  static seed(dir: string, from: string, clock: SimClock, options: { ref?: string; tags?: boolean } = {}): GitRepo {
    git(['init', '--quiet', '--bare', '--initial-branch=main', dir]);
    // What GitHub's own repositories allow a client: any commit fetched by its name, partial clones.
    appendFileSync(
      join(dir, 'config'),
      '[uploadpack]\n\tallowAnySHA1InWant = true\n\tallowReachableSHA1InWant = true\n\tallowFilter = true\n[receive]\n\tadvertisePushOptions = true\n',
    );
    const sha = git(['rev-parse', '--verify', `${options.ref ?? 'HEAD'}^{commit}`], { cwd: from })
      .toString()
      .trim();
    git(['--git-dir', dir, 'fetch', '--quiet', '--no-tags', from, `+${sha}:refs/heads/main`]);
    if (options.tags) git(['--git-dir', dir, 'fetch', '--quiet', from, '+refs/tags/*:refs/tags/*']);
    return new GitRepo(dir, clock);
  }

  run(args: string[], options: { input?: string | Uint8Array; env?: Record<string, string> } = {}): Buffer {
    return git(['--git-dir', this.dir, ...args], options);
  }

  text(args: string[], options: { input?: string | Uint8Array; env?: Record<string, string> } = {}): string {
    return this.run(args, options).toString('utf-8');
  }

  /**
   * A ref's commit, or undefined: a full ref, a branch's name, a tag's, or a sha. A commit's sha, or a full ref to a
   * commit, is read from the repository's files (`#refFiles`); anything else (a short name, a tag to peel, a name git
   * would read another way) is git's `rev-parse`.
   */
  resolve(ref: string): string | undefined {
    if (SHA.test(ref) && this.#isCommit(ref)) return ref;
    if (ref.startsWith('refs/') && !/[\^~:@{}*?[\\ ]|\.\./.test(ref)) {
      const all = this.#refFiles();
      const sha = all?.get(ref);
      if (sha && this.#isCommit(sha)) return sha;
      // No such ref, and none of the names git would read it as in its place (`git help revisions`): none.
      const instead = [
        `refs/${ref}`,
        `refs/tags/${ref}`,
        `refs/heads/${ref}`,
        `refs/remotes/${ref}`,
        `refs/remotes/${ref}/HEAD`,
      ];
      if (all && !sha && !instead.some((name) => all.has(name))) return undefined;
    }
    try {
      return this.text(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim() || undefined;
    } catch {
      return undefined;
    }
  }

  /** Whether an object is a commit itself (a tag is not, though git reads one as the commit it names), kept once known. */
  #isCommit(sha: string): boolean {
    let type = this.#types.get(sha);
    if (type === undefined) {
      try {
        type = this.text(['cat-file', '-t', sha]).trim();
      } catch {
        return false;
      }
      this.#types.set(sha, type);
    }
    return type === 'commit';
  }

  /** Whether an object of any kind is in the repository. */
  has(sha: string): boolean {
    try {
      this.run(['cat-file', '-e', sha]);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Every ref under a prefix (`refs/heads/`), or the ref it names, and those under it, each to the object it names, in
   * the order of their names: as `git for-each-ref <prefix>` lists them, read from the repository's files where it can
   * be (`#refFiles`), and by git where a pattern has a wildcard.
   */
  refs(prefix = 'refs/'): Map<string, string> {
    const all = /[*?[]/.test(prefix) ? undefined : this.#refFiles();
    if (all) {
      const under = prefix.endsWith('/') ? prefix : `${prefix}/`;
      const names = [...all.keys()]
        .filter((name) => name === prefix || name.startsWith(under))
        .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
      return new Map(names.map((name) => [name, all.get(name) as string]));
    }
    const out = new Map<string, string>();
    const text = this.text(['for-each-ref', '--format=%(objectname) %(refname)', prefix]);
    for (const line of text.split('\n')) {
      const [sha, name] = line.split(' ');
      if (sha && name) out.set(name, sha);
    }
    return out;
  }

  /**
   * Every ref under `refs/`, read from the repository's files as git reads them: each loose ref, and `packed-refs` for
   * any not loose. Undefined where a file is not a ref as this reads one (a symbolic ref, one being written), for git
   * itself to read: what git runs synchronously in this process holds it, and the gateway with it, so a ref that can be
   * read from a file is.
   */
  #refFiles(): Map<string, string> | undefined {
    const out = new Map<string, string>();
    let plain = true;
    const walk = (folder: string, name: string) => {
      let entries: Dirent[];
      try {
        entries = readdirSync(folder, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const path = join(folder, entry.name);
        const ref = `${name}/${entry.name}`;
        if (entry.isDirectory()) walk(path, ref);
        else if (entry.name.endsWith('.lock')) plain = false;
        else {
          let text = '';
          try {
            text = readFileSync(path, 'utf-8').trim();
          } catch {
            plain = false;
          }
          if (SHA.test(text)) out.set(ref, text);
          else plain = false;
        }
      }
    };
    walk(join(this.dir, 'refs'), 'refs');
    let packed = '';
    try {
      packed = readFileSync(join(this.dir, 'packed-refs'), 'utf-8');
    } catch {
      // Nothing packed.
    }
    for (const line of packed.split('\n')) {
      const match = /^([0-9a-f]{40}) (refs\/.+)$/.exec(line);
      if (match && !out.has(match[2] as string)) out.set(match[2] as string, match[1] as string);
    }
    return plain ? out : undefined;
  }

  /**
   * Every branch and tag, read from the repository's files rather than by running git: its loose refs, then
   * `packed-refs` for any not loose. What `sync()` asks before every request, so it costs no process.
   */
  branchesAndTags(): Map<string, string> {
    const out = new Map<string, string>();
    const walk = (folder: string, name: string) => {
      let entries: Dirent[];
      try {
        entries = readdirSync(folder, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const path = join(folder, entry.name);
        const ref = `${name}/${entry.name}`;
        if (entry.isDirectory()) walk(path, ref);
        else if (!entry.name.endsWith('.lock')) {
          const text = readFileSync(path, 'utf-8').trim();
          if (/^[0-9a-f]{40}$/.test(text)) out.set(ref, text);
        }
      }
    };
    walk(join(this.dir, 'refs/heads'), 'refs/heads');
    walk(join(this.dir, 'refs/tags'), 'refs/tags');
    let packed = '';
    try {
      packed = readFileSync(join(this.dir, 'packed-refs'), 'utf-8');
    } catch {
      // Nothing packed.
    }
    for (const line of packed.split('\n')) {
      const match = /^([0-9a-f]{40}) (refs\/(?:heads|tags)\/.+)$/.exec(line);
      if (match && !out.has(match[2] as string)) out.set(match[2] as string, match[1] as string);
    }
    return out;
  }

  /** Moves a ref, only from `old` when it is given (a ref that does not exist yet is `ZERO`); false when it had moved. */
  updateRef(ref: string, sha: string, old?: string): boolean {
    try {
      this.run(['update-ref', ref, sha, ...(old === undefined ? [] : [old])]);
      return true;
    } catch {
      return false;
    }
  }

  deleteRef(ref: string): void {
    try {
      this.run(['update-ref', '-d', ref]);
    } catch {
      // Already gone.
    }
  }

  /** A commit by its sha, or the commit an annotated tag names by the tag's: each by the commit's own sha. */
  commit(sha: string): Commit | undefined {
    const kept = this.#commits.get(sha);
    if (kept) return kept;
    // `<sha> commit <size>`, then the commit; `<name> missing` alone where there is none.
    const out = this.text(['cat-file', '--batch'], { input: `${sha}^{commit}\n` });
    const end = out.indexOf('\n');
    const [own = '', type] = out.slice(0, end).split(' ');
    if (type !== 'commit') return undefined;
    const commit = parseCommit(own, out.slice(end + 1, -1));
    if (commit) this.#commits.set(own, commit);
    return commit;
  }

  /**
   * Reads every commit named that is not kept yet in one `git cat-file --batch`, so a listing's commits cost one process
   * and not one each. Only full shas are read so: anything else is read as `commit` is asked it.
   */
  prefetch(shas: readonly string[]): void {
    const wanted = [...new Set(shas)].filter((sha) => SHA.test(sha) && !this.#commits.has(sha));
    if (wanted.length < 2) return;
    const out = this.run(['cat-file', '--batch'], { input: `${wanted.join('\n')}\n` });
    let at = 0;
    for (const sha of wanted) {
      const end = out.indexOf(10, at);
      if (end < 0) break;
      const [name, type, size] = out.subarray(at, end).toString('utf-8').split(' ');
      at = end + 1;
      // `<sha> missing` has no size, and nothing after it.
      if (size === undefined) continue;
      const body = out.subarray(at, at + Number(size)).toString('utf-8');
      at += Number(size) + 1;
      if (name !== sha) continue;
      if (type) this.#types.set(sha, type);
      if (type !== 'commit') continue;
      const commit = parseCommit(sha, body);
      if (commit) this.#commits.set(sha, commit);
    }
  }

  /**
   * An answer worked out from commits named by their shas, kept once worked out. One asked by a ref's name is worked out
   * again each time, and so is one that came of git failing (a commit not here yet, which a push may bring): `work`
   * says so by calling `unsure`.
   */
  #once<T>(key: string, names: readonly (string | undefined)[], work: (unsure: () => void) => T): T {
    if (this.#worked.has(key)) return this.#worked.get(key) as T;
    let sure = names.every((name) => name === undefined || SHA.test(name));
    const answer = work(() => {
      sure = false;
    });
    if (sure) this.#worked.set(key, answer);
    return answer;
  }

  /** A tree's entries: its own, or with `recursive` every blob and tree beneath it, by path. */
  tree(sha: string, recursive = false): TreeEntry[] {
    const key = `${sha}${recursive ? ' r' : ''}`;
    const kept = this.#trees.get(key);
    if (kept) return kept;
    const text = this.text(['ls-tree', '-z', '--long', ...(recursive ? ['-r', '-t'] : []), sha]);
    const entries: TreeEntry[] = [];
    for (const record of text.split('\0')) {
      if (!record) continue;
      const tab = record.indexOf('\t');
      const [mode, type, object, size] = record.slice(0, tab).split(/\s+/) as [
        string,
        TreeEntry['type'],
        string,
        string,
      ];
      entries.push({
        mode,
        type,
        sha: object,
        path: record.slice(tab + 1),
        ...(type === 'blob' && { size: Number(size) }),
      });
    }
    this.#trees.set(key, entries);
    return entries;
  }

  blob(sha: string): Buffer | undefined {
    const kept = this.#blobs.get(sha);
    if (kept) return kept;
    try {
      const bytes = this.run(['cat-file', 'blob', sha]);
      this.#blobs.set(sha, bytes);
      return bytes;
    } catch {
      return undefined;
    }
  }

  /** What a path names at a commit: a file, with its bytes, or a folder, with its entries; undefined when nothing. */
  at(
    commit: string,
    path: string,
  ):
    | { type: 'blob'; entry: TreeEntry; bytes: Buffer }
    | { type: 'tree'; entry: TreeEntry; entries: TreeEntry[] }
    | undefined {
    const tree = this.commit(commit)?.tree;
    if (!tree) return undefined;
    const clean = path.replace(/^\/+|\/+$/g, '');
    const index = this.#index(tree);
    const entry = clean === '' ? { mode: '040000', type: 'tree' as const, sha: tree, path: '' } : index.get(clean);
    if (!entry) return undefined;
    if (entry.type === 'blob') return { type: 'blob', entry, bytes: this.blob(entry.sha) ?? Buffer.alloc(0) };
    if (entry.type !== 'tree') return undefined;
    const prefix = clean === '' ? '' : `${clean}/`;
    const entries = [...index.values()]
      .filter((e) => e.path.startsWith(prefix) && !e.path.slice(prefix.length).includes('/'))
      .map((e) => ({ ...e, path: e.path.slice(prefix.length) }));
    return { type: 'tree', entry, entries };
  }

  /** Every blob and tree beneath a tree, by path: one listing, kept, for every lookup in it. */
  #index(tree: string): Map<string, TreeEntry> {
    let index = this.#indexes.get(tree);
    if (!index) {
      index = new Map(this.tree(tree, true).map((e) => [e.path, e]));
      this.#indexes.set(tree, index);
    }
    return index;
  }

  /** A file's bytes at a commit, or undefined. */
  file(commit: string, path: string): Buffer | undefined {
    const found = this.at(commit, path);
    return found?.type === 'blob' ? found.bytes : undefined;
  }

  writeBlob(content: Uint8Array | string): string {
    return this.text(['hash-object', '-w', '--stdin'], { input: content }).trim();
  }

  /** A tree from a base with changes made: each file written or taken out, as a commit of them would leave it. */
  treeWith(base: string | undefined, changes: Change[]): string {
    const scratch = mkdtempSync(join(tmpdir(), 'sim-index-'));
    const env = { GIT_INDEX_FILE: join(scratch, 'index') };
    try {
      if (base) this.run(['read-tree', base], { env });
      else this.run(['read-tree', '--empty'], { env });
      const lines: string[] = [];
      for (const change of changes) {
        if (change.content === null) lines.push(`0 ${ZERO}\t${change.path}`);
        else lines.push(`${change.mode ?? '100644'} ${this.writeBlob(change.content)}\t${change.path}`);
      }
      if (lines.length) this.run(['update-index', '-z', '--index-info'], { env, input: `${lines.join('\0')}\0` });
      return this.text(['write-tree'], { env }).trim();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  /** A commit of a tree, dated by the clock unless a date is given. Nothing moves to it: the caller moves a ref. */
  commitTree(
    tree: string,
    parents: string[],
    message: string,
    author: { name: string; email: string; date?: number },
    committer: { name: string; email: string; date?: number } = author,
  ): string {
    const now = this.#clock.now();
    return this.text(['commit-tree', tree, ...parents.flatMap((p) => ['-p', p])], {
      input: message,
      env: {
        GIT_AUTHOR_NAME: author.name,
        GIT_AUTHOR_EMAIL: author.email,
        GIT_AUTHOR_DATE: gitDate(author.date ?? now),
        GIT_COMMITTER_NAME: committer.name,
        GIT_COMMITTER_EMAIL: committer.email,
        GIT_COMMITTER_DATE: gitDate(committer.date ?? now),
      },
    }).trim();
  }

  /** The best common ancestor of two commits, or undefined when they share none. */
  mergeBase(a: string, b: string): string | undefined {
    return this.#once(`merge-base ${a} ${b}`, [a, b], (unsure) => {
      try {
        return this.text(['merge-base', a, b]).trim() || undefined;
      } catch (error) {
        // 1: no common ancestor; anything else, git could not read them.
        if (statusOf(error) !== 1) unsure();
        return undefined;
      }
    });
  }

  isAncestor(ancestor: string, of: string): boolean {
    return this.#once(`is-ancestor ${ancestor} ${of}`, [ancestor, of], (unsure) => {
      try {
        this.run(['merge-base', '--is-ancestor', ancestor, of]);
        return true;
      } catch (error) {
        // 1: not an ancestor; anything else, git could not read them.
        if (statusOf(error) !== 1) unsure();
        return false;
      }
    });
  }

  /** The commits reachable from `head` and not from `base`, oldest first. */
  between(base: string | undefined, head: string): readonly string[] {
    return this.#once(`between ${base} ${head}`, [base, head], () => {
      const range = base ? [`${base}..${head}`] : [head];
      const shas = Object.freeze(
        this.text(['rev-list', '--reverse', ...range])
          .split('\n')
          .filter(Boolean),
      );
      this.prefetch(shas);
      return shas;
    });
  }

  /** The commits reachable from one, newest first, at most `limit`, those touching `path` alone when it is given. */
  log(
    head: string,
    options: { limit?: number; path?: string; since?: number; until?: number } = {},
  ): readonly string[] {
    const args = ['rev-list', `--max-count=${options.limit ?? 1000}`];
    if (options.since !== undefined) args.push(`--since=${Math.floor(options.since / 1000)}`);
    if (options.until !== undefined) args.push(`--until=${Math.floor(options.until / 1000)}`);
    args.push(head);
    if (options.path) args.push('--', options.path);
    return this.#once(args.join(' '), [head], () => {
      const shas = Object.freeze(this.text(args).split('\n').filter(Boolean));
      this.prefetch(shas);
      return shas;
    });
  }

  /**
   * The three-way merge of `theirs` onto `ours` from their common ancestor, as a tree, or the paths in conflict. GitHub
   * squashes a pull request so: the change from the base it shares with main, applied to main as it is now.
   */
  mergeTree(ours: string, theirs: string): { tree: string } | { conflicts: readonly string[] } {
    return this.#once(`merge-tree ${ours} ${theirs}`, [ours, theirs], (unsure) => {
      try {
        const out = this.text(['merge-tree', '--write-tree', '--name-only', '--no-messages', ours, theirs]);
        return Object.freeze({ tree: out.split('\n')[0]?.trim() ?? '' });
      } catch (error) {
        // 1: the merge conflicts; anything else, git could not read them.
        if (statusOf(error) !== 1) unsure();
        const stdout = String((error as { stdout?: Buffer }).stdout ?? '');
        const [, ...paths] = stdout.split('\n');
        return Object.freeze({ conflicts: Object.freeze(paths.filter(Boolean)) });
      }
    });
  }

  /** What changed from one commit to another, file by file, as GitHub's compare and pull request files list it. */
  diff(base: string, head: string): readonly Readonly<FileChange>[] {
    return this.#once(`diff ${base} ${head}`, [base, head], () =>
      Object.freeze(this.#diff(base, head).map((file) => Object.freeze(file))),
    );
  }

  #diff(base: string, head: string): FileChange[] {
    const numstat = this.text(['diff-tree', '-r', '-M', '--numstat', '-z', base, head]);
    const raw = this.text(['diff-tree', '-r', '-M', '--raw', '-z', '--abbrev=40', base, head]);
    const counts = new Map<string, { additions: number; deletions: number; binary: boolean }>();
    {
      const parts = numstat.split('\0');
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i] as string;
        if (!part) continue;
        const [add, del, path] = part.split('\t') as [string, string, string];
        let name = path;
        if (path === '') {
          // A rename: the old path and the new follow.
          i += 2;
          name = parts[i] as string;
        }
        counts.set(name, {
          additions: add === '-' ? 0 : Number(add),
          deletions: del === '-' ? 0 : Number(del),
          binary: add === '-',
        });
      }
    }
    const files: FileChange[] = [];
    const parts = raw.split('\0');
    for (let i = 0; i < parts.length; i++) {
      const meta = parts[i] as string;
      if (!meta.startsWith(':')) continue;
      const [, , oldSha, newSha, letter] = meta.slice(1).split(' ') as [string, string, string, string, string];
      const kind = letter[0];
      let filename = parts[++i] as string;
      let previous: string | undefined;
      if (kind === 'R' || kind === 'C') {
        previous = filename;
        filename = parts[++i] as string;
      }
      const count = counts.get(filename) ?? { additions: 0, deletions: 0, binary: false };
      const status: FileChange['status'] =
        kind === 'A'
          ? 'added'
          : kind === 'D'
            ? 'removed'
            : kind === 'R'
              ? 'renamed'
              : kind === 'C'
                ? 'copied'
                : kind === 'T'
                  ? 'changed'
                  : 'modified';
      const file: FileChange = {
        filename,
        status,
        additions: count.additions,
        deletions: count.deletions,
        changes: count.additions + count.deletions,
        sha: kind === 'D' ? oldSha : newSha,
        ...(previous !== undefined && { previous_filename: previous }),
      };
      files.push(file);
    }
    // Every file's hunks from one diff, each found by the path its header names.
    const patches = new Map<string, string>();
    for (const chunk of this.text(['diff', '-M', '--no-color', '--no-ext-diff', base, head])
      .split(/^diff --git /m)
      .slice(1)) {
      const path =
        /^\+\+\+ b\/(.*)$/m.exec(chunk)?.[1] ??
        /^--- a\/(.*)$/m.exec(chunk)?.[1] ??
        /^rename to (.*)$/m.exec(chunk)?.[1];
      const hunk = chunk.search(/^@@/m);
      if (path !== undefined && hunk >= 0 && !patches.has(path))
        patches.set(path, chunk.slice(hunk).replace(/\n$/, ''));
    }
    for (const file of files) {
      const patch = patches.get(file.filename);
      if (patch !== undefined && !(counts.get(file.filename)?.binary ?? false)) file.patch = patch;
    }
    return files;
  }
}

function person(value: string): Person {
  const match = /^(.*) <(.*)> (\d+) ([+-]\d{4})$/.exec(value);
  if (!match) return { name: value, email: '', date: 0 };
  return { name: match[1] as string, email: match[2] as string, date: Number(match[3]) * 1000 };
}

/** A failed git's exit status. */
const statusOf = (error: unknown) => (error as { status?: number | null }).status;

/** A full sha: a name of an object that never changes. */
const SHA = /^[0-9a-f]{40}$/;

/** A commit's own text read: its tree, parents, author, committer, signature and message. */
function parseCommit(sha: string, raw: string): Commit | undefined {
  const split = raw.indexOf('\n\n');
  const head = raw.slice(0, split);
  const message = raw.slice(split + 2);
  const parents: string[] = [];
  let tree = '';
  let author: Person | undefined;
  let committer: Person | undefined;
  let signature: string | undefined;
  const lines = head.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const space = line.indexOf(' ');
    const key = line.slice(0, space);
    const value = line.slice(space + 1);
    if (key === 'tree') tree = value;
    else if (key === 'parent') parents.push(value);
    else if (key === 'author') author = person(value);
    else if (key === 'committer') committer = person(value);
    else if (key === 'gpgsig') {
      const armour = [value];
      while (lines[i + 1]?.startsWith(' ')) armour.push((lines[++i] as string).slice(1));
      signature = armour.join('\n');
    }
  }
  if (!author || !committer) return undefined;
  return { sha, tree, parents, author, committer, message, signature };
}
