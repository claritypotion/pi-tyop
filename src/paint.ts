import type { Range } from "./scan.ts";

// SGR 4:3 is curly underline; 58 sets the underline color, not the text color.
const UNDERCURL = "\x1b[4:3m\x1b[58:2::255:85:85m";
const RESET_UNDERCURL = "\x1b[59m\x1b[24m";
// Pi cursor APCs and SGR (including other extensions' theme/selection colors)
// are zero-width. Unknown control sequences make offset mapping unsafe.
// eslint-disable-next-line no-control-regex -- Recognize terminal SGR and cursor markers by their escape bytes.
const escapes = /\x1b(?:\[[0-9:;]*m|_pi:(?:c|\/?fc)(?:\x07|\x1b\\))/y;
// eslint-disable-next-line no-control-regex -- Reject unknown terminal control sequences before mapping offsets.
const control = /[\x00-\x1f\x7f-\x9f]/;

function setsUnderline(sgr: string): boolean {
  const parts = sgr.slice(2, -1).split(";");
  for (let i = 0; i < parts.length; i++) {
    const [code, subcode] = parts[i]?.split(":", 2) ?? [];
    if (code === "4" || code === "21" || code === "58") return true;
    // Semicolon-form foreground/background colors consume the next parameters.
    if ((code === "38" || code === "48") && subcode === undefined) {
      if (parts[i + 1] === "2") i += 4;
      else if (parts[i + 1] === "5") i += 2;
    }
  }
  return false;
}

/** Paint only plain text runs. Preserve Pi's contiguous cursor markers and SGR. */
export function paintRow(row: string, expectedPrefix: string, ranges: readonly Range[]): string {
  if (!ranges.length) return row;
  let result = "";
  let plain = "";
  let rangeIndex = 0;
  let raw = 0;
  while (raw < row.length) {
    if (control.test(row.charAt(raw))) {
      escapes.lastIndex = raw;
      const escape = escapes.exec(row)?.[0];
      if (!escape) return row;
      // Don't let our reset erase an earlier decorator's underline or color.
      if (escape.startsWith("\x1b[") && setsUnderline(escape)) return row;
      result += escape;
      raw += escape.length;
      continue;
    }
    let runEndIndex = raw + 1;
    while (runEndIndex < row.length && !control.test(row.charAt(runEndIndex))) runEndIndex++;
    const run = row.slice(raw, runEndIndex);
    const offset = plain.length;
    const runEnd = offset + run.length;
    plain += run;
    let written = 0;
    for (; rangeIndex < ranges.length; rangeIndex++) {
      const range = ranges[rangeIndex];
      if (!range) break;
      const { start, end } = range;
      if (start >= runEnd) break;
      const from = Math.max(0, start - offset);
      const to = Math.min(run.length, end - offset);
      if (to > from) {
        result += run.slice(written, from) + UNDERCURL + run.slice(from, to) + RESET_UNDERCURL;
        written = to;
      }
      if (end > runEnd) break;
    }
    result += run.slice(written);
    raw = runEndIndex;
  }
  return plain.startsWith(expectedPrefix) && !/[^ ]/.test(plain.slice(expectedPrefix.length)) ? result : row;
}

// Pi 1.8 draws the editor's top and bottom border as this character repeated to the full width.
const BORDER = "─";
const SELECTED = "\x1b[7m";
const RESET_SELECTED = "\x1b[27m";
const DEFAULT_COLOR = "\x1b[39m";
const GAP = "  ";

type ListItem = { text: string; width: number };

/**
 * As many items as fit in `room` cells, with the one at `selected` highlighted: from the first one,
 * or from later if that is what it takes to keep the selected one. Undefined if that one cannot fit.
 */
function fitList(items: readonly ListItem[], selected: number, room: number): { text: string; width: number } | undefined {
  for (let first = 0; first < items.length; first++) {
    let width = 0;
    let last = first;
    for (; last < items.length; last++) {
      const next = width + (items[last]?.width ?? 0) + (last > first ? GAP.length : 0);
      if (next > room) break;
      width = next;
    }
    if (selected > first && selected >= last) continue;
    if (last === first) return undefined;
    const shown = items.slice(first, last).map(({ text }, index) =>
      first + index === selected ? SELECTED + text + RESET_SELECTED : text);
    return { text: shown.join(GAP), width };
  }
  return undefined;
}

/**
 * Write a list into the longest free stretch of a border row, keeping the row's width and colors.
 * Whatever else the border says (a scroll count, a status, a mode) stays. Returns the row unchanged
 * if no stretch has room, or if it holds a control sequence that is not a color or Pi's cursor marker.
 */
export function paintBorderList(row: string, items: readonly ListItem[], selected: number): string {
  let start = 0;
  let cells = 0;
  // The colors in force where the stretch starts, to put back after the list.
  let colors = "";
  let seen = "";
  for (let raw = 0; raw < row.length;) {
    if (control.test(row.charAt(raw))) {
      escapes.lastIndex = raw;
      const escape = escapes.exec(row)?.[0];
      if (!escape) return row;
      if (escape === "\x1b[0m" || escape === "\x1b[m") seen = ""; // Clears every color and attribute.
      else if (escape.endsWith("m")) seen += escape;
      raw += escape.length;
      continue;
    }
    let end = raw;
    while (row.startsWith(BORDER, end)) end += BORDER.length;
    if (end === raw) {
      raw++;
      continue;
    }
    if ((end - raw) / BORDER.length > cells) {
      start = raw;
      cells = (end - raw) / BORDER.length;
      colors = seen;
    }
    raw = end;
  }
  const lead = BORDER.repeat(2);
  // Two border cells and a space on the left; a space and at least one border cell on the right.
  const room = cells - lead.length - 3;
  const list = fitList(items, selected, room);
  if (!list) return row;
  const tail = row.slice(start + cells * BORDER.length);
  return `${row.slice(0, start)}${lead} ${DEFAULT_COLOR}${list.text}${colors} ${BORDER.repeat(room - list.width + 1)}${tail}`;
}

/** The same list as a row of its own, `width` cells wide at most, indented by `padding`. Undefined if it cannot fit. */
export function paintListRow(items: readonly ListItem[], selected: number, width: number, padding: number): string | undefined {
  const list = fitList(items, selected, width - 2 * padding);
  return list && " ".repeat(padding) + list.text;
}
