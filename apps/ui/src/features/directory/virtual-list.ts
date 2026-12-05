export const SUBJECT_ROW_HEIGHT = 72;
export const SUBJECT_OVERSCAN = 3;
export function restoreRowViewport(
  ids: string[],
  position: { id: string; offset: number },
  height: number,
): number {
  const index = Math.max(0, ids.indexOf(position.id));
  return Math.max(
    0,
    Math.min(
      index * SUBJECT_ROW_HEIGHT + Math.min(SUBJECT_ROW_HEIGHT - 1, position.offset),
      ids.length * SUBJECT_ROW_HEIGHT - height,
    ),
  );
}
/** Reveal any subject without mounting intervening rows. */
export function revealRowViewport(ids: string[], id: string, height: number): number | null {
  const index = ids.indexOf(id);
  if (index < 0) return null;
  return Math.max(
    0,
    Math.min(
      index * SUBJECT_ROW_HEIGHT - (height - SUBJECT_ROW_HEIGHT) / 2,
      ids.length * SUBJECT_ROW_HEIGHT - height,
    ),
  );
}
/** Keep the largest group whose relative order survived a refresh. A row
 * moved by recording/status changes must not drag the browsing viewport along. */
function stableRowIds(previous: string[], positions: Map<string, number>): Set<string> {
  const tails: number[] = [],
    predecessors = new Map<number, number>();
  for (let index = 0; index < previous.length; index++) {
    const position = positions.get(previous[index]);
    if (position === undefined) continue;
    let low = 0,
      high = tails.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (positions.get(previous[tails[middle]])! < position) low = middle + 1;
      else high = middle;
    }
    predecessors.set(index, low ? tails[low - 1] : -1);
    tails[low] = index;
  }
  const stable = new Set<string>();
  for (let index = tails.at(-1) ?? -1; index >= 0; index = predecessors.get(index) ?? -1)
    stable.add(previous[index]);
  return stable;
}
/** Anchor the browsing neighborhood, allowing insertions and removals above it. */
export function reconcileRowViewport(
  previous: string[],
  next: string[],
  top: number,
  height: number,
  reset: boolean,
): number {
  if (reset || !next.length) return 0;
  if (
    previous === next ||
    (previous.length === next.length && previous.every((id, index) => id === next[index]))
  )
    return top;
  const positions = new Map(next.map((id, index) => [id, index]));
  const stable = stableRowIds(previous, positions);
  // Nothing survived: the result set was replaced, so only the top is meaningful.
  if (!stable.size) return 0;
  const limit = Math.max(0, next.length * SUBJECT_ROW_HEIGHT - height);
  const origin = Math.min(previous.length - 1, Math.max(0, Math.floor(top / SUBJECT_ROW_HEIGHT)));
  let target: number | undefined;
  for (let distance = 0; distance < previous.length && target === undefined; distance++) {
    const after = previous[origin + distance],
      before = previous[origin - distance];
    if (stable.has(after)) target = positions.get(after);
    if (target === undefined && stable.has(before)) target = positions.get(before);
  }
  // Follow a shift only when the membership change above explains it: one inserted or
  // removed row moves the visible block by exactly one. A reorder moves rows the user
  // is not looking at, and chasing the anchor there drags the viewport across the list.
  if (target === undefined || target - origin !== next.length - previous.length)
    return Math.min(top, limit);
  return Math.max(0, Math.min(target * SUBJECT_ROW_HEIGHT + (top % SUBJECT_ROW_HEIGHT), limit));
}
export function virtualRows(
  count: number,
  scrollTop: number,
  viewportHeight: number,
  lead = 0,
): { start: number; end: number } {
  const start = Math.min(
    Math.max(0, count - 1),
    Math.max(0, Math.floor(scrollTop / SUBJECT_ROW_HEIGHT) - SUBJECT_OVERSCAN + Math.min(0, lead)),
  );
  return {
    start,
    end: Math.min(
      count,
      start +
        Math.ceil(viewportHeight / SUBJECT_ROW_HEIGHT) +
        SUBJECT_OVERSCAN * 2 +
        1 +
        Math.abs(lead),
    ),
  };
}
