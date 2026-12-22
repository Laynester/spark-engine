import { asNum, colorFrom, fontStyleFlags, LImage } from '../lingo/values.js';
import type { Member } from '../engine/members.js';
import { alignmentName, cssFontFor } from '../engine/engine.js';
import { layoutField, type FieldLayout } from './caret.js';

/** Measured glyph box (ascent + descent) per font signature; the caret asks
 *  once per frame while a field is focused, so measure once per font. */
const glyphHeightCache = new Map<string, number>();

/**
 * The font's own line box for a text member — the numbers BOTH the rasterizer
 * and the live caret need: `lineH`, the advance from one text line to the next
 * (fixedLineSpace when the member sets one, else the font's own leading), and
 * `glyphH`, the font's ascent + descent, i.e. how tall a Director insertion
 * point is for this font. The caret must scale with the FONT, not the field
 * box, so it reads these rather than the sprite height.
 */
export function textMemberLineMetrics(member: Member): { glyphH: number; lineH: number } {
  const size = Math.max(1, Math.round(asNum(member.fontSize ?? 0) || 12));
  const fixed = Math.round(asNum(member.fixedLineSpace ?? 0) || 0);
  const topSpacing = Math.max(0, Math.round(asNum(member.textProps?.get('topspacing') ?? 0) || 0));
  const lineH = fixed > 0 ? fixed + topSpacing : Math.max(size, Math.round(size * 1.2));
  const { family, weight } = cssFontFor(member.font);
  const style = fontStyleFlags(member.fontStyle);
  const effWeight = style.bold ? '700' : weight;
  const key = `${style.italic ? 'italic ' : ''}${effWeight} ${size}px ${family}`;
  const mctx = fontMetricsCtx();
  const cached = glyphHeightCache.get(key);
  if (cached !== undefined) return { glyphH: cached, lineH };
  let glyphH = size + 1;
  if (mctx) {
    mctx.font = key;
    const { fontBoundingBoxAscent: bbA, fontBoundingBoxDescent: bbD } = mctx.measureText('M') as Partial<TextMetrics>;
    if (typeof bbA === 'number' && isFinite(bbA) && bbA > 0) {
      glyphH = Math.round(bbA + (typeof bbD === 'number' && isFinite(bbD) ? bbD : 0));
    }
  }
  glyphHeightCache.set(key, glyphH);
  return { glyphH, lineH };
}

/** Advance width per font and character: the pixel faces are laid out one glyph
 *  at a time, so the same few letters are measured over and over. */
const charWidthCache = new Map<string, Map<string, number>>();

function charWidth(ctx: CanvasRenderingContext2D, font: string, ch: string): number {
  let widths = charWidthCache.get(font);
  if (!widths) charWidthCache.set(font, (widths = new Map()));
  let w = widths.get(ch);
  if (w === undefined) widths.set(ch, (w = ctx.measureText(ch).width));
  return w;
}

/** Forget measurements taken before a web font arrived: they describe the
 *  fallback face the browser substituted for it. */
export function clearFontMetrics(): void {
  glyphHeightCache.clear();
  charWidthCache.clear();
  fieldLineCache.clear();
}

/** The measuring context, and the document its canvas belongs to. */
let metrics: { doc: Document; ctx: CanvasRenderingContext2D | null } | null = null;

/** One shared 2D context for measuring — the live caret and the selection
 *  highlight ask it every frame while a field is focused. */
function fontMetricsCtx(): CanvasRenderingContext2D | null {
  if (typeof document === 'undefined') return null;
  if (metrics?.doc !== document) {
    metrics = { doc: document, ctx: document.createElement('canvas').getContext('2d') };
    clearFontMetrics();
  }
  return metrics.ctx;
}

function memberFont(member: Member): { css: string; size: number } {
  const size = Math.max(1, Math.round(asNum(member.fontSize ?? 0) || 12));
  const { family, weight } = cssFontFor(member.font);
  const style = fontStyleFlags(member.fontStyle);
  return { css: `${style.italic ? 'italic ' : ''}${style.bold ? '700' : weight} ${size}px ${family}`, size };
}

/** Text width in the member's font. */
export function textMemberMeasure(member: Member): (text: string) => number {
  const { css, size } = memberFont(member);
  const ctx = fontMetricsCtx();
  if (!ctx) return (text) => text.length * Math.max(1, Math.round(size / 2));
  ctx.font = css;
  return (text) => {
    if (ctx.font !== css) ctx.font = css;
    return text ? ctx.measureText(text).width : 0;
  };
}

/** Line pitch per font signature, see fieldLineHeight. */
const fieldLineCache = new Map<string, number>();

