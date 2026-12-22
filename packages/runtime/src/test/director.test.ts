import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DirectorEngine } from '../engine/engine.js';
import { encodePix8 } from '../engine/pix8.js';
import { LImage, LList, LMemberRef } from '../lingo/values.js';
import { cursorArt, systemCursor } from '../stage/cursor.js';

const say = (e: DirectorEngine, x: string): unknown => e.interp.evalExpressionString(`string(${x})`);
const ask = (e: DirectorEngine, x: string): unknown => e.interp.evalExpressionString(x);

test('getOne on a list answers the position, as getPos does', () => {
  const e = new DirectorEngine();
  assert.equal(ask(e, '[10, 12, 15, 22].getOne(12)'), 2);
  assert.equal(ask(e, 'getOne([10, 12, 15, 22], 12)'), 2);
  assert.equal(ask(e, '[10, 12].getOne(99)'), 0);
  // BattleShip_Placer_Class asks `pReservedSquare.getOne(x & y) <> 0`; square
  // "00" answered itself, which equals 0, so the top-left square was never taken.
  assert.equal(ask(e, '["00", "01"].getOne("00") <> 0'), 1);
  assert.equal(say(e, '[#a: 10, #b: 12].getOne(12)'), 'b');
});

test('dividing points, rects and lists of whole numbers', () => {
  const e = new DirectorEngine();
  assert.equal(say(e, 'point(5, 6) / 2'), 'point(2, 3)');
  assert.equal(say(e, 'rect(2, 4, 9, 9) / 2'), 'rect(1, 2, 4, 4)');
  assert.equal(say(e, 'point(5, 6) / 2.0'), 'point(2.5, 3)');
  assert.equal(say(e, '[255, 128] / 2'), '[127, 64]');
  assert.equal(say(e, '[255, 128] / 2.0'), '[127.5, 64]');
  assert.equal(say(e, '[5, 9] / [2, 2]'), '[2, 4]');
});

test('list, rect and math functions work in both spellings', () => {
  const e = new DirectorEngine();
  // Help_Tooltip_Class: getProp(tParams, #Msg); Recycler_Prizes: tImage.rect.offset(x, y).
  assert.equal(ask(e, 'getProp([#msg: "hi", #pos: 3], #Msg)'), 'hi');
  assert.equal(say(e, 'rect(0, 0, 4, 5).offset(2, 3)'), 'rect(2, 3, 6, 8)');
  assert.equal(say(e, 'offset(rect(0, 0, 4, 5), 2, 3)'), 'rect(2, 3, 6, 8)');
  assert.equal(say(e, 'rect(2, 2, 4, 4).inflate(1, 2)'), 'rect(1, 0, 5, 6)');
  assert.equal(say(e, 'rect(0, 0, 4, 4).union(rect(1, 1, 9, 9))'), 'rect(0, 0, 9, 9)');
  assert.equal(say(e, 'rect(0, 0, 4, 4).intersect(rect(1, 1, 9, 9))'), 'rect(1, 1, 4, 4)');
  assert.equal(say(e, 'map(point(5, 5), rect(0, 0, 10, 10), rect(0, 0, 20, 40))'), 'point(10, 20)');
  assert.equal(ask(e, 'getPos([3, 4], 4)'), 2);
  assert.equal(ask(e, 'findPos([#a: 1, #b: 2], #b)'), 2);
  assert.equal(ask(e, 'getLast([3, 4])'), 4);
  assert.equal(ask(e, 'offset("media", "Macromedia")'), 6);
  assert.equal(ask(e, 'integer(tan(PI / 4) * 100)'), 100);
  assert.equal(ask(e, 'integer(atan(1) * 1000)'), 785);
  assert.equal(ask(e, 'integer(log(exp(2)) * 100)'), 200);
});

test('sqrt of a whole number is a whole number', () => {
  const e = new DirectorEngine();
  assert.equal(ask(e, 'sqrt(3)'), 2);
  assert.equal(ask(e, 'sqrt(-4)'), 0);
  assert.ok(Math.abs((ask(e, 'sqrt(3.0)') as number) - 1.7320508) < 1e-6);
});

