/**
 * What the review gate's scripts and the scan's own load when they run: scripts/moves.ts, scripts/pins.ts,
 * scripts/review-gate.ts and the scan's deadlines.ts, and every module they import, import nothing but Node's own
 * modules and files of this repository, by a path written out. So each runs from a checkout with nothing installed,
 * and what it runs is what `main` holds.
 *
 * The imports are read from TypeScript's own syntax tree of each file, never from its text, and followed from the
 * four scripts. Along the way, each of these fails the test, which names the file and the imports that lead to it:
 *
 * - an import, a re-export, an `import()` or a `require()` of anything but a `node:` module (or a builtin by its bare
 *   name) or a relative path to a TypeScript file that is there, in the repository, and under no `node_modules`;
 * - an `import()` or a `require()` of anything but a text written out;
 * - `node:module`, and the names a module is loaded by without an import: `createRequire`, `getBuiltinModule`,
 *   `registerHooks`;
 * - what runs code from a text or a file with no import at all: `node:vm`, `node:worker_threads`, and the names `eval`,
 *   `Function` as a constructor, `dlopen` and `binding`.
 *
 * `import type` and `export type` are left out, as Node erases them. `import { type A } from` is not: Node keeps the
 * import, and loads the module.
 *
 * Every file found so is one `.github/CODEOWNERS` gives Martin, read as the review gate reads it
 * (scripts/review-routing.ts): what decides a move changes only with his approval, and a module one of the four
 * comes to import fails the test until it has an owner.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  isCallExpression,
  isElementAccessExpression,
  isExportDeclaration,
  isExternalModuleReference,
  isIdentifier,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isNewExpression,
  isNoSubstitutionTemplateLiteral,
  isParenthesizedExpression,
  isStringLiteral,
  type Node,
  type SourceFile,
  SyntaxKind,
} from 'typescript/unstable/ast';
import { API } from 'typescript/unstable/sync';
import { afterAll, describe, expect, it } from 'vitest';
import { codeOwners, martinsRule } from './review-routing.ts';

const ROOT = resolve(import.meta.dirname, '..');
const ENTRIES = [
  'scripts/moves.ts',
  'scripts/pins.ts',
  'scripts/review-gate.ts',
  'apps/factory/src/vulnerabilities/deadlines.ts',
];

/** The names a module is loaded by with no import statement to read. */
const LOADERS = new Set(['createRequire', 'getBuiltinModule', 'registerHooks']);
/** The names code is run by from a text, or from a file Node does not import. */
const RUNNERS = new Set(['eval', 'dlopen', 'binding']);
/** Node's own modules that run code from a text or a file. */
const RUNNING = new Set(['vm', 'worker_threads']);

