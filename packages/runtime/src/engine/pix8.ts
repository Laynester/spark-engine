import { decodePng } from './png.js';

/** Compact raw-indexed frame (replaces the PNG for indexed 8-bit art).
 *
 *  The bundle stores 8-bit colormap PNGs as raw palette indices + a shared
 *  palette (the bitmap's palRel table, byte-identical to the PNG PLTE). The
 *  single-stream deflate crushes flat pixel-art indices far better than the
 *  already-compressed PNG IDAT, and the runtime skips all PNG/zing parsing.
 *
 *  Layout: 'PIX8' + u16LE(width) + u16LE(height) + u16LE(flags) + w*h index
 *  bytes. The palette is NOT inside the frame — the caller supplies it
 *  (member.palette), exactly the table decodePng would have used from the PLTE
 *  chunk (the bundler only converts when they are equal).
 *
 *  flags bit 0 (PIX8_TRUECOLOR): the art is TRUE COLOUR and only STORED indexed
 *  to save space. Its table follows the indices (u16LE count + RGB triples) and
 *  its slot numbers mean nothing in Director's terms, so neither may reach the
 *  movie: `image.paletteRef = #systemMac` would look them up in the Mac table.
 */
export const PIX8_TRUECOLOR = 1;

export function isPix8(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 10 &&
    bytes[0] === 0x50 && bytes[1] === 0x49 && bytes[2] === 0x58 && bytes[3] === 0x38
  );
}

/** Build a PIX8 frame. Pass `table` (RGB triples) only for true-colour art, whose
 *  indices are a storage detail; indexed art gets its palette from the member. */
export function encodePix8(width: number, height: number, indices: Uint8Array, table?: number[]): Uint8Array {
  const out = new Uint8Array(10 + indices.length + (table ? 2 + table.length : 0));
  out.set([
    0x50, 0x49, 0x58, 0x38, // 'PIX8'
    width & 0xff, width >> 8, height & 0xff, height >> 8,
    table ? PIX8_TRUECOLOR : 0, 0,
  ]);
  out.set(indices, 10);
  if (table) {
    const count = table.length / 3;
    out.set([count & 0xff, count >> 8], 10 + indices.length);
    out.set(table, 12 + indices.length);
  }
  return out;
}

/** A PIX8 frame whose indices are a storage detail, not Director colour slots. */
export function isTruecolorPix8(bytes: Uint8Array): boolean {
  return isPix8(bytes) && (bytes[8] & PIX8_TRUECOLOR) !== 0;
}

/** The storage table a true-colour frame carries after its indices. */
function embeddedPalette(bytes: Uint8Array): number[][] {
  let o = 10 + (bytes[4] | (bytes[5] << 8)) * (bytes[6] | (bytes[7] << 8));
  if (bytes.length < o + 2) throw new Error('pix8: truncated palette');
  const count = bytes[o] | (bytes[o + 1] << 8);
  o += 2;
  if (bytes.length < o + count * 3) throw new Error('pix8: truncated palette');
  const out: number[][] = [];
  for (let i = 0; i < count; i++, o += 3) out.push([bytes[o], bytes[o + 1], bytes[o + 2]]);
  return out;
}

export function decodePix8(
  bytes: Uint8Array,
  palette: number[][],
): { width: number; height: number; rgba: Uint8Array; indices: Uint8Array } {
  if (!isPix8(bytes)) throw new Error('pix8: bad magic');
  const width = bytes[4] | (bytes[5] << 8);
  const height = bytes[6] | (bytes[7] << 8);
  const count = width * height;
  if (count === 0) throw new Error('pix8: empty frame');
  if (bytes.length < 10 + count) throw new Error('pix8: truncated indices');
  const indices = bytes.subarray(10, 10 + count);
  const rgba = new Uint8Array(count * 4);
  let o = 0;
  for (let i = 0; i < count; i++) {
    const c = palette[indices[i]];
    if (c) {
      rgba[o++] = c[0];
      rgba[o++] = c[1];
      rgba[o++] = c[2];
    } else {
      o += 3;
    }
    rgba[o++] = 255;
  }
  return { width, height, rgba, indices };
}

/** Decode bundle image bytes to RGBA. PIX8 frames need their palette (the
 *  member's table), except true-colour ones, which decode exactly as the PNG
 *  they came from would: RGBA and no indices. Anything else is a PNG. */
export function decodeImage(
  bytes: Uint8Array,
  palette?: number[][],
): { width: number; height: number; rgba: Uint8Array; indices?: Uint8Array } {
  if (isTruecolorPix8(bytes)) {
    const { width, height, rgba } = decodePix8(bytes, embeddedPalette(bytes));
    return { width, height, rgba };
  }
  if (isPix8(bytes)) {
    if (!palette || palette.length === 0) throw new Error('pix8: palette missing');
    return decodePix8(bytes, palette);
  }
  return decodePng(bytes);
}