test('ilk with a type accepts the wider types', () => {
  const e = new DirectorEngine();
  for (const x of ['ilk([:], #list)', 'ilk([1], #linearList)', 'ilk(point(1, 1), #list)', 'ilk(rect(1, 1, 2, 2), #list)', 'ilk(5, #number)', 'ilk(1.5, #number)']) {
    assert.equal(ask(e, x), 1, x);
  }
  assert.equal(ask(e, 'ilk([1], #propList)'), 0);
  assert.equal(ask(e, 'ilk("5", #number)'), 0);
});

test('the login handler agrees on a key with the server', () => {
  const e = new DirectorEngine();
  const p = 0x455de99a7bcd4cf7a2d2ed03ad35ee047750cea4b446cd7e297102ebec1daaadn;
  const g = 0x3ef9fba7796ba6145b4dac13739bb5604ee70e2dff95f9c5a846633a4e6e1a5bn;
  const pow = (b: bigint, x: bigint): bigint => {
    let r = 1n;
    for (b %= p; x > 0n; x >>= 1n, b = (b * b) % p) if (x & 1n) r = (r * b) % p;
    return r;
  };
  const server = 0x1234567890abcdef1234567890abcdefn;
  const big = (n: bigint): string => `BigInt_str2bigInt("${n.toString(16)}", 16)`;
  // Login_Handler_Class: the secret is read with base 0, and the size is in digits.
  const secret = 'BigInt_str2bigInt("12FE34DC56BA7990", 0, 30)';
  const sent = BigInt('0x' + String(ask(e, `BigInt_bigInt2str(BigInt_powMod(${big(g)}, ${secret}, ${big(p)}), 16)`)));
  const ours = String(ask(e, `BigInt_bigInt2str(BigInt_powMod(${big(pow(g, server))}, ${secret}, ${big(p)}), 16)`));
  assert.notEqual(sent, 1n);
  assert.equal(ours, pow(sent, server).toString(16).toUpperCase());
});

/** Two overlapping sprites; the stage answers `over` for whatever is under the mouse. */
function cursorStage() {
  const e = new DirectorEngine();
  const art = (name: string, black: number[]): LMemberRef => {
    const m = e.addScriptMember(name, 'unknown', '');
    m.kind = 'bitmap';
    m.regX = 5;
    m.regY = 1;
    const img = new LImage(20, 3);
    const d = img.ensure();
    d.fill(255);
    for (const i of black) d.fill(0, i * 4, i * 4 + 3);
    m.image = img;
    return e.getMember(m.number, m.castLibNumber)!;
  };
  const hand = art('hand', [1, 21, 19]);
  const mask = art('hand.mask', [1, 2, 21, 19]);
  return { e, hand, mask };
}

test('a sprite and the movie each have a mouse cursor', () => {
  const { e, hand, mask } = cursorStage();
  const s = e.getSprite(5);
  assert.equal(e.getSpriteProp(s, 'cursor'), 0);
  assert.equal(e.cursorOver(5), 0);
  ask(e, 'cursor(4)');
  assert.equal(e.cursorOver(5), 4);
  assert.equal(e.cursorOver(0), 4);
  const pair = new LList([hand, mask]);
  e.setSpriteProp(s, 'cursor', pair);
  assert.equal(e.getSpriteProp(s, 'cursor'), pair);
  assert.equal(e.cursorOver(5), pair);
  // -1 is the arrow; 0 hands the choice back to the movie.
  e.setSpriteProp(s, 'cursor', -1);
  assert.equal(e.cursorOver(5), -1);
  e.setSpriteProp(s, 'cursor', 0);
  assert.equal(e.cursorOver(5), 4);
  ask(e, 'cursor(0)');
  assert.equal(e.cursorOver(5), 0);
});

test('an editable field shows the text cursor until something sets another', () => {
  const e = new DirectorEngine();
  const m = e.addScriptMember('Fld', 'unknown', '');
  m.kind = 'text';
  const ref = e.getMember(m.number, m.castLibNumber)!;
  e.setSpriteProp(e.getSprite(6), 'member', ref);
  assert.equal(e.cursorOver(6), 0);
  e.setMemberProp(ref, 'editable', 1);
  assert.equal(e.cursorOver(6), 1);
  // Window_Instance_Class sets the arrow on every element that names no cursor.
  e.setSpriteProp(e.getSprite(6), 'cursor', -1);
  assert.equal(e.cursorOver(6), 1);
  e.setSpriteProp(e.getSprite(6), 'cursor', 4);
  assert.equal(e.cursorOver(6), 4);
});

