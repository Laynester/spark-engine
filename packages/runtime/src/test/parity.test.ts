import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { DirectorEngine } from '../engine/engine.js';
import { Member } from '../engine/members.js';
import { decodeScript, encodeScript } from '../lingo/bytecode.js';
import { parseLingo } from '../lingo/parser.js';
import { NO_GLOBALS } from '../lingo/interpreter.js';
import { LRect, type LImage, type LVal } from '../lingo/values.js';
import { maskPixels } from '../stage/matte.js';

/** A 1x1 RGBA PNG. */
function onePixelPng(): Uint8Array {
  return new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'));
}

function engineWithWarnings(): { e: DirectorEngine; warnings: string[]; run: (body: string) => LVal } {
  const e = new DirectorEngine();
  const warnings: string[] = [];
  const warn = e.warn.bind(e);
  e.warn = (msg: string) => {
    warnings.push(msg);
    warn(msg);
  };
  let n = 0;
  const run = (body: string): LVal => {
    const name = `probe${++n}`;
    e.addScriptMember(name, 'movie', `on ${name}\n${body}\nend`);
    const h = e.globalHandlers.get(name)!;
    return e.interp.callHandler(h.script, h.handler, [], null, NO_GLOBALS);
  };
  return { e, warnings, run };
}

test('the result is the value the last handler returned (pool ripples pick their slot with it)', () => {
  const { e, warnings, run } = engineWithWarnings();
  e.addScriptMember('dice', 'movie', 'on diceRoll\n  return 7\nend\non quiet\n  x = 1\nend');
  assert.equal(run('diceRoll()\n  return the result'), 7);
  // hh_room_pool/0013: twenty ripples are asked, and a busy one returns nothing.
  e.addScriptMember(
    'Ripple Class',
    'parent',
    'property pID, pAvailable\non define me, a, b\n  pID = a\n  pAvailable = b\nend\non getAvailableRipple me\n  if pAvailable then\n    return pID\n  end if\nend',
  );
  const pick = run(
    'l = []\n  repeat with f = 1 to 4\n    o = script("Ripple Class").new()\n    o.define(f, f < 4)\n    l.add(o)\n  end repeat\n  call(#getAvailableRipple, l)\n  return the result',
  );
  assert.equal(pick, 3, 'the last ripple that answered, not the busy one after it');
  assert.deepEqual(warnings, []);
});

test('sprite.intersects compares the bounding boxes (chess pieces are dropped with it)', () => {
  const { e, warnings, run } = engineWithWarnings();
  const place = (n: number, l: number, t: number): void => {
    e.setSpriteProp(e.getSprite(n), 'rect', new LRect(l, t, l + 10, t + 10));
  };
  place(5, 0, 0);
  place(6, 5, 5);
  place(7, 10, 0);
  assert.equal(run('return sprite(5).intersects(6)'), 1);
  assert.equal(run('return sprite(5).intersects(sprite(6))'), 1);
  assert.equal(run('return sprite(5).intersects(7)'), 0, 'touching edges do not overlap');
  assert.deepEqual(warnings, []);
});

test('the ticks run at 60 a second', () => {
  const { run } = engineWithWarnings();
  const ticks = run('return the ticks') as number;
  assert.ok(Math.abs(ticks - (Date.now() * 60) / 1000) < 30, `got ${ticks}`);
});

test('randomSeed, editShortcutsEnabled and lineHeight can be read back', () => {
  const { warnings, run } = engineWithWarnings();
  assert.equal(run('the randomSeed = 1234\n  return the randomSeed'), 1234);
  assert.equal(run('the editShortcutsEnabled = 1\n  return the editShortcutsEnabled'), 1);
  assert.equal(run('m = new(#field)\n  m.lineHeight = 9\n  return m.lineHeight'), 9);
  assert.deepEqual(warnings.filter((w) => !w.includes('member creation')), []);
});