/**
 * Director's own line pitch for a field: the font's ascent + descent, rounded
 * up. The window files record what the authoring tool computed for a member:
 * 11 for 9 px Volter, 16 for 14 px, 21 for 18 px, 81 for 72 px. Measured at a
 * large size because browsers round the box of a small font.
 */
function fieldLineHeight(member: Member): number {
  const { css, size } = memberFont(member);
  let h = fieldLineCache.get(css);
  if (h !== undefined) return h;
  // The browser reads a smaller box than Windows did from the same Volter file.
  h = Math.ceil(size * 1.125);
  const ctx = css.endsWith(' Volter') ? null : fontMetricsCtx();
  if (ctx) {
    ctx.font = css.replace(`${size}px`, '1000px');
    const { fontBoundingBoxAscent: up, fontBoundingBoxDescent: down } = ctx.measureText('M') as Partial<TextMetrics>;
    if (up && isFinite(up)) h = Math.ceil(((up + (down || 0)) * size) / 1000 - 0.01);
  }
  fieldLineCache.set(css, h);
  return h;
}

/** Lay out a member shown live in a box `width` wide. */
export function textMemberFieldLayout(member: Member, width: number): FieldLayout {
  const fixed = Math.round(asNum(member.fixedLineSpace ?? 0) || 0);
  return layoutField(member.text ?? '', textMemberMeasure(member), {
    width,
    wrap: asNum(member.wordWrap ?? 0) === 1,
    align: alignmentName(member.alignment),
    lineH: fixed > 0 ? textMemberLineMetrics(member).lineH : fieldLineHeight(member),
    glyphH: textMemberLineMetrics(member).glyphH,
  });
}

