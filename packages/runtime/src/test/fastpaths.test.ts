import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DirectorEngine } from '../engine/engine.js';
import { LColor, LImage, LRect, PropPairs, lingoEquals, resolvePropKey } from '../lingo/values.js';

let seed = 7;
const rnd = (n: number): number => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed % n;
};

/** An image whose alphas are mostly 0/255 with some partial coverage. */
function noise(w: number, h: number, misaligned = false): LImage {
  const img = new LImage(w, h);
  const bytes = misaligned ? new Uint8Array(new ArrayBuffer(w * h * 4 + 1), 1) : new Uint8Array(w * h * 4);
  for (let i = 0; i < bytes.length; i += 4) {
    const white = rnd(4) === 0;
    for (let c = 0; c < 3; c++) bytes[i + c] = white ? 255 : rnd(256);
    bytes[i + 3] = [0, 255, 255, 255, rnd(256)][rnd(5)];
  }
  img.data = bytes;
  return img;
}

const clone = (img: LImage, misaligned: boolean): LImage => {
  const out = new LImage(img.width, img.height);
  out.data = misaligned ? new Uint8Array(new ArrayBuffer(img.data!.length + 1), 1) : new Uint8Array(img.data!.length);
  out.data.set(img.data!);
  out.depth = img.depth;
  return out;
};

test('fillRect: whole-pixel fill equals the byte loop (misaligned buffers take the latter)', () => {
  for (let n = 0; n < 200; n++) {
    const a = noise(9, 7);
    const b = clone(a, true);
    const box = [rnd(12) - 2, rnd(10) - 2, rnd(12), rnd(10)] as const;
    const c = new LColor(rnd(256), rnd(256), rnd(256));
    a.fillRect(...box, c);
    b.fillRect(...box, c);
    assert.deepEqual([...a.data!], [...b.data!]);
  }
});

test('copyPixels: the whole-pixel Copy-ink blit equals the general loop: clipped, stretched, flipped, 8-bit, self-overlapping', () => {
  for (let n = 0; n < 2000; n++) {
    const self = n % 5 === 0;
    const dst = noise(11, 9);
    if (n % 4 === 0) dst.depth = 8;
    const slow = clone(dst, true);
    const src = self ? dst : noise(8, 10);
    const slowSrc = self ? slow : clone(src, true);
    const w = 1 + rnd(10);
    const h = 1 + rnd(9);
    const sx = rnd(8) - 3;
    const sy = rnd(8) - 3;
    const dx = rnd(12) - 4;
    const dy = rnd(12) - 4;
    const srcH = n % 3 === 0 ? 1 + rnd(9) : h;
    const srcW = n % 2 === 0 ? 1 + rnd(10) : w;
    const flipH = n % 11 === 0;
    const flipV = n % 7 === 0;
    const args = [new LRect(dx, dy, dx + w, dy + h), new LRect(sx, sy, sx + srcW, sy + srcH), 0, 255, 0xffffff, null, flipH, flipV] as const;
    dst.copyPixels(src, ...args);
    slow.copyPixels(slowSrc, ...args);
    assert.deepEqual([...dst.data!], [...slow.data!], `case ${n}`);
  }
});

test('string equality folds case, including letters that fold across the ASCII boundary', () => {
  for (const [a, b, want] of [
    ['Abc', 'aBC', true], ['abc', 'abd', false], ['', 'a', false], ['', '', true],
    ['\u212Aelvin', 'kelvin', true], ['\u00C9t\u00E9', '\u00E9T\u00C9', true], ['[a', '{a', false], ['@', '`', false],
  ] as const) assert.equal(lingoEquals(a, b), want, `${a} = ${b}`);
});

test('proplist index stays right across last-entry and middle deletes with duplicate keys', () => {
  const p = new PropPairs();
  const model: [string, number][] = [];
  for (let n = 0; n < 4000; n++) {
    const key = `k${rnd(40)}`;
    const op = rnd(5);
    if (op <= 1) { p.append(key, n); model.push([key, n]); }
    else if (op === 2 && model.length > 25) { p.deleteAt(model.length); model.pop(); }
    else if (op === 3 && model.length > 25) { const i = rnd(model.length); p.deleteAt(i + 1); model.splice(i, 1); }
    else if (op === 4 && model.length > 25) { p.delete(key); const i = model.findIndex(([k]) => k === key); if (i >= 0) model.splice(i, 1); }
    const probe = `k${rnd(40)}`;
    assert.equal(p.get(probe), model.find(([k]) => k === probe)?.[1]);
    assert.equal(resolvePropKey(p, probe.toUpperCase()), model.find(([k]) => k === probe)?.[0]);
  }
});

