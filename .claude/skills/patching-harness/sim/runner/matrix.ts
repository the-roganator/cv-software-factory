/**
 * A job's `strategy.matrix`, expanded into its combinations as GitHub expands it: the product of its lists, first key
 * outermost, less each combination an `exclude` entry matches, and then each `include` entry added to every
 * combination it can join without changing one of the matrix's own values, or, where it joins none, made a
 * combination of its own.
 */

export type Combination = Record<string, unknown>;

/** The combinations, in GitHub's order. A matrix of `include` alone is its entries. */
export function expand(matrix: unknown): Combination[] {
  if (matrix === null || typeof matrix !== 'object' || Array.isArray(matrix)) {
    throw new Error('a matrix is a mapping of lists, with `include` and `exclude`');
  }
  const { include, exclude, ...lists } = matrix as Record<string, unknown>;
  const keys = Object.keys(lists);
  let combinations: Combination[] = keys.length > 0 ? [{}] : [];
  for (const key of keys) {
    const values = lists[key];
    if (!Array.isArray(values)) throw new Error(`the matrix's \`${key}\` is not a list`);
    combinations = combinations.flatMap((combination) => values.map((value) => ({ ...combination, [key]: value })));
  }
  for (const entry of list(exclude, 'exclude')) {
    combinations = combinations.filter((combination) => !partOf(entry, combination));
  }
  const originals = combinations.map((combination) => ({ ...combination }));
  const extra: Combination[] = [];
  for (const entry of list(include, 'include')) {
    let joined = false;
    combinations.forEach((combination, index) => {
      const original = originals[index] as Combination;
      const clashes = Object.entries(entry).some(([key, value]) => key in original && !same(original[key], value));
      if (!clashes) {
        Object.assign(combination, entry);
        joined = true;
      }
    });
    if (!joined) extra.push({ ...entry });
  }
  return [...combinations, ...extra];
}

const list = (value: unknown, name: string): Combination[] => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`the matrix's \`${name}\` is not a list`);
  return value as Combination[];
};

const partOf = (entry: Combination, combination: Combination) =>
  Object.entries(entry).every(([key, value]) => same(combination[key], value));

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The name GitHub gives one combination's job when the job's name does not use the matrix: `name (a, b)`. */
export function combinationName(name: string, combination: Combination): string {
  const values = Object.values(combination).map((value) =>
    typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value),
  );
  return values.length > 0 ? `${name} (${values.join(', ')})` : name;
}
