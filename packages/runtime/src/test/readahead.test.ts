import { test } from 'node:test';
import assert from 'node:assert/strict';
import { strToU8, zipSync } from 'fflate';

import { BundleLoader } from '../bundle/loader.js';
import { DirectorEngine } from '../engine/engine.js';

const bundle = (name: string): Uint8Array =>
  zipSync({ 'bundle-manifest.json': strToU8(JSON.stringify({ version: 1, files: [], casts: [{ name, members: [] }] })) });
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 5));

async function withVariables(text: string, run: (e: DirectorEngine) => Promise<void>, source: ConstructorParameters<typeof BundleLoader>[0]): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(text)) as typeof fetch;
  try {
    const e = new DirectorEngine();
    e.bundleLoader = new BundleLoader(source);
    e.netGetNetText('http://x/external_variables.txt');
    await settle();
    await run(e);
  } finally {
    globalThis.fetch = original;
  }
}

test('requesting the first announced cast fetches the rest ahead, in entry order, from the same directory', async () => {
  const asked: string[] = [];
  const vars = 'a=1\rcast.entry.10=hh_j\rcast.entry.1=hh_a\rcast.entry.2=hh_b\rcast.entry.3=hh_c\r';
  await withVariables(vars, async (e) => {
    assert.deepEqual(asked, [], 'nothing is fetched before the movie shows where from');
    e.preloadNetThing('http://x/dcr/hh_a.cct?r=1');
    await settle();
    assert.deepEqual(asked, ['hh_b http://x/dcr/hh_b', 'hh_c http://x/dcr/hh_c', 'hh_j http://x/dcr/hh_j', 'hh_a http://x/dcr/hh_a.cct?r=1']);
    assert.equal(e.bundleLoader!.getCast('hh_b'), null, 'a cast the movie has not asked for is not loaded');

    e.preloadNetThing('http://x/dcr/hh_b.cct?r=1');
    await settle();
    assert.equal(e.bundleLoader!.getCast('hh_b')?.name, 'hh_b');
    assert.equal(asked.length, 4, 'and is not fetched twice');
  }, {
    fetchBundle: async (name, _progress, hint) => {
      asked.push(`${name} ${hint}`);
      return bundle(name);
    },
  });
});

test('read-ahead limits its parallel requests, and a failed one is asked for again', async () => {
  const names = Array.from({ length: 12 }, (_, i) => `c${i}`);
  let active = 0;
  let peak = 0;
  let failures = 1;
  const loader = new BundleLoader({
    fetchBundle: async (name) => {
      peak = Math.max(peak, ++active);
      await new Promise((r) => setTimeout(r, 2));
      active--;
      if (name === 'c0' && failures-- > 0) throw new Error('offline');
      return bundle(name);
    },
  });
  loader.readAhead(names.map((name) => ({ name, urlHint: `http://x/${name}` })));
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(peak, 5);
  assert.equal((await loader.loadCast('c0', undefined, 'http://x/c0.cct'))?.name, 'c0');
  assert.equal((await loader.loadCast('c11', undefined, 'http://x/c11.cct'))?.name, 'c11');
});

test('a movie that announces nothing, or loads something else, triggers no read-ahead', async () => {
  const asked: string[] = [];
  const source = { fetchBundle: async (name: string) => { asked.push(name); return bundle(name); } };
  await withVariables('cast.entry.1=hh_a\rcast.entry.2=hh_b\r', async (e) => {
    e.preloadNetThing('http://x/hof_furni/chair.cct');
    await settle();
    assert.deepEqual(asked, ['chair']);
  }, source);
});

type Req = { done: boolean; error: string; bytesSoFar?: number };
const inside = (e: DirectorEngine) => e as unknown as { net: Map<number, Req>; completeNetRequests(): void };
const VARS = 'cast.entry.1=hh_a\rcast.entry.2=hh_b\rcast.entry.3=hh_c\r';

test('a variables file that lists the casts lets the movie ask for all of them at once', async () => {
  const source = { fetchBundle: async (name: string) => bundle(name) };
  const text = (e: DirectorEngine): string => e.netTextResult(1);
  await withVariables(VARS, async (e) => assert.match(text(e), /[\r\n]net\.operation\.count=\d\d+/), source);
  await withVariables(VARS + 'net.operation.count = 4\r', async (e) => assert.equal(text(e).match(/net\.operation\.count/g)?.length, 1), source);
  await withVariables('a=1\r', async (e) => assert.doesNotMatch(text(e), /net\.operation/), source);
});