/** What one file imports when it runs: each specifier written out, and each thing in it the rule refuses outright. */
function importsOf(file: SourceFile): { specifiers: string[]; refused: string[] } {
  const specifiers: string[] = [];
  const refused: string[] = [];
  const written = (node: Node | undefined): string | undefined =>
    node && (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined;
  const visit = (node: Node): void => {
    if (isImportDeclaration(node)) {
      // `import type …` is erased; `import { type A } from` and `import '…'` are not.
      if (node.importClause?.phaseModifier !== SyntaxKind.TypeKeyword)
        specifiers.push(written(node.moduleSpecifier) ?? '');
      return;
    }
    if (isExportDeclaration(node)) {
      if (node.moduleSpecifier && !node.isTypeOnly) specifiers.push(written(node.moduleSpecifier) ?? '');
      return;
    }
    if (isImportEqualsDeclaration(node)) {
      if (!node.isTypeOnly && isExternalModuleReference(node.moduleReference))
        refused.push('loads a module by `import = require()`');
      return;
    }
    if (isCallExpression(node)) {
      const callee = node.expression;
      const dynamic = callee.kind === SyntaxKind.ImportKeyword;
      if (dynamic || (isIdentifier(callee) && callee.text === 'require')) {
        const specifier = node.arguments.length === 1 ? written(node.arguments[0]) : undefined;
        if (specifier === undefined)
          refused.push(`calls \`${dynamic ? 'import' : 'require'}()\` with something other than a text written out`);
        else specifiers.push(specifier);
      }
    }
    if (
      (isIdentifier(node) || isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) &&
      LOADERS.has(node.text)
    )
      refused.push(`names \`${node.text}\`, which loads a module with no import`);
    // By its name, or by its name as text in brackets (`process['binding']`): a text elsewhere is a word, as yq's
    // `eval` is.
    const named = isIdentifier(node)
      ? node.text
      : isElementAccessExpression(node)
        ? written(node.argumentExpression)
        : '';
    if (named && RUNNERS.has(named)) refused.push(`names \`${named}\`, which runs code no import names`);
    // `Function` made or called, in brackets or not: as a type's name it is neither.
    if (isNewExpression(node) || isCallExpression(node)) {
      let made = node.expression;
      while (isParenthesizedExpression(made)) made = made.expression;
      if (isIdentifier(made) && made.text === 'Function')
        refused.push('makes a function from a text, which runs code no import names');
    }
    node.forEachChild(visit);
  };
  file.forEachChild(visit);
  return { specifiers, refused };
}

/** Where a specifier leads from a file: Node's own module, a file to follow, or why it is neither. */
function leadsTo(
  root: string,
  from: string,
  specifier: string,
): { builtin: true } | { file: string } | { why: string } {
  const name = specifier.startsWith('node:') ? specifier.slice(5) : specifier;
  if (name === 'module') return { why: 'is `node:module`, which loads a module with no import' };
  if (RUNNING.has(name)) return { why: `is \`node:${name}\`, which runs code no import names` };
  if (specifier.startsWith('node:') || builtinModules.includes(specifier)) return { builtin: true };
  if (!specifier.startsWith('./') && !specifier.startsWith('../'))
    return { why: 'is neither a `node:` module nor a relative path' };
  const file = resolve(dirname(from), specifier);
  if (!existsSync(file) || !statSync(file).isFile()) return { why: 'is a path to no file' };
  const inside = (path: string) => !relative(root, path).startsWith('..') && !path.split(sep).includes('node_modules');
  if (!inside(file) || !inside(realpathSync(file)))
    return { why: 'leads out of the repository, or into `node_modules`' };
  if (!file.endsWith('.ts')) return { why: 'is no TypeScript file, whose imports this can read' };
  return { file };
}

/**
 * The files the entries load when they run, each with the imports that lead to it from its entry, and everything on
 * the way that breaks the rule: see the module's comment. `source` gives a file's syntax tree, or nothing for a file
 * TypeScript's project does not hold.
 */
function closure(root: string, entries: readonly string[], source: (file: string) => SourceFile | undefined) {
  const chains = new Map<string, string[]>(entries.map((entry) => [resolve(root, entry), [entry]]));
  const broken: string[] = [];
  const queue = [...chains.keys()];
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    const chain = chains.get(file) as string[];
    const says = (what: string) => broken.push(`${relative(root, file as string)} ${what} (${chain.join(' → ')})`);
    const tree = source(file);
    if (!tree) {
      says('is in no project TypeScript reads, so its imports cannot be read');
      continue;
    }
    const { specifiers, refused } = importsOf(tree);
    for (const each of refused) says(each);
    for (const specifier of specifiers) {
      const to = leadsTo(root, file, specifier);
      if ('why' in to) says(`imports '${specifier}', which ${to.why}`);
      else if ('file' in to && !chains.has(to.file)) {
        chains.set(to.file, [...chain, relative(root, to.file)]);
        queue.push(to.file);
      }
    }
  }
  return { files: [...chains.keys()].map((file) => relative(root, file)).sort(), broken };
}

/** The files a CODEOWNERS text gives Martin none of, as the review gate reads it: the last rule that matches says. */
function unowned(files: readonly string[], codeowners: string): string[] {
  const rules = codeOwners(codeowners);
  return files.filter((file) => !martinsRule(rules, file));
}

/** TypeScript, asked for the syntax trees of a project's files: the repository's, or a fixture's. */
const typescript = new API({ cwd: ROOT });
afterAll(() => typescript.close());
function sourcesOf(root: string): (file: string) => SourceFile | undefined {
  const config = join(root, 'tsconfig.json');
  const project = typescript.updateSnapshot({ openProject: config }).getProject(config);
  return (file) => project?.program.getSourceFile(file);
}

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});
const scratchDir = (name: string) => {
  // Its real path: TypeScript names a file by it.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), name)));
  scratch.push(dir);
  return dir;
};

/** A small project of its own, with `entry.ts` and whatever else, and what following `entry.ts` finds broken in it. */
function brokenIn(files: Record<string, string>): string[] {
  const root = scratchDir('imports-');
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { noEmit: true }, include: ['.'] }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return closure(root, ['entry.ts'], sourcesOf(root)).broken;
}

