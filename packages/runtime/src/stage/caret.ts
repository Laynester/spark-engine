export function caretBlinkOn(nowMs: number, periodMs = 1060): boolean {
  return Math.floor(nowMs / (periodMs / 2)) % 2 === 0;
}

/** One displayed line of a field: `start` is its offset in the member's text. */
export interface FieldLine {
  text: string;
  start: number;
  /** Broken by the box width, not by a RETURN: the next line goes on at `start + text.length`. */
  soft: boolean;
  x: number;
}

/** Where every character of a live field sits. The drawing, the caret, the
 *  selection band, clicks and the arrow keys all read this one layout. */
export interface FieldLayout {
  source: string;
  lines: FieldLine[];
  lineH: number;
  glyphH: number;
  width: number;
}

type Measure = (text: string) => number;

/** How many characters of `text` fit `width`, at least one. */
function fitting(text: string, measure: Measure, width: number): number {
  let lo = 1;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (measure(text.slice(0, mid)) <= width) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export function layoutField(
  source: string,
  measure: Measure,
  o: { width: number; wrap: boolean; align?: string; lineH: number; glyphH: number },
): FieldLayout {
  const lines: FieldLine[] = [];
  const push = (text: string, start: number, soft: boolean): void => {
    // The space a line broke at hangs past the edge and does not shift the line.
    const w = measure(soft ? text.trimEnd() : text);
    const free = o.align === 'center' ? (o.width - w) / 2 : o.align === 'right' ? o.width - w : 0;
    lines.push({ text, start, soft, x: Math.max(0, Math.round(free)) });
  };
  let start = 0;
  for (const part of source.split(/(\r\n|\r|\n)/)) {
    if (/^[\r\n]/.test(part)) {
      start += part.length;
      continue;
    }
    if (!o.wrap) {
      push(part, start, false);
      start += part.length;
      continue;
    }
    let line = '';
    for (let word of part.match(/\S+|\s+/g) ?? []) {
      if (/\S/.test(word)) {
        if (line && measure(line + word) > o.width) {
          push(line, start, true);
          start += line.length;
          line = '';
        }
        while (!line && word.length > 1 && measure(word) > o.width) {
          const n = fitting(word, measure, o.width);
          push(word.slice(0, n), start, true);
          start += n;
          word = word.slice(n);
        }
      }
      line += word;
    }
    push(line, start, false);
    start += line.length;
  }
  return { source, lines, lineH: o.lineH, glyphH: o.glyphH, width: o.width };
}

function lineAt(layout: FieldLayout, index: number): number {
  let i = layout.lines.length - 1;
  while (i > 0 && layout.lines[i].start > index) i--;
  return i;
}

/** The last caret offset that still shows on this line. */
const lineEnd = (l: FieldLine): number => l.start + (l.soft ? Math.max(0, l.text.length - 1) : l.text.length);

/** Where the caret at `index` stands, from the field's top left corner. */
export function fieldPoint(layout: FieldLayout, measure: Measure, index: number): { line: number; x: number; y: number } {
  const line = lineAt(layout, index);
  const l = layout.lines[line];
  return { line, x: Math.round(l.x + measure(l.text.slice(0, Math.max(0, index - l.start)))), y: line * layout.lineH };
}

/** The caret offset nearest to `x` on a line; a tie takes the earlier one.
 *  Prefix widths only grow, so this bisects instead of measuring them all. */
function indexOnLine(l: FieldLine, measure: Measure, x: number): number {
  const at = x - l.x;
  let lo = 0;
  let hi = l.text.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (measure(l.text.slice(0, mid)) < at) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && at - measure(l.text.slice(0, lo - 1)) <= measure(l.text.slice(0, lo)) - at) lo--;
  return Math.min(l.start + lo, lineEnd(l));
}

export function fieldIndexAt(layout: FieldLayout, measure: Measure, x: number, y: number): number {
  const line = Math.max(0, Math.min(layout.lines.length - 1, Math.floor(y / layout.lineH)));
  return indexOnLine(layout.lines[line], measure, x);
}

export function fieldMove(layout: FieldLayout, measure: Measure, index: number, to: 'up' | 'down' | 'home' | 'end'): number {
  const { line, x } = fieldPoint(layout, measure, index);
  if (to === 'home') return layout.lines[line].start;
  if (to === 'end') return lineEnd(layout.lines[line]);
  const target = layout.lines[line + (to === 'up' ? -1 : 1)];
  if (!target) return to === 'up' ? 0 : layout.source.length;
  return indexOnLine(target, measure, x);
}

/** The scroll offset that shows `pos..pos+size` in a box, changed only if needed. */
export function scrollTo(scroll: number, pos: number, size: number, box: number): number {
  if (pos < scroll || size >= box) return pos;
  return Math.max(scroll, pos + size - box);
}
