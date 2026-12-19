/**
 * `actions/upload-artifact` and `actions/download-artifact`, through the simulated GitHub, which keeps each run's
 * artifacts and serves them to the API as GitHub does. An upload holds its files by their paths from the least common
 * ancestor of the paths it was given, so one file is the artifact's file of that name, and it leaves out hidden files
 * unless asked; a download writes an artifact of this run, or of another named by `run-id`, into a folder.
 */
import { createHash, randomInt } from 'node:crypto';
import { existsSync, globSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, matchesGlob, relative, sep } from 'node:path';
import type { ArtifactFile } from '../../ports.ts';
import { ActionFailed, type NativeAction } from '../action.ts';
import { flag, input, lines, local, within } from './inputs.ts';

const MAGIC = /[*?[\]{}]/;

/** The folder of a pattern before its first part with a wildcard. */
const base = (pattern: string) => {
  const parts = pattern.split('/');
  const index = parts.findIndex((part) => MAGIC.test(part));
  return index === -1 ? pattern : parts.slice(0, index).join('/') || '/';
};

/** Every file under a folder, hidden ones included, in name order. */
function walk(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' })
    .map((path) => join(folder, path))
    .filter((path) => statSync(path).isFile())
    .sort();
}

/** The least common ancestor of folders. */
function ancestor(folders: string[]): string {
  const split = folders.map((folder) => folder.split(sep));
  const first = split[0] ?? [];
  let length = first.length;
  for (const parts of split) {
    let same = 0;
    while (same < length && parts[same] === first[same]) same++;
    length = same;
  }
  return first.slice(0, length).join(sep) || sep;
}

const hidden = (root: string, file: string) =>
  relative(root, file)
    .split(sep)
    .some((part) => part.startsWith('.'));

export const upload: NativeAction = {
  inputs: [
    'name',
    'path',
    'if-no-files-found',
    'retention-days',
    'compression-level',
    'overwrite',
    'include-hidden-files',
  ],
  async run(context) {
    const name = input(context, 'name', 'artifact');
    const given = lines(context, 'path');
    if (given.length === 0) throw new ActionFailed('Input required and not supplied: path');
    const ifNone = input(context, 'if-no-files-found', 'warn');
    if (!['warn', 'error', 'ignore'].includes(ifNone)) {
      throw new ActionFailed(
        `Unrecognized if-no-files-found input. Provided: ${ifNone}. Available options: warn, error, ignore`,
      );
    }
    const overwrite = flag(context, 'overwrite', false);
    const includeHidden = flag(context, 'include-hidden-files', false);
    const excludes = given.filter((path) => path.startsWith('!')).map((path) => local(context, path.slice(1)));
    const searchRoots: string[] = [];
    const found = new Set<string>();
    for (const path of given.filter((entry) => !entry.startsWith('!'))) {
      const pattern = local(context, path);
      let files: string[];
      let root: string;
      if (MAGIC.test(path)) {
        root = base(pattern);
        files = globSync(pattern).filter((file) => existsSync(file) && statSync(file).isFile());
      } else if (!existsSync(pattern)) {
        continue;
      } else if (statSync(pattern).isDirectory()) {
        root = pattern;
        files = walk(pattern);
      } else {
        root = dirname(pattern);
        files = [pattern];
      }
      searchRoots.push(root);
      for (const file of files) {
        if (!includeHidden && hidden(root, file)) continue;
        if (excludes.some((exclude) => within(exclude, file) || matchesGlob(file, exclude))) continue;
        found.add(file);
      }
    }
    if (found.size === 0) {
      const message = `No files were found with the provided path: ${given.join('\n')}. No artifacts will be uploaded.`;
      if (ifNone === 'error') throw new ActionFailed(message);
      if (ifNone === 'warn') context.warn(message);
      else context.log(message);
      return {};
    }
    if (context.github.artifact(context.repo, context.runId, name) && !overwrite) {
      throw new ActionFailed(
        `Failed to CreateArtifact: Received non-retryable error: Failed request: (409) Conflict: an artifact with this name already exists on the workflow run`,
      );
    }
    const root = ancestor(searchRoots);
    const files: ArtifactFile[] = [...found].sort().map((file) => ({
      path: relative(root, file).split(sep).join('/'),
      bytes: new Uint8Array(readFileSync(file)),
    }));
    context.github.uploadArtifact(context.runId, name, files);
    const digest = createHash('sha256');
    for (const file of files) digest.update(file.bytes);
    const id = String(randomInt(1, 2 ** 31));
    context.log(`Artifact ${name} has ${files.length} file(s): ${files.map((file) => file.path).join(', ')}.`);
    return {
      'artifact-id': id,
      'artifact-url': `https://github.com/${context.repo}/actions/runs/${context.runId}/artifacts/${id}`,
      'artifact-digest': digest.digest('hex'),
    };
  },
};

export const download: NativeAction = {
  inputs: ['name', 'artifact-ids', 'path', 'pattern', 'merge-multiple', 'github-token', 'repository', 'run-id'],
  async run(context) {
    const name = input(context, 'name');
    if (!name) throw new ActionFailed('the runner downloads an artifact by its name alone: give `name`');
    if (input(context, 'artifact-ids'))
      throw new ActionFailed('the runner downloads an artifact by its name, not `artifact-ids`');
    flag(context, 'merge-multiple', false);
    const repository = input(context, 'repository', context.repo);
    const runText = input(context, 'run-id');
    const runId = runText ? Number(runText) : context.runId;
    if (!Number.isInteger(runId)) throw new ActionFailed(`run-id is not a number: ${runText}`);
    const files = context.github.artifact(repository, runId, name);
    if (!files) throw new ActionFailed(`Unable to download artifact(s): Artifact not found for name: ${name}`);
    const folder = local(context, input(context, 'path', '.'));
    for (const file of files) {
      const to = join(folder, file.path);
      if (!within(folder, to)) throw new ActionFailed(`The artifact's file ${file.path} is outside ${folder}`);
      mkdirSync(dirname(to), { recursive: true });
      writeFileSync(to, file.bytes);
    }
    context.log(`Artifact ${name} downloaded to ${folder}: ${files.map((file) => file.path).join(', ')}.`);
    return { 'download-path': folder };
  },
};
