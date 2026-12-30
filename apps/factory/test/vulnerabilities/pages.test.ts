import { describe, expect, it } from 'vitest';
import { everyPage, lastPage, type Page } from '../../src/vulnerabilities/pages.ts';

/** A list of `last` pages, one number each, which ends at `stop`; later pages answer sooner than earlier ones. */
function list(last: number, stop = Number.POSITIVE_INFINITY) {
  const state = { asked: 0, now: 0, most: 0 };
  const read = async (path: string): Promise<Page<number>> => {
    const page = Number(/&page=(\d+)$/.exec(path)?.[1] ?? 1);
    state.asked++;
    state.most = Math.max(state.most, ++state.now);
    await new Promise((resolve) => setTimeout(resolve, (last - page) % 5));
    state.now--;
    return { items: page > stop ? [] : [page], last: page < last ? last : undefined, more: page < stop };
  };
  return { state, read };
}
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

describe('a list read several pages at once', () => {
  it('holds every page once, in order, however they answer, and asks for eight at a time', async () => {
    const { state, read } = list(50);
    expect(await everyPage('list?a=b', read)).toEqual(upTo(50));
    expect(state).toMatchObject({ asked: 50, most: 8 });
  });

  it.each([1, 2, 9, 30])(
    'ends at the first page after which no more are wanted (%i), whatever was read past it',
    async (stop) => {
      const { state, read } = list(60, stop);
      expect(await everyPage('list?a=b', read)).toEqual(upTo(stop));
      expect(state.asked).toBeLessThan(stop + 16);
    },
  );

  it('reads a page the list gained while it was read', async () => {
    const { read } = list(4);
    const grown = async (path: string) => ({ ...(await read(path)), ...(path === 'list?a=b' && { last: 3 }) });
    expect(await everyPage('list?a=b', grown)).toEqual(upTo(4));
  });

  it('fails when any page does', async () => {
    const { read } = list(20);
    const broken = (path: string) => (path.endsWith('=13') ? Promise.reject(new Error('502')) : read(path));
    await expect(everyPage('list?a=b', broken)).rejects.toThrow('502');
  });
});

describe('how many pages a list has', () => {
  it('is what its Link header says, nothing on its last page, and an error when it has more and does not say', () => {
    const at = (page: number, rel: string) => `<https://api.github.com/x?per_page=100&page=${page}>; rel="${rel}"`;
    expect(lastPage(`${at(2, 'next')}, ${at(142, 'last')}`)).toBe(142);
    expect(lastPage('')).toBeUndefined();
    // As GitHub answers the last page itself, asked of code scanning's 326th.
    expect(lastPage(`${at(325, 'prev')}, ${at(1, 'first')}`)).toBeUndefined();
    expect(() => lastPage(at(2, 'next'))).toThrow(/does not say how many/);
  });
});