test('postNetText posts a property list as a form and text as plain text', async () => {
  const { e, warnings, run } = engineWithWarnings();
  const sent: { url: string; init: RequestInit }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url, init });
    return new Response('thanks');
  }) as unknown as typeof fetch;
  try {
    const id = run('return postNetText("http://x/log", ["step": 8, "account id": "a&b"])') as number;
    run('return postNetText("http://x/raw", "hello")');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(e.netDone(id), 1);
    assert.equal(e.netTextResult(id), 'thanks');
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(sent[0].init.method, 'POST');
  assert.equal(String(sent[0].init.body), 'step=8&account+id=a%26b');
  assert.equal(String(sent[1].init.body), 'hello');
  assert.deepEqual(warnings, []);
});

test('a script loads without building its handler bodies until they are used', () => {
  const src = 'property pA\non one me, x\n  return [x, "a", #b, 1.5]\nend\non two\n  put 1\nend';
  const script = decodeScript(encodeScript(parseLingo(src)));
  const body = Object.getOwnPropertyDescriptor(script.handlers[0], 'body');
  assert.equal(typeof body?.get, 'function', 'the body is decoded on demand');
  assert.equal(script.handlers[0].body, script.handlers[0].body, 'and only once');
  assert.deepEqual(script.handlers.map((h) => h.body), parseLingo(src).handlers.map((h) => h.body));
});

test('damaged bytecode is still refused when the cast loads', () => {
  const bytes = encodeScript(parseLingo('on one\n  return 1\nend'));
  const bad = bytes.slice();
  bad[bad.length - 11] = 0xee;
  assert.throws(() => decodeScript(bad));
  assert.throws(() => decodeScript(bytes.slice(0, bytes.length - 4)));
});

const corpus = new URL('../../../../exported/31/', import.meta.url);
test('every hotel script survives the on-demand decode', { skip: !existsSync(corpus) }, () => {
  let handlers = 0;
  for (const cast of readdirSync(corpus)) {
    const dir = new URL(`${cast}/scripts/`, corpus);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.ls')) continue;
      const parsed = parseLingo(readFileSync(new URL(encodeURIComponent(f), dir), 'utf8'));
      const got = decodeScript(encodeScript(parsed));
      // Read back to front: no body may depend on an earlier one being decoded.
      for (let i = parsed.handlers.length - 1; i >= 0; i--) {
        assert.equal(JSON.stringify(got.handlers[i].body), JSON.stringify(parsed.handlers[i].body), `${cast}/${f}`);
        handlers++;
      }
    }
  }
  assert.ok(handlers > 5000, `checked ${handlers}`);
});

test('a member reads its palette file on first use, once', () => {
  const m = new Member(1, 1, 'art', 'bitmap');
  let reads = 0;
  const table = [[1, 2, 3], [4, 5, 6]];
  m.setPaletteSource(() => {
    reads++;
    return table;
  });
  assert.equal(reads, 0);
  assert.equal(m.palette, table);
  assert.equal(m.palette, table);
  assert.equal(reads, 1);
  m.setPaletteSource(() => table);
  m.palette = undefined;
  assert.equal(m.palette, undefined, 'an assignment wins over the file');

});

test('ink 9 shows what the movie painted, still through its mask (pool ripples)', () => {
  const calls: { kind: string; image?: unknown; maskBytes?: Uint8Array; maskRegX?: number }[] = [];
  const adapter = {
    setBackground() {},
    resize() {},
    refreshChannel() {},
    setChannel(_ch: number, v: (typeof calls)[number] | null) {
      if (v) calls.push(v);
    },
  };
  const e = new DirectorEngine(adapter as never);
  const bitmap = (name: string, regX: number): Member => {
    const m = e.addScriptMember(name, 'unknown', '');
    m.kind = 'bitmap';
    m.script = undefined;
    m.regX = regX;
    m.raw = onePixelPng();
    return m;
  };
  const water = bitmap('vesi1', 0);
  const mask = bitmap('vesimask1', 1);
  const s = e.getSprite(5);
  e.setSpriteProp(s, 'member', (water.castLibNumber << 16) | water.number);
  e.setSpriteProp(s, 'ink', 9);
  e.flushChannelVisuals();
  assert.equal(calls.at(-1)!.kind, 'bitmap', 'untouched art comes from the file');

  e.addScriptMember('paint', 'movie', 'on paint\n  i = member("vesi1").image\n  i.fill(i.rect, rgb(0, 153, 153))\nend');
  const h = e.globalHandlers.get('paint')!;
  e.interp.callHandler(h.script, h.handler, [], null, NO_GLOBALS);
  e.flushChannelVisuals();
  const last = calls.at(-1)!;
  assert.equal(last.kind, 'image');
  assert.equal(last.image, water.image);
  assert.equal(last.maskBytes, mask.raw);
  assert.equal(last.maskRegX, 1);
});