describe('the review gate’s scripts load Node’s own modules and this repository’s files, and nothing else', () => {
  const real = closure(ROOT, ENTRIES, sourcesOf(ROOT));

  it('holds for scripts/moves.ts, scripts/pins.ts and scripts/review-gate.ts, and everything they import', () => {
    expect(real.broken).toEqual([]);
    // The walk went somewhere: the modules the four are known to load are among those it read.
    expect(real.files).toEqual(
      expect.arrayContaining([
        ...ENTRIES,
        'scripts/scan-key.ts',
        'scripts/move.ts',
        'apps/runner/src/pins.ts',
        'apps/factory/src/vulnerabilities/read-moves.ts',
        'policy/vulnerabilities.ts',
      ]),
    );
  });

  it('finds every file they load owned in CODEOWNERS, as the review gate reads it', () => {
    expect(unowned(real.files, readFileSync(join(ROOT, '.github/CODEOWNERS'), 'utf-8'))).toEqual([]);
  });

  it('names a file CODEOWNERS leaves out, gives to no one, or gives to another', () => {
    const files = ['scripts/moves.ts', 'apps/factory/src/github/made.ts', 'apps/factory/src/patching/move-of.ts'];
    const owners = '/scripts/moves.ts @mrogan\n/apps/factory/src/github/ @mrogan\n';
    expect(unowned(files, owners)).toEqual(['apps/factory/src/patching/move-of.ts']);
    expect(unowned(files, `${owners}/apps/factory/src/patching/move-of.ts @mrogan\n`)).toEqual([]);
    // The last rule that matches a path says who owns it.
    expect(unowned(files.slice(0, 2), `${owners}/apps/factory/src/github/made.ts\n`)).toEqual([
      'apps/factory/src/github/made.ts',
    ]);
    expect(unowned(files, `${owners}/scripts/ @someone-else\n`)).toEqual([
      'scripts/moves.ts',
      'apps/factory/src/patching/move-of.ts',
    ]);
  });

  it('runs scripts/moves.ts and scripts/pins.ts as far as their own usage from a copy with nothing installed', () => {
    // The files the walk found, and each `package.json` above one, which says how Node reads it: no `node_modules`.
    const copy = scratchDir('uninstalled-');
    const manifests = real.files.flatMap((file) => {
      const above = file.split('/').slice(0, -1);
      return above.map((_, depth) => join(...above.slice(0, depth), 'package.json'));
    });
    for (const file of new Set([...real.files, ...manifests, 'package.json']))
      if (existsSync(join(ROOT, file))) cpSync(join(ROOT, file), join(copy, file));
    const run = (...args: string[]) =>
      spawnSync(process.execPath, args, { cwd: copy, env: { PATH: process.env.PATH }, encoding: 'utf-8' });
    const pins = run('scripts/pins.ts');
    expect(pins.stderr).toBe('Usage: node scripts/pins.ts <moves.json> <state.sealed> <checkout> <out>\n');
    expect(pins.status).toBe(2);
    const moves = run('scripts/moves.ts', '--print');
    expect(moves.stderr).toContain('usage: review-gate.ts --print [--as-app] <owner/name> <number>');
    expect(moves.stderr).not.toContain('ERR_MODULE_NOT_FOUND');
    expect(moves.status).toBe(1);
  });

  it('follows an import to the file it names, and reads that one too', () => {
    expect(
      brokenIn({
        'entry.ts': "import { readFileSync } from 'node:fs';\nimport { a } from './lib/a.ts';\nvoid [readFileSync, a];",
        'lib/a.ts': "export { b as a } from './b.ts';",
        'lib/b.ts': "import zod from 'zod';\nexport const b = zod;",
      }),
    ).toEqual([
      "lib/b.ts imports 'zod', which is neither a `node:` module nor a relative path (entry.ts → lib/a.ts → lib/b.ts)",
    ]);
  });

  it('takes a builtin by its bare name, and an import or a re-export of types alone, which Node erases', () => {
    expect(
      brokenIn({
        'entry.ts': [
          "import { join } from 'path';",
          "import type { Schema } from 'zod';",
          "export type { Other } from 'zod';",
          "import type { Missing } from './nowhere.ts';",
          'export const said = (schema: Schema) => join(String(schema));',
        ].join('\n'),
      }),
    ).toEqual([]);
  });

  it.each([
    ['a package', "import { z } from 'zod';", "imports 'zod', which is neither a `node:` module nor a relative path"],
    ['a package for its effect', "import 'zod';", "imports 'zod', which is neither"],
    ['a workspace package', "import { x } from '@software-factory/events';", "imports '@software-factory/events'"],
    ['a package among types', "import { type Schema } from 'zod';", "imports 'zod'"],
    ['a package as a namespace', "import * as z from 'zod';", "imports 'zod'"],
    ['a package re-exported', "export * from 'zod';", "imports 'zod'"],
    ['a package re-exported by name', "export { z } from 'zod';", "imports 'zod'"],
    ['a package imported later', "export const z = () => import('zod');", "imports 'zod'"],
    ['a package required', "export const z = () => require('zod');", "imports 'zod'"],
    ['a file that is not there', "import { a } from './gone.ts';", "imports './gone.ts', which is a path to no file"],
    ['a folder', "import { a } from './lib';", "imports './lib', which is a path to no file"],
    ['an absolute path', "import { a } from '/etc/hosts';", 'which is neither'],
    ['a file URL', "import { a } from 'file:///etc/hosts';", 'which is neither'],
    ['code as data', "import 'data:text/javascript,1';", 'which is neither'],
    ['a path out of the repository', "import { a } from '../outside.ts';", "imports '../outside.ts', which"],
    ['a file under node_modules', "import { a } from '../node_modules/dep/index.ts';", 'or into `node_modules`'],
    ['a file that is not TypeScript', "import data from './data.json' with { type: 'json' };", 'is no TypeScript'],
    ['an import of a name worked out', 'export const z = (name: string) => import(name);', 'calls `import()` with'],
    ['an import of a text put together', "export const z = (n: string) => import('./lib/' + n);", 'calls `import()`'],
    ['a require of a name worked out', 'export const z = (name: string) => require(name);', 'calls `require()` with'],
    ['node:module', "import { builtinModules } from 'node:module';", 'is `node:module`'],
    ['module, bare', "import module from 'module';", 'is `node:module`'],
    ['createRequire', 'export const z = (m: object) => m.createRequire;', 'names `createRequire`'],
    ['a builtin by its name', "export const z = () => process.getBuiltinModule('fs');", 'names `getBuiltinModule`'],
    ['a builtin by its name, as text', "export const z = (p: object) => p['getBuiltinModule' as never];", 'names `get'],
    ['a hook on loading', 'export const z = (m: object) => m.registerHooks;', 'names `regist'],
    ['node:vm', "import { runInThisContext } from 'node:vm';", 'is `node:vm`'],
    ['a worker', "import { Worker } from 'node:worker_threads';", 'is `node:worker_threads`'],
    ['eval', 'export const z = (text: string) => eval(text);', 'names `eval`'],
    [
      'a function made from a text',
      'export const z = (text: string) => new Function(text);',
      'makes a function from a text',
    ],
    ['a native module', 'export const z = (p: NodeJS.Process) => p.dlopen;', 'names `dlopen`'],
    [
      'eval, by its name as text',
      "export const z = (text: string) => (globalThis as never)['eval'](text);",
      'names `eval`',
    ],
    [
      'a function called from a text',
      'export const z = (text: string) => Function(text)();',
      'makes a function from a text',
    ],
    [
      'a function made in brackets',
      'export const z = (text: string) => new (Function)(text);',
      'makes a function from a text',
    ],
    ['an internal binding', 'export const z = (p: NodeJS.Process) => p.binding;', 'names `binding`'],
  ])('refuses %s', (_, line, why) => {
    const broken = brokenIn({
      'entry.ts': "import './lib/a.ts';",
      'lib/a.ts': line,
      'lib/data.json': '{}',
      'node_modules/dep/index.ts': 'export const a = 1;',
    });
    expect(broken).toHaveLength(1);
    expect(broken[0]).toContain(why);
    expect(broken[0]).toMatch(/^lib\/a\.ts /);
    expect(broken[0]).toMatch(/\(entry\.ts → lib\/a\.ts\)$/);
  });

  it('refuses a path that leads out through a link', () => {
    const outside = scratchDir('outside-');
    writeFileSync(join(outside, 'a.ts'), 'export const a = 1;');
    const root = scratchDir('imports-');
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { noEmit: true }, include: ['.'] }));
    writeFileSync(join(root, 'entry.ts'), "import { a } from './linked/a.ts';\nvoid a;");
    execFileSync('ln', ['-s', outside, join(root, 'linked')]);
    expect(closure(root, ['entry.ts'], sourcesOf(root)).broken).toEqual([
      "entry.ts imports './linked/a.ts', which leads out of the repository, or into `node_modules` (entry.ts)",
    ]);
  });

  it('refuses a file TypeScript’s project does not hold, whose imports it could not read', () => {
    const root = scratchDir('imports-');
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { noEmit: true }, include: ['src'] }));
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'entry.ts'), 'export {};');
    expect(closure(root, ['entry.ts'], sourcesOf(root)).broken).toEqual([
      'entry.ts is in no project TypeScript reads, so its imports cannot be read (entry.ts)',
    ]);
  });
});