export function rasterizeTextMember(member: Member): LImage | null {
  if (typeof document === 'undefined') return null;
  const r = member.rect;
  const size = Math.max(1, Math.round(asNum(member.fontSize ?? 0) || 12));
  const fixed = Math.round(asNum(member.fixedLineSpace ?? 0) || 0);
  const topSpacing = Math.max(0, Math.round(asNum(member.textProps?.get('topspacing') ?? 0) || 0));
  const lineH = fixed > 0 ? fixed + topSpacing : Math.max(size, Math.round(size * 1.2));
  const text = member.text ?? '';
  const rw = r ? Math.round(r.width) : 0;
  const rh = r ? Math.round(r.height) : 0;
  let w = Math.max(1, rw);
  let h = rh > 1 || !text ? Math.max(1, rh) : lineH;
  let fontLH = size + 1;
  let glyphTop0 = text ? (topSpacing > 0 ? topSpacing : Math.max(1, Math.round((lineH - size) / 2))) : 0;
  const autoSize = !member.textProps?.has('boxtype');
  const hardLines = text.split(/\r\n|\r|\n/);
  const { family, weight } = cssFontFor(member.font);
  const style = fontStyleFlags(member.fontStyle);
  const effWeight = style.bold ? '700' : weight;
  const fontStr = `${style.italic ? 'italic ' : ''}${effWeight} ${size}px ${family}`;
  // Director anti-aliases text members by default (`antiAlias` "is TRUE by
  // default", drmx2004:25378) and the corpus turns it OFF exactly where it
  // wants a 1-bit mask (`member.antialias = 0` on the chat balloons and the
  // Writer scratch members). So the pixel face (Volter, which `cssFontFor`
  // also answers for the writers' "Courier") keeps Director's crisp look, and
  // a REAL face — the ~24 layouts that ask for Verdana / Arial / MS Sans Serif
  // / Times New Roman — keeps the canvas coverage its anti-aliasing produced.
  // Thresholding those was what made a 9px Arial unreadable: half-alpha stems
  // were dropped and the rest snapped, so the glyphs came out jagged and thin.
  const pixelFace = family === 'Volter';
  const aaProp = member.textProps?.get('antialias');
  const harden = pixelFace || (aaProp !== undefined && aaProp !== null && asNum(aaProp) === 0);
  const wrap = asNum(member.wordWrap ?? 0) === 1;
  let lineStart = 0;
  let lines: TextLine[] = hardLines.map((l) => {
    const start = lineStart;
    lineStart += l.length + 1;
    return { text: l, start };
  });
  if (text) {
    const mctx = fontMetricsCtx();
    if (mctx) {
      mctx.font = fontStr;
      {
        fontLH = textMemberLineMetrics(member).glyphH;
        mctx.font = fontStr;
        if (fixed > 0) {
          const leading = Math.max(0, fixed - fontLH);
          const vOverflow = Math.max(0, fontLH - fixed);
          const lineStart0 = topSpacing + (topSpacing > 1 ? 1 : 0);
          glyphTop0 = Math.max(0, lineStart0 + leading - vOverflow);
        }
      }
      if (autoSize && !wrap) {
        const maxW = hardLines.reduce((m, l) => Math.max(m, Math.ceil(mctx.measureText(l).width)), 0);
        w = Math.max(w, maxW + 2);
      }
      if (wrap && w > 1) lines = hardLines.flatMap((l) => wrapLines(mctx, l, w));
    }
    if (autoSize) {
      if (fixed > 0) {
        const lineStart0 = topSpacing + (topSpacing > 1 ? 1 : 0);
        h = Math.max(lineStart0 + lines.length * lineH, glyphTop0 + (lines.length - 1) * lineH + fontLH);
      } else {
        h = glyphTop0 + lines.length * lineH;
      }
    }
  }
  if (!text) {
    const blank = new LImage(w, h);
    blank.ensure();
    blank.dirty = true;
    return blank;
  }
  // A fresh canvas per member, on purpose: Chrome moves one that is read back
  // repeatedly to its CPU rasterizer, whose glyph edges come out different.
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const colorVal = member.color;
  const hasCol = colorVal !== undefined && colorVal !== null;
  const col = hasCol ? colorFrom(colorVal) : null;
  const effCol = col ?? { red: 0, green: 0, blue: 0 };

  const align = alignmentName(member.alignment);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.font = fontStr;
  const styles = member.chunkStyles;
  const hasChunkStyles = !!styles && styles.length > 0;
  let y = glyphTop0;
  for (const ln of lines) {
    if (ln.text) {
      // Per-character fillText snaps every glyph to an integer column so a
      // whole-run blob's subpixel advance drift can't flip stroke thickness
      // with the box width parity (pixel fonts render fatter at even widths
      // otherwise). Center/right start from the measured line width, rounded.
      // A real face is a normal vector font: it is drawn a RUN at a time so
      // the browser keeps its advances and kerning (per-glyph columns left
      // the letters unevenly spaced).
      const tw = Math.max(0, ctx.measureText(ln.text).width);
      const x0 = align === 'center' ? Math.round((w - tw) / 2) : align === 'right' ? Math.max(0, Math.round(w - 1 - tw)) : 0;
      if (hasChunkStyles) {
        let cx = x0;
        let i = 0;
        while (i < ln.text.length) {
          const st = chunkStyleAt(styles!, ln.start + i);
          let j = i + 1;
          while (j < ln.text.length && styleKey(st) === styleKey(chunkStyleAt(styles!, ln.start + j))) j++;
          const run = ln.text.slice(i, j);
          const runFontVal = st?.font ?? member.font;
          const rstyle = fontStyleFlags(st?.fontStyle ?? member.fontStyle);
          const rcf = cssFontFor(runFontVal);
          const rw = rstyle.bold ? '700' : rcf.weight;
          const runFont = `${rstyle.italic ? 'italic ' : ''}${rw} ${size}px ${rcf.family}`;
          ctx.font = runFont;
          const runColVal = st?.color ?? member.color;
          const rc = runColVal !== undefined && runColVal !== null ? colorFrom(runColVal) : null;
          const runCol = rc ?? effCol;
          ctx.fillStyle = `rgb(${runCol.red},${runCol.green},${runCol.blue})`;
          const runPixelFace = rcf.family === 'Volter';
          if (runPixelFace) {
            for (let k = 0; k < run.length; k++) {
              ctx.fillText(run[k], Math.round(cx), y);
              cx += charWidth(ctx, runFont, run[k]);
            }
          } else {
            ctx.fillText(run, cx, y);
            cx += ctx.measureText(run).width;
          }
          i = j;
        }
      } else {
        ctx.fillStyle = `rgb(${effCol.red},${effCol.green},${effCol.blue})`;
        if (pixelFace) {
          let cx = x0;
          for (let k = 0; k < ln.text.length; k++) {
            const ch = ln.text[k];
            ctx.fillText(ch, Math.round(cx), y);
            cx += charWidth(ctx, fontStr, ch);
          }
        } else {
          ctx.fillText(ln.text, x0, y);
        }
        if (style.underline && ln.text) {
          const ty = Math.min(h - 1, Math.round(y + size * 0.9));
          ctx.fillRect(Math.round(x0), ty, Math.max(1, Math.ceil(tw)), 1);
        }
      }
    }
    y += lineH;
  }

  const px = ctx.getImageData(0, 0, w, h).data;
  if (harden) {
    hardenTextAlpha(px, (effCol.red << 16) | (effCol.green << 8) | effCol.blue);
  }
  const img = new LImage(w, h);
  img.data = new Uint8Array(px.buffer);
  img.dirty = true;
  return img;
}

