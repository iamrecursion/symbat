import assert from "node:assert/strict";
import { test } from "node:test";
import { type Extent, isDrawn, isWithin, shownExtent } from "../../../src/document/visibility.ts";

/** A line of text 20px tall, starting at `top`. */
function line(top: number): Extent {
  return { top, bottom: top + 20 };
}

test("isDrawn: a span any of which is in a range is drawn", () => {
  const ranges = [{ from: 0, to: 10 }, { from: 40, to: 60 }];
  assert.equal(isDrawn({ from: 2, to: 8 }, ranges), true);
  assert.equal(isDrawn({ from: 35, to: 41 }, ranges), true);
  assert.equal(isDrawn({ from: 59, to: 70 }, ranges), true);
  assert.equal(isDrawn({ from: 0, to: 10 }, ranges), true);
});

test("isDrawn: a span in a fold is not, even one that touches the fold's edges", () => {
  const ranges = [{ from: 0, to: 10 }, { from: 40, to: 60 }];
  assert.equal(isDrawn({ from: 20, to: 30 }, ranges), false);
  assert.equal(isDrawn({ from: 32, to: 40 }, ranges), false);
  assert.equal(isDrawn({ from: 10, to: 18 }, ranges), false);
  assert.equal(isDrawn({ from: 0, to: 5 }, []), false);
});

test("shownExtent: a scroller is cut to the window it is in", () => {
  assert.deepEqual(shownExtent({ top: 50, bottom: 600 }, 800), { top: 50, bottom: 600 });
  assert.deepEqual(shownExtent({ top: -300, bottom: 2000 }, 800), { top: 0, bottom: 800 });
});

test("isWithin: only text in the shown part of the editor counts", () => {
  const shown = { top: 100, bottom: 700 };
  assert.equal(isWithin(line(300), line(300), shown), true);
  // Drawn, but in the margin above or below.
  assert.equal(isWithin(line(40), line(40), shown), false);
  assert.equal(isWithin(line(900), line(900), shown), false);
  // Half cut off by an edge is still in view.
  assert.equal(isWithin(line(90), line(90), shown), true);
  assert.equal(isWithin(line(690), line(690), shown), true);
  // Wrapped, with only its last row or only its middle in view.
  assert.equal(isWithin(line(60), line(110), shown), true);
  assert.equal(isWithin(line(0), line(800), shown), true);
});

test("isWithin: text with no position is not in view", () => {
  const shown = { top: 0, bottom: 700 };
  assert.equal(isWithin(null, line(10), shown), false);
  assert.equal(isWithin(line(10), null, shown), false);
});
