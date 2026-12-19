/**
 * What the native actions share in reading their inputs, as `@actions/core` reads them: a boolean as YAML 1.2's core
 * schema writes one, a multi-line list with its blank lines dropped, a path with `~` the job's home and anything
 * relative taken from the workspace.
 */
import { isAbsolute, join, relative, resolve } from 'node:path';
import { type ActionContext, ActionFailed } from '../action.ts';

/** An input, trimmed; the fallback when it is not given or empty. */
export function input(context: ActionContext, name: string, fallback = ''): string {
  const value = context.inputs[name]?.trim();
  return value === undefined || value === '' ? fallback : value;
}

/** A boolean input, as `core.getBooleanInput` reads one: anything but its six spellings fails the step. */
export function flag(context: ActionContext, name: string, fallback: boolean): boolean {
  const value = input(context, name);
  if (value === '') return fallback;
  if (['true', 'True', 'TRUE'].includes(value)) return true;
  if (['false', 'False', 'FALSE'].includes(value)) return false;
  throw new ActionFailed(`Input does not meet YAML 1.2 "Core Schema" specification: ${name}`);
}

/** A multi-line input's lines, each trimmed, the blank ones dropped. */
export function lines(context: ActionContext, name: string): string[] {
  return (context.inputs[name] ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/** A path as the job's steps would mean it: `~` the job's home, a relative one from the workspace. */
export function local(context: ActionContext, path: string): string {
  if (path === '~') return context.home;
  if (path.startsWith('~/')) return join(context.home, path.slice(2));
  return isAbsolute(path) ? resolve(path) : resolve(context.workspace, path);
}

/** Whether a path is the folder or under it. */
export function within(folder: string, path: string): boolean {
  const between = relative(folder, path);
  return between === '' || (!between.startsWith('..') && !isAbsolute(between));
}
