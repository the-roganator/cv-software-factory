/**
 * Route templates. The app names a route as a template, such as `/products/:slug`, and a sense reports each finding on
 * the route that way, so that every product page is one route and not thirty. A sense only sees URLs, so the template
 * is worked out from the URLs it has seen, by two rules. Anything else is its own template, and the query is never part
 * of one.
 *
 * - Files: a path whose last segment has an extension, in a folder where two or more such files have been seen, becomes
 *   `<folder>/:file`.
 * - A collection: the second segment of a path of two becomes a parameter, when two or more have been seen under the
 *   first, or the collection's own page `/<name>` has.
 */

/** Returns a function that maps a path of the app to its template, given every path seen. */
export function templater(paths: Iterable<string>): (path: string) => string {
  const seen = [...new Set([...paths].map(withoutQuery))];
  const known = new Set(seen);
  const under = new Map<string, Set<string>>();
  const files = new Map<string, Set<string>>();
  for (const path of seen) {
    const parts = path.split('/').filter(Boolean);
    if (parts.length === 2)
      under.set(parts[0] as string, (under.get(parts[0] as string) ?? new Set()).add(parts[1] as string));
    const last = parts.at(-1);
    if (parts.length >= 1 && last && /\.[a-z0-9]+$/i.test(last)) {
      const folder = path.slice(0, path.length - last.length);
      files.set(folder, (files.get(folder) ?? new Set()).add(last));
    }
  }
  return (path) => {
    const clean = withoutQuery(path);
    const parts = clean.split('/').filter(Boolean);
    const last = parts.at(-1);
    if (last && /\.[a-z0-9]+$/i.test(last)) {
      const folder = clean.slice(0, clean.length - last.length);
      return (files.get(folder)?.size ?? 0) >= 2 ? `${folder}:file` : clean;
    }
    const [collection] = parts;
    if (parts.length === 2 && collection && ((under.get(collection)?.size ?? 0) >= 2 || known.has(`/${collection}`))) {
      return `/${collection}/:${parameterFor(collection)}`;
    }
    return clean;
  };
}

/**
 * A collection's parameter: `:slug` under `products`, as the probes name it, and otherwise the collection's singular,
 * so `/departments/home` is `/departments/:department`.
 */
const parameterFor = (collection: string): string =>
  collection === 'products' ? 'slug' : collection.replace(/s$/, '');

const withoutQuery = (path: string): string => path.split(/[?#]/)[0] || '/';
