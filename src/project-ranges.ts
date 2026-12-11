import type { Range } from "./scan.ts";

export type VisualRow = { logicalLine: number; startCol: number; length: number };
type ProjectedRow = { visibleIndex: number; text: string; spans: readonly Range[] };
/**
 * Where the user is typing. The word ending at `offset` is still being typed, so it is not marked.
 * With `inside`, a word the cursor is inside or in front of is not marked either, as in Vim's Insert mode.
 */
export type Typing = { offset: number; inside: boolean };
const noRows: readonly ProjectedRow[] = [];

/** Clip sorted source ranges to visible rows. Undefined means the map is unusable. */
export function projectRanges(lines: readonly string[], starts: readonly number[], ranges: readonly Range[],
  layout: readonly VisualRow[], viewport: { offset: number; count: number },
  prefixLength: number, typing: Typing | undefined): readonly ProjectedRow[] | undefined {
  let projected: ProjectedRow[] | undefined;
  let first = 0;
  for (let i = 0; i < viewport.count; i++) {
    const row = layout[viewport.offset + i];
    if (!row) break;
    const { logicalLine, startCol, length } = row;
    const line = lines[logicalLine];
    const lineStart = starts[logicalLine];
    if (lineStart === undefined || line === undefined || !Number.isInteger(startCol) || startCol < 0
      || !Number.isInteger(length) || length < 0 || startCol + length > line.length) return undefined;
    if (length === 0) continue;

    const start = lineStart + startCol;
    const end = start + length;
    let leading = ranges[first];
    while (leading && leading.end <= start) leading = ranges[++first];
    if (!leading) break;
    let spans: Range[] | undefined;
    for (let j = first; j < ranges.length; j++) {
      const range = ranges[j];
      if (!range || range.start >= end) break;
      if (typing && typing.offset <= range.end && (typing.inside ? range.start : range.end) <= typing.offset) continue;
      (spans ??= []).push({ start: prefixLength + Math.max(0, range.start - start),
        end: prefixLength + Math.min(length, range.end - start) });
    }
    if (spans) (projected ??= []).push({ visibleIndex: i, text: line.slice(startCol, startCol + length), spans });
  }
  return projected ?? noRows;
}
