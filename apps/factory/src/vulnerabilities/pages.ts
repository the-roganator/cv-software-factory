/** A list of GitHub's, read several pages at once: code scanning holds hundreds, and in turn they took minutes. */

/** How many pages are asked for at once. */
const AT_ONCE = 8;

/** One page: what it holds, how many pages the list says it has, and whether the pages after it are wanted. */
export interface Page<T> {
  items: T[];
  last: number;
  more: boolean;
}

/** Every page in order, up to the first after which no more are wanted; a page that cannot be read fails the read. */
export async function everyPage<T>(first: string, read: (path: string) => Promise<Page<T>>): Promise<T[]> {
  const { items, last, more } = await read(first);
  const pages = [items];
  let end = more ? last : 1;
  let next = 2;
  const reader = async () => {
    while (next <= end) {
      const number = next++;
      const page = await read(`${first}&page=${number}`);
      pages[number - 1] = page.items;
      if (!page.more) end = Math.min(end, number);
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, reader));
  return pages.slice(0, end).flat();
}

/** How many pages a list has, by its answer's `Link` header: one with more to it that does not say is refused. */
export function lastPage(link: string): number {
  if (!link) return 1;
  const last = Number(/<[^>]*[?&]page=(\d+)[^>]*>;\s*rel="last"/.exec(link)?.[1]);
  if (!last) throw new Error('a list of several pages does not say how many');
  return last;
}