test('listed casts finish in the order they were asked for, a few per frame, past a failed one', async () => {
  const release = new Map<string, (b: Uint8Array | null) => void>();
  await withVariables(VARS, async (e) => {
    const { net } = inside(e);
    const step = async (): Promise<string> => {
      await settle();
      inside(e).completeNetRequests();
      return ids.map((id) => (net.get(id)!.done ? '1' : '0')).join('');
    };
    const ids = ['hh_a', 'hh_b', 'hh_c'].map((n) => e.preloadNetThing(`http://x/dcr/${n}.cct`));
    await settle();
    release.get('hh_b')!(bundle('hh_b'));
    assert.equal(await step(), '000', 'b waits for a: a later cast overrides an earlier one');
    release.get('hh_a')!(null);
    await settle();
    assert.equal(net.get(ids[0])!.error, 'bundle not found for hh_a');
    assert.equal(await step(), '110');
    release.get('hh_c')!(bundle('hh_c'));
    assert.equal(await step(), '111');
  }, { fetchBundle: (name) => new Promise((r) => release.set(name, r)) });

  const many = Array.from({ length: 20 }, (_, i) => `hh_${i}`);
  await withVariables(many.map((n, i) => `cast.entry.${i + 1}=${n}`).join('\r'), async (e) => {
    const ids = many.map((n) => e.preloadNetThing(`http://x/${n}.cct`));
    await settle();
    await settle();
    const done = (): number => ids.filter((id) => inside(e).net.get(id)!.done).length;
    inside(e).completeNetRequests();
    assert.ok(done() > 1 && done() < 10, `${done()} in one frame`);
    for (let i = 0; i < 12; i++) inside(e).completeNetRequests();
    assert.equal(done(), 20);
  }, { fetchBundle: async (name) => bundle(name) });
});

test('while any cast is still arriving the waiting ones do not look stalled', async () => {
  let progress: ((n: number, t: number) => void) | undefined;
  await withVariables(VARS, async (e) => {
    const [a, b] = ['hh_a', 'hh_b'].map((n) => e.preloadNetThing(`http://x/${n}.cct`));
    await settle();
    const { net } = inside(e);
    for (let i = 0; i < 40; i++) inside(e).completeNetRequests();
    const before = net.get(b)!.bytesSoFar!;
    inside(e).completeNetRequests();
    assert.equal(net.get(b)!.bytesSoFar, before, 'nothing arrives: it may look stalled');
    progress!(10, 100);
    inside(e).completeNetRequests();
    assert.notEqual(net.get(b)!.bytesSoFar, before);
    assert.ok(net.get(b)!.bytesSoFar! < 101);
    assert.equal(net.get(a)!.done, false);
  }, { fetchBundle: (name, p) => new Promise(() => { if (name === 'hh_a') progress = p; }) });
});

test('asking again for a cast that is still arriving does not download it twice', async () => {
  let asked = 0;
  const loader = new BundleLoader({ fetchBundle: async (name) => { asked++; await settle(); return bundle(name); } });
  const [x, y] = await Promise.all([loader.loadCast('hh_a', undefined, 'http://x/hh_a.cct'), loader.loadCast('hh_a', undefined, 'http://x/hh_a.cct?1=2')]);
  assert.equal(x?.name, 'hh_a');
  assert.equal(y, x);
  assert.equal(asked, 1);
});

test('the room casts are fetched once everything the movie asked for is in', async () => {
  const asked: string[] = [];
  let open: () => void = () => {};
  const gate = new Promise<void>((r) => { open = r; });
  const vars = VARS + 'room.cast.private=["hh_room_private", "hh_land"]\rroom.cast.1=hh_fx\rroom.cast.small.1=hh_pets_50\r';
  await withVariables(vars, async (e) => {
    for (const n of ['hh_a', 'hh_b', 'hh_c']) e.preloadNetThing(`http://x/${n}.cct`);
    await settle();
    assert.deepEqual([...asked].sort(), ['hh_a', 'hh_b', 'hh_c']);
    open();
    for (let i = 0; i < 6; i++) await settle();
    assert.deepEqual(asked.slice(3), ['hh_room_private', 'hh_land', 'hh_fx', 'hh_pets_50']);
    assert.equal(e.bundleLoader!.getCast('hh_fx'), null, 'fetched, not loaded');
  }, { fetchBundle: async (name) => { asked.push(name); await gate; return bundle(name); } });
});

test('two timers named after `the milliSeconds` never share a name', () => {
  const e = new DirectorEngine();
  e.addScriptMember('t', 'movie', `on tst
  l = []
  repeat with i = 1 to 50
    n = "Delay x" && the milliSeconds
    timeout(n).new(50, #foo, timeout("target"))
    if l.getPos(n) then return 0
    l.add(n)
  end repeat
  return 1
end`);
  const h = e.globalHandlers.get('tst')!;
  assert.equal(e.interp.callHandler(h.script, h.handler, [], null, new Set()), 1);
});
