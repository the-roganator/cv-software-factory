/**
 * `jdx/mise-action`, which installs nothing here: the job's `PATH` already holds the Mac's own mise tools at the
 * baseline's versions, and the action puts before them those the checkout it works in pins, as a merged move of a tool
 * leaves it; a version the Mac lacks stays the baseline's. It checks that each tool it is asked to install is there, and
 * names the binary each step will run. A tool the Mac's mise lacks at both fails the step, naming it, rather than
 * letting a later step find another of that name or none.
 */
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { ActionFailed, type NativeAction } from '../action.ts';
import { macTools } from '../environment.ts';
import { input } from './inputs.ts';

/** The first executable of that name on a `PATH`, or undefined. */
export function which(name: string, path: string): string | undefined {
  for (const folder of path.split(':').filter(Boolean)) {
    const candidate = join(folder, name);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return undefined;
}

/** A tool as `install_args` names one: `node`, `pnpm@12`, `aqua:owner/tool@1` (the binary's name is the last part). */
const binary = (argument: string) => {
  const name = argument.replace(/@.*$/, '');
  return name
    .replace(/^[a-z]+:/, '')
    .split('/')
    .pop() as string;
};

export const mise: NativeAction = {
  inputs: [
    'version',
    'sha256',
    'mise_toml',
    'tool_versions',
    'install',
    'install_args',
    'install_dir',
    'cache',
    'cache_save',
    'cache_key',
    'cache_key_prefix',
    'experimental',
    'log_level',
    'working_directory',
    'reshim',
    'github_token',
    'env',
    'fetch_from_github',
    'mise_dir',
    'add_shims_to_path',
  ],
  async run(context) {
    const tools = input(context, 'install_args')
      .split(/\s+/)
      .filter((tool) => tool && !tool.startsWith('-'));
    const checkout = resolve(context.workspace, input(context, 'working_directory', '.'));
    const pinned = existsSync(join(checkout, 'mise.toml')) ? macTools(checkout) : [];
    context.addPaths(pinned);
    const path = [...pinned, context.path].join(delimiter);
    const missing: string[] = [];
    for (const tool of tools) {
      const found = which(binary(tool), path);
      if (found) context.log(`${tool}: ${found}, the Mac's own; nothing installed.`);
      else missing.push(binary(tool));
    }
    if (missing.length > 0) {
      throw new ActionFailed(
        `the Mac's mise has no ${missing.join(', ')} on PATH: run mise install in the baseline's checkout`,
      );
    }
    if (tools.length === 0) context.log("Nothing named to install: the Mac's mise tools are on PATH.");
    return { 'cache-hit': 'false' };
  },
};