export function hardenTextAlpha(rgba: Uint8Array | Uint8ClampedArray, fgRgb: number): void {
  const fr = (fgRgb >> 16) & 0xff;
  const fg = (fgRgb >> 8) & 0xff;
  const fb = fgRgb & 0xff;
  const n = rgba.length / 4;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const a = rgba[o + 3];
    if (a === 0) continue;
    if (a < 128) {
      rgba[o] = 0;
      rgba[o + 1] = 0;
      rgba[o + 2] = 0;
      rgba[o + 3] = 0;
    } else {
      rgba[o] = fr;
      rgba[o + 1] = fg;
      rgba[o + 2] = fb;
      rgba[o + 3] = 255;
    }
  }
}

export function defringeTextPixels(
  rgba: Uint8Array | Uint8ClampedArray,
  w: number,
  h: number,
  fgRgb: number,
  bgRgb: number,
): void {
  const fr = (fgRgb >> 16) & 0xff;
  const fg = (fgRgb >> 8) & 0xff;
  const fb = fgRgb & 0xff;
  const br = (bgRgb >> 16) & 0xff;
  const bg = (bgRgb >> 8) & 0xff;
  const bb = bgRgb & 0xff;
  if (Math.max(Math.abs(fr - br), Math.abs(fg - bg), Math.abs(fb - bb)) <= 6) return;
  const n = w * h;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    if (rgba[o + 3] === 0) continue;
    const r = rgba[o];
    const g = rgba[o + 1];
    const b = rgba[o + 2];
    const dFg = Math.abs(r - fr) + Math.abs(g - fg) + Math.abs(b - fb);
    const dBg = Math.abs(r - br) + Math.abs(g - bg) + Math.abs(b - bb);
    if (dBg <= 6) {
      rgba[o] = br;
      rgba[o + 1] = bg;
      rgba[o + 2] = bb;
      rgba[o + 3] = 255;
      continue;
    }
    if (dFg <= 6) {
      rgba[o] = fr;
      rgba[o + 1] = fg;
      rgba[o + 2] = fb;
      rgba[o + 3] = 255;
      continue;
    }
    if (Math.abs(dFg - dBg) <= 2) continue;
    if (dBg < dFg) {
      rgba[o] = 0;
      rgba[o + 1] = 0;
      rgba[o + 2] = 0;
      rgba[o + 3] = 0;
    } else {
      rgba[o] = fr;
      rgba[o + 1] = fg;
      rgba[o + 2] = fb;
      rgba[o + 3] = 255;
    }
  }
}

interface TextLine {
  text: string;
  start: number;
}

function wrapLines(ctx: CanvasRenderingContext2D, text: string, width: number): TextLine[] {
  const lines: TextLine[] = [];
  let line = '';
  let lineStart = 0;
  let pos = 0;
  for (const word of text.split(/(\s+)/)) {
    const probe = line + word;
    if (line && ctx.measureText(probe).width > width) {
      lines.push({ text: line, start: lineStart });
      line = word.trimStart();
      lineStart = pos + (word.length - word.trimStart().length);
    } else {
      line = probe;
    }
    pos += word.length;
  }
  if (line.trim()) lines.push({ text: line, start: lineStart });
  if (lines.length === 0) lines.push({ text, start: 0 });
  return lines;
}

type ChunkStyle = NonNullable<Member['chunkStyles']>[number];

function chunkStyleAt(styles: ChunkStyle[], absIdx: number): Partial<ChunkStyle> | undefined {
  let merged: Partial<ChunkStyle> | undefined;
  for (const s of styles) {
    if (absIdx >= s.from - 1 && absIdx <= s.to - 1) {
      if (!merged) merged = {};
      if (s.font !== undefined) merged.font = s.font;
      if (s.fontStyle !== undefined) merged.fontStyle = s.fontStyle;
      if (s.color !== undefined) merged.color = s.color;
    }
  }
  return merged;
}

function styleKey(st: Partial<ChunkStyle> | undefined): string {
  if (!st) return '';
  const flags = fontStyleFlags(st.fontStyle);
  const c = st.color !== undefined && st.color !== null ? colorFrom(st.color) : null;
  return `${st.font ?? ''}|${flags.bold ? 'b' : ''}${flags.italic ? 'i' : ''}${flags.underline ? 'u' : ''}|${c ? `${c.red},${c.green},${c.blue}` : ''}`;
}
