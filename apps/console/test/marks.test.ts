/**
 * A mark on a screenshot shown whole: in shares of the page, so it stays on what it marks at any width, with its
 * label above it only where there is no room for it below.
 */
import { describe, expect, it } from 'vitest';
import { placedWhole, windowTop } from '../web/src/components/marks.ts';

const page = { width: 1280, height: 1600 };

describe('a mark on the whole page', () => {
  it('is placed in shares of the page’s width and height', () => {
    expect(placedWhole({ x: 320, y: 400, width: 640, height: 80 }, page)).toEqual({
      left: '25%',
      top: '25%',
      width: '50%',
      height: '5%',
      up: false,
    });
  });

  it('puts its label above it at the page’s foot, where the label would fall off below', () => {
    expect(placedWhole({ x: 0, y: 1500, width: 100, height: 60 }, page).up).toBe(true);
    expect(placedWhole({ x: 0, y: 1400, width: 100, height: 60 }, page).up).toBe(false);
  });

  it('draws nothing out of a page with no size', () => {
    expect(placedWhole({ x: 10, y: 10, width: 10, height: 10 }, { width: 0, height: 0 })).toMatchObject({
      left: '0%',
      top: '0%',
    });
  });
});

describe('a frame’s window on a page', () => {
  const mark = { x: 100, y: 300, width: 200, height: 400 };

  it('starts at the top of a page with no mark', () => {
    expect(windowTop(undefined, 800, 1600)).toBe(0);
  });

  it('puts the mark a third of the way down, and stops at the page’s head and foot', () => {
    expect(windowTop({ ...mark, y: 900 }, 600, 2400)).toBe(700);
    expect(windowTop({ ...mark, y: 100 }, 600, 2400)).toBe(0);
    expect(windowTop({ ...mark, y: 1200 }, 800, 1600)).toBe(800);
  });

  it('is one window for two pages of different heights, within the shorter, so they line up', () => {
    // As work item 1001's: 800 tall before the fix and 1411 after, in a frame a pixel short of 800.
    const [before, after] = [800, 1411].map((height) => windowTop(mark, 799, height, 800));
    expect(before).toBe(1);
    expect(after).toBe(before);
  });

  it('is each page’s own when no window both can fill holds the mark', () => {
    const far = { ...mark, y: 1200 };
    expect(windowTop(far, 800, 1600, 800)).toBe(800);
    expect(windowTop(far, 800, 800, 800)).toBe(0);
  });
});
