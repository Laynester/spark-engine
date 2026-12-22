/**
 * Director's mouse cursors: numbered system ones, and pictures given as a list
 * of a cast member and its mask (drmx2004_scripting_ref.txt, `cursor`).
 */
import { LList, LMemberRef, asNum, type LImage, type LVal } from '../lingo/values.js';

const SYSTEM: Record<number, string> = {
  1: 'text', 2: 'crosshair', 3: 'cell', 4: 'wait', 5: 'move', 6: 'ns-resize', 200: 'none', 254: 'help',
  256: 'crosshair', 258: 'crosshair', 260: 'grab', 266: 'text', 272: 'crosshair', 280: 'pointer', 281: 'crosshair',
  282: 'wait', 283: 'wait', 284: 'ns-resize', 285: 'ew-resize', 286: 'nwse-resize', 290: 'grabbing', 291: 'no-drop',
  292: 'copy', 296: 'ew-resize', 297: 'ns-resize', 298: 'nesw-resize', 299: 'nwse-resize', 302: 'zoom-in',
  303: 'zoom-out', 309: 'move',
};

/** The CSS name of a numbered Director cursor. */
export function systemCursor(n: number): string {
  return SYSTEM[n] ?? 'default';
}

export interface CursorMember {
  image: LImage;
  regX: number;
  regY: number;
}

export interface CursorArt {
  width: number;
  height: number;
  hotX: number;
  hotY: number;
  rgba: Uint8ClampedArray<ArrayBuffer>;
}

/** Director crops a cursor picture to this many pixels a side. */
const MAX_SIDE = 16;

/**
 * The picture of a `[member, mask]` cursor, or null when there is none to show.
 * Both are 1-bit art: the mask's black pixels are the ones drawn.
 */
export function cursorArt(value: LVal, find: (member: LVal) => CursorMember | null): CursorArt | null {
  if (!(value instanceof LList)) return null;
  const pic = find(value.items[0] ?? null);
  if (!pic) return null;
  const mask = value.items.length > 1 ? find(value.items[1]) : null;
  const width = Math.min(MAX_SIDE, Math.round(pic.image.width));
  const height = Math.min(MAX_SIDE, Math.round(pic.image.height));
  if (width <= 0 || height <= 0) return null;
  const isBlack = (img: LImage, x: number, y: number): boolean => {
    if (x >= img.width || y >= img.height) return false;
    const d = img.ensure();
    const o = (y * Math.round(img.width) + x) * 4;
    return d[o + 3] >= 128 && d[o] + d[o + 1] + d[o + 2] < 384;
  };
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const black = isBlack(pic.image, x, y);
      if (!black && !(mask && isBlack(mask.image, x, y))) continue;
      const o = (y * width + x) * 4;
      if (!black) rgba.fill(255, o, o + 3);
      rgba[o + 3] = 255;
    }
  }
  const inside = (v: number, size: number): number => Math.max(0, Math.min(size - 1, Math.round(v)));
  return { width, height, hotX: inside(pic.regX, width), hotY: inside(pic.regY, height), rgba };
}

/** What tells one cursor value from another, so its picture is built once. */
export function cursorKey(value: LVal): string {
  if (!(value instanceof LList)) return String(asNum(value));
  return value.items.map((v) => (v instanceof LMemberRef ? `${v.castLibNumber}:${v.number}` : String(asNum(v)))).join('|');
}
