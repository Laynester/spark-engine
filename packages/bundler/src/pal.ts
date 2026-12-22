import { parsePalette, parsePaletteBytes } from '@spark/runtime';

/** Compact binary palette encoding used inside bundles.
 *
 *  Palettes are the corpus's biggest text bucket (~98MB raw across ~45k
 *  files). The JASC-PAL text form ("255 255 255\n" x256) deflates to ~21%,
 *  but the same colors as raw RGB triples deflate measurably smaller (23%
 *  measured on real casts) — plus the runtime skips the text parse entirely.
 *
 *  Format: 'PALB' + u16LE(count) + count*3 RGB bytes.
 *  Any .pal that isn't clean JASC triplets falls back to shipping the text
 *  (the runtime's parsePaletteBytes detects the magic and handles both).
 */

/** Encode a JASC-PAL text payload into the binary form, or null when it
 *  isn't parseable (caller ships the raw text instead). Uses the SAME
 *  per-line triplet regex as the runtime's parsePalette, so the decoded
 *  table is byte-identical to what the text parse would produce. */
export function encodePalette(bytes: Uint8Array): Uint8Array | null {
  const colors = parsePalette(new TextDecoder().decode(bytes));
  if (colors.length === 0 || colors.length > 65535) return null;
  return encodeColors(colors.flat());
}

/** The PALB form of a table given as a flat run of RGB bytes. */
export function encodeColors(rgb: number[]): Uint8Array {
  const count = rgb.length / 3;
  const out = new Uint8Array(6 + rgb.length);
  out.set([0x50, 0x41, 0x4c, 0x42, count & 0xff, count >> 8]); // 'PALB' + count
  out.set(rgb, 6);
  return out;
}

export function isPaletteBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 6 && bytes[0] === 0x50 && bytes[1] === 0x41 && bytes[2] === 0x4c && bytes[3] === 0x42;
}

/** Decode palette bytes (PALB binary or JASC-PAL text) with the runtime's own
 *  reader, so index slots always match what the engine computes. */
export const parsePalTable = parsePaletteBytes;
