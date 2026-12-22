import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LImage, LRect, LSymbol, PropPairs, lingoEquals } from '../lingo/values.js';
import { bakeSurface, matteRegionMask } from '../stage/matte.js';

/** Bytes put on the JS heap by one run of `work`, once it is warmed up. */
function heapPerRun(work: () => void): number {
  for (let i = 0; i < 200; i++) work();
  let least = Infinity;
  for (let i = 0; i < 40; i++) {
    const before = process.memoryUsage().heapUsed;
    work();
    const grown = process.memoryUsage().heapUsed - before;
    // A collection in between makes the difference negative: not a reading.
    if (grown >= 0) least = Math.min(least, grown);
  }
  return least;
}

/** A body-part-like picture: white surround, coloured middle. */
function part(w: number, h: number): LImage {
  const img = new LImage(w, h);
  const d = img.ensure();
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const inside = x > w / 4 && x < (3 * w) / 4 && y > h / 4 && y < (3 * h) / 4;
      d.set(inside ? [x * 3, y * 3, 90, 255] : [255, 255, 255, 255], (y * w + x) * 4);
    }
  }
  return img;
}

test('drawing avatar parts creates no objects per pixel', () => {
  const src = part(64, 64);
  const dst = new LImage(64, 64);
  const rect = new LRect(0, 0, 64, 64);
  for (const [ink, blend] of [[41, 255], [8, 128], [36, 128], [0, 128]] as const) {
    const bytes = heapPerRun(() => dst.copyPixels(src, rect, rect, ink, blend, 0xc08040));
    assert.ok(bytes < 16_384, `ink ${ink} blend ${blend}: ${bytes} bytes for 4096 pixels`);
  }
});

test('keying the background of a surface creates no objects per pixel', () => {
  const src = part(96, 96);
  const out = new Uint8ClampedArray(96 * 96 * 4);
  const bake = heapPerRun(() => { bakeSurface(src.ensure(), 96, 96, 'matte', null, null, 8, 0, undefined, null, null, null, out); });
  assert.ok(bake < 16_384, `matte bake: ${bake} bytes for 9216 pixels`);
  const region = heapPerRun(() => { matteRegionMask(src.ensure(), 96, 96, 0, 0, 96, 96, undefined, null, true); });
  assert.ok(region < 16_384, `matte region: ${region} bytes for 9216 pixels`);
});

test('missing a key in a short property list builds no lookup table', () => {
  // The first miss of a NEW list is the case that matters: option lists live for one call.
  const table = (l: PropPairs): unknown => (l as unknown as { lower: unknown }).lower;
  const short = new PropPairs([['ink', 8], ['blend', 50], ['maskImage', 1]]);
  assert.equal(short.lowerKey('bgColor'), undefined);
  assert.equal(table(short), null);
  const long = new PropPairs(Array.from({ length: 40 }, (_, i): [string, number] => ['K' + i, i]));
  assert.equal(long.lowerKey('bgColor'), undefined);
  assert.notEqual(table(long), null, 'a long list does build one');
});

test('short property lists still fold case and keep the first spelling', () => {
  const l = new PropPairs([['Foo', 1], ['foo', 2], ['Bar', 3]]);
  assert.equal(l.lowerKey('FOO'), 'Foo');
  assert.equal(l.lowerKey('bar'), 'Bar');
  assert.equal(l.lowerKey('baz'), undefined);
  l.delete('Foo');
  assert.equal(l.lowerKey('FOO'), 'foo');
  assert.equal(new PropPairs([['', 1]]).lowerKey(''), '');
  for (let i = 0; i < 40; i++) l.set('K' + i, i);
  assert.equal(l.lowerKey('k39'), 'K39');
});

test('a symbol equals a string whatever the case', () => {
  assert.ok(lingoEquals(new LSymbol('Info'), 'iNFO'));
  assert.ok(lingoEquals('iNFO', new LSymbol('Info')));
  assert.ok(!lingoEquals(new LSymbol('Info'), 'inf'));
  assert.ok(!lingoEquals('', new LSymbol('Info')));
});

test('a texture source does not keep its pixels once destroyed', async () => {
  const { pixelSource } = await import('../stage/pixi.js');
  const pixels = new Uint8Array(4 * 4 * 4);
  const source = pixelSource(pixels, 4, 4);
  assert.equal(source.resource, pixels);
  assert.equal(source.width, 4);
  source.destroy();
  const held = Object.values(source).flatMap((v) => (v && typeof v === 'object' ? [v, ...Object.values(v)] : [v]));
  assert.ok(!held.includes(pixels));
});

test('removing names from a big property list does not rebuild its index each time', () => {
  const l = new PropPairs();
  for (let i = 0; i < 13_000; i++) l.append('member ' + i, i);
  l.get('member 1');
  let next = 100;
  const bytes = heapPerRun(() => { l.delete('member ' + next); next++; l.get('member 12000'); });
  assert.ok(bytes < 100_000, `${bytes} bytes per removal`);
  assert.equal(l.get('member 12000'), 12_000);
});

test('colour tables share the entries that hold the same colour', async () => {
  const { parsePalette, parsePaletteBytes } = await import('../engine/members.js');
  const a = parsePalette('JASC-PAL\n0100\n2\n255 255 255\n1 2 3\n');
  const b = parsePaletteBytes(Uint8Array.from([0x50, 0x41, 0x4c, 0x42, 2, 0, 1, 2, 3, 3, 2, 1]));
  assert.deepEqual(a, [[255, 255, 255], [1, 2, 3]]);
  assert.deepEqual(b, [[1, 2, 3], [3, 2, 1]]);
  assert.equal(a[1], b[0]);
});
