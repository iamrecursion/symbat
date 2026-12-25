// Whether a stretch of the document is visible to the user.
//
// This is more specific than CodeMirror's `visibleRanges` which only describes what it has _drawn_.

/** A stretch of the document, as offsets. `to` is exclusive. */
export interface Span {
  from: number;
  to: number;
}

/** A vertical extent, in the px of one window's viewport. */
export interface Extent {
  top: number;
  bottom: number;
}

/**
 * Whether any of `span` is in the drawn `ranges`, which leave out whatever is folded away.
 *
 * Sharing only an offset is not enough: a range that starts where a span ends is what follows a
 * fold with the span at the end of it.
 */
export function isDrawn(span: Span, ranges: readonly Span[]): boolean {
  return ranges.some((range) => span.from < range.to && span.to > range.from);
}

/** The part of a scroller that is inside its window, which is as much of it as can be seen. */
export function shownExtent(scroller: Extent, windowHeight: number): Extent {
  return { top: Math.max(scroller.top, 0), bottom: Math.min(scroller.bottom, windowHeight) };
}

/** Whether any of a text is in `shown`, given where its first and last characters are drawn. */
export function isWithin(start: Extent | null, end: Extent | null, shown: Extent): boolean {
  return start !== null && end !== null && start.top < shown.bottom && end.bottom > shown.top;
}