test('a cursor pair becomes a picture: black, white inside the mask, clear outside', () => {
  const { e, hand, mask } = cursorStage();
  const numbered = new LList([e.getMemberProp(hand, 'number'), e.getMemberProp(mask, 'number')]);
  for (const pair of [new LList([hand, mask]), numbered]) {
    const art = cursorArt(pair, (v) => e.cursorMember(v))!;
    // Director crops to 16 by 16 from the top left; the hot spot is the regPoint.
    assert.deepEqual([art.width, art.height, art.hotX, art.hotY], [16, 3, 5, 1]);
    const px = (i: number): number[] => [...art.rgba.subarray(i * 4, i * 4 + 4)];
    assert.deepEqual(px(1), [0, 0, 0, 255]);
    assert.deepEqual(px(2), [255, 255, 255, 255]);
    assert.equal(px(0)[3], 0);
    assert.deepEqual(px(17), [0, 0, 0, 255]);
  }
  assert.equal(cursorArt(new LList([0, 0]), (v) => e.cursorMember(v)), null);
});

test('numbered cursors use the system ones', () => {
  assert.deepEqual([-1, 0, 1, 2, 4, 200, 280].map(systemCursor), ['default', 'default', 'text', 'crosshair', 'wait', 'none', 'pointer']);
});

test('a bitmap names the palette it was drawn with, and can swap it', () => {
  const e = new DirectorEngine();
  const table = (r: number): number[][] => Array.from({ length: 256 }, (_, i) => [i === 5 ? r : i, 0, 0]);
  const pals = [1, 2].map((n) => {
    const m = e.addScriptMember(`water_palette${n}`, 'unknown', '');
    m.kind = 'palette';
    m.palette = table(n * 100);
    return m;
  });
  const river = e.addScriptMember('jp_river', 'unknown', '');
  river.kind = 'bitmap';
  river.raw = encodePix8(2, 1, new Uint8Array([5, 7]));
  river.palette = table(200);
  const plain = e.addScriptMember('plain', 'unknown', '');
  plain.kind = 'bitmap';
  plain.raw = encodePix8(1, 1, new Uint8Array([1]));
  // Swap_Animation_Class refuses to run unless this is a member, and counts up
  // from its name: water_palette1, water_palette2, …
  assert.equal(say(e, 'ilk(member("jp_river").paletteRef)'), 'member');
  assert.equal(ask(e, 'member("jp_river").paletteRef.name'), 'water_palette2');
  // Dynamic_Downloader asks `ilk(paletteRef) <> #symbol` before reading a name.
  assert.equal(say(e, 'ilk(member("plain").paletteRef)'), 'symbol');
  const ref = e.getMember(river.number, river.castLibNumber)!;
  const red = (): number => (e.getMemberProp(ref, 'image') as LImage).ensure()[0];
  assert.equal(red(), 200);
  e.setMemberProp(ref, 'paletteRef', e.getMember(pals[0].number, pals[0].castLibNumber)!);
  assert.equal(red(), 100);
  assert.equal(ask(e, 'member("jp_river").paletteRef.name'), 'water_palette1');
});

test('a field member hands its border width to the stage', () => {
  const e = new DirectorEngine();
  const seen: Array<{ border?: number }> = [];
  e.adapter = {
    setChannel: (_n: number, v: { border?: number } | null) => { if (v) seen.push(v); },
    refreshChannel: () => {},
  } as unknown as typeof e.adapter;
  const field = e.addScriptMember('poll_answer', 'unknown', '');
  field.kind = 'text';
  const ref = e.getMember(field.number, field.castLibNumber)!;
  e.setMemberProp(ref, 'border', 1);
  e.setSpriteProp(e.getSprite(5), 'member', ref);
  e.flushChannelVisuals();
  assert.equal(seen.at(-1)?.border, 1);
});
