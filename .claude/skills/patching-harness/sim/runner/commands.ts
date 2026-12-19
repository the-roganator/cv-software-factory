/**
 * What a step says to the runner, as GitHub's runner reads it: the workflow commands it prints (`::error::`,
 * `::warning::`, `::notice::`, `::add-mask::`, `::group::`, `::endgroup::`, `::debug::`, `::stop-commands::`), and the
 * files it writes (`GITHUB_OUTPUT`, `GITHUB_ENV`, `GITHUB_PATH`), in their `name=value` and `name<<DELIMITER` forms.
 */

export interface Annotation {
  level: 'failure' | 'warning' | 'notice';
  message: string;
  properties: Record<string, string>;
}

/** What one line of a step's output did. */
export type Said =
  | { kind: 'annotation'; annotation: Annotation; line: string }
  | { kind: 'mask'; value: string }
  | { kind: 'log'; line: string }
  | { kind: 'refused'; line: string; why: string };

const LEVELS = { error: 'failure', warning: 'warning', notice: 'notice' } as const;

/** Undoes GitHub's escapes in a command's data (`%25`, `%0D`, `%0A`) and its properties (`%3A`, `%2C` too). */
const decode = (text: string, property = false) => {
  let out = text.replace(/%0D/gi, '\r').replace(/%0A/gi, '\n');
  if (property) out = out.replace(/%3A/gi, ':').replace(/%2C/gi, ',');
  return out.replace(/%25/g, '%');
};

/** Reads a step's output line by line, as the runner does: a command line is acted on and not logged as itself. */
export class CommandReader {
  private stopToken: string | undefined;

  read(line: string): Said {
    const match = /^::([a-zA-Z-]+)(?: ([^:]*))?::(.*)$/.exec(line.trimStart());
    if (!match) return { kind: 'log', line };
    const [, command = '', props = '', data = ''] = match;
    if (this.stopToken !== undefined) {
      if (command === this.stopToken) this.stopToken = undefined;
      return { kind: 'log', line };
    }
    const properties: Record<string, string> = {};
    for (const part of props ? props.split(',') : []) {
      const at = part.indexOf('=');
      if (at > 0) properties[part.slice(0, at).trim()] = decode(part.slice(at + 1), true);
    }
    const message = decode(data);
    switch (command) {
      case 'error':
      case 'warning':
      case 'notice': {
        const where = properties.file ? `${properties.file}${properties.line ? `:${properties.line}` : ''}: ` : '';
        return {
          kind: 'annotation',
          annotation: { level: LEVELS[command], message, properties },
          line: `${command === 'error' ? 'Error' : command === 'warning' ? 'Warning' : 'Notice'}: ${where}${message}`,
        };
      }
      case 'add-mask':
        return { kind: 'mask', value: message };
      case 'group':
        return { kind: 'log', line: `##[group]${message}` };
      case 'endgroup':
        return { kind: 'log', line: '##[endgroup]' };
      case 'debug':
        return { kind: 'log', line: `##[debug]${message}` };
      case 'stop-commands':
        this.stopToken = message;
        return { kind: 'log', line };
      case 'set-output':
      case 'save-state':
      case 'set-env':
      case 'add-path':
        return { kind: 'refused', line, why: `the \`${command}\` command is disabled, as on GitHub: write the file` };
      default:
        return { kind: 'log', line };
    }
  }
}

/** The `name=value` and `name<<DELIMITER` pairs of a `GITHUB_OUTPUT` or `GITHUB_ENV` file. */
export function readPairs(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    if (line === '') continue;
    const heredoc = /^([^=<]+)<<(.+)$/.exec(line);
    const equals = line.indexOf('=');
    if (heredoc && (equals === -1 || equals > line.indexOf('<<'))) {
      const [, name = '', delimiter = ''] = heredoc;
      const value: string[] = [];
      let closed = false;
      for (i++; i < lines.length; i++) {
        if (lines[i] === delimiter) {
          closed = true;
          break;
        }
        value.push(lines[i] as string);
      }
      if (!closed) throw new Error(`the value of ${name} is never closed by ${delimiter}`);
      out.set(name, value.join('\n'));
    } else if (equals > 0) {
      out.set(line.slice(0, equals), line.slice(equals + 1));
    } else throw new Error(`\`${line}\` is neither name=value nor name<<DELIMITER`);
  }
  return out;
}

/** The folders a `GITHUB_PATH` file adds, in the file's order: each is put first on `PATH`, so the last leads. */
export function readPath(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/** A log line with every masked value put out of sight, as GitHub's log shows it. */
export function mask(line: string, values: Iterable<string>): string {
  let out = line;
  for (const value of values) {
    if (value.length < 2) continue;
    for (const part of value.split(/\r?\n/)) if (part.length >= 2) out = out.split(part).join('***');
  }
  return out;
}