test('line chunks do not rescan the text for a separator it never uses', () => {
  const e = new DirectorEngine();
  const text = Array.from({ length: 500 }, (_, i) => `line ${i}`).join('\r');
  const original = String.prototype.indexOf;
  let searches = 0;
  String.prototype.indexOf = function (this: string, ...a: [string, number?]) {
    if (a[0] === '\n') searches++;
    return original.apply(this, a);
  };
  try {
    assert.equal(e.interp.getChunkValue(text, 'line', 500, 500), 'line 499');
  } finally {
    String.prototype.indexOf = original;
  }
  assert.ok(searches <= 1, `expected one LF search, saw ${searches}`);
});

test('copyPixels ink 40 (Lighten) with the default colours copies the art; ink 37 (Lightest) keeps the brighter pixel', () => {
  for (const [ink, want] of [[40, [10, 20, 30]], [37, [200, 200, 200]]] as const) {
    const src = new LImage(1, 1);
    src.data = new Uint8Array([10, 20, 30, 255]);
    const dst = new LImage(1, 1);
    dst.data = new Uint8Array([200, 200, 200, 255]);
    dst.copyPixels(src, new LRect(0, 0, 1, 1), new LRect(0, 0, 1, 1), ink);
    assert.deepEqual([...dst.data!.subarray(0, 3)], [...want], `ink ${ink}`);
  }
});

/** The avatar canvas: white buffer, translucent glass pasted on, blitted to the member image. */
function glassCanvas(): LImage {
  const white = (w: number): LImage => {
    const img = new LImage(w, 1);
    img.data = new Uint8Array(w * 4).fill(255);
    return img;
  };
  const solid = (r: number, g: number, b: number): LImage => {
    const img = new LImage(1, 1);
    img.data = new Uint8Array([r, g, b, 255]);
    return img;
  };
  const buffer = white(4);
  const at = (x: number) => new LRect(x, 0, x + 1, 1);
  buffer.copyPixels(solid(40, 40, 40), at(1), at(0), 36); // the avatar behind the window
  for (const x of [0, 1, 2]) buffer.copyPixels(solid(100, 200, 250), at(x), at(0), 36, 153); // 60% glass
  buffer.copyPixels(solid(9, 9, 9), at(2), at(0), 36); // a frame painted over the glass
  const member = white(4);
  member.copyPixels(buffer, new LRect(0, 0, 4, 1), new LRect(0, 0, 4, 1));
  return member;
}

test('car windows: translucent art over the white canvas stays translucent once ink 36 keys the white', () => {
  const canvas = glassCanvas();
  const pixels = Uint8ClampedArray.from(canvas.ensure());
  assert.deepEqual([...pixels.subarray(0, 4)], [162, 222, 252, 255], 'the image itself keeps the mixed colour');
  assert.equal(canvas.restoreGlass(pixels), true);
  const near = (at: number, want: number[]) =>
    want.forEach((v, c) => assert.ok(Math.abs(pixels[at * 4 + c] - v) <= 1, `pixel ${at}: ${[...pixels.subarray(at * 4, at * 4 + 4)]} vs ${want}`));
  near(0, [100, 200, 250, 153]); // glass over nothing: its own colour at 60%
  assert.equal(pixels[7], 255, 'glass over the avatar stays solid');
  assert.deepEqual([...pixels.subarray(8, 12)], [9, 9, 9, 255], 'art painted over glass stays solid');
});

test('car windows: repainting the canvas forgets the old glass', () => {
  const canvas = glassCanvas();
  canvas.fillRect(0, 0, 4, 1, new LColor(255, 255, 255));
  assert.equal(canvas.restoreGlass(Uint8ClampedArray.from(canvas.ensure())), false);
});
