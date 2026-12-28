/**
 * `github/codeql-action/upload-sarif`, through the simulated GitHub's code scanning: a SARIF file, or a folder's
 * `*.sarif` files with their runs combined into one upload, sent for the commit and ref the step names (the run's when
 * it names none), which the simulated GitHub turns into analyses and the alerts they open and fix. Its `sarif-id` is
 * the id that GitHub lists the upload's analyses by.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ActionFailed, type NativeAction } from '../action.ts';
import { input, local } from './inputs.ts';

interface Sarif {
  version?: string;
  $schema?: string;
  runs: unknown[];
}

const read = (file: string): Sarif => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new ActionFailed(`Invalid SARIF. JSON syntax error in ${file}: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as Sarif).runs)) {
    throw new ActionFailed(`Invalid SARIF in ${file}: it has no runs`);
  }
  return parsed as Sarif;
};

export const uploadSarif: NativeAction = {
  inputs: ['sarif_file', 'checkout_path', 'ref', 'sha', 'token', 'matrix', 'category', 'wait-for-processing'],
  async run(context) {
    const given = input(context, 'sarif_file', '../results');
    const path = local(context, given);
    if (!existsSync(path)) throw new ActionFailed(`Path does not exist: ${given}`);
    let sarif: Sarif;
    if (statSync(path).isDirectory()) {
      const files = readdirSync(path)
        .filter((name) => name.endsWith('.sarif'))
        .sort()
        .map((name) => join(path, name));
      if (files.length === 0) throw new ActionFailed(`No SARIF files found to upload in "${path}".`);
      const all = files.map(read);
      sarif = { ...all[0], runs: all.flatMap((one) => one.runs) };
    } else sarif = read(path);
    const category = input(context, 'category');
    const commitSha = input(context, 'sha', context.sha);
    const ref = input(context, 'ref', context.ref);
    const id = context.github.uploadSarif(
      context.repo,
      category ? { commitSha, ref, sarif, category } : { commitSha, ref, sarif },
    );
    context.log(`Uploaded ${sarif.runs.length} run(s) of SARIF for ${commitSha} on ${ref}.`);
    return { 'sarif-id': id };
  },
};