test('maskPixels copies the surface and cuts it with the mask', () => {
  const src = new Uint8Array([10, 20, 30, 255, 40, 50, 60, 255]);
  const mask = { width: 2, height: 1, rgba: new Uint8Array([0, 0, 0, 255, 255, 255, 255, 255]), offX: 0, offY: 0 };
  const out = maskPixels(src, 2, 1, mask, new Uint8ClampedArray(8));
  assert.deepEqual([...out], [10, 20, 30, 255, 40, 50, 60, 0]);
  assert.equal(src[7], 255, 'the member image itself is not touched');
});

function paintProbe(body: string): number[][] {
  const { warnings, run } = engineWithWarnings();
  const img = run(`${body}\n  return i`) as LImage;
  const d = img.ensure();
  const rows: number[][] = [];
  for (let y = 0; y < img.height; y++) {
    rows.push([]);
    for (let x = 0; x < img.width; x++) rows[y].push(d[(y * img.width + x) * 4]);
  }
  assert.deepEqual(warnings, []);
  return rows;
}

test('image.draw honours #shapeType: an oval is a closed ring, not a box', () => {
  const rows = paintProbe('i = image(20, 10, 32)\n  i.fill(i.rect, rgb(255, 255, 255))\n  i.draw(rect(0, 0, 20, 10), [#shapeType: #oval, #color: rgb(0, 0, 0)])');
  assert.equal(rows[0][0], 255, 'the corner of the box stays clear');
  assert.equal(rows[5][10], 255, 'the inside is not filled');
  assert.equal(rows[0][10], 0);
  assert.equal(rows[9][10], 0);
  for (let x = 3; x < 17; x++) assert.ok(rows.slice(0, 5).some((r) => r[x] === 0), `gap in the top at x=${x}`);
  assert.deepEqual(rows[2], [...rows[2]].reverse(), 'and it is symmetrical');
});

test('an oval that runs off the picture is cut, not squashed', () => {
  const whole = paintProbe('i = image(20, 10, 32)\n  i.fill(i.rect, rgb(255, 255, 255))\n  i.draw(rect(0, 0, 20, 10), [#shapeType: #oval, #color: rgb(0, 0, 0)])');
  const half = paintProbe('i = image(10, 10, 32)\n  i.fill(i.rect, rgb(255, 255, 255))\n  i.draw(rect(0, 0, 20, 10), [#shapeType: #oval, #color: rgb(0, 0, 0)])');
  assert.deepEqual(half, whole.map((r) => r.slice(0, 10)));
});

test('copyPixels #blendLevel is the 0-255 form of #blend', () => {
  const copy = (opt: string): number =>
    paintProbe(`i = image(1, 1, 32)\n  i.fill(i.rect, rgb(200, 200, 200))\n  s = image(1, 1, 32)\n  s.fill(s.rect, rgb(0, 0, 0))\n  i.copyPixels(s, s.rect, s.rect, [${opt}])`)[0][0];
  assert.equal(copy('#blendLevel: 0'), 200);
  assert.equal(copy('#blendLevel: 255'), 0);
  assert.equal(copy('#blendLevel: 51'), copy('#blend: 20'));
});

test('copyPixels #maskOffset slides the mask (the highlighted row of a drop-down)', () => {
  // The menu matte is 3 rows tall and cuts the first row; the strip being pasted is its second row.
  const rows = paintProbe(
    'm = image(2, 3, 32)\n  m.fill(m.rect, rgb(0, 0, 0))\n  m.fill(rect(0, 0, 1, 1), rgb(255, 255, 255))\n  t = m.createMatte()\n  s = image(2, 1, 32)\n  s.fill(s.rect, rgb(0, 0, 0))\n  i = image(2, 1, 32)\n  i.fill(i.rect, rgb(200, 200, 200))\n  i.copyPixels(s, s.rect, s.rect, [#maskImage: t, #maskOffset: point(0, -1)])',
  );
  assert.deepEqual(rows, [[0, 0]]);
});
