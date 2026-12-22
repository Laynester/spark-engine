import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DirectorEngine } from '../engine/engine.js';
import { LImage } from '../lingo/values.js';

// Slots 0 and 2 are both white, like `floor_fuzzy1`: 0 is the background, 2 is floor.
const PALETTE = [[255, 255, 255], [0, 0, 0], [255, 255, 255], [203, 203, 204]];
// 5x2: background, floor white open to the background, outline.
const ART = [0, 2, 3, 2, 1, 0, 0, 2, 3, 1];

/** Runs `body` on the art `s`; answers 1 for each pixel of the returned image that is still red. */
function run(body: string): string {
  const e = new DirectorEngine();
  const art = new LImage(5, 2);
  art.palette = PALETTE;
  art.indices = Uint8Array.from(ART);
  art.data = Uint8Array.from(ART.flatMap((i) => [...PALETTE[i], 255]));
  e.addScriptMember('t', 'movie', `on tst s\n  ${body}\nend`);
  const h = e.globalHandlers.get('tst')!;
  const out = e.interp.callHandler(h.script, h.handler, [art], null, new Set()) as LImage;
  const d = out.ensure();
  return ART.map((_, i) => (d[i * 4] === 255 && d[i * 4 + 1] === 0 ? '1' : '0')).join('');
}

// Red shows wherever the matte cut the art out.
const PASTE = 't = image(i.width, i.height, 32)\n  t.fill(t.rect, rgb(255, 0, 0))\n  t.copyPixels(i, t.rect, i.rect, [#maskImage: i.createMatte(), #ink: 41])\n  return t';
const FLIP = 'i = image(s.width, s.height, s.depth, s.paletteRef)\n  i.copyPixels(s, [point(5, 0), point(0, 0), point(0, 2), point(5, 2)], s.rect)\n  ';

test('createMatte of a flipped copy cuts out the background slot, not the floor that is also white', () => {
  assert.equal(run(`i = s\n  ${PASTE}`), '1000011000', 'the art itself');
  assert.equal(run(FLIP + PASTE), '0000100011', 'its mirror image');
});

test('a plain same-size copy keeps the palette slots too', () => {
  assert.equal(run(`i = image(5, 2, 32, s.paletteRef)\n  i.copyPixels(s, s.rect, s.rect)\n  ${PASTE}`), '1000011000');
});

test('painting over the copy drops the slots it was copied with', () => {
  // All white now, so everything is background again.
  assert.equal(run(`${FLIP}i.fill(i.rect, rgb(255, 255, 255))\n  ${PASTE}`), '1111111111');
});

test('a partial paste over the copy drops them as well', () => {
  const black = 'b = image(1, 1, 32)\n  b.fill(b.rect, rgb(0, 0, 0))\n  i.copyPixels(b, rect(0, 0, 1, 1), b.rect)\n  ';
  assert.equal(run(`${FLIP}${black}${PASTE}`), '0101100111');
});

test('a true 32-bit canvas has no palette slots to keep', () => {
  // By colour, the white floor touching the background goes with it.
  assert.equal(run(`i = image(5, 2, 32)\n  i.copyPixels(s, s.rect, s.rect)\n  ${PASTE}`), '1101011100');
});
