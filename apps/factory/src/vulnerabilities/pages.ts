/** A list of GitHub's, read several pages at once: code scanning holds hundreds, and in turn they took minutes. */

/** How many pages are asked for at once. */
const AT_ONCE = 8;

/** One page: what it holds, the list's last page where it names one, and whether the pages after it are wanted. */
export interface Page<T> {
  items: T[];
  last?: number | undefined;
  more: boolean;
}

/** Every page in order, up to the first after which no more are wanted; a page that cannot be read fails the read. */
export async function everyPage<T>(first: string, read: (path: string) => Promise<Page<T>>): Promise<T[]> {
  const { items, last = 1, more } = await read(first);
  const pages = [items];
  let end = more ? last : 1;
  let ended = !more;
  let next = 2;
  const reader = async () => {
    while (next <= end) {
      const number = next++;
      const page = await read(`${first}&page=${number}`);
      pages[number - 1] = page.items;
      if (!page.more) {
        ended = true;
        end = Math.min(end, number);
      } else if (!ended && page.last) {
        // The list grew while it was read: its new last page is wanted too.
        end = Math.max(end, page.last);
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, reader));
  return pages.slice(0, end).flat();
}

/**
 * A list's last page, by an answer's `Link` header. The last page's own answer names none, as it has no next; one that
 * has a next and does not say how many there are is refused, as it would be read short.
 */
export function lastPage(link: string): number | undefined {
  const last = Number(/<[^>]*[?&]page=(\d+)[^>]*>;\s*rel="last"/.exec(link)?.[1]);
  if (last) return last;
  if (/rel="next"/.test(link)) throw new Error('a list with more pages does not say how many');
  return undefined;
}
