/**
 * GitHub's filter patterns, as `on.<event>.branches` and `paths` (and their `-ignore`s) match names with them: `*` any
 * run of characters but `/`, `**` any run at all, `?` the character before it once or not at all, `+` once or more,
 * `[…]` one of a class, `\` a special character as itself, and a leading `!` taking back what the patterns before it
 * matched. A name matches a list when the last pattern that matches it is not a negation.
 */

const cache = new Map<string, RegExp>();

/** The pattern as a regular expression over the whole name. */
export function pattern(source: string): RegExp {
  const known = cache.get(source);
  if (known) return known;
  let out = '';
  for (let i = 0; i < source.length; i++) {
    const c = source[i] as string;
    if (c === '\\' && i + 1 < source.length) {
      out += literal(source[++i] as string);
    } else if (c === '*') {
      if (source[i + 1] === '*') {
        i++;
        if (source[i + 1] === '/') {
          i++;
          out += '(?:.*/)?';
        } else out += '.*';
      } else out += '[^/]*';
    } else if (c === '?' || c === '+') {
      out += c;
    } else if (c === '[') {
      const end = source.indexOf(']', i + 1);
      if (end === -1) out += literal(c);
      else {
        out += `[${source.slice(i + 1, end).replace(/\\/g, '\\\\')}]`;
        i = end;
      }
    } else out += literal(c);
  }
  const made = new RegExp(`^${out}$`);
  cache.set(source, made);
  return made;
}

const literal = (c: string) => c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** Whether a name is matched by a list of patterns, a later `!pattern` taking back what an earlier one matched. */
export function matches(patterns: string[], name: string): boolean {
  let matched = false;
  for (const entry of patterns) {
    if (entry.startsWith('!')) {
      if (matched && pattern(entry.slice(1)).test(name)) matched = false;
    } else if (!matched && pattern(entry).test(name)) matched = true;
  }
  return matched;
}

/**
 * Whether a filter and its `-ignore` let a name through: with neither, every name; with the list, a name it matches;
 * with the ignore, a name it does not.
 */
export function passes(name: string, only: string[] | undefined, ignore: string[] | undefined): boolean {
  if (only) return matches(only, name);
  if (ignore) return !matches(ignore, name);
  return true;
}

/**
 * Whether a change of these files passes a `paths` filter and its `-ignore`: with `paths`, when any file matches; with
 * `paths-ignore`, when any file is not ignored. GitHub runs a workflow whatever its filter when it cannot list the
 * change (more than 3,000 files), and the caller passes `undefined` for that.
 */
export function pathsPass(files: string[] | undefined, only: string[] | undefined, ignore: string[] | undefined) {
  if (!only && !ignore) return true;
  if (files === undefined) return true;
  if (only) return files.some((file) => matches(only, file));
  return files.some((file) => !matches(ignore as string[], file));
}
