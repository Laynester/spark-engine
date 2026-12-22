import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DirectorEngine } from '../engine/engine.js';
import { CastLib, Member } from '../engine/members.js';
import { LImage, LList, type LObject } from '../lingo/values.js';
import { spritePixelAt } from '../stage/pixi.js';
import { inkUsesPixelHitTest } from '../stage/matte.js';

/** An opaque w x h bitmap in channel `ch`, registration point at its top left. */
function opaqueSprite(e: DirectorEngine, ch: number, w: number, h: number, props: Record<string, number>): void {
  const m = new Member(1, ch, `art${ch}`, 'bitmap');
  m.image = new LImage(w, h);
  m.image.ensure().fill(255);
  const cast = e.casts[0] ?? new CastLib(1, 'internal');
  cast.members.set(ch, m);
  e.membersByGlobal.set((1 << 16) | ch, m);
  e.setSpriteProp(e.getSprite(ch), 'castNum', (1 << 16) | ch);
  for (const [k, v] of Object.entries(props)) e.setSpriteProp(e.getSprite(ch), k, v);
}

/** The stage x columns at which `the rollover` reports the channel. */
function columns(e: DirectorEngine, ch: number, y: number): number[] {
  const out: number[] = [];
  for (let x = 90; x < 130; x++) {
    e.dispatchPointerEvent('mouseMove', 0, x, y);
    if (e.interp.evalExpressionString('the rollover') === ch) out.push(x);
  }
  return out;
}

test('a sprite owns exactly the columns and rows it draws, not one more', () => {
  const e = new DirectorEngine();
  opaqueSprite(e, 40, 10, 6, { locH: 100, locV: 50, ink: 8 });
  const cols = columns(e, 40, 52);
  assert.deepEqual([cols[0], cols.at(-1), cols.length], [100, 109, 10]);
  e.dispatchPointerEvent('mouseMove', 0, 105, 55);
  assert.equal(e.interp.evalExpressionString('the rollover'), 40, 'last drawn row');
  e.dispatchPointerEvent('mouseMove', 0, 105, 56);
  assert.equal(e.interp.evalExpressionString('the rollover'), 0, 'the row below is not the sprite');
});

test('a mirrored sprite (rotation 180 + skew 180) owns the columns it draws left of its loc', () => {
  const e = new DirectorEngine();
  opaqueSprite(e, 40, 10, 6, { locH: 120, locV: 50, ink: 8, rotation: 180, skew: 180 });
  const cols = columns(e, 40, 52);
  assert.deepEqual([cols[0], cols.at(-1), cols.length], [110, 119, 10]);
});

test('spritePixelAt samples the art pixel drawn at a stage point', () => {
  const plain = { rotation: 0, skew: 0, flipH: 0, flipV: 0, locH: 100, locV: 50 };
  const mirrored = { ...plain, rotation: 180, skew: 180 };
  assert.deepEqual(spritePixelAt(plain, 100, 50, 10, 6, 10, 6, 100, 50), { px: 0, py: 0 });
  assert.deepEqual(spritePixelAt(plain, 100, 50, 10, 6, 10, 6, 109, 55), { px: 9, py: 5 });
  assert.equal(spritePixelAt(plain, 100, 50, 10, 6, 10, 6, 110, 52), null);
  assert.deepEqual(spritePixelAt(mirrored, 100, 50, 10, 6, 10, 6, 99, 50), { px: 0, py: 0 });
  assert.deepEqual(spritePixelAt(mirrored, 100, 50, 10, 6, 10, 6, 90, 50), { px: 9, py: 0 });
  assert.equal(spritePixelAt(mirrored, 100, 50, 10, 6, 10, 6, 100, 50), null);
  // A 2x stretch: two stage pixels per art pixel.
  assert.deepEqual(spritePixelAt(plain, 100, 50, 20, 12, 10, 6, 101, 51), { px: 0, py: 0 });
  assert.deepEqual(spritePixelAt(plain, 100, 50, 20, 12, 10, 6, 119, 61), { px: 9, py: 5 });
});

test('ink 36 keeps its rectangle unless the sprite is mirrored', () => {
  assert.equal(inkUsesPixelHitTest(36), false);
  assert.equal(inkUsesPixelHitTest(36, true), false);
  assert.equal(inkUsesPixelHitTest(36, false, true), true, 'validateEvent samples mirrored art at the wrong pixel');
  assert.equal(inkUsesPixelHitTest(0, false, true), false);
});

test('the doubleClick needs both presses at the same spot, and a third press starts over', () => {
  const e = new DirectorEngine();
  const realNow = Date.now;
  let now = 1000;
  Date.now = () => now;
  const press = (x: number, y: number): unknown => {
    now += 150;
    e.dispatchPointerEvent('mouseDown', 1, x, y);
    const r = e.interp.evalExpressionString('the doubleClick');
    e.dispatchPointerEvent('mouseUp', 1, x, y);
    return r;
  };
  try {
    assert.equal(press(100, 100), 0);
    assert.equal(press(160, 130), 0, 'a quick click on another tile is a new single click');
    assert.equal(press(161, 131), 1, 'a small wobble is still a double click');
    assert.equal(press(161, 131), 0, 'the third press is a single click');
    assert.equal(press(161, 131), 1, 'and the fourth completes the next double click');
  } finally {
    Date.now = realNow;
  }
});

test('the clickLoc is where the last press landed', () => {
  const e = new DirectorEngine();
  e.dispatchPointerEvent('mouseDown', 0, 33, 44);
  e.dispatchPointerEvent('mouseMove', 0, 70, 80);
  assert.equal(e.interp.evalExpressionString('the clickLoc.locH'), 33);
  assert.equal(e.interp.evalExpressionString('the clickLoc.locV'), 44);
});

test('getPixel reads a fully transparent pixel of 32-bit art as white, the room\'s "nothing here"', () => {
  const e = new DirectorEngine();
  opaqueSprite(e, 40, 4, 4, { locH: 0, locV: 0 });
  const data = e.membersByGlobal.get((1 << 16) | 40)!.image!.ensure();
  data.set([0, 0, 0, 0], 0); // a hole: the chair art stores black under alpha 0
  data.set([0, 0, 0, 255], 4); // real black art
  data.set([0, 0, 0, 1], 8); // barely visible is still art
  const hex = (x: number): unknown => e.interp.evalExpressionString(`sprite(40).member.image.getPixel(${x}, 0).hexString()`);
  assert.deepEqual([hex(0), hex(1), hex(2)], ['#FFFFFF', '#000000', '#000000']);
  assert.equal(e.interp.evalExpressionString('sprite(40).member.image.getPixel(0, 0, #integer)'), 0, 'the raw value is untouched');
});

test('an unscripted overlay does not hide the scripted sprite below from the rollover', () => {
  // Every private room gets `room_dimmer_image`: 800x600, no script, on top.
  // Room Interface::validateEvent compares sprite(the rollover)'s id with the
  // clicked object, so answering the overlay switched its see-through test off.
  const e = new DirectorEngine();
  e.addScriptMember('Broker', 'movie', ['on new me', '  return me', 'end'].join('\n'));
  const broker = () => new LList([e.interp.evalExpressionString('new(script("Broker"))') as LObject]);
  opaqueSprite(e, 40, 10, 10, { locH: 0, locV: 0, locZ: 1 });
  opaqueSprite(e, 41, 10, 10, { locH: 0, locV: 0, locZ: 2 });
  opaqueSprite(e, 42, 80, 60, { locH: 0, locV: 0, locZ: 900 });
  e.setSpriteProp(e.getSprite(40), 'scriptInstanceList', broker());
  e.setSpriteProp(e.getSprite(41), 'scriptInstanceList', broker());
  const over = (x: number): unknown => {
    e.dispatchPointerEvent('mouseMove', 0, x, 5);
    return e.interp.evalExpressionString('the rollover');
  };
  assert.equal(over(5), 41, 'the front scripted sprite');
  e.setSpriteProp(e.getSprite(41), 'visible', 0);
  assert.equal(over(5), 40, 'hidden by validateEvent: the next scripted sprite');
  assert.equal(over(50), 42, 'with nothing scripted there, the overlay itself');
});
