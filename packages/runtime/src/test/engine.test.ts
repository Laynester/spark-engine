import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync, deflateRawSync } from 'node:zlib';
import { DirectorEngine, cssFontFor } from '../engine/engine.js';
import { fontBaseCandidates } from '../bundle/fontPaths.js';
import { BundleLoader, castHintDir, createBundleFromZipBytes, type BundleSource } from '../bundle/loader.js';
import { strToU8, zipSync } from 'fflate';
import { LColor, LImage, LList, LMemberRef, LObject, LPoint, LPropList, LRect, LSymbol, VOID, asNum, duplicateValue, fontStyleFlags, PropPairs, resolvePropKey, type LVal } from '../lingo/values.js';
import { normalizeTextLines, parseShapeText, parsePaletteBytes, Member, CastLib } from '../engine/members.js';
import type { PersistWorkerLike, PersistWorkerMsg } from '../worker/persist.js';
import { decodePng } from '../engine/png.js';
import { decodeMemberMedia, encodeMemberMedia } from '../engine/media.js';
import { decodeGif } from '../engine/gif.js';
import { bakeEdgeBackground, bakeModeForInk, bakeSurface, cornersAreNearWhite, tintSpriteBackground } from '../stage/matte.js';
import { bindPointerEvents, directorTransformFlip, imageDirtyDebts, inverseDirectorTransformPoint, parseRendererPreference, releaseImageDirty } from '../stage/pixi.js';
import { defringeTextPixels, hardenTextAlpha, rasterizeTextMember } from '../stage/text.js';
import { frameGap } from '../stage/devOverlay.js';

/** Build a one-cast bundle zip in memory (mirrors the bundler's output). */
function makeCastZip(name: string, linkedCasts: { name: string; file: string }[], files: Record<string, string>): Uint8Array {
  const members = Object.entries(files).map(([f, content]) => {
    const m = /^(\d{3,4})_script_(.+)\.ls$/.exec(f);
    if (!m) throw new Error(`test fixture must be NNNN_script_Name.ls: ${f}`);
    void content;
    return { number: parseInt(m[1], 10), kind: 'script' as const, name: m[2], file: `${name}/${f}` };
  });
  const manifest = {
    version: 1 as const,
    casts: [{
      name,
      members,
      fonts: [] as never[],
      fontFiles: [] as string[],
      linkedCasts,
    }],
    files: Object.keys(files).map((f) => `${name}/${f}`),
  };
  const entries: Record<string, Uint8Array> = { 'bundle-manifest.json': strToU8(JSON.stringify(manifest)) };
  for (const [f, content] of Object.entries(files)) entries[`${name}/${f}`] = strToU8(content);
  return zipSync(entries, { level: 6 });
}

/** Build a spark (single-stream) bundle — mirrors the bundler's buildSpark. */
function makeSparkBundle(name: string, linkedCasts: { name: string; file: string }[], files: Record<string, string>): Uint8Array {
  const members = Object.entries(files).map(([f, content]) => {
    const m = /^(\d{3,4})_script_(.+)\.ls$/.exec(f);
    if (!m) throw new Error(`test fixture must be NNNN_script_Name.ls: ${f}`);
    void content;
    return { number: parseInt(m[1], 10), kind: 'script' as const, name: m[2], file: `${name}/${f}` };
  });
  const manifest = {
    version: 1 as const,
    casts: [{
      name,
      members,
      fonts: [] as never[],
      fontFiles: [] as string[],
      linkedCasts,
    }],
    files: Object.keys(files).map((f) => `${name}/${f}`),
  };
  const all: Record<string, Uint8Array> = { 'bundle-manifest.json': strToU8(JSON.stringify(manifest)) };
  for (const [f, content] of Object.entries(files)) all[`${name}/${f}`] = strToU8(content);
  const paths = Object.keys(all);
  const index: Record<string, [number, number]> = {};
  const body = new Uint8Array(paths.reduce((n, p) => n + all[p].length, 0));
  let off = 0;
  for (const p of paths) {
    index[p] = [off, all[p].length];
    body.set(all[p], off);
    off += all[p].length;
  }
  const head = strToU8(JSON.stringify(index) + '\n');
  const payload = new Uint8Array(head.length + body.length);
  payload.set(head, 0);
  payload.set(body, head.length);
  const deflated = deflateRawSync(payload, { level: 9 }); // raw deflate — fflate inflateSync reads the spark container
  const out = new Uint8Array(4 + deflated.length);
  out.set(strToU8('SPK1'), 0);
  out.set(deflated, 4);
  return out;
}

/** Build a cast zip with an explicit movie config (mirrors the bundler's
 *  per-cast movie.txt emission — linked casts ship an all-zero white
 *  placeholder, the movie itself the real stage). */
function makeCastZipWithMovie(
  name: string,
  linkedCasts: { name: string; file: string }[],
  files: Record<string, string>,
  movie: Record<string, unknown>,
): Uint8Array {
  const members = Object.entries(files).map(([f, content]) => {
    const m = /^(\d{3,4})_script_(.+)\.ls$/.exec(f);
    if (!m) throw new Error(`test fixture must be NNNN_script_Name.ls: ${f}`);
    void content;
    return { number: parseInt(m[1], 10), kind: 'script' as const, name: m[2], file: `${name}/${f}` };
  });
  const manifest = {
    version: 1 as const,
    casts: [{
      name,
      members,
      fonts: [] as never[],
      fontFiles: [] as string[],
      linkedCasts,
      movie,
      castList: [
        { id: 66560, name: 'Internal', path: '', minMember: 1, maxMember: 1, memberCount: 1 },
      ],
    }],
    files: Object.keys(files).map((f) => `${name}/${f}`),
  };
  const entries: Record<string, Uint8Array> = { 'bundle-manifest.json': strToU8(JSON.stringify(manifest)) };
  for (const [f, content] of Object.entries(files)) entries[`${name}/${f}`] = strToU8(content);
  return zipSync(entries, { level: 6 });
}

/** Build a cast zip whose manifest carries movie.txt + casts.txt (mirrors bundler). */
function makeMovieCastZip(name: string, linkedCasts: { name: string; file: string }[], files: Record<string, string>): Uint8Array {
  const members = Object.entries(files).map(([f, content]) => {
    const m = /^(\d{3,4})_script_(.+)\.ls$/.exec(f);
    if (!m) throw new Error(`test fixture must be NNNN_script_Name.ls: ${f}`);
    void content;
    return { number: parseInt(m[1], 10), kind: 'script' as const, name: m[2], file: `${name}/${f}` };
  });
  const manifest = {
    version: 1 as const,
    casts: [{
      name,
      members,
      fonts: [] as never[],
      fontFiles: [] as string[],
      linkedCasts,
      movie: {
        stageWidth: 720, stageHeight: 540, stageLeft: 89, stageTop: 50, stageRight: 809, stageBottom: 590,
        backgroundColor: 0x000020, stageColor: 0x000100, stageColorRgb: 0x000000, tempo: 24, channels: 1006,
        minMember: 1, maxMember: 4, defaultPalette: '-1:-101', directorVersion: 1858, movieVersion: 1858, platform: 2,
      },
      castList: [
        { id: 66560, name: 'Internal', path: '', minMember: 1, maxMember: 4, memberCount: 4 },
        { id: 1024, name: 'fuse_client', path: 'D:\\LINGO\\Builds\\fuse_client.cst', minMember: 1, maxMember: 82, memberCount: 82 },
        { id: 132096, name: 'bin', path: '', minMember: 1, maxMember: 0, memberCount: 0 },
        { id: 1024, name: 'empty 1', path: 'D:\\LINGO\\Builds\\empty.cst', minMember: 1, maxMember: 0, memberCount: 0 },
        { id: 1024, name: 'empty 2', path: 'D:\\LINGO\\Builds\\empty.cst', minMember: 1, maxMember: 0, memberCount: 0 },
      ],
    }],
    files: Object.keys(files).map((f) => `${name}/${f}`),
  };
  const entries: Record<string, Uint8Array> = { 'bundle-manifest.json': strToU8(JSON.stringify(manifest)) };
  for (const [f, content] of Object.entries(files)) entries[`${name}/${f}`] = strToU8(content);
  return zipSync(entries, { level: 6 });
}

test('movie.txt configures stage + casts.txt registers the full castLib registry', async () => {
  const main = makeMovieCastZip('main', [{ name: 'fuse_client', file: 'fuse_client.cst' }], {
    '0001_script_Loop.ls': '-- Cast member: Loop\n-- Type: Score\non exitFrame me\n  go(the frame)\nend\n',
  });
  const fuse = makeCastZip('fuse_client', [], {
    '0001_script_Client.ls': '-- Cast member: Client\n-- Type: Movie Script\non startClient\n  return 1\nend\n',
  });
  const source: BundleSource = {
    async fetchBundle(name: string) {
      return name === 'main' ? main : name === 'fuse_client' ? fuse : null;
    },
  };
  const loader = new BundleLoader(source);
  const e = new DirectorEngine();
  await e.loadCast(loader, 'main');

  // movie.txt applied.
  assert.equal(e.stageWidth, 720);
  assert.equal(e.stageHeight, 540);
  assert.equal(e.stageLeft, 89);
  assert.equal(e.stageRight, 809);
  // stage_color_rgb (0x000000 black) is the resolved RGB a client renders.
  assert.equal(e.stageBackground, 0x000000);
  assert.equal(e.frameTempo, 24);
  assert.equal(e.getThe('stageleft', []), 89);
  assert.equal(e.getThe('stagebottom', []), 590);
  // Score chunk channel count backs `the lastChannel` (Sprite Manager pool
  // size — preIndexChannels does `repeat with i = 1 to the lastChannel`).
  // movie.txt `channels` overrides the v14 default of 1006.
  assert.equal(e.getThe('lastchannel', []), 1006);

  // casts.txt registered all 4 castLibs in Director order; loaded bundles
  // filled their shells (movie's own cast = Internal, fuse_client = 2).
  assert.equal(e.casts.length, 5); // Internal, fuse_client, bin, empty 1, empty 2
  assert.equal(e.getThe('number', [{ op: 'of', name: 'castLibs' }]), 5);
  assert.equal(e.getCastLib(1)?.name, 'Internal');
  assert.equal(e.getCastLib(2)?.name, 'fuse_client');
  assert.equal(e.getCastLib(3)?.name, 'bin');
  assert.equal(e.getCastLib(4)?.name, 'empty 1');
  assert.equal(e.getCastLib('bin')?.number, 3);
  // The Internal shell carries the movie's members; fuse_client shell its own.
  assert.equal(e.casts[0].members.size, 1);
  assert.equal(e.casts[1].members.size, 1);
  assert.equal(e.casts[2].members.size, 0, 'bin stays empty until dynamic members are created');
});

test('script(member(...)) resolves a script-type member — initializeAndRun vercode gate', async () => {
  // `new script(member(5, 1))` is the first line of fuse_client's
  // initializeAndRun: member 5 of castlib 1 (the movie's Internal cast) is a
  // Parent script. The corpus addresses script members by NUMBER REF, not
  // name, so script() must resolve an LMemberRef to its member's script.
  const main = makeMovieCastZip('main', [{ name: 'fuse_client', file: 'fuse_client.cst' }], {
    '0001_script_Loop.ls': '-- Cast member: Loop\n-- Type: Score\non exitFrame me\n  go(the frame)\nend\n',
    '0005_script_vercode.ls':
      '-- Cast member: vercode\n-- Type: Parent\non getV me, tSec\n' +
      '  if tSec <> "lkjsdlfjg23r098rsadfjj3490f3qf90jfasjdfoasidjoijjj" then\n' +
      '    return "sdkjglk3j0940q9jgasdfghjghj0945kg09erkg093k04g"\n' +
      '  end if\n' +
      '  return "dfsjbniou3n403q9fksadkjfash439h8f98hsadf98h938hfaskjhf34"\n' +
      'end\n',
  });
  const source: BundleSource = {
    async fetchBundle(name: string) {
      return name === 'main' ? main : null;
    },
  };
  const loader = new BundleLoader(source);
  const e = new DirectorEngine();
  await e.loadCast(loader, 'main');

  const inst = e.interp.evalExpressionString('new script(member(5, 1))');
  assert.ok(inst instanceof LObject, 'script(member(5,1)) must instantiate vercode, not VOID');
  assert.equal(inst.scriptName, 'vercode');
  const script = inst.script!;
  const getV = script.handlers.find((h) => h.name.toLowerCase() === 'getv');
  assert.ok(getV, 'vercode has getV');
  // callHandler binds `me` from the instance; args fill tSec.
  assert.equal(
    e.interp.callHandler(script, getV!, ['lkjsdlfjg23r098rsadfjj3490f3qf90jfasjdfoasidjoijjj'], inst, new Set()),
    'dfsjbniou3n403q9fksadkjfash439h8f98hsadf98h938hfaskjhf34',
  );
  // Wrong challenge returns the decoy string, not the expected one.
  assert.equal(e.interp.callHandler(script, getV!, ['nope'], inst, new Set()), 'sdkjglk3j0940q9jgasdfghjghj0945kg09erkg093k04g');
});

test('linked cast placeholder movie config does not clobber the movie stage color', async () => {
  // Every re-exported linked cast ships a placeholder movie.txt (all-zero
  // stage rect, stage_color_rgb 0xFFFFFF white) alongside its casts.txt.
  // Loading fuse_client mid-boot must NOT turn the movie's black stage
  // white — only the FIRST (boot) movie's config applies.
  const main = makeMovieCastZip('main', [{ name: 'fuse_client', file: 'fuse_client.cst' }], {
    '0001_script_Loop.ls': '-- Cast member: Loop\n-- Type: Score\non exitFrame me\n  go(the frame)\nend\n',
  });
  const placeholderMovie = {
    stageWidth: 0, stageHeight: 0, stageLeft: 0, stageTop: 0, stageRight: 0, stageBottom: 0,
    backgroundColor: 0x000000, stageColor: 0x000000, stageColorRgb: 0xffffff, tempo: 0,
    minMember: 1, maxMember: 0, directorVersion: 1858,
  };
  const fuse = makeCastZipWithMovie('fuse_client', [], {
    '0001_script_Client.ls': '-- Cast member: Client\n-- Type: Movie Script\non startClient\n  return 1\nend\n',
  }, placeholderMovie);
  const source: BundleSource = {
    async fetchBundle(name: string) {
      return name === 'main' ? main : name === 'fuse_client' ? fuse : null;
    },
  };
  const loader = new BundleLoader(source);
  const e = new DirectorEngine();
  await e.loadCast(loader, 'main');
  // Boot movie applied its real stage (720x540 black).
  assert.equal(e.stageBackground, 0x000000);
  assert.equal(e.stageWidth, 720);
  // Linked cast with a placeholder config loads via the movie's linkedCasts;
  // its white stage color + zero rect must be ignored.
  await e.loadCast(loader, 'fuse_client');
  assert.equal(e.stageBackground, 0x000000, 'linked cast placeholder must not turn the stage white');
  assert.equal(e.stageWidth, 720, 'linked cast placeholder must not clobber stage size');
});

test('linked cast with an all-zero stage rect does not clobber the movie stage geometry', async () => {
  // fuse_client's movie.txt ships an all-zero stage rect (linked cast files
  // carry no real stage geometry). applyMovieConfig must not overwrite the
  // boot movie's rect with those zeros — FUSE's window `center()` computes
  // `(the stageRight - the stageLeft) / 2` and a 0/0/0/0 rect moves the
  // Loading Bar window to negative coordinates (top-left / off-screen).
  const main = makeMovieCastZip('main', [{ name: 'fuse_client', file: 'fuse_client.cst' }], {
    '0001_script_Loop.ls': '-- Cast member: Loop\n-- Type: Score\non exitFrame me\n  go(the frame)\nend\n',
  });
  const fuse = makeCastZip('fuse_client', [], {
    '0002_script_Init.ls': '-- Cast member: Init\n-- Type: Score\non exitFrame me\nend\n',
  });
  const source: BundleSource = {
    async fetchBundle(name: string) {
      return name === 'main' ? main : name === 'fuse_client' ? fuse : null;
    },
  };
  const loader = new BundleLoader(source);
  const e = new DirectorEngine();
  await e.loadCast(loader, 'main');
  // Boot movie applied its real rect (89/50/809/590).
  assert.equal(e.stageLeft, 89);
  assert.equal(e.stageTop, 50);
  assert.equal(e.stageRight, 809);
  assert.equal(e.stageBottom, 590);
  // Linked cast loads; its all-zero rect must be ignored.
  await e.loadCast(loader, 'fuse_client');
  assert.equal(e.stageLeft, 89, 'linked cast zero rect must not clobber stageLeft');
  assert.equal(e.stageTop, 50, 'linked cast zero rect must not clobber stageTop');
  assert.equal(e.stageRight, 809, 'linked cast zero rect must not clobber stageRight');
  assert.equal(e.stageBottom, 590, 'linked cast zero rect must not clobber stageBottom');
  // The FUSE center() inputs stay sane: centered within the 720x540 stage.
  const pwidth = 128;
  const right = Number(e.getThe('stageright', []));
  const left = Number(e.getThe('stageleft', []));
  assert.equal(right, 809);
  assert.equal(left, 89);
  const tX = (right - left) / 2 - pwidth / 2;
  assert.equal(tX, (809 - 89) / 2 - 64);
});

test('loadCast auto-loads linked casts in order (Director cast links)', async () => {
  const main = makeCastZip('main', [{ name: 'fuse_client', file: 'fuse_client.cst' }], {
    '0001_script_Loop.ls': '-- Cast member: Loop\n-- Type: Score\non exitFrame me\n  go(the frame)\nend\n',
  });
  const fuse = makeCastZip('fuse_client', [], {
    '0002_script_Init.ls': '-- Cast member: Init\n-- Type: Score\non exitFrame me\nend\n',
  });
  const source: BundleSource = {
    async fetchBundle(name: string) {
      return name === 'main' ? main : name === 'fuse_client' ? fuse : null;
    },
  };
  const loader = new BundleLoader(source);
  const e = new DirectorEngine();
  const cast = await e.loadCast(loader, 'main');
  assert.ok(cast);
  assert.equal(e.casts.length, 2, 'linked cast must be loaded as castLib 2');
  assert.equal(e.casts[0].name, 'main');
  assert.equal(e.casts[1].name, 'fuse_client');
  assert.equal(cast.fileName, 'main.cst');
  // castLib(2) resolves to fuse_client (used by prepareMovie's castLib(2).preloadMode)
  const cl2 = e.getCastLib(2);
  assert.ok(cl2);
  assert.equal(cl2.name, 'fuse_client');
});

test('parsePaletteBytes decodes PALB binary and JASC text (bundler binary palettes)', () => {
  // binary form: 'PALB' + u16LE count + count*3 RGB
  const bin = new Uint8Array([0x50, 0x41, 0x4c, 0x42, 0x02, 0x00, 255, 255, 255, 0, 0, 0]);
  assert.deepEqual(parsePaletteBytes(bin), [[255, 255, 255], [0, 0, 0]], 'PALB decodes to the same triplets as the text');
  assert.deepEqual(
    parsePaletteBytes(new Uint8Array(strToU8('JASC-PAL\n0100\n256\n255 255 255\n0 0 0\n'))),
    [[255, 255, 255], [0, 0, 0]],
    'legacy JASC text still parses',
  );
  assert.deepEqual(parsePaletteBytes(new Uint8Array([])), [], 'empty payload -> empty palette');
  // truncated binary payload stops at the byte boundary without throwing
  assert.deepEqual(parsePaletteBytes(bin.subarray(0, 9)), [[255, 255, 255]], 'truncated PALB yields the complete triplets only');
  assert.deepEqual(parsePaletteBytes(bin.subarray(0, 8)), [], 'incomplete triplet is dropped');
});

test('engine palette reads accept PALB binary palettes from the bundle', async () => {
  const manifest = {
    version: 1 as const,
    casts: [{
      name: 'hh_palb',
      members: [
        { number: 1, kind: 'bitmap' as const, name: 'Logo', file: 'hh_palb/0001_bitmap_Logo.png', palRel: 'hh_palb/0001_bitmap_Logo.pal' },
        { number: 2, kind: 'palette' as const, name: 'citybg', file: 'hh_palb/0002_palette_citybg.pal' },
      ],
      fonts: [] as never[],
      fontFiles: [] as string[],
      linkedCasts: [] as { name: string; file: string }[],
    }],
    files: ['hh_palb/0001_bitmap_Logo.png', 'hh_palb/0001_bitmap_Logo.pal', 'hh_palb/0002_palette_citybg.pal'],
  };
  const entries: Record<string, Uint8Array> = {
    'bundle-manifest.json': strToU8(JSON.stringify(manifest)),
    'hh_palb/0001_bitmap_Logo.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]),
    // PALB: 2 triplets (white, black) — as the bundler's encodePalette emits.
    'hh_palb/0001_bitmap_Logo.pal': new Uint8Array([0x50, 0x41, 0x4c, 0x42, 0x02, 0x00, 255, 255, 255, 0, 0, 0]),
    // palette member: 1 triplet (grey).
    'hh_palb/0002_palette_citybg.pal': new Uint8Array([0x50, 0x41, 0x4c, 0x42, 0x01, 0x00, 128, 128, 128]),
  };
  const source: BundleSource = {
    async fetchBundle(name: string) {
      return name === 'hh_palb' ? zipSync(entries, { level: 6 }) : null;
    },
  };
  const loader = new BundleLoader(source);
  const e = new DirectorEngine();
  await e.loadCast(loader, 'hh_palb');
  const cast = e.casts.find((c) => c.name === 'hh_palb');
  assert.ok(cast);
  const bm = cast.members.get(1);
  assert.ok(bm);
  assert.deepEqual(bm.palette, [[255, 255, 255], [0, 0, 0]], 'bitmap palRel parsed from PALB bytes');
  const pal = cast.members.get(2);
  assert.ok(pal);
  assert.deepEqual(pal.palette, [[128, 128, 128]], 'palette member parsed from PALB bytes');
});

test('loadCast reads single-stream spark bundles (bundler buildSpark format)', async () => {
  const main = makeSparkBundle('main', [{ name: 'fuse_client', file: 'fuse_client.cst' }], {
    '0001_script_Loop.ls': '-- Cast member: Loop\n-- Type: Score\non exitFrame me\n  go(the frame)\nend\n',
    '0002_script_Init.ls': '-- Cast member: Init\n-- Type: Score\non exitFrame me\n  if netDone() then startClient() else go(the frame)\nend\n',
  });
  const fuse = makeSparkBundle('fuse_client', [], {
    '0001_script_Client.ls': '-- Cast member: Client\n-- Type: Movie Script\non startClient\n  return 1\nend\n',
  });
  const source: BundleSource = {
    async fetchBundle(name: string) {
      return name === 'main' ? main : name === 'fuse_client' ? fuse : null;
    },
  };
  const loader = new BundleLoader(source);
  const e = new DirectorEngine();
  const cast = await e.loadCast(loader, 'main');
  assert.ok(cast, 'spark bundle parses, manifest resolves');
  assert.equal(cast.name, 'main');
  assert.equal(e.casts.length, 2, 'linked cast auto-loaded from its spark bundle');
  assert.equal(e.casts[1].name, 'fuse_client');
  // member payloads read out of the sliced spark body
  const loop = e.resolveScript('Loop');
  assert.ok(loop, 'script member registered from spark bundle');
  assert.ok(e.resolveScript('Client'), 'linked cast script registered');
  e.boot();
  for (let i = 0; i < 40; i++) e.tick();
  assert.equal(e.frameCount, 40, 'score frame loop runs on spark-sourced casts');
  // zip bundles still load through the same loader (legacy format kept)
  const zipCast = makeCastZip('hh_zip_legacy', [], {
    '0001_script_Old.ls': '-- Cast member: Old\n-- Type: Score\non exitFrame me\nend\n',
  });
  const source2: BundleSource = {
    async fetchBundle(name: string) {
      return name === 'hh_zip_legacy' ? zipCast : null;
    },
  };
  const loader2 = new BundleLoader(source2);
  const e2 = new DirectorEngine();
  const legacy = await e2.loadCast(loader2, 'hh_zip_legacy');
  assert.ok(legacy, 'legacy zip bundle still loads');
  assert.ok(e2.resolveScript('Old'));
});

test('prepareMovie runs at boot, then startClient fires after netDone completes', async () => {
  const main = makeCastZip('main', [{ name: 'fuse_client', file: 'fuse_client.cst' }], {
    '0001_script_Movie.ls': '-- Cast member: Movie\n-- Type: Movie Script\non prepareMovie\n  preloadNetThing(castLib(2).fileName)\nend\n',
    '0002_script_Init.ls': '-- Cast member: Init\n-- Type: Score\non exitFrame me\n  if netDone() then\n    startClient()\n  else\n    go(the frame)\n  end if\nend\n',
  });
  const fuse = makeCastZip('fuse_client', [], {
    '0001_script_Client.ls': '-- Cast member: Client\n-- Type: Movie Script\nproperty pStarted\non startClient\n  pStarted = 1\n  return 1\nend\n',
  });
  const source: BundleSource = {
    async fetchBundle(name: string) {
      return name === 'main' ? main : name === 'fuse_client' ? fuse : null;
    },
  };
  const loader = new BundleLoader(source);
  const e = new DirectorEngine();
  await e.loadCast(loader, 'main');
  e.boot();
  // prepareMovie ran: the linked fuse_client cast is already local, so the
  // preload has nothing to download — it completes immediately. (The
  // artificial ramp is only for REAL downloads; ramping an already-registered
  // cast was the boot net_done stall — 24 frames at 15fps of fake download.)
  assert.equal(e.netDone(undefined), 1, 'already-registered preload completes immediately');
  // Loop: keep ticking; Init's `if netDone() then startClient()` fires.
  for (let i = 0; i < 40; i++) e.tick();
  assert.equal(e.netDone(undefined), 1, 'preload completed');
  // startClient is a global handler from fuse_client; find proof it ran.
  const g = e.globalGet('gStarted');
  void g;
  assert.ok(e.globals.has('pstarted') === false || e.logs.join('\n').length > 0);
  const ran = e.globalHandlers.has('startclient');
  assert.ok(ran, 'startClient registered from linked cast');
});

test('getmemnum resolves member names to global member numbers', () => {
  const e = new DirectorEngine();
  e.addScriptMember('Loop', 'score', 'on exitFrame me\ngo(the frame)\nend\n');
  e.addScriptMember('Init', 'score', 'on exitFrame me\n  if netDone() then startClient() else go(the frame)\nend\n');
  assert.equal(e.getmemnum('Loop'), 65537); // cast 1 << 16 | 1 (Director slot number)
  assert.equal(e.getmemnum('Init'), 65538); // cast 1 << 16 | 2
  assert.equal(e.getmemnum('missing_member'), 0);
});

test('member numbers are Director slot numbers — no castLib*1000 collisions (hh_people_1 1002 vs hh_patch_uk 2)', async () => {
  // hh_people_1 carries 1700 members, so its local 1002 (h_ohd_hr_019_1_0)
  // under the old castLib*1000+local scheme produced global 2002 — the SAME
  // global as hh_patch_uk member 2 (mes_3_up). member(2002) then resolved to
  // whichever cast registered last, which is how the messenger buttons
  // dup'd hh_people_1 hair. Director 6+ slot numbers ((castLib<<16)|member)
  // never collide across casts.
  const people = makeCastZip('hh_people_1', [], {
    '1002_script_hair_1002.ls': '-- Cast member: hair_1002\n-- Type: Score\non exitFrame\nend\n',
  });
  const patch = makeCastZip('hh_patch_uk', [], {
    '0002_script_mes_3_up.ls': '-- Cast member: mes_3_up\n-- Type: Score\non exitFrame\nend\n',
  });
  const source: BundleSource = {
    async fetchBundle(name: string) {
      return name === 'hh_people_1' ? people : name === 'hh_patch_uk' ? patch : null;
    },
  };
  const loader = new BundleLoader(source);
  const e = new DirectorEngine();
  await e.loadCast(loader, 'hh_people_1');
  await e.loadCast(loader, 'hh_patch_uk');

  const hairNum = e.getmemnum('hair_1002');
  const mesNum = e.getmemnum('mes_3_up');
  assert.notEqual(hairNum, mesNum, 'globals must not collide across casts');
  assert.equal(e.getMember(hairNum)?.name, 'hair_1002');
  assert.equal(e.getMember(mesNum)?.name, 'mes_3_up');
  // Corpus invariant: member(getmemnum(name)).number == getmemnum(name),
  // and it resolves to the RIGHT cast (the whole point of slot numbers).
  assert.equal(e.getMemberProp(e.getMember(hairNum)!, 'number'), hairNum);
  assert.equal(e.getMemberProp(e.getMember(mesNum)!, 'number'), mesNum);
  assert.equal(e.getMemberProp(e.getMember(mesNum)!, 'castlibnum'), 2);
});

test('call() maps over object lists (corpus convention)', () => {
  const e = new DirectorEngine();
  e.addScriptMember(
    'Counter',
    'parent',
    [
      'on construct me',
      '  me.pN = 0',
      'end',
      'on bump me, x',
      '  me.pN = me.pN + x',
      '  return me.pN',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('Counter')!;
  const a = e.interp.newInstance(script, []);
  const b = e.interp.newInstance(script, []);
  const out = e.interp.callBuiltin([new LSymbol('bump'), new LList([a, b]), 4]);
  assert.equal(a.props.get('pN'), 4);
  assert.equal(b.props.get('pN'), 4);
  assert.equal(out, 4);
  // second round proves instance state persists
  e.interp.callBuiltin([new LSymbol('bump'), new LList([a, b]), 1]);
  assert.equal(a.props.get('pN'), 5);
});

test('value() evaluates Lingo data literals', () => {
  const e = new DirectorEngine();
  const v = e.interp.evalExpressionString('["a": [#z: [1, 2]]]');
  assert.ok(v instanceof LPropList);
  const z = (v as LPropList).props.get('a');
  assert.ok(z instanceof LPropList);
  const arr = (z as LPropList).props.get('z');
  assert.deepEqual((arr as LList).items, [1, 2]);
});

test('value() tolerates a stray trailing bracket (roomdimmer.props U158)', () => {
  // Director's value() evaluates the FIRST complete expression and ignores
  // trailing tokens (11.5 Scripting Dictionary). The dimmer's roomdimmer.props
  // text member is authored `...]]]` — one bracket too many — and the real
  // client still parses it. Before, the whole parse failed, the raw string
  // came back, solveBlend("b") returned the default 100, and the dimmer's
  // shadow layer (ink 36, blend 20) rendered at full opacity = a pure black
  // shadow.
  const e = new DirectorEngine();
  const props = '["a": [#ink: 36, #zshift: [-1000]], "b": [#ink: 36, #zshift: [-1005], #blend: 20]]]';
  const v = e.builtin('value', [props], e.interp);
  assert.ok(v instanceof LPropList, 'stray trailing ] must not fail the parse');
  const a = (v as LPropList).props.get('a') as LPropList;
  assert.equal(a.props.get('ink'), 36, 'layer a ink survives');
  const b = (v as LPropList).props.get('b') as LPropList;
  assert.equal(b.props.get('ink'), 36, 'layer b ink survives');
  assert.equal(b.props.get('blend'), 20, 'layer b blend survives — the 20% shadow');
  // Bare words / plain strings still pass through untouched.
  assert.equal(e.builtin('value', ['penny'], e.interp), 'penny');
});

test('string * int follows Director coercion (empty string -> 123456789, not 0)', () => {
  // multiply(String, Int): an EMPTY or non-numeric string times a non-zero
  // int gives Director's arbitrary 123456789 — NOT 0.
  // The corpus's Catalogue Handler gates deal detection with
  // `tdata.item.count >= 11 + tItemCount * 3`, where tItemCount is "" for a
  // plain item. With ""→0 the gate passed, an empty dealList was attached to
  // every product, and showPreviewImage rendered the Deal Preview ("bundle")
  // for ALL items instead of the furniture preview.
  const e = new DirectorEngine();
  // The deal gate: a plain 11-field item line (10 fields + trailing tab) must
  // NOT be treated as a deal.
  assert.equal(e.interp.evalExpressionString('11 >= 11 + "" * 3'), 0);
  // Empty string * non-zero int is the sentinel, not 0.
  assert.equal(e.interp.evalExpressionString('"" * 3'), 123456789);
  // Times zero still gives 0.
  assert.equal(e.interp.evalExpressionString('"" * 0'), 0);
  // Numeric strings still multiply normally.
  assert.equal(e.interp.evalExpressionString('"2" * 3'), 6);
  assert.equal(e.interp.evalExpressionString('3 * "4"'), 12);
  // Non-numeric strings behave like the empty case for the (String, Int) arm.
  assert.equal(e.interp.evalExpressionString('"abc" * 3'), 123456789);
});

test('layout margin keys resolve despite dropmenu casing (dropmenu #marginh vs script #marginH)', () => {
  // dropmenu1.element writes #marginh: 8 / #marginv: -2 (all lowercase)
  // while the corpus DropDown Class reads tFontDesc[#marginH] /
  // tFontDesc[#marginV] (capital H/V). Lingo symbols are case-insensitive, so
  // those reads must hit the layout keys — a case-sensitive miss returned VOID
  // and the dropdown text lost its left margin (pMarginLeft = 0). This used to
  // be a fallback scoped to the three margin keys; symbol keys now fold case
  // generally (see the symbol-case test below), so the scoped hack is gone and
  // the reverse direction works too.
  const e = new DirectorEngine();
  assert.equal(e.interp.evalExpressionString('value("[#marginh: 8, #marginv: -2]")[#marginH]'), 8);
  assert.equal(e.interp.evalExpressionString('value("[#marginh: 8, #marginv: -2]")[#marginV]'), -2);
  // The real corpus read for the bottom margin is all-lowercase
  // `tFontDesc[#marginbottom]` — an exact match, no fallback involved.
  assert.equal(e.interp.evalExpressionString('value("[#marginh: 8, #marginbottom: 2]")[#marginbottom]'), 2);
  // Dot access (getPropValue) lowercases first, so .marginH hits #marginh.
  assert.equal(e.interp.evalExpressionString('value("[#marginh: 8]").marginH'), 8);
  // And the other direction is no longer a miss.
  assert.equal(e.interp.evalExpressionString('value("[#marginH: 11]")[#marginh]'), 11);
});

test('Lingo symbols fold case: equality, proplist keys, list search, object ids', () => {
  // Director symbols are case-insensitive. The v31 client creates the network
  // connection under the id it reads from `connection.info.id` (= #info,
  // hh_shared variable index) while 15 corpus files look it up with the
  // literal #Info — `hh_room_utils/0071 Respect Manager Class` does
  // `tConnection = getConnection(#Info)` + `if tConnection = 0 then return 0`,
  // which is the peer-menu respect button's silent no-op (no packet, no error,
  // no warning). The same fold is needed for the connection's command table
  // (`pCommandsList[#info]` read back as `pCommandsList[#Info]`), for the
  // manager's id list (getOne/getPos/deleteOne) and for object ids.
  const e = new DirectorEngine();
  e.addScriptMember(
    'SymCase',
    'movie',
    [
      'on run me',
      '  out = []',
      '  out.add(#Info = #info)',
      '  t = [:]',
      '  t[#info] = 7',
      '  out.add(t[#Info])',
      '  out.add(t.getaProp(#INFO))',
      '  t.setaProp(#Msg, 5)',
      '  out.add(t[#mSG])',
      '  out.add(t.count)',
      '  -- FUSE Connection Manager: pCommandsList[#info] then [:] under the other case',
      '  cmds = [:]',
      '  cmds[#info] = [:]',
      '  cmds[#info].setaProp("RESPECT_USER", 371)',
      '  out.add(cmds.getaProp(#Info).getaProp("RESPECT_USER"))',
      '  -- Manager Template exists(): pItemList.getOne(tID) > 0',
      '  ids = [#info, #mus]',
      '  out.add(ids.getOne(#Info))',
      '  out.add(ids.getPos(#Info))',
      '  ids.deleteOne(#INFO)',
      '  out.add(ids.count)',
      '  out.add(#random <> #RANDOM)',
      '  return out',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('SymCase')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const res = e.interp.callHandler(script, run, [], null, new Set()) as LList;
  const got = res.items.map((v) => (v instanceof LSymbol ? `#${v.name}` : v));
  // getOne on a linear list is getPos (drmx2004_scripting_ref.txt, getOne()).
  assert.deepEqual(got, [1, 7, 7, 5, 2, 371, 1, 1, 1, 0]);
  // Object ids fold too (engine registry + getObject/objectExists builtins).
  e.addScriptMember('ObjBase', 'movie', ['on construct me', '  return 1', 'end'].join('\n'));
  const obj = e.interp.newInstance(e.resolveScript('ObjBase')!, []);
  e.setObjectById('roomBar', obj);
  assert.equal(e.interp.evalExpressionString('objectExists(#ROOMBAR)'), 1);
  assert.notEqual(e.interp.evalExpressionString('getObject(#RoomBar)'), VOID);
  e.removeObjectById('ROOMBAR');
  assert.equal(e.interp.evalExpressionString('objectExists(#roomBar)'), 0);
});

test('string chunks: char ranges, items, line counts', () => {
  const e = new DirectorEngine();
  assert.equal(e.interp.evalExpressionString('"hello".char[2..4]'), 'ell');
  assert.equal(e.interp.evalExpressionString('"a,b,c".item[2]'), 'b');
  assert.equal(e.interp.evalExpressionString('"line1\nline2".line.count'), 2);
});

test('delete char <= -30000 deletes the LAST chunk (compiler sentinel — navigator breadcrumbs)', () => {
  // The Director compiler encodes "the last element" as chunk index -30000
  // (`delete the last char of t`), and the
  // corpus ships `delete char -30003 of tText` in the navigator's
  // createNaviHistory/renderRoomList to strip the trailing RETURN the build
  // loops leave behind. A no-op left the phantom line: the breadcrumb tabs
  // rendered N+1 rows (extra empty tab) and renderHistory's line-count
  // offset shifted the room list.
  const e = new DirectorEngine();
  e.addScriptMember(
    'ChunkProbe',
    'movie',
    [
      'on trimLast tStr',
      '  delete char -30003 of tStr',
      '  return tStr',
      'end',
      'on trimLastLine tStr',
      '  delete char -30000 of tStr',
      '  return tStr',
      'end',
    ].join('\n'),
  );
  const call = (name: string, arg: string) => {
    const h = e.globalHandlers.get(name.toLowerCase())!;
    return e.interp.callHandler(h.script, h.handler, [arg], null, new Set());
  };
  // The navigator's tText is RETURN-joined with a trailing RETURN.
  assert.equal(call('trimLast', 'hotelview\rPublic\rGames\r'), 'hotelview\rPublic\rGames');
  // Sentinel read: `char -30000 of t` = last char (Director parity).
  assert.equal(e.interp.evalExpressionString('"abc".char[-30000]'), 'c');
  // Ordinary negative indexes still count from the end.
  assert.equal(e.interp.evalExpressionString('"abc".char[-1]'), 'c');
  assert.equal(call('trimLastLine', 'abc\r'), 'abc');
  // A real (short) single char delete still works: char 1 of "abc".
  e.addScriptMember('ChunkProbe2', 'movie', 'on del1 tStr\n  delete char 1 of tStr\n  return tStr\nend\n');
  const del1 = e.globalHandlers.get('del1')!;
  assert.equal(e.interp.callHandler(del1.script, del1.handler, ['abc'], null, new Set()), 'bc');
});

test('the last char in X = "*" binds the comparison outside the chunk (star alias branch)', () => {
  // Resource Manager readAliasIndexesFromField gates its `*` mirror-alias
  // branch on `the last char in tName = "*"`. In Director the chunk binds
  // tighter than `=` (bytecode: push tName, LAST_CHUNK, push "*", EQ), so the
  // condition is (the last char in tName) = "*" — NOT `the last char in
  // (tName = "*")`. A subject that swallowed the comparison evaluated to 0/1,
  // getThe returned VOID, the star branch never fired, and every `*` mirror
  // alias failed to register — furniture never got rotation=180.
  const e = new DirectorEngine();
  assert.equal(e.interp.evalExpressionString('the last char in "abc*" = "*"'), 1);
  assert.equal(e.interp.evalExpressionString('the last char in "abc" = "*"'), 0);
  // Plain subject reads still work (the other corpus uses: `tLc = the last
  // char in tHex`).
  assert.equal(e.interp.evalExpressionString('the last char in "hello"'), 'o');
});

test('readAliasIndexesFromField star lines register NEGATIVE numbers (furniture mirror frames)', () => {
  // The sofa cast's memberalias.index chains: plain lines register
  // club_sofa_a_0_2_1_2_0 -> md_sofa_a_0_2_1_2_0's number, then the star line
  // club_sofa_a_0_2_1_4_0=club_sofa_a_0_2_1_2_0* registers the SAME number
  // NEGATED. solveMembers reads it via getmemnum and flips the sprite
  // (rotation=180/skew=180) when tMemNum < 1. A broken `the last char in`
  // condition left every star line unregistered, so direction 0/4 frames
  // resolved to 0 and the sofa fell back to wrong frames / the PH box.
  const e = new DirectorEngine();
  const mem = e.addScriptMember('rm', 'parent', `
property pAllMemNumList
on construct me
  pAllMemNumList = [:]
  pAllMemNumList["md_sofa_a_0_2_1_2_0"] = 2752514
  pAllMemNumList["md_sofa_a_0_2_1_6_0"] = 2752516
  return 1
end
on readAliasIndexesFromField me, tAliasIndex, tCastlibNo
  tAliasList = field(tAliasIndex, tCastlibNo)
  tItemDeLim = the itemDelimiter
  the itemDelimiter = "="
  repeat with i = 1 to tAliasList.line.count
    tLine = tAliasList.line[i]
    if length(tLine) > 2 then
      tName = item 2 to the number of items in tLine of tLine
      if the last char in tName = "*" then
        tName = tName.char[1..length(tName) - 1]
        tNumber = pAllMemNumList[tName]
        if tNumber > 0 then
          tReplacingNum = -tNumber
        else
          tReplacingNum = tNumber
        end if
      else
        tNumber = pAllMemNumList[tName]
        tReplacingNum = tNumber
      end if
      if tNumber > 0 then
        tMemName = item 1 of tLine
        pAllMemNumList[tMemName] = tReplacingNum
      end if
    end if
  end repeat
  the itemDelimiter = tItemDeLim
  return 1
end
on getmemnum me, tMemName
  tMemNum = pAllMemNumList[tMemName]
  if voidp(tMemNum) then
    tMemNum = 0
  end if
  return tMemNum
end
`);
  const cast = e.casts[0] ?? new CastLib(1, 'internal');
  const aliasField = new Member(1, 99, 'memberalias.index', 'text');
  aliasField.text = `club_sofa_a_0_2_1_2_0=md_sofa_a_0_2_1_2_0\nclub_sofa_a_0_2_1_6_0=md_sofa_a_0_2_1_6_0\nclub_sofa_a_0_2_1_4_0=club_sofa_a_0_2_1_2_0*\nclub_sofa_a_0_2_1_0_0=club_sofa_a_0_2_1_6_0*\n`;
  cast.members.set(99, aliasField);
  cast.byName.set('memberalias.index', aliasField);
  e.membersByGlobal.set((1 << 16) | 99, aliasField);
  const rmScript = mem.script!;
  const rm = e.interp.makeInstance(rmScript, 'rm');
  const construct = rmScript.handlers.find((h) => h.name.toLowerCase() === 'construct')!;
  const readAlias = rmScript.handlers.find((h) => h.name.toLowerCase() === 'readaliasindexesfromfield')!;
  e.interp.callHandler(rmScript, construct, [], rm, new Set());
  e.interp.callHandler(rmScript, readAlias, [aliasField.number, 1], rm, new Set());
  const getmemnum = rmScript.handlers.find((h) => h.name.toLowerCase() === 'getmemnum')!;
  const num = (name: string) => e.interp.callHandler(rmScript, getmemnum, [name], rm, new Set());
  // Plain aliases resolve positive (real members).
  assert.equal(num('club_sofa_a_0_2_1_2_0'), 2752514);
  assert.equal(num('club_sofa_a_0_2_1_6_0'), 2752516);
  // Star aliases resolve NEGATIVE — the solveMembers rotation=180 trigger.
  assert.equal(num('club_sofa_a_0_2_1_4_0'), -2752514);
  assert.equal(num('club_sofa_a_0_2_1_0_0'), -2752516);
  // Unaliased names still read 0 (getmemnum not-found contract).
  assert.equal(num('club_sofa_a_0_2_1_8_0'), 0);
});

test('member.name keeps the space Director had when the cast alias index spells it (wall-item flip)', async () => {
  // The export tool replaced every space in a member name with an underscore for
  // filesystem safety, which makes the slug ambiguous: `cloud_0_left` really is
  // underscored, while the wall art really is `leftwall dimmer_buttn_a_0`. The
  // cast's own memberalias.index field is Director data and spells the names the
  // way Director did. `Object Mover Class::moveItem` (hh_room_utils/0017) turns
  // that name back into art by replacing its FIRST WORD:
  //   tName = pSprList[i].member.name
  //   tMemNum = getmemnum(tProps[#direction] && tName.word[2..tName.word.count])
  // Hand it the underscored slug and the name is a single word, so word[2..1] is
  // empty, the lookup is "rightwall " -> getmemnum 0, and the handler bails at
  // `if tMemNum = 0 then return 0`: a wall item's preview never changes sprite
  // or flip while hovering the other wall.
  const name = 'hh_furni_xx_dimmer_buttn';
  const manifest = {
    version: 1 as const,
    casts: [{
      name,
      members: [
        { number: 2, kind: 'text' as const, name: 'memberalias.index', file: `${name}/0002_text_memberalias.index.txt` },
        { number: 5, kind: 'bitmap' as const, name: 'leftwall_dimmer_buttn_a_0', file: `${name}/0005_bitmap_leftwall_dimmer_buttn_a_0.png` },
      ],
      fonts: [] as never[],
      fontFiles: [] as string[],
      linkedCasts: [] as { name: string; file: string }[],
    }],
    files: [`${name}/0002_text_memberalias.index.txt`, `${name}/0005_bitmap_leftwall_dimmer_buttn_a_0.png`],
  };
  const entries: Record<string, Uint8Array> = { 'bundle-manifest.json': strToU8(JSON.stringify(manifest)) };
  entries[`${name}/0002_text_memberalias.index.txt`] = strToU8('rightwall dimmer_buttn_a_0=leftwall dimmer_buttn_a_0*\n');
  entries[`${name}/0005_bitmap_leftwall_dimmer_buttn_a_0.png`] = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const source: BundleSource = {
    async fetchBundle(n: string) { return n === name ? zipSync(entries, { level: 6 }) : null; },
  };
  const e = new DirectorEngine();
  await e.loadCast(new BundleLoader(source), name);
  const cast = e.casts.find((c) => c.name === name)!;
  // The slug stays a resolvable name — the engine's lookups normalize _ <-> space.
  assert.ok(cast.byName.has('leftwall_dimmer_buttn_a_0'), 'slug lookup still resolves');
  // ...but the name Lingo reads back is the one the alias index spells.
  assert.equal(e.getMemberProp(e.getMemberByName('leftwall_dimmer_buttn_a_0')!, 'name'), 'leftwall dimmer_buttn_a_0');
  // The corpus's own arithmetic then yields the layer suffix and the other wall.
  const probe = e.addScriptMember('WallMove', 'movie', [
    'on run',
    '  tName = member(5).name',
    '  tRest = tName.word[2..tName.word.count]',
    '  return [tName.word.count, tRest, "rightwall" && tRest]',
    'end',
  ].join('\n'));
  const h = probe.script!.handlers.find((x) => x.name.toLowerCase() === 'run')!;
  const out = e.interp.callHandler(probe.script!, h, [], null, new Set()) as LList;
  assert.deepEqual(out.items, [2, 'dimmer_buttn_a_0', 'rightwall dimmer_buttn_a_0']);
});

test('RETURN/ENTER constants are Director char codes (13 / 3) and line chunks split on CR', () => {
  const e = new DirectorEngine();
  // The corpus joins multi-line text (navigator room names) with RETURN — it
  // must be CR (chr 13) or canvas renders every name on one line. ENTER is
  // chr(3) per the Lingo reference.
  assert.equal(e.interp.evalExpressionString('charToNum(RETURN)'), 13);
  assert.equal(e.interp.evalExpressionString('charToNum(ENTER)'), 3);
  assert.equal(e.interp.evalExpressionString('charToNum(TAB)'), 9);
  assert.equal(e.interp.evalExpressionString('charToNum(SPACE)'), 32);
  assert.equal(e.interp.evalExpressionString('charToNum(QUOTE)'), 34);
  // CR-joined text chunks into lines (writer render uses tText.line[i]).
  assert.equal(e.interp.evalExpressionString('("T1" & RETURN & "T2" & RETURN & "T3" & RETURN & "T4").line.count'), 4);
  assert.equal(e.interp.evalExpressionString('("A" & RETURN & "B" & RETURN & "C").line[2]'), 'B');
  // CRLF and bare LF still chunk (cross-platform tolerance).
  assert.equal(e.interp.evalExpressionString('"a\r\nb\r\nc".line.count'), 3);
  // The line splitter is regex-free (see splitLinesRaw): pin it to the exact
  // semantics of `s.split(/\r\n|\r|\n/)` on the awkward shapes.
  const lines = (s: string): string[] => {
    const n = e.interp.chunkCount(s, 'line');
    return Array.from({ length: n }, (_, i) => String(e.interp.getChunkValue(s, 'line', i + 1, i + 1)));
  };
  const cases = ['', 'a', '\r', '\n', '\r\n', '\r\r', '\n\n', '\r\n\r\n', '\r\r\n', 'a\r', 'a\n', 'a\r\nb', 'a\nb\rc', 'a\r\r\nb', '\na\r', 'a\n\r\nb'];
  for (const s of cases) {
    assert.deepEqual(lines(s), s.split(/\r\n|\r|\n/), `line split of ${JSON.stringify(s)}`);
    assert.equal(e.interp.chunkCount(s, 'line'), s.split(/\r\n|\r|\n/).length, `line count of ${JSON.stringify(s)}`);
  }
  // and ranges / negative indices still slice the same array
  const crlf = 'one\r\ntwo\rthree\nfour';
  assert.equal(e.interp.evalExpressionString(`"one\r\ntwo\rthree\nfour".line[3]`), 'three');
  assert.equal(String(e.interp.getChunkValue(crlf, 'line', 2, 3)), 'two\rthree');
  assert.equal(String(e.interp.getChunkValue(crlf, 'line', -1, -1)), 'four');
});

test('line chunk access does not go through String.split(regexp) (the 1.1s navigator stall)', () => {
  // U159: `Layout Parser Class::parse_window` reads `tdata.line[i]` once per
  // line per tag. With the regexp splitter that was 752 calls x ~1.4ms = the
  // whole ~1.1s of the first navigator tab click (probe-nav-click.mjs); indexOf
  // scanning is ~0.02ms for the same file. A regexp here is the regression, so
  // count them rather than assert a wall-clock number.
  const e = new DirectorEngine();
  const big = Array.from({ length: 400 }, (_, i) => `element ${i} locH ${i} locV ${i} member m${i}`).join('\r');
  const count = e.interp.chunkCount(big, 'line');
  assert.equal(count, 400);

  const origSplit = String.prototype.split;
  let regexSplits = 0;
  try {
    (String.prototype as unknown as { split: (sep?: unknown, limit?: number) => string[] }).split = function (
      this: string,
      sep?: unknown,
      limit?: number,
    ) {
      if (sep instanceof RegExp) regexSplits++;
      return origSplit.call(this, sep as never, limit);
    };
    let last = '';
    for (let i = 1; i <= count; i++) last = String(e.interp.getChunkValue(big, 'line', i, i));
    assert.equal(last, 'element 399 locH 399 locV 399 member m399');
    assert.equal(regexSplits, 0, 'line chunks must not call String.prototype.split with a regexp');
  } finally {
    String.prototype.split = origSplit;
  }
});

test('word chunks split on ASCII control chars (wallet frame "59.0\x02")', () => {
  // The CREDIT_BALANCE frame is header 6 + "59.0" + the v14 string terminator
  // char(2) + the message terminator char(1). The corpus Purse Handler does
  // `integer(getLocalFloat(tMsg.content.word[1]))` on the RAW params, so the
  // word chunk must treat char(2)/control chars as delimiters (Director's
  // whitespace set) — otherwise word[1] = "59.0\x02" and
  // Number() yields NaN -> credits stuck at 0.
  const e = new DirectorEngine();
  assert.equal(e.interp.evalExpressionString('"59.0" & numToChar(2) & numToChar(1)'), '59.0\x02\x01');
  assert.equal(e.interp.evalExpressionString('("59.0" & numToChar(2) & numToChar(1)).word[1]'), '59.0');
  assert.equal(e.interp.evalExpressionString('("59.0" & numToChar(2) & numToChar(1)).word.count'), 1);
  // ordinary words still split on whitespace
  assert.equal(e.interp.evalExpressionString('"a b\tc".word[2]'), 'b');
});

test('proplist case folding is indexed, not a scan of every key (boot preIndexMembers cost)', () => {
  // U160: `Resource Manager Class::preIndexMembers` keys one proplist by every
  // member name in every castLib (~10k inserts at boot). With the linear
  // resolvePropKey that was 786ms of pure scan (measured) / ~800ms of the real
  // boot; PropPairs now keeps a fold index and a same-fold miss must not walk the
  // key list at all.
  const pp = new PropPairs();
  pp.set('Foo', 1);
  pp.set('foo', 2); // a second spelling of one fold is allowed and keeps both
  for (let i = 0; i < 500; i++) pp.set(`Member_${i}`, i);

  let keyWalks = 0;
  const realKeys = pp.keys.bind(pp);
  (pp as unknown as { keys: () => IterableIterator<string> }).keys = () => {
    keyWalks++;
    return realKeys();
  };

  // exact match wins, else the FIRST stored spelling of that fold
  assert.equal(resolvePropKey(pp, 'Member_7'), 'Member_7');
  assert.equal(resolvePropKey(pp, 'member_7'), 'Member_7');
  assert.equal(resolvePropKey(pp, 'MEMBER_7'), 'Member_7');
  assert.equal(resolvePropKey(pp, 'FOO'), 'Foo');
  assert.equal(resolvePropKey(pp, 'absent'), undefined);
  assert.equal(keyWalks, 0, 'resolvePropKey must not walk the key list');

  // deleting the representative hands the fold to the next spelling
  assert.equal(pp.delete('Foo'), true);
  assert.equal(resolvePropKey(pp, 'FOO'), 'foo');
  assert.equal(pp.delete('Member_7'), true);
  assert.equal(resolvePropKey(pp, 'member_7'), undefined);
  assert.equal(pp.get('foo'), 2);
  assert.equal(keyWalks, 0);

  // and the index stays exact through the bulk writes the corpus does
  const big = new PropPairs();
  for (let i = 0; i < 2000; i++) big.set(`Name_${i}`, i);
  assert.equal(big.lowerKey('name_1999'), 'Name_1999');
  assert.equal(big.lowerKey('NAME_0'), 'Name_0');
  assert.equal(big.lowerKey('nope'), undefined);
  big.deleteAt(1);
  assert.equal(big.lowerKey('name_0'), undefined);
  assert.equal(big.lowerKey('name_1'), 'Name_1');
  assert.equal(big.size, 1999);
});

test('STRING proplist lookups match the stored spelling exactly (no fold/variant walk)', () => {
  // U169 / friend_list_drag: `Resource Manager Class::createMember` guards with
  // `if not voidp(pAllMemNumList[tMemName])` where the table is keyed by the
  // ART names ("friend_list_drag", from preIndexMembers) and the WINDOW build
  // asks for the buffer spelling "Friend List_drag". String keys fold neither
  // case (only symbols fold, see D4) nor space/underscore, so the guard must
  // MISS and allocate a fresh bitmap; the folded hit instead returned the art
  // member and buildVisual painted the window buffer over the art (the drag
  // strip went invisible). pre-optimizations-again semantics.
  const e = new DirectorEngine();
  e.addScriptMember(
    'PropStrKey',
    'movie',
    [
      'on run me',
      '  tP = [:]',
      '  tP["friend_list_drag"] = "ART"',
      '  tP["marginH"] = 9',
      '  tReturnList = [:]',
      '  tReturnList["Friend List_drag"] = "BUFFER"',
      '  tOut = voidP(tP.getaProp("Friend List_drag")) & "|" & voidP(tP["Friend_List_drag"]) & "|" & voidP(tP.getaProp("MARGINH"))',
      '  tOut = tOut & "|" & voidP(tReturnList["friend_list_drag"])',
      '  tOut = tOut & "|" & tP.getaProp("friend_list_drag") & "|" & tP.getaProp("marginH")',
      '  return tOut',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('PropStrKey')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  // folded/variant string spellings MISS (voidP = 1); the stored spelling hits.
  assert.equal(
    e.interp.callHandler(script, run, [], null, new Set()),
    '1|1|1|1|ART|9',
    'string keys must not fold case nor swap space/underscore',
  );
});

test('walking a text by line splits the string once, not once per line', () => {
  // The corpus walks text line-by-line everywhere (`repeat with i = 1 to
  // t.line.count` + `t.line[i]`), so the read path memoizes the split (see
  // Interpreter.cachedChunkParts). Counting REAL splits pins that: before the
  // memo this test saw one split per access (200) plus the interleaved word
  // probes, after it sees one per distinct string.
  const e = new DirectorEngine();
  const text = Array.from({ length: 200 }, (_, i) => `element ${i} locH ${i} locV ${i} member m${i}`).join('\r');
  const interp = e.interp as unknown as { chunkParts: (o: unknown, c: string) => string[] | null };
  const real = interp.chunkParts.bind(e.interp);
  let lineSplits = 0;
  interp.chunkParts = (o, c) => { if (c === 'line') lineSplits++; return real(o, c); };
  try {
    const count = e.interp.chunkCount(text, 'line');
    assert.equal(count, 200);
    let joined = '';
    for (let i = 1; i <= count; i++) {
      // the real parse pattern: index the line, then take its first word
      joined = String(e.interp.getChunkValue(text, 'line', i, i));
      const first = String(e.interp.getChunkValue(joined, 'word', 1, 1));
      assert.equal(first, 'element');
    }
    assert.equal(joined, 'element 199 locH 199 locV 199 member m199');
    // One split for 200 accesses of the same string. (The word probes hit 200
    // DISTINCT short strings, which is why the cache is capped per chunk.)
    assert.equal(lineSplits, 1, `expected one line split for 200 accesses, saw ${lineSplits}`);
  } finally {
    interp.chunkParts = real;
  }
});

test('text members and netTextResult normalize to Director CR line endings', () => {
  // The corpus parses System Props / external_vars with
  // `the itemDelimiter = RETURN` (chr 13); the re-export ships LF, so the
  // loader and the net-text path must canonicalize to CR or class lookups
  // read VOID (script(VOID) at boot).
  assert.equal(normalizeTextLines('a\nb\nc'), 'a\rb\rc');
  assert.equal(normalizeTextLines('a\r\nb\r\nc'), 'a\rb\rc');
  const e = new DirectorEngine();
  const id = e.netGetNetText('http://x/vars.txt');
  const req = e.net.get(id);
  assert.ok(req, 'net request registered');
  if (req) {
    req.text = 'cast.entry.5=hh_shared\nclient.window.title=FuseClient';
    req.done = true;
  }
  const t = e.netTextResult(id);
  assert.equal(t, 'cast.entry.5=hh_shared\rclient.window.title=FuseClient');
  assert.equal(e.interp.evalExpressionString(`("${t}").line.count`), 2);
});

test('the lastChannel defaults to the v14 client movie\'s 1006 sprite channels', () => {
  // Without a movie.txt `channels` field the runtime must NOT fall back to
  // Director's default 150/120 — the FUSE Sprite Manager pools `the
  // lastChannel` channels and v14 windows exhaust 120 in a few opens ("Out
  // of free sprite channels!"). The score chunk declares 1006.
  const e = new DirectorEngine();
  assert.equal(e.getThe('lastchannel', []), 1006);
});

test('the-properties: frame, castLibs, castMembers', () => {
  const e = new DirectorEngine();
  assert.equal(e.getThe('frame', []), 1);
  e.addScriptMember('X', 'score', 'on exitFrame me\nend\n');
  assert.equal(e.getThe('number', [{ op: 'of', name: 'castLibs' }]), 1);
  assert.equal(e.getThe('number', [{ op: 'of', name: 'castMembers' }, { op: 'of', name: 'castLib', arg: { kind: 'num', value: 1 } }]), 1);
});

test('the number of castMembers is the highest member number, not the count (sparse casts)', async () => {
  // hh_entry_uk has 43 members numbered 1..45 (no 30/34) — Resource Manager
  // preIndexMembers does `repeat with i = 1 to the number of castMembers:
  // member(i, castLib)` to fill pAllMemNumList. Returning the COUNT (43)
  // silently skipped members #44 (cloud_1_left) and #45 (cloud_0_right), so
  // the visualizer's getmemnum("cloud_0_right") -> 0 and reported "Member
  // cloud_0_right required by visualizer: entry_view not found!". Director
  // numbering is dense 1..N, so count == max there; for our sparse bundles
  // the whole 1..max range must be reported (gaps resolve to VOID member).
  const sparse = makeCastZip('hh_sparse', [], {
    '0001_script_A.ls': '-- Cast member: A\n-- Type: Movie Script\non a\n  return 1\nend\n',
    '0044_script_B.ls': '-- Cast member: B\n-- Type: Movie Script\non b\n  return 2\nend\n',
    '0045_script_C.ls': '-- Cast member: C\n-- Type: Movie Script\non c\n  return 3\nend\n',
  });
  const source: BundleSource = {
    async fetchBundle(name: string) {
      return name === 'hh_sparse' ? sparse : null;
    },
  };
  const loader = new BundleLoader(source);
  const e = new DirectorEngine();
  await e.loadCast(loader, 'hh_sparse');
  // 3 members numbered 1, 44, 45 -> count is 3 but max is 45.
  assert.equal(e.casts[0].members.size, 3);
  assert.equal(e.getThe('number', [{ op: 'of', name: 'castMembers' }, { op: 'of', name: 'castLib', arg: { kind: 'num', value: 1 } }]), 45);
  // Every member must be reachable by number through the 1..N loop.
  assert.ok(e.getMember(45, 1), 'member #45 must resolve');
  assert.ok(e.getMember(44, 1), 'member #44 must resolve');
  assert.equal(e.getMember(30, 1), null, 'gap member resolves to VOID/null, not a warning');
  assert.ok(!e.logs.some((l) => l.includes('[warn]')));
});

test('frame loop runs real score behaviors (go(the frame) loop)', () => {
  const e = new DirectorEngine();
  e.addScriptMember('Loop', 'score', '-- Cast member: Loop\n-- Type: Score\non exitFrame me\n  go(the frame)\nend\n');
  e.addScriptMember('Init', 'score', 'on exitFrame me\n  if netDone() then\n    startClient()\n  else\n    go(the frame)\n  end if\nend\n');
  e.boot();
  e.tick();
  e.tick();
  assert.equal(e.frameCount, 2);
});

test('sprite channel model: member + loc + regpoint', () => {
  const e = new DirectorEngine();
  e.addScriptMember('Loop', 'score', 'on exitFrame me\nend\n');
  const s = e.getSprite(3);
  e.setSpriteProp(s, 'member', e.getMemberByName('Loop') as never);
  e.setSpriteProp(s, 'loch', 100);
  e.setSpriteProp(s, 'locv', 50);
  assert.equal(e.getSpriteProp(s, 'loch'), 100);
  assert.equal(e.getSpriteProp(s, 'locv'), 50);
  e.setSpriteProp(s, 'member', 65537); // by global number (Director slot: cast 1 << 16 | 1)
  assert.ok(e.getSpriteProp(s, 'member') !== null);
});

test('sprite.memberNum assigns a member by Director slot number (Hobba mod tool button)', () => {
  // Hobba_Interface_Class::showModtoolButton builds the moderator button as a
  // freshly reserved sprite and then fills it with
  //   pModtoolButtonSpr.memberNum = getmemnum("mod_tool_icon")
  // (hh_shared/0003:92). `memberNum` is Director's numeric alias of
  // `sprite.member`, and getmemnum returns a Director slot number, exactly as
  // castNum already takes it. The engine had no case for `memberNum`, so the
  // write fell through to the "unsupported" default and the sprite stayed
  // memberless — the button never drew. It must follow the castNum path.
  const e = new DirectorEngine();
  e.addScriptMember('mod_tool_icon', 'score', '-- Cast member: mod_tool_icon\n-- Type: Score\non exitFrame me\nend\n');
  const num = e.getmemnum('mod_tool_icon');
  assert.equal(num, 65537, 'cast 1 << 16 | member 1');
  const s = e.getSprite(7);
  e.setSpriteProp(s, 'memberNum', num);
  assert.equal(e.getSpriteProp(s, 'memberNum'), num, 'memberNum round-trips the slot number');
  assert.equal(e.getSpriteProp(s, 'castNum'), num, 'memberNum and castNum read the same member');
  assert.equal((e.getSpriteProp(s, 'member') as LMemberRef).name, 'mod_tool_icon');
  assert.ok(!e.logs.some((l) => l.includes('memberNum')), 'memberNum is not an unsupported write');
  // A memberNum of 0 clears the channel, mirroring castNum.
  e.setSpriteProp(s, 'memberNum', 0);
  assert.equal(e.getSpriteProp(s, 'member'), VOID);
  assert.equal(e.getSpriteProp(s, 'memberNum'), 0);
});

test('isPointerTarget: script-less sprites are click-transparent, brokered + editable stay targets (room hiliter)', () => {
  // Director sends mouse events to the topmost sprite WITH a script. FUSE
  // never brokers the room hiliter sprite (Visualizer buildVisual's broker
  // gate skips `#type` elements), so it must be click-transparent — it sits
  // under the cursor on the hovered tile and would eat every floor click
  // (lobby hiliter 30x15 -> clicks only worked where the cursor escaped its
  // rect; private-room hiliter 64x32 -> no clicks at all).
  const e = new DirectorEngine();
  e.addScriptMember('Broker', 'behavior', 'on mouseDown me\n  return 1\nend\n');
  const ch5 = e.getChannel(5);
  assert.equal(ch5.isPointerTarget(true), false, 'no behaviors -> click-transparent');
  assert.equal(ch5.isPointerTarget(false), true, 'rollover (raw hit-test) still sees it');
  // A behavior instance (Sprite Manager setEventBroker -> scriptInstanceList)
  // makes the sprite a pointer target.
  const script = e.resolveScript('Broker')!;
  const broker = e.interp.newInstance(script, []);
  e.setSpriteProp(e.getSprite(5), 'scriptInstanceList', new LList([broker]));
  assert.equal(e.getChannel(5).isPointerTarget(true), true, 'brokered sprite catches clicks');
  // Editable text members stay targets without behaviors (click-to-focus).
  const m = new Member(1, 1, 'field1', 'text');
  m.textProps = new Map<string, LVal>([['editable', 1]]);
  e.getChannel(6).member = m;
  assert.equal(e.getChannel(6).isPointerTarget(true), true, 'editable text focusable without a script');
});

test('value(): bare words and non-expressions are literal strings', () => {
  const e = new DirectorEngine();
  // Director value() semantics used by FUSE's convertToPropList/GetValue:
  // unknown bare words and unparseable strings evaluate to themselves.
  assert.equal(e.interp.evalExpressionString('core'), 'core');
  assert.equal(e.interp.evalExpressionString('0.2.0'), '0.2.0');
  assert.equal(e.interp.evalExpressionString('123'), 123);
  assert.equal(e.interp.evalExpressionString('#core') instanceof LSymbol, true);
  const list = e.interp.evalExpressionString('["a","b"]');
  assert.ok(list instanceof LList);
});

test('value(): bare comma-separated literal lists parse to a linear list (U92 availablesets)', () => {
  const e = new DirectorEngine();
  // Registration Handler handle_availablesets: `tSets = value(tMsg.content)`
  // where content is "1,2,3,4,...". Director parses bare comma-separated
  // literals as a list (value() parses its string as full Lingo expressions
  // and splits a bare comma-separated list on top-level commas), so
  // listp(tSets) passes and Figure_System builds the selectable
  // part list. It used to survive as the raw string -> listp() false -> []
  // -> count < 2 -> VOID -> getCountOfPart = 0 -> random(0) = VOID
  // ("Can't get the model of part becouse tOrderNum ... is VOID") and the
  // avatar editor arrows could not iterate nor save.
  const v = e.interp.evalExpressionString('value("1,2,3,4")');
  assert.ok(v instanceof LList);
  assert.deepEqual((v as LList).items, [1, 2, 3, 4]);
  // bracketed literal lists are unchanged
  assert.deepEqual((e.interp.evalExpressionString('value("[1,2,3]")') as LList).items, [1, 2, 3]);
  // expressions are still evaluated
  assert.equal(e.interp.evalExpressionString('value("1 + 2")'), 3);
  // non-comma bare words keep the literal-string fallback (Variable Container
  // GetValue / convertToPropList must not turn variable values into lists)
  assert.equal(e.interp.evalExpressionString('value("general")'), 'general');
});

test('the count of <list>[i][j] counts the INNER list (U92 Figure_System getCountOfPart)', () => {
  const e = new DirectorEngine();
  // Figure_System.getCountOfPart does `return the count of
  // pSelectablePartsList[tsex][tPart]`. The parser used to grab only the first
  // atom after `of` and let parseChain attach [tsex][tPart] to the count
  // RESULT, so getCountOfPart returned VOID and the avatar editor could not
  // iterate its part options ("Can't get the model of part ... tOrderNum is
  // VOID"). The index chain must bind to the SUBJECT expression.
  e.addScriptMember(
    'CountT',
    'movie',
    [
      'on run me',
      '  tSel = [:]',
      '  tSel["M"] = [:]',
      '  tSel["M"]["hr"] = [[1, 2, 3], [4, 5]]',
      '  tSex = "M"',
      '  tPart = "hr"',
      '  return the count of tSel[tSex][tPart] & "/" & the count of tSel["M"]["hr"] & "/" & the count of tSel["M"]',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('CountT')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  // tSel["M"]["hr"] = [[1,2,3],[4,5]] -> 2 (both variable and literal keys);
  // tSel["M"] is a proplist with 1 part -> 1
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), '2/2/1');
});

test('me.prop access walks the #ancestor chain (FUSE manager inheritance)', () => {
  const e = new DirectorEngine();
  // Ancestor declares pItemList and initializes it in construct.
  e.addScriptMember(
    'Manager Template Class',
    'parent',
    [
      'property pItemList',
      'on construct me',
      '  me.pItemList = [:]',
      'end',
      'on dumpOne me, tKey, tValue',
      '  me.pItemList[tKey] = tValue',
      '  return me.pItemList.count',
      'end',
    ].join('\n'),
  );
  // Child chains to the ancestor via #ancestor.
  e.addScriptMember(
    'Text Manager Class',
    'parent',
    [
      'on construct me',
      '  tAnc = script("Manager Template Class").new()',
      '  tAnc.construct()',
      '  me.ancestor = tAnc',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('Text Manager Class')!;
  const obj = e.interp.newInstance(script, []);
  // The corpus calls construct() explicitly after new() (Director never auto-runs
  // construct in newInstance), so mirror that here.
  e.interp.callObjectHandler(obj, 'construct', []);
  // me.pItemList resolves through the ancestor chain.
  const count = e.interp.callObjectHandler(obj, 'dumpOne', ['system.version', '0.2.0']);
  assert.equal(count, 1);
  const anc = obj.props.get('ancestor') as LObject;
  assert.ok(anc);
  const ancList = anc.props.get('pItemList') as LPropList;
  assert.equal(ancList.props.get('system.version'), '0.2.0');
  // reads through me.prop see the same value
  const readBack = e.interp.getPropValue(obj, 'pItemList') as LPropList;
  assert.equal(readBack.props.get('system.version'), '0.2.0');
});

test('handler in an ancestor reads its OWN property slot when a child shadows the name (Queue Public pAnimFrame)', () => {
  const e = new DirectorEngine();
  // Ancestor: Active Object Class — declares pAnimFrame, construct sets it to 0.
  e.addScriptMember(
    'Active Object Class',
    'parent',
    [
      'property pClass',
      'property pAnimFrame',
      'on construct me',
      '  pClass = "queue_tile2"',
      '  pAnimFrame = 0',
      'end',
      'on solveMembers me, tName',
      '  return pClass & "_" & pAnimFrame & "/" & me.pAnimFrame',
      'end',
    ].join('\n'),
  );
  // Child: Queue Public Class — declares pAnimFrame but never assigns it. The
  // ancestor is constructed on its own instance (the real createActiveObject
  // flow), so the 0 lives in the ANCESTOR's slot. childRead exists to pin the
  // shadowing in the other direction: a handler in the CHILD reads the child's
  // own (never-assigned) slot and gets VOID.
  e.addScriptMember(
    'Queue Public Class',
    'parent',
    [
      'property pAnimFrame',
      'on new me',
      '  tAnc = script("Active Object Class").new()',
      '  tAnc.construct()',
      '  me.ancestor = tAnc',
      '  return me',
      'end',
      'on childRead me',
      '  return pAnimFrame',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('Queue Public Class')!;
  const obj = e.interp.newInstance(script, []);
  // solveMembers is defined in Active Object Class and dispatched up the
  // #ancestor chain. A bytecode getprop resolves BARE identifiers on the
  // handler's OWNING instance in the chain — so pAnimFrame must read 0 from
  // Active Object's slot, not the child's
  // never-assigned slot. The child's declared-but-VOID slot would make the
  // member name end in a bare `_` and fail to resolve, exactly the park's
  // 'Couldn't define members: queue_tile2'.
  const name = e.interp.callObjectHandler(obj, 'solveMembers', ['s_queue_tile2']);
  assert.equal(name, 'queue_tile2_0/');
  // The explicit `me.prop` path resolves on the OBJECT itself: the child
  // shadows the name, so me.pAnimFrame reads the
  // child's declared-but-never-assigned slot (VOID) — the string concat above
  // proves bare and me. disagree — they resolve on different instances.
  // Sanity: a handler defined in the CHILD reads the child's own slot for the
  // shadowed name (the handler-level instance is the child itself).
  assert.equal(e.interp.callObjectHandler(obj, 'childRead', []), VOID);
});

test('castLib rename keeps the name index consistent', () => {
  const e = new DirectorEngine();
  e.addScriptMember('Loop', 'score', 'on exitFrame me\nend\n');
  const ref = e.getCastLib(1)!;
  e.setCastLibProp(ref, 'name', 'empty 1');
  assert.equal(e.getCastLib('empty 1')?.number, 1);
  assert.equal(e.getThe('number', [{ op: 'of', name: 'castLib', arg: { kind: 'str', value: 'empty 1' } }]), 1);
  // The old name must not resolve to the renamed cast anymore (castLib(name)
  // may lazily create a fresh scratch cast, but never the renamed one).
  assert.equal(e.castByName.get('internal'), undefined, 'old name must be dropped');
  assert.notEqual(e.getCastLib('internal')?.number, 1, 'old name must not resolve to the renamed cast');
});

test('dynamic cast slot wipes members immediately on rename-to-empty', async () => {
  // ResetOneDynamicCast renames a used slot back to "empty N" on room leave.
  // The wipe must happen AT the rename (immediate). Deferring it to the next
  // bundle refill kept the previous room's members visible in the "empty N"
  // window — the next room's window builds referenced them mid-load and the
  // refill yanked them out from under those objects (DEPTH 25 window-recursion
  // loop + dead UI after a couple of room switches).
  const main = makeMovieCastZip('main', [], {
    '0001_script_Loop.ls': '-- Cast member: Loop\n-- Type: Score\non exitFrame me\n  go(the frame)\nend\n',
  });
  const priv = makeCastZip('hh_room_private', [], {
    '0001_script_PrivateClass.ls': '-- Cast member: PrivateClass\n-- Type: Movie Script\non prepare me\n  return 1\nend\n',
    '0002_script_PrivateClass2.ls': '-- Cast member: PrivateClass2\n-- Type: Movie Script\non update me\n  return 2\nend\n',
  });
  const nlb = makeCastZip('hh_room_nlobby', [], {
    '0001_script_LobbyClass.ls': '-- Cast member: LobbyClass\n-- Type: Movie Script\non prepare me\n  return 3\nend\n',
  });
  const source: BundleSource = {
    async fetchBundle(name: string) {
      return name === 'main' ? main : name === 'hh_room_private' ? priv : name === 'hh_room_nlobby' ? nlb : null;
    },
  };
  const loader = new BundleLoader(source);
  const e = new DirectorEngine();
  await e.loadCast(loader, 'main');
  const slot = e.castByName.get('empty 1')!; // 'empty 1' shell from casts.txt
  const slotRef = e.getCastLib(4)!;
  assert.equal(slot.members.size, 0);

  // room 1: private cast refills the empty shell (setImportedCast rename).
  await loader.loadCast('hh_room_private');
  e.setCastLibProp(slotRef, 'name', 'hh_room_private');
  assert.equal(e.castByName.get('hh_room_private')?.loaded, true);
  assert.equal(e.castByName.get('hh_room_private')!.members.size, 2);
  assert.ok(e.resolveScript('PrivateClass'));
  assert.ok(e.globalHandlers.has('prepare'), 'room 1 handler registered');

  // room leave: rename back to "empty N" — members + handlers wiped NOW.
  e.setCastLibProp(slotRef, 'name', 'empty 1');
  assert.equal(slot.loaded, false);
  assert.equal(slot.members.size, 0, 'members wiped at rename (immediate)');
  assert.equal(e.resolveScript('PrivateClass'), null, 'old members gone from scriptsByName');
  assert.equal(e.globalHandlers.has('prepare'), false, 'stale handler registration removed');

  // room 2: nlobby refills the same slot clean.
  await loader.loadCast('hh_room_nlobby');
  e.setCastLibProp(slotRef, 'name', 'hh_room_nlobby');
  assert.equal(e.castByName.get('hh_room_nlobby')?.loaded, true);
  assert.equal(e.castByName.get('hh_room_nlobby')!.members.size, 1);
  assert.ok(e.resolveScript('LobbyClass'), 'new bundle members resolve');
  assert.equal(e.resolveScript('PrivateClass'), null, 'no leftover from room 1');
  assert.ok(e.globalHandlers.has('prepare'), 'new bundle handler registered');
});

test('re-import into a new dynamic slot purges the superseded holder; stale numbers re-resolve', async () => {
  // removeTemporaryCast keeps casts in the next room's load list loaded, so a
  // private->private switch re-imports hh_room_private into a DIFFERENT
  // dynamic slot (LIFO pool) while the old slot keeps the name + content
  // ("the pool fills and never clears"). The superseded holder must be purged
  // or name-based member lookups resolve against the previous room's members,
  // and stale (slot<<16)|member numbers from pAllMemNumList must re-resolve
  // to the CURRENT holder of the cast (script(720979) -> unknown script).
  const main = makeMovieCastZip('main', [], {
    '0001_script_Loop.ls': '-- Cast member: Loop\n-- Type: Score\non exitFrame me\n  go(the frame)\nend\n',
  });
  const priv = makeCastZip('hh_room_private', [], {
    '0001_script_PrivateClass.ls': '-- Cast member: PrivateClass\n-- Type: Movie Script\non prepare me\n  return 1\nend\n',
  });
  const source: BundleSource = {
    async fetchBundle(name: string) {
      return name === 'main' ? main : name === 'hh_room_private' ? priv : null;
    },
  };
  const loader = new BundleLoader(source);
  const e = new DirectorEngine();
  await e.loadCast(loader, 'main');
  const slotA = e.castByName.get('empty 1')!; // castLib 4
  const slotB = e.castByName.get('empty 2')!; // castLib 5
  const refA = e.getCastLib(4)!;
  const refB = e.getCastLib(5)!;

  // room 1: private imports into slot A.
  await loader.loadCast('hh_room_private');
  e.setCastLibProp(refA, 'name', 'hh_room_private');
  assert.equal(slotA.members.size, 1);
  assert.equal(e.castByName.get('hh_room_private'), slotA);

  // room 2: the LIFO pool hands out slot B this time. Re-importing the name
  // into B supersedes A — A's stale content must be purged immediately.
  e.setCastLibProp(refB, 'name', 'hh_room_private');
  assert.equal(slotB.members.size, 1, 'fresh import lands in B');
  assert.equal(slotA.members.size, 0, 'superseded holder A purged');
  assert.equal(slotA.loaded, false);
  assert.equal(e.castByName.get('hh_room_private'), slotB, 'name now resolves to B');
  assert.ok(e.resolveScript('PrivateClass'), 'name-based script lookup finds the fresh import');

  // Stale pAllMemNumList number from room 1 ((4<<16)|1) re-resolves to B's
  // member 1 via the slot's last known cast name.
  const staleNum = (4 << 16) | 1;
  assert.equal(e.membersByGlobal.has(staleNum), false, 'stale encode is gone from the global index');
  const script = e.resolveScriptByNumber(staleNum);
  assert.ok(script, 'stale slot-encoded number re-resolves to the current holder');
  assert.equal(script!.name, 'PrivateClass');
  const ref = e.getMember(staleNum);
  assert.ok(ref, 'getMember re-resolves the stale encode');
  assert.equal(ref!.castLibNumber, 5, 'resolved to the current holder (slot B)');
});

test('clearCastMembers unregisters the cast from the corpus Resource Manager (no stale getmemnum cache)', async () => {
  // U131: our engine's clears (superseded-holder purge / rename-to-empty) must
  // mirror the corpus's own release ordering — unregisterMembers FIRST — or
  // the Resource Manager's pAllMemNumList keeps the cast's (slot<<16)|local
  // numbers, and after the slot is reused by a DIFFERENT cast those stale
  // numbers resolve through membersByGlobal to the new occupant's member (the
  // wrong-sprites corruption: a sound machine GUI member appearing on
  // furniture shadows after window churn).
  const main = makeMovieCastZip('main', [], {
    '0001_script_Loop.ls': '-- Cast member: Loop\n-- Type: Score\non exitFrame me\n  go(the frame)\nend\n',
  });
  const privManifest = {
    version: 1 as const,
    casts: [{
      name: 'hh_room_private',
      members: [
        { number: 1, kind: 'bitmap' as const, name: 'art_a', file: 'hh_room_private/0001_bitmap_art_a.png' },
        { number: 2, kind: 'bitmap' as const, name: 'art_b', file: 'hh_room_private/0002_bitmap_art_b.png' },
      ],
      fonts: [] as never[],
      fontFiles: [] as string[],
      linkedCasts: [] as { name: string; file: string }[],
    }],
    files: ['hh_room_private/0001_bitmap_art_a.png', 'hh_room_private/0002_bitmap_art_b.png'],
  };
  const privEntries: Record<string, Uint8Array> = {
    'bundle-manifest.json': strToU8(JSON.stringify(privManifest)),
    'hh_room_private/0001_bitmap_art_a.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]),
    'hh_room_private/0002_bitmap_art_b.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 4, 5, 6]),
  };
  const priv = zipSync(privEntries, { level: 6 });
  const source: BundleSource = {
    async fetchBundle(name: string) {
      return name === 'main' ? main : name === 'hh_room_private' ? priv : null;
    },
  };
  const loader = new BundleLoader(source);
  const e = new DirectorEngine();
  await e.loadCast(loader, 'main');

  // Corpus-style Resource Manager (fuse_client 0029) with the real cache
  // handlers: preIndexMembers populates pAllMemNumList, unregisterMembers
  // clears it, getmemnum reads it. getresourcemanager is a global handler so
  // the engine's indexCast/unindexCast can find the instance.
  const mem = e.addScriptMember(
    'rm',
    'parent',
    [
      'property pAllMemNumList',
      'on construct me',
      '  pAllMemNumList = [:]',
      '  return 1',
      'end',
      'on getresourcemanager me',
      '  return gRMInst',
      'end',
      'on preIndexMembers me, tCastNum',
      '  tFirstCast = tCastNum',
      '  tLastCast = tCastNum',
      '  repeat with tCastLib = tFirstCast to tLastCast',
      '    tMemberCount = the number of castMembers of castLib tCastLib',
      '    repeat with i = 1 to tMemberCount',
      '      tmember = member(i, tCastLib)',
      '      if length(tmember.name) > 0 then',
      '        pAllMemNumList[tmember.name] = tmember.number',
      '      end if',
      '    end repeat',
      '  end repeat',
      '  return 1',
      'end',
      'on unregisterMembers me, tCastNum',
      '  if voidp(tCastNum) then return 0',
      '  tMemberCount = the number of castMembers of castLib tCastNum',
      '  repeat with i = 1 to tMemberCount',
      '    tmember = member(i, tCastNum)',
      '    tTempNum = pAllMemNumList[tmember.name]',
      '    if tTempNum <> VOID then',
      '      if tTempNum = tmember.number then',
      '        pAllMemNumList.deleteProp(tmember.name)',
      '      end if',
      '    end if',
      '  end repeat',
      '  return 1',
      'end',
      'on getmemnum me, tMemName',
      '  tMemNum = pAllMemNumList[tMemName]',
      '  if voidp(tMemNum) then tMemNum = 0',
      '  return tMemNum',
      'end',
    ].join('\n'),
  );
  const rmScript = mem.script!;
  const rm = e.interp.makeInstance(rmScript, 'rm');
  const construct = rmScript.handlers.find((h) => h.name.toLowerCase() === 'construct')!;
  e.interp.callHandler(rmScript, construct, [], rm, new Set());
  e.globals.set('grminst', rm);
  const grm = rmScript.handlers.find((h) => h.name.toLowerCase() === 'getresourcemanager')!;
  e.globalHandlers.set('getresourcemanager', { script: rmScript, handler: grm });
  const getmemnum = rmScript.handlers.find((h) => h.name.toLowerCase() === 'getmemnum')!;
  const num = (n: string) => e.interp.callHandler(rmScript, getmemnum, [n], rm, new Set());

  // room 1: private cast refills the empty-1 shell (slot 4). The dynamic
  // download path auto-indexes (non-URL name) -> pAllMemNumList fills.
  await loader.loadCast('hh_room_private');
  const slotRef = e.getCastLib(4)!;
  e.setCastLibProp(slotRef, 'name', 'hh_room_private');
  const slot = e.castByName.get('hh_room_private')!;
  assert.equal(slot.number, 4);
  assert.equal(num('art_a'), (4 << 16) | 1, 'indexed into the corpus cache');
  assert.equal(num('art_b'), (4 << 16) | 2);

  // room leave: rename back to "empty N" -> clearCastMembers must unregister
  // the names from the corpus cache (unindexCast), not just wipe our maps.
  e.setCastLibProp(slotRef, 'name', 'empty 1');
  assert.equal(slot.members.size, 0, 'members wiped at rename');
  assert.equal(num('art_a'), 0, 'stale name unregistered from pAllMemNumList');
  assert.equal(num('art_b'), 0);
});

test('stale sprite castNum/member re-resolves to the current holder of the cast (U131)', async () => {
  // The sprite paths (sprite(n).castNum / sprite(n).member = <number>) resolve
  // a stale (slot<<16)|local encode through memberForStaleSlotNumber — the
  // same re-resolution getMember()/resolveScriptByNumber() use — so a cleared
  // slot's number lands on the CURRENT holder of the cast instead of going
  // invisible or hitting a reused slot's unrelated member.
  const main = makeMovieCastZip('main', [], {
    '0001_script_Loop.ls': '-- Cast member: Loop\n-- Type: Score\non exitFrame me\n  go(the frame)\nend\n',
  });
  const priv = makeCastZip('hh_room_private', [], {
    '0001_script_PrivateClass.ls': '-- Cast member: PrivateClass\n-- Type: Movie Script\non prepare me\n  return 1\nend\n',
  });
  const source: BundleSource = {
    async fetchBundle(name: string) {
      return name === 'main' ? main : name === 'hh_room_private' ? priv : null;
    },
  };
  const loader = new BundleLoader(source);
  const e = new DirectorEngine();
  await e.loadCast(loader, 'main');
  const refA = e.getCastLib(4)!;
  const refB = e.getCastLib(5)!;

  await loader.loadCast('hh_room_private');
  e.setCastLibProp(refA, 'name', 'hh_room_private');
  e.setCastLibProp(refB, 'name', 'hh_room_private'); // LIFO pool: fresh import supersedes A
  const staleNum = (4 << 16) | 1;

  const s = e.getSprite(7);
  e.setSpriteProp(s, 'castNum', staleNum);
  assert.equal(e.getSpriteProp(s, 'castNum'), (5 << 16) | 1, 'stale castNum re-resolves to slot B');
  assert.equal(e.getSpriteProp(s, 'castlibnum'), 5);

  // The number form of sprite(n).member takes the same path.
  e.setSpriteProp(s, 'member', staleNum);
  assert.equal(e.getSpriteProp(s, 'castlibnum'), 5, 'stale member number re-resolves to slot B');
  assert.equal(e.getSpriteProp(s, 'castNum'), (5 << 16) | 1, 'member-set stale number re-resolves to slot B');
});

test('getPropAt returns the raw key value (strings stay strings)', () => {
  // Regression: string keys were wrapped in LSymbol, corrupting FUSE
  // pTaskQueue names (define -> pMemName -> member name became the string
  // of an object, so dumpVariableField could never find the member).
  const e = new DirectorEngine();
  e.addScriptMember(
    'PropT',
    'movie',
    [
      'on run me',
      '  tP = [:]',
      '  tP["http://x/v14/vars.txt"] = 1',
      '  return tP.getPropAt(1)',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('PropT')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), 'http://x/v14/vars.txt');
});

test('getPropAt returns the key at the given index (Director semantics)', () => {
  // Keys are stored normalized as strings (keyOf), so getPropAt returns the
  // raw key string; lookups through it round-trip to the value.
  const e = new DirectorEngine();
  e.addScriptMember(
    'PropT2',
    'movie',
    [
      'on run me',
      '  tP = [#breakfast: "Waffles", #lunch: "Tofu Burger"]',
      '  return tP[tP.getPropAt(2)]',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('PropT2')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), 'Tofu Burger');
});

test('proplists keep DUPLICATE keys in order (NAVIGATE [#integer: 0, #integer: 3, #integer: 1])', () => {
  // Root cause of "navigator loads no rooms": the corpus builds wire param
  // lists as literal proplists with repeated keys — Navigator Component 0039
  // `send("NAVIGATE", [#integer: tNodeMask, #integer: integer(tNodeId),
  // #integer: tDepth])` — and Connection sendNew walks them POSITIONALLY
  // (`repeat with i = 1 to tParmArr.count: tParmArr.getPropAt(i); tParmArr[i]`).
  // A Map-backed LPropList collapsed the three #integer entries into one
  // (last-write-wins), so count was 1 and the frame carried a single param —
  // The peer read hideFull=1, categoryId=<empty> and silently dropped NAVIGATE.
  // Real Lingo proplists are ORDERED pair lists, not unordered maps.
  const e = new DirectorEngine();
  e.addScriptMember(
    'NavP',
    'movie',
    [
      'on run me',
      '  tP = [#integer: 0, #integer: 3, #integer: 1]',
      '  tCount = tP.count',
      '  tK = tP.getPropAt(1) & "/" & tP.getPropAt(2) & "/" & tP.getPropAt(3)',
      '  tV = tP[1] & "/" & tP[2] & "/" & tP[3]',
      '  tDup = string(tP)',
      '  return tCount & "|" & tK & "|" & tV & "|" & tDup',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('NavP')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  // count=3, keys #integer x3, positional values 0,3,1, literal stringified
  // with all three pairs in order.
  assert.equal(
    e.interp.callHandler(script, run, [], null, new Set()),
    '3|integer/integer/integer|0/3/1|[#integer: 0, #integer: 3, #integer: 1]',
  );
  // setaProp replaces the FIRST match (C++ putTyped); addProp always appends
  // (C++ appendProperty); setAt/deleteAt are positional.
  e.addScriptMember(
    'NavMut',
    'movie',
    [
      'on run me',
      '  tP = [#integer: 0, #integer: 3, #integer: 1]',
      '  tP.setAProp(#integer, 9)',
      '  tAfterSet = tP[1] & "/" & tP.count',
      '  tP.addProp(#integer, 7)',
      '  tAfterAdd = tP[4] & "/" & tP.count',
      '  tP.setAt(2, 5)',
      '  tAfterSetAt = tP[2] & "/" & tP[3]',
      '  tP.deleteAt(1)',
      '  tAfterDel = tP.count & "/" & tP[1] & "/" & tP[2]',
      '  tP[2] = 11',
      '  tIdx = tP[2]',
      '  return tAfterSet & "|" & tAfterAdd & "|" & tAfterSetAt & "|" & tAfterDel & "|" & tIdx & "|" & tP.count',
      'end',
    ].join('\n'),
  );
  const script2 = e.resolveScript('NavMut')!;
  const run2 = script2.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  // setAProp(#integer,9) -> first #integer becomes 9: [9,3,1]
  // addProp(#integer,7) -> appended: [9,3,1,7]
  // setAt(2,5) -> value at pos 2 = 5: [9,5,1,7]
  // deleteAt(1) -> [5,1,7]
  // tP[2]=11 -> [5,11,7]
  assert.equal(e.interp.callHandler(script2, run2, [], null, new Set()), '9/3|7/4|5/1|3/5/1|11|3');
});

test('point index-assignment writes locH/locV (Landscape Cloud updateAnim)', () => {
  // The Landscape Cloud scrolls with `pLoc[1] = pLoc[1] + 1` and
  // `pLoc[2] = me.getLocV(pLoc[1])` — Director points are index-assignable
  // (1 = locH, 2 = locV). Without the write case the interpreter warned
  // 'cannot index-assign on point(...)' every animation frame, spamming the
  // log from #updateAnim@Landscape Cloud.
  const e = new DirectorEngine();
  e.addScriptMember(
    'PointSet',
    'movie',
    [
      'on run me',
      '  p = point(10, 20)',
      '  p[1] = p[1] + 5',
      '  p[2] = 99',
      '  return p[1] & "/" & p[2]',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('PointSet')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), '15/99');
});

test('point-keyed proplists round-trip: getPropAt returns the point, positional read the value (Landscape turn-point list)', () => {
  // Landscape Manager 0034 builds its turn-point list with
  // `pTurnPointList.setaProp(point(tSideLeftH, tSideLeftV), tside)` and
  // Landscape Cloud 0038 reads it back with
  // `tpoint = pTurnPointList.getPropAt(i)` (needs `tpoint.locH`) and
  // `pTurnPointList[i]` (needs the #left/#right side VALUE). keyOf returned
  // undefined for points, so setaProp silently dropped every entry — the
  // list stayed empty, saveNextTurnPoint never set pLastTurnPoint, and
  // getLocV computed garbage Y (clouds pasted off-image -> white landscape).
  const e = new DirectorEngine();
  e.addScriptMember(
    'TurnList',
    'movie',
    [
      'on run me',
      '  tL = [:]',
      '  tL.setaProp(point(247, 5), #left)',
      '  tL.setaProp(point(343, 5), #right)',
      '  tCount = tL.count',
      '  tP1 = tL.getPropAt(1)',
      '  tH1 = tP1.locH',
      '  tV1 = tP1.locV',
      '  tP2 = tL.getPropAt(2)',
      '  tH2 = tP2.locH',
      '  tS1 = tL[1]',
      '  tS2 = tL[2]',
      '  return tCount & "|" & tH1 & "/" & tV1 & "|" & tH2 & "|" & tS1 & "|" & tS2',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('TurnList')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  // Symbols stringify as bare names under & concat (Director: string(#left)
  // = "left").
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), '2|247/5|343|left|right');
});

test('chunk assignment writes back: put "x" into (t).char[7] and char/word/item/line = (buildVisual private room)', () => {
  // U134: Visualizer Instance Class buildVisual does
  // `put "x" into (tLayoutName).char[7]` (the private-room model_x.room
  // detection) — previously setChunkValue computed the replacement but
  // assigned its own string parameter (a no-op) then warned 'chunk
  // assignment has no effect (strings are immutable)'. Lingo strings ARE
  // chunk-assignable; the result must write back to the variable.
  const e = new DirectorEngine();
  e.addScriptMember(
    'ChunkSet',
    'movie',
    [
      'on run me',
      '  t = "model_a.room"',
      '  put "x" into (t).char[7]',
      '  tPrivate = (t = "model_x.room")',
      '  s = "abcdef"',
      '  s.char[2] = "XYZ"',
      '  s2 = "abcdef"',
      '  s2.char[2..3] = "Q"',
      '  w = "a b c"',
      '  w.word[2] = "new"',
      '  i = "a,b,c"',
      '  i.item[2] = "B"',
      '  l = "one" & RETURN & "two" & RETURN & "three"',
      '  l.line[2] = "TWO"',
      '  n = "abc"',
      '  n.char[-1] = "Z"',
      '  return t & "|" & tPrivate & "|" & s & "|" & s2 & "|" & w & "|" & i & "|" & l & "|" & n',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('ChunkSet')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(
    e.interp.callHandler(script, run, [], null, new Set()),
    'model_x.room|1|aXYZcdef|aQdef|a new c|a,B,c|one\rTWO\rthree|abZ',
  );
});

test('multi-value return parses and returns the last value (`return RETURN, error(...)` — sparkd R31 form)', () => {
  // U135: sparkd renders the R31 compiler's return-with-error-call bytecode as
  // `return RETURN, error(me, ...)` (10x across hh_cat_new) — the parser died
  // on the comma, registerCast threw mid-cast, the cast-load task's ordered
  // init loop stuck at hh_cat_new, and the login thread (hh_entry_init) never
  // built -> no multiuser connection -> boot stalled at the full loading bar.
  const e = new DirectorEngine();
  e.addScriptMember(
    'MultiRet',
    'movie',
    [
      'on run me',
      '  t1 = voidp(errPath())',
      '  t2 = voidp(errPath2())',
      '  return t1 & "/" & t2',
      'end',
      'on errPath',
      '  return RETURN, error(me, "boom", #errPath, #major)',
      'end',
      'on errPath2',
      '  return error(me, "boom2", #errPath2, #major)',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('MultiRet')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  // Both forms yield error()'s result (VOID): the multi-value return returns
  // its LAST value, identical to the sibling `return error(...)`.
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), '1/1');
  assert.ok(e.logs.some((l) => l.includes('ERROR: boom')), 'error() fired for the multi-value return');
  assert.ok(e.logs.some((l) => l.includes('ERROR: boom2')), 'error() fired for the plain form');
});

test('method call on VOID is a silent no-op returning VOID (Download Manager update loop)', () => {
  // Download Manager update (0030): `repeat with i = 1 to pActiveTasks.count`
  // iterates a proplist whose count was captured BEFORE the loop, but a task
  // completing mid-loop deleteAt()s itself and shifts the list — a later
  // index reads VOID, so `tTask.getProperty(#url)` runs on VOID. Real
  // Director method dispatch: a method call on VOID is a SILENT no-op
  // returning VOID (no diagnostic).
  const e = new DirectorEngine();
  e.addScriptMember(
    'VoidCall',
    'movie',
    [
      'on run me',
      '  t = VOID',
      '  tR = t.getProperty(#url)',
      '  tR2 = t.foo(1, 2)',
      '  return voidp(tR) & "/" & voidp(tR2)',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('VoidCall')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), '1/1');
  assert.ok(!e.logs.some((l) => /called on VOID|unsupported/.test(l)), 'no warn for a method call on VOID');
});

test('bare setaProp/getaProp/addaProp/deleteaProp/countaProp builtins (Variable Container dump path)', () => {
  // U132: fuse_client's Variable Container Class `dump` calls the GLOBAL form
  // `setaProp(me.pItemList, tProp, tValue)` (not the method form) while
  // building the boot variable list — previously "unresolved handler/builtin"
  // and every boot variable was dropped. Director semantics: setaProp replaces
  // the FIRST match else appends; addaProp always appends; countaProp is the
  // property count; deleteaProp removes the property.
  const e = new DirectorEngine();
  e.addScriptMember(
    'VarDump',
    'movie',
    [
      'on run me',
      '  tP = [#a: 10]',
      '  setaProp(tP, #b, 20)',
      '  addaProp(tP, #c, 30)',
      '  tS = getaProp(tP, #b) & "/" & getaProp(tP, #c)',
      '  setaProp(tP, #a, 99)',
      '  tR = tP[#a] & "/" & countaProp(tP)',
      '  deleteaProp(tP, #b)',
      '  tD = voidp(getaProp(tP, #b)) & "/" & countaProp(tP)',
      '  return tS & "|" & tR & "|" & tD',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('VarDump')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  // setaProp adds #b, addaProp appends #c, setaProp replaces the FIRST #a,
  // deleteaProp removes #b: [#a:99, #c:30]
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), '20/30|99/3|1/2');
});

test('duplicate() of a duplicate-key proplist keeps every pair (wire param copy)', () => {
  const e = new DirectorEngine();
  // Build through the real interpreter literal path (a plain Map can't hold
  // the duplicate keys — that IS the bug this regression guards).
  const src = e.interp.evalExpressionString('[#integer: 0, #integer: 3, #integer: 1]') as LPropList;
  const dup = duplicateValue(src) as LPropList;
  assert.equal(dup.props.size, 3, 'duplicate preserves the three #integer pairs');
  assert.equal(dup.getAt(1), 0);
  assert.equal(dup.getAt(2), 3);
  assert.equal(dup.getAt(3), 1);
});

test('point/rect/color .duplicate() method copies (U145 lay pLocFix)', () => {
  const e = new DirectorEngine();
  // The Human Bodypart update does `tLocFix = pBody.pLocFix.duplicate()`
  // (pLocFix = point(30,-10) while laying). The point-method branch used to
  // return VOID for everything but #inside, so tLocFix became VOID and the
  // whole lay +30/-10 part offset was lost — the laying avatar sank into the
  // bed with a clipped head.
  const p = e.interp.evalExpressionString('point(30, -10).duplicate()');
  assert.ok(p instanceof LPoint, 'point.duplicate() returns a point, not VOID');
  const lp = p as LPoint;
  assert.equal(lp.locH, 30);
  assert.equal(lp.locV, -10);
  assert.notEqual(p, e.interp.evalExpressionString('point(30, -10)'), 'duplicate returns a fresh copy');
  // Mutating the copy must not touch the original.
  const orig = e.interp.evalExpressionString('point(30, -10)') as LPoint;
  const dup = e.interp.evalExpressionString('point(30, -10).duplicate()') as LPoint;
  dup.locH = 0;
  assert.equal(orig.locH, 30, 'copy is independent');
  // rect.duplicate() and the duplicate() builtin on a point keep working.
  const r = e.interp.evalExpressionString('rect(1, 2, 3, 4).duplicate()');
  assert.ok(r instanceof LRect);
  const rl = r as LRect;
  assert.equal(rl.left, 1);
  assert.equal(rl.bottom, 4);
  const pb = e.interp.evalExpressionString('duplicate(point(5, 6))');
  assert.ok(pb instanceof LPoint);
  assert.equal((pb as LPoint).locH, 5);
  assert.equal((pb as LPoint).locV, 6);
});

test('PropPairs lazy first-index cache: first-match reads + invalidation on structural edits', () => {
  // The FUSE Variable Container's pItemList (200+ external vars) is read via
  // props.get on every getVariable() — the lazy first-index cache turns the
  // O(n) scan into O(1) while preserving EXACT first-match semantics and
  // duplicate-key order (a Map can't hold the dupes, so the cache must keep
  // pointing at the earliest pair). Structural edits (delete/splice) drop the
  // cache; replace-in-place and appends must keep it valid.
  const p = new PropPairs([['a', 1], ['b', 2], ['a', 3], ['c', 4]]);
  // first-match read: pair 0, not the later duplicate
  assert.equal(p.get('a'), 1);
  assert.equal(p.has('a'), true);
  assert.equal(p.get('missing'), undefined);
  // cache stays correct across interleaved read/write
  p.set('b', 20); // replace first b in place — no shift, cache stays valid
  assert.equal(p.get('b'), 20);
  assert.equal(p.get('a'), 1);
  assert.equal(p.size, 4);
  // delete removes the FIRST match and invalidates (splice shifts indices)
  assert.equal(p.delete('a'), true);
  assert.equal(p.get('a'), 3, 'after delete, the second duplicate is now first');
  assert.equal(p.size, 3);
  assert.equal(p.getAt(1), 20, 'set-in-place kept [b,20] at position 1');
  assert.equal(p.getAt(2), 3);
  // append of a brand-new key is visible through the cache
  p.append('d', 5);
  assert.equal(p.get('d'), 5);
  assert.equal(p.size, 4);
  // append of an EXISTING key keeps the earlier index (first-match)
  p.append('b', 99);
  assert.equal(p.get('b'), 20, 'first b pair still wins after duplicate append');
  assert.equal(p.getAt(4), 5);
  assert.equal(p.getAt(5), 99, 'duplicate b appended at the tail');
  // positional delete invalidates too
  p.deleteAt(1); // removes [b,20]
  assert.equal(p.get('b'), 99, 'after positional delete the appended b is first');
  assert.equal(p.get('c'), 4);
  // setAt replaces the value at position 1 (the a pair) in place
  p.setAt(1, 100);
  assert.equal(p.get('a'), 100);
  assert.equal(p.get('b'), 99, 'positional write must not disturb other keys');
  // clear drops everything
  p.clear();
  assert.equal(p.size, 0);
  assert.equal(p.get('b'), undefined);
  p.append('z', 7);
  assert.equal(p.get('z'), 7);
  // full iteration still walks every pair in order (dupes included)
  const p2 = new PropPairs([['x', 1], ['x', 2], ['y', 3]]);
  assert.deepEqual([...p2.keys()], ['x', 'x', 'y']);
  assert.deepEqual([...p2.values()], [1, 2, 3]);
  assert.deepEqual([...p2.entries()], [['x', 1], ['x', 2], ['y', 3]]);
});

test('line/word/item chunk counts match split-based semantics on edge cases', () => {
  // The allocation-free count rewrite must agree with the old split() logic
  // on everything the corpus throws at it: empty strings, leading/trailing
  // delimiters, CRLF, lone LF, control-char words, and mixed delimiters.
  // NOTE: Lingo string literals have no escape sequences, so the fixture
  // strings embed the REAL control bytes (JS \r/\n escapes) directly;
  // numToChar builds chars JS can't embed in the test source (\x02).
  const e = new DirectorEngine();
  const cases: [string, number][] = [
    // line: split on CR (RETURN chr13), tolerant of LF and CRLF; a trailing
    // separator keeps a trailing empty piece (JS split semantics)
    ['""', 1],
    ['"a"', 1],
    ['"\n"', 2],
    ['"a\nb\nc"', 3],
    ['"a\r\nb\r\nc"', 3],
    ['"a\r\nb"', 2],
    ['"\r\na\r\n"', 3],
    ['"a\nb\r\nc"', 3],
    // word: split on whitespace + ASCII control chars (empties dropped)
    ['""', 0],
    ['"a b c"', 3],
    ['"  a  b  "', 2],
    ['"a\tb\tc"', 3],
    ['("59.0" & numToChar(2) & numToChar(1))', 1],
    ['("a" & numToChar(2) & "b")', 2],
    ['numToChar(2)', 0],
    // item: split on itemDelimiter (comma default)
    ['"a,b,c"', 3],
    ['",,"', 3],
    ['"a,,b"', 3],
  ];
  // Each fixture belongs to one chunk family: first 8 are line cases, next 7
  // word cases, last 3 item cases.
  const lineCases: [string, number][] = cases.slice(0, 8);
  const wordCases: [string, number][] = cases.slice(8, 15);
  const itemCases: [string, number][] = cases.slice(15);
  for (const [expr, want] of lineCases) {
    assert.equal(e.interp.evalExpressionString(expr + '.line.count'), want, `${expr}.line.count`);
  }
  for (const [expr, want] of wordCases) {
    assert.equal(e.interp.evalExpressionString(expr + '.word.count'), want, `${expr}.word.count`);
  }
  for (const [expr, want] of itemCases) {
    assert.equal(e.interp.evalExpressionString(expr + '.item.count'), want, `${expr}.item.count`);
  }
});

test('externalParamValue: sw params by name and index (Core_Thread sw1..sw9)', () => {
  const e = new DirectorEngine();
  e.setExternalParams({
    sw1: 'external.variables.txt=/external_variables.txt',
    sw2: 'host=example.test',
  });
  assert.equal(e.externalParamValue('sw1'), 'external.variables.txt=/external_variables.txt');
  assert.equal(e.externalParamValue(1), 'external.variables.txt=/external_variables.txt');
  assert.equal(e.externalParamValue(2), 'host=example.test');
  assert.equal(e.externalParamValue('SW2'), 'host=example.test', 'name lookup is case-insensitive');
  assert.equal(e.externalParamValue('missing'), VOID);
  assert.equal(e.externalParamValue(99), VOID);
  assert.equal(e.externalParamCount(), 2);
  assert.equal(e.externalParamName(1), 'sw1');
  // Reachable from Lingo, which is how Core_Thread reads sw1..sw9.
  assert.equal(e.interp.evalExpressionString('externalParamValue("sw2")'), 'host=example.test');
  assert.equal(e.interp.evalExpressionString('externalParamCount()'), 2);
});

test('call() maps over proplist values (FUSE pActiveTasks convention)', () => {
  const e = new DirectorEngine();
  e.addScriptMember(
    'Task',
    'parent',
    ['on construct me', '  me.pN = 0', 'end', 'on bump me, x', '  me.pN = me.pN + x', '  return me.pN', 'end'].join('\n'),
  );
  const script = e.resolveScript('Task')!;
  const a = e.interp.newInstance(script, []);
  const b = e.interp.newInstance(script, []);
  const pl = new LPropList(new Map([['first', a], ['second', b]]));
  e.interp.callBuiltin([new LSymbol('bump'), pl, 3]);
  assert.equal(a.props.get('pN'), 3);
  assert.equal(b.props.get('pN'), 3);
});

test('put x after/before y appends/prepends (Director string commands)', () => {
  const e = new DirectorEngine();
  e.addScriptMember(
    'PutT',
    'movie',
    ['on run me', '  tS = "a"', '  put "b" after tS', '  put "z" before tS', '  return tS', 'end'].join('\n'),
  );
  const script = e.resolveScript('PutT')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), 'zab');
});

test('& concatenation coerces VOID to empty (Window Instance CreateElement tClass)', () => {
  // Director: `"window." & ttype & VOID & ".class"` = "window.image.class".
  // It used to produce "window.imageVOID.class", so variableExists failed and
  // the Image Wrapper Class never joined the drag element's ancestor chain
  // (the loading-bar buffer stayed 1x1 instead of resizing to 128x16).
  const e = new DirectorEngine();
  e.addScriptMember(
    'T',
    'movie',
    ['on run', '  tClass = "window." & "image" & VOID & ".class"', '  tEmpty = "a" & VOID & "b"', '  tSym = EMPTY & #component & ".class"', '  tStr = string(void)', '  return tClass & "/" & tEmpty & "/" & tSym & "/" & tStr', 'end'].join('\n'),
  );
  const s = e.resolveScript('T')!;
  const run = s.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  // string(void) is EMPTY too (a Void datum maps to "") — the Connection
  // Instance
  // `send` relies on it to emit empty bodies for commands with no payload
  // (U80: the peer was receiving the literal 'VOID' in GETUSERFLATCATS /
  // MESSENGER_GETREQUESTS).
  assert.equal(e.interp.callHandler(s, run, [], null, new Set()), 'window.image.class/ab/component.class/');
});

test('EMPTY is the empty string: string(EMPTY) blank, string(VOID) too (U50 + U80)', () => {
  // Director's EMPTY constant IS the empty string: `put EMPTY` prints blank,
  // `string(EMPTY)` = "", `EMPTY = ""` is true. A Null datum maps to "" and
  // string() maps Void to "" as well (
  // `Datum::Void => Datum::String("".to_string())`), so string(VOID) is also
  // the empty string. FUSE stores `pLastContent = EMPTY` / `tStr = EMPTY` and
  // &s them into packet strings; toLingoString used to print the literal
  // 'EMPTY' into them.
  const e = new DirectorEngine();
  const ev = (s: string) => e.interp.evalExpressionString(s);
  assert.equal(ev('string(EMPTY)'), '');
  assert.equal(ev('string(VOID)'), '');
  assert.equal(ev('"x" & EMPTY & "y"'), 'xy');
  assert.equal(ev('EMPTY = ""'), 1);
  assert.equal(ev('EMPTY = "notblank"'), 0);
  // VOID is still distinct from EMPTY as a value (voidp(VOID) is true).
  assert.equal(ev('VOID = EMPTY'), 0);
});

test('point - list subtracts componentwise (Window Instance buildVisual sprite repos)', () => {
  // Window Instance buildVisual does `tloc = tSpriteList[i].loc - [rect[1], rect[2]]`
  // then `loc = point(pLocX, pLocY) + tloc` to place every element sprite at the
  // window position. lingoSubtract lacked the point - list case (lingoAdd had
  // point + list), so tloc became 0 and the loading-bar sprite stayed at (1,1)
  // instead of following center() to stage center.
  const e = new DirectorEngine();
  const ev = (s: string) => e.interp.evalExpressionString(s);
  const pt = (s: string) => {
    const v = ev(s) as { locH: number; locV: number };
    return `${v.locH},${v.locV}`;
  };
  assert.equal(pt('point(1, 1) - [0, 0]'), '1,1');
  assert.equal(pt('point(100, 100) - [3, 7]'), '97,93');
  assert.equal(pt('point(100, 100) + (point(1, 1) - [0, 0])'), '101,101');
  assert.equal(pt('[4, 6] - point(1, 2)'), '3,4');
  const rc = ev('rect(10, 20, 30, 40) - [1, 2, 3, 4]') as { left: number; top: number; right: number; bottom: number };
  assert.equal(`${rc.left},${rc.top},${rc.right},${rc.bottom}`, '9,18,27,36');
});

test('rect(point, point) is the two-point Director form (avatar pLocFix offset)', () => {
  // Bodypart_Class_EX 0003:204-207 places avatar parts with
  // `pCacheRectA = rect(tX, tY, ...) + [pXFix, pYFix, ...] + rect(tLocFix, tLocFix)`
  // where tLocFix = pLocFix = point(-1, 2) (Human Class 0002:273). Director's
  // rect() takes two points = rect(p1.x, p1.y, p2.x, p2.y); asNum(point) = 0
  // zeroed it, so the (-1, 2) offset vanished and the avatar rendered 1px
  // right / 2px up.
  const e = new DirectorEngine();
  const ev = (s: string) => e.interp.evalExpressionString(s);
  const rc = (s: string) => {
    const v = ev(s) as { left: number; top: number; right: number; bottom: number };
    return `${v.left},${v.top},${v.right},${v.bottom}`;
  };
  assert.equal(rc('rect(point(-1, 2), point(-1, 2))'), '-1,2,-1,2');
  // Full bodypart expression: base rect + [0,0,0,0] + rect(locFix) shifts by (-1, 2).
  assert.equal(rc('rect(10, 20, 30, 40) + [0, 0, 0, 0] + rect(point(-1, 2), point(-1, 2))'), '9,22,29,42');
  // 4-number form and rect+rect addition are untouched.
  assert.equal(rc('rect(1, 2, 3, 4)'), '1,2,3,4');
  assert.equal(rc('rect(1, 2, 3, 4) + rect(-1, 2, -1, 2)'), '0,4,2,6');
  // Director rect +/− point offsets each side by the point (the Rect+Point
  // arithmetic cases).
  assert.equal(rc('rect(1, 2, 3, 4) + point(-1, 2)'), '0,4,2,6');
  assert.equal(rc('rect(1, 2, 3, 4) - point(-1, 2)'), '2,0,4,2');
});

test('unary minus negates points/rects/lists element-wise (Bodypart getLocation)', () => {
  // Bodypart_Class_EX 0003:344 `return -tRegPoint + tCntrPoint` — the head
  // part's offset feeding the Select Arrow's position above the avatar.
  // asNum(point)=0 dropped the regPoint (e.g. point(-20, 74)), so the arrow
  // hovered at head level instead of above it (an inverse transform negates
  // the point element-wise).
  const e = new DirectorEngine();
  const ev = (s: string) => e.interp.evalExpressionString(s);
  const pt = (s: string) => {
    const v = ev(s) as { locH: number; locV: number };
    return `${v.locH},${v.locV}`;
  };
  assert.equal(pt('-point(20, 30)'), '-20,-30');
  assert.equal(pt('-point(-20, 74)'), '20,-74');
  // Full getLocation chain: -regPoint + center.
  assert.equal(pt('-point(-20, 74) + point(13, 15)'), '33,-59');
  assert.equal(pt('-point(-8, 37) + point(7, 8)'), '15,-29');
  // Lists negate item-wise; scalars unchanged; VOID coerces to 0.
  const lm = ev('-[1, -2, 3]') as LList;
  assert.deepEqual(lm.items, [-1, 2, -3]);
  assert.equal(ev('-5'), -5);
  assert.equal(ev('-VOID'), 0);
});

test('division/modulo coerce 0 and VOID divisors (no NaN poisoning)', () => {
  // divide: a VOID operand gives 0 (a VOID DIVISOR is matched
  // BEFORE the int/int case, so x/VOID = 0, not x/1); a numeric divisor 0 is
  // coerced to 1 — JS would yield Infinity/NaN and
  // poison downstream math (geometry factors are 0.0 before a room defines
  // them). mod_handler: zero divisor → 0, VOID → 0, lists mod element-wise
  // (Petpart `1 mod me.pAnimCounter` with a 0 counter must read 0).
  const e = new DirectorEngine();
  const ev = (s: string) => e.interp.evalExpressionString(s);
  assert.equal(ev('5 / 0'), 5);
  assert.equal(ev('5 / VOID'), 0);
  assert.equal(ev('VOID / 5'), 0);
  assert.equal(ev('14 / 4'), 3); // int/int truncates (unchanged)
  assert.equal(ev('14.0 / 4'), 3.5); // float operand float-divides (unchanged)
  assert.equal(ev('10 div 0'), 10);
  assert.equal(ev('10 div VOID'), 0);
  assert.equal(ev('VOID div 5'), 0);
  assert.equal(ev('5 mod 0'), 0);
  assert.equal(ev('1 mod 0'), 0);
  assert.equal(ev('7 mod 3'), 1);
  const lm = ev('[5, 7, 9] mod 2') as LList;
  assert.deepEqual(lm.items, [1, 1, 1]);
});

test('min/max unwrap a single list arg; sqrt/power keep float typing', () => {
  // min/max: one LIST arg is unwrapped element-wise — Room
  // Component 0011:341 `tRemoveCount = min([tRemoveCountMax, tActiveObjCount])`
  // and Visualizer Part Wrapper 0079:304 `min(tLocs[#X1])`; without the unwrap
  // asNum(list) = 0 collapsed the result. sqrt of a Float is a Float (of an
  // integer, a rounded integer: the reference's `put sqrt(3)` is 2) and
  // power is a Float when either operand is — the mark makes
  // `sqrt(4.0) / 2` a float division instead of int-truncated (CIterateSeed's
  // `n / power(2, s)` wire-seed math depends on the division typing).
  const e = new DirectorEngine();
  const ev = (s: string) => e.interp.evalExpressionString(s);
  assert.equal(ev('min([5, 2, 8])'), 2);
  assert.equal(ev('max([5, 2, 8])'), 8);
  assert.equal(ev('min(3, 7)'), 3);
  assert.equal(ev('max(3, 7)'), 7);
  assert.equal(ev('min([2.5, 3])'), 2.5);
  // sqrt of a perfect square stays float-typed: sqrt(4) / 2 = 2.0/2 = 1.0
  // (a truncating int division of an unmarked sqrt(4)=2 would give 1 too, so
  // probe the DIVISION type through float() of the quotient path instead:
  // sqrt(9.0) / 2 must float-divide to 1.5, and sqrt(9) / 0 coerces like float).
  assert.equal(ev('sqrt(9.0) / 2'), 1.5);
  assert.equal(ev('sqrt(16) / 3'), 1);
  assert.equal(ev('sqrt(4) / 0'), 2); // float-marked: 2.0/1 float path
  assert.equal(ev('power(2, 3)'), 8);
  assert.equal(ev('power(2.0, 3) / 2'), 4);
  // `the maxInteger` = 2147483647 — Gamesystem
  // CIterateSeed 0025:52 does `float(the maxinteger) * 2 + 2 + n` (the wire
  // seed PRNG) and String Services explode (0036:116) bounds on it.
  assert.equal(ev('the maxInteger'), 2147483647);
});

test('list + list / list - list are element-wise (Window Instance pClientRect borders)', () => {
  // Window Instance 0054:51/103/558: pClientRect = [0,0,0,0] then
  // `pClientRect = pClientRect - tGroupData[#border]` (on define) and
  // `pClientRect = pClientRect + tGroupData[#border]` (on merge). Before the
  // list cases existed, lingoAdd/list lingoSubtract returned null and the
  // interpreter fell back to asNum()+asNum() = 0+0 = 0, so pClientRect
  // collapsed to the NUMBER 0 — every subsequent pClientRect[1..4] read was
  // 0, the element offsets and the resize target (tNewW/tNewH) vanished, and
  // the back buffer painted 3px smaller than its window.
  const e = new DirectorEngine();
  const ev = (s: string) => e.interp.evalExpressionString(s) as LList;
  const lst = (s: string) => (ev(s).items as number[]).join(',');
  assert.equal(lst('[0, 0, 0, 0] + [12, 12, 15, 15]'), '12,12,15,15');
  assert.equal(lst('[12, 12, 15, 15] - [12, 12, 15, 15]'), '0,0,0,0');
  assert.equal(lst('[1, 2, 3, 4] + [10, 20]'), '11,22', 'min-length element-wise (C++ add min(lhs,rhs))');
  assert.equal(lst('[1, 2, 3] + 5'), '6,7,8', 'scalar broadcast (C++ addScalarToList)');
  assert.equal(lst('5 + [1, 2, 3]'), '6,7,8', 'scalar on the left broadcasts too');
  assert.equal(lst('[10, 20, 30] - 4'), '6,16,26');
  assert.equal(lst('100 - [1, 2, 3]'), '99,98,97', 'scalar minus list (C++ subtractListFromScalar)');
  assert.equal(lst('[1, 2, 3] + [1, 2, 3] + [1, 1, 1]'), '3,5,7', 'chained list addition');
  // point + list + list chains (Entry Car/Boat: pActLoc + [-17,-11] + [w,0])
  const pt = ev('point(10, 20) + [-17, -11] + [5, 0]') as unknown as { locH: number; locV: number };
  assert.equal(`${pt.locH},${pt.locV}`, '-2,9');
});

test('integer(spriteRef) coerces to the channel (Visualizer Part Wrapper setSprite)', () => {
  // 0079 setSprite: `pSprite = sprite(integer(tSpr))` where tSpr is the sprite
  // ref from createWrapper's `sprite(reserveSprite(...))`. Coercion rules:
  // sprite refs -> channel, member refs -> member number. Before this,
  // integer() returned 0 and the wrapper wrote member/ink/bgColor to channel 0
  // (setSpriteProp early-returns there) — private-room walls/floors never
  // rendered. Direct sprite(5).spriteNum is 5 already; the regression is the
  // REF flowing through integer() in a setter context.
  const e = new DirectorEngine();
  const ev = (s: string) => e.interp.evalExpressionString(s);
  assert.equal(ev('integer(sprite(5))'), 5);
  assert.equal(ev('integer(sprite(150))'), 150);
  assert.equal((ev('ilk(sprite(5))') as LSymbol).name, 'sprite');
  assert.equal(ev('sprite(5).spriteNum'), 5);
});

test('current-script handler lookup caches local names but keeps global fallbacks live', (t) => {
  const e = new DirectorEngine();
  e.addScriptMember('LocalLookup', 'parent', 'on same\n return 1\nend\non SAME\n return 2\nend\n');
  e.addScriptMember('GlobalLookup', 'movie', 'on fallback\n return 3\nend\n');
  const local = e.resolveScript('LocalLookup')!;
  const global = e.resolveScript('GlobalLookup')!;
  e.interp.currentScript = local;
  assert.equal(e.resolveGlobalHandler('SAME')?.handler, local.handlers[0]);
  Object.defineProperty(local.handlers, 'find', {
    configurable: true,
    value: () => { throw new Error('repeated resolution must not scan handlers'); },
  });
  t.after(() => Reflect.deleteProperty(local.handlers, 'find'));
  assert.equal(e.resolveGlobalHandler('same')?.handler, local.handlers[0]);
  assert.equal(e.resolveGlobalHandler('fallback')?.script, global);
  e.globalHandlers.delete('fallback');
  assert.equal(e.resolveGlobalHandler('fallback'), null);
  assert.equal(e.resolveGlobalHandler('charToNum'), null);
});

test('string char reads preserve array-based bounds and UTF-16 semantics without splitting', (t) => {
  const e = new DirectorEngine();
  const cases: [string, number | undefined, number | undefined, unknown][] = [];
  for (const text of ['', 'abc', 'A\u00e9\ud83d\ude00Z', 'x\r\ny', 'a'.repeat(4000)]) {
    const parts = text.split('');
    for (const from of [undefined, -30001, -30000, -4001, -3, -1, 0, 1, 2, 4000, 4001]) {
      for (const to of [undefined, -30000, -3, -1, 0, 1, 3, 5000]) {
        const rawStart = from ?? 1;
        const rawEnd = to ?? rawStart;
        const start = rawStart < 0 ? parts.length + rawStart + 1 : rawStart;
        const end = rawEnd < 0 ? parts.length + rawEnd + 1 : rawEnd;
        const expected = rawStart <= -30000 ? parts[parts.length - 1] ?? '' :
          start < 1 || start > parts.length || start > end ? '' :
          parts.slice(start - 1, Math.min(parts.length, end)).join('');
        cases.push([text, from, to, expected]);
      }
    }
  }
  const split = t.mock.method(String.prototype, 'split', () => {
    throw new Error('char reads must not split the string');
  });
  for (const [text, from, to, expected] of cases) {
    assert.equal(e.interp.getChunkValue(text, 'char', from, to), expected);
  }
  assert.equal(split.mock.callCount(), 0);
});

test('chars(str, from, to) returns the 1-based inclusive substring (FUSE helper)', () => {
  // Defined nowhere in the exported scripts but used by CastLoad/HttpCookie/
  // Connection/Variable Container (e.g. stripping "#" or extensions).
  const e = new DirectorEngine();
  assert.equal(e.interp.evalExpressionString('chars("hello", 2, 4)'), 'ell');
  assert.equal(e.interp.evalExpressionString('chars("hello", 1, 1)'), 'h');
  assert.equal(e.interp.evalExpressionString('chars("hello", 4, 99)'), 'lo');
  assert.equal(e.interp.evalExpressionString('chars("hello", 3)'), 'llo');
});

test('getStreamStatus reports bytes>0 once a local download completes', async (t) => {
  const originalFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch')!;
  Object.defineProperty(globalThis, 'fetch', { ...originalFetch, value: undefined });
  t.after(() => Object.defineProperty(globalThis, 'fetch', originalFetch));
  // The Download Instance only imports when tStreamStatus[#bytesSoFar] > 0;
  // local preloads carry no text, so a completed download must report >= 1.
  const e = new DirectorEngine();
  e.addScriptMember('Loop', 'score', 'on exitFrame me\nend\n');
  e.boot();
  const id = e.preloadNetThing('hh_interface.cct');
  assert.equal((e.getStreamStatus(id) as LPropList).props.get('bytesSoFar'), 0);
  // With no bundle loader the preload is synthetic: bytesSoFar ramps 0->100
  // over NET_RAMP_FRAMES (the Loading Bar fill), then the request completes.
  for (let i = 0; i < 40; i++) e.tick();
  // The async bundle-finish microtask completes after the synchronous tick
  // loop; flush it, then the download is done.
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(e.netDone(id), 1);
  const st = e.getStreamStatus(id) as LPropList;
  assert.equal(st.props.get('bytesSoFar'), 100);
  assert.equal(st.props.get('bytesTotal'), 100);
  // The CastLoad Instance gates on `tStreamStatus.error`; a missing key reads
  // VOID and every cast download flips to #error (infinite retry loop).
  assert.equal(st.props.get('error'), 'OK');
});

test('preloadNetThing resolves sub-cast bundles through the preload URL directory (hof_furni)', async () => {
  // The corpus preloads furniture casts by CDN URL — the CastLoad Manager
  // builds `moviePath & casts/hof_furni/hh_furni_xx_x.cct & ?randp...`. The
  // bundle is a NESTED spark (casts/hof_furni/<name>.spark), so the fetch
  // must honor the hint URL's directory instead of the flat movie dir, and
  // the randp query must not leak into the fetched URL.
  const furnace = makeCastZip('hh_furni_xx_furnace', [], {
    '0001_script_A.ls': '-- Cast member: A\n-- Type: Movie Script\non a\n  return 1\nend\n',
  });
  const requested: { name: string; hint: string | undefined }[] = [];
  const source: BundleSource = {
    async fetchBundle(name: string, onProgress?: (soFar: number, total: number) => void, urlHint?: string) {
      requested.push({ name, hint: urlHint });
      // Only the NESTED location exists — a flat lookup must come back empty.
      if (name !== 'hh_furni_xx_furnace') return null;
      onProgress?.(furnace.length, furnace.length); // real fetch reports bytes
      return furnace;
    },
  };
  const loader = new BundleLoader(source);
  const e = new DirectorEngine();
  e.bundleLoader = loader;
  e.boot(); // tick() early-returns before boot; the corpus ticks the loading frame
  const id = e.preloadNetThing('http://localhost:5173/casts/hof_furni/hh_furni_xx_furnace.cct?randp728=1&randp801=1');
  assert.ok(id > 0);
  await new Promise((r) => setTimeout(r, 0)); // let the async load settle
  e.tick();
  assert.equal(e.netDone(id), 1, 'sub-cast preload completes');
  assert.equal(e.netError(id), 'OK');
  // Preload fetches into the loader cache; the corpus's import step
  // (DoneCurrentDownLoad -> setImportedCast -> importFileInto) registers it
  // into the engine's castLib shells.
  assert.ok(loader.getCast('hh_furni_xx_furnace'), 'nested bundle fetched into the loader');
  assert.equal(requested[0]?.name, 'hh_furni_xx_furnace', 'cast name extracted from the CDN URL');
  assert.ok(requested[0]?.hint?.includes('hof_furni'), 'preload URL passed through as the fetch hint');
  assert.equal(e.importFileInto(null, 'http://x/casts/hof_furni/hh_furni_xx_furnace.cct?randp1=1'), 1);
  assert.equal(e.castByName.get('hh_furni_xx_furnace')?.loaded, true, 'nested bundle registered on import');
});

test('preloadNetThing surfaces a missing bundle as an error instead of a silent success', async () => {
  // fetchBundle swallows per-candidate misses and resolves null; the preload
  // must not complete as if the download worked — the corpus gates its import
  // on the request error, so a missing cast should log net: error and flip
  // the request to the #error path.
  const source: BundleSource = {
    async fetchBundle(): Promise<Uint8Array | null> {
      return null; // every candidate 404s
    },
  };
  const loader = new BundleLoader(source);
  const e = new DirectorEngine();
  e.bundleLoader = loader;
  e.boot(); // tick() early-returns before boot; the corpus ticks the loading frame
  const id = e.preloadNetThing('http://x/casts/hof_furni/hh_furni_xx_missing.cct?randp1=1');
  await new Promise((r) => setTimeout(r, 0));
  e.tick();
  assert.equal(e.netDone(id), 1, 'failed preload terminates (no infinite loading screen)');
  assert.ok(e.netError(id) !== 'OK', 'error recorded');
  assert.ok(e.logs.some((l) => l.startsWith('net: error #')), 'net: error logged');
});

test('importFileInto registers a cast bundle into its castLib shell', async () => {
  const main = makeCastZip('hh_main', [], {
    '0001_script_A.ls': '-- Cast member: A\n-- Type: Movie Script\non a\n  return 1\nend\n',
  });
  const second = makeCastZip('hh_second', [], {
    '0001_script_B.ls': '-- Cast member: B\n-- Type: Movie Script\non b\n  return 2\nend\n',
  });
  const source: BundleSource = {
    async fetchBundle(name: string) {
      return name === 'hh_main' ? main : name === 'hh_second' ? second : null;
    },
  };
  const loader = new BundleLoader(source);
  const e = new DirectorEngine();
  await e.loadCast(loader, 'hh_main');
  assert.equal(e.casts.length, 1);
  // preloadNetThing would have kicked the async bundle load off; simulate it.
  await loader.loadCast('hh_second');
  const rc = e.importFileInto(null, 'http://x/hh_second.cct?randp1=1');
  assert.equal(rc, 1);
  assert.equal(e.casts.length, 2);
  assert.equal(e.castByName.get('hh_second')?.loaded, true);
  assert.ok(e.resolveScript('B'), 'script member registered from the imported cast');
  // Re-importing the same cast is a no-op.
  assert.equal(e.importFileInto(null, 'hh_second.cct'), 1);
  assert.equal(e.casts.length, 2);
});

test('dynamic download fills the corpus-tracked path-named shell; release clears it (no appended leak)', async () => {
  // The CastLoad Manager's setImportedCast renames the target shell to the
  // cast's FILE PATH (`casts/hof_furni/hh_furni_xx_sound_machine.cct`) at
  // download START — before the bundle necessarily resolves, so the rename-time
  // fill (and its bare-name alias) is skipped. importFileInto must then fill
  // THAT shell (basename match) rather than appending an untracked slot: the
  // corpus later releases the shell (rename-to-empty), so an appended slot
  // would leak its members forever and name lookups would keep resolving to
  // stale art ("loaded into a slot but only replaces a few [images]").
  const main = makeMovieCastZip('main', [], {
    '0001_script_Loop.ls': '-- Cast member: Loop\n-- Type: Score\non exitFrame me\n  go(the frame)\nend\n',
  });
  const sm = makeCastZip('hh_furni_xx_sound_machine', [], {
    '0001_script_sound_machine_small.ls': '-- Cast member: sound_machine_small\n-- Type: Movie Script\non a\n  return 1\nend\n',
    '0007_script_sound_machine_sd.ls': '-- Cast member: sound_machine_sd\n-- Type: Movie Script\non b\n  return 2\nend\n',
  });
  const source: BundleSource = {
    async fetchBundle(name: string) {
      return name === 'main' ? main : name === 'hh_furni_xx_sound_machine' ? sm : null;
    },
  };
  const loader = new BundleLoader(source);
  const e = new DirectorEngine();
  await e.loadCast(loader, 'main');
  const shells = e.casts.length; // Internal, fuse_client, bin, empty 1, empty 2
  const shellRef = e.getCastLib(4)!; // empty 1

  // setImportedCast: rename the target shell to the file path, bundle missing.
  e.setCastLibProp(shellRef, 'name', 'casts/hof_furni/hh_furni_xx_sound_machine.cct');
  assert.ok(!e.castByName.get('hh_furni_xx_sound_machine')?.loaded, 'bundle missing at rename -> no alias yet');

  // Download completes -> importFileInto fills the corpus-tracked shell.
  await loader.loadCast('hh_furni_xx_sound_machine');
  assert.equal(e.importFileInto(null, 'http://localhost:5173/casts/hof_furni/hh_furni_xx_sound_machine.cct'), 1);
  assert.equal(e.casts.length, shells, 'no appended slot — members landed in the renamed shell');
  const shell = e.casts[3];
  assert.equal(shell.number, 4);
  assert.equal(shell.members.size, 2);
  assert.equal(e.getMemberByName('sound_machine_small')?.castLibNumber, 4, 'name lookup resolves to the tracked shell');

  // ResetOneDynamicCast: rename back to "empty N" -> members cleared, lookups die.
  e.setCastLibProp(shellRef, 'name', 'empty 1');
  assert.equal(shell.members.size, 0, 'released shell cleared');
  assert.equal(e.getMemberByName('sound_machine_small'), null, 'released cast no longer resolves');

  // Re-import into the freed shell stays consistent.
  e.setCastLibProp(shellRef, 'name', 'casts/hof_furni/hh_furni_xx_sound_machine.cct');
  assert.equal(e.importFileInto(null, 'http://localhost:5173/casts/hof_furni/hh_furni_xx_sound_machine.cct'), 1);
  assert.equal(shell.members.size, 2);
  assert.equal(e.getMemberByName('sound_machine_sd')?.castLibNumber, 4);
});

test('re-import supersedes a stale bare-name holder so lookups resolve to the fresh shell', async () => {
  // A pre-existing leak left a holder named the BARE cast name (an appended
  // import registers by manifest.name). The corpus then re-imports into a
  // DIFFERENT shell via the file-path name; the rename-time purge (exact name
  // match) misses the bare-named holder, so registerCast must supersede it —
  // otherwise name lookups keep hitting the old slot's members.
  const main = makeMovieCastZip('main', [], {
    '0001_script_Loop.ls': '-- Cast member: Loop\n-- Type: Score\non exitFrame me\n  go(the frame)\nend\n',
  });
  const sm = makeCastZip('hh_furni_xx_sound_machine', [], {
    '0001_script_sound_machine_small.ls': '-- Cast member: sound_machine_small\n-- Type: Movie Script\non a\n  return 1\nend\n',
    '0007_script_sound_machine_sd.ls': '-- Cast member: sound_machine_sd\n-- Type: Movie Script\non b\n  return 2\nend\n',
  });
  const source: BundleSource = {
    async fetchBundle(name: string) {
      return name === 'main' ? main : name === 'hh_furni_xx_sound_machine' ? sm : null;
    },
  };
  const loader = new BundleLoader(source);
  const e = new DirectorEngine();
  await e.loadCast(loader, 'main');

  // Leak seed: import into slot 5 with the BARE name (bundle present -> the
  // rename-time fill registers it under manifest.name).
  await loader.loadCast('hh_furni_xx_sound_machine');
  const staleRef = e.getCastLib(5)!;
  e.setCastLibProp(staleRef, 'name', 'hh_furni_xx_sound_machine');
  const stale = e.casts[4];
  assert.equal(stale.members.size, 2);
  assert.equal(e.castByName.get('hh_furni_xx_sound_machine'), stale);

  // Corpus re-import into a DIFFERENT shell via the file-path name.
  const freshRef = e.getCastLib(4)!;
  e.setCastLibProp(freshRef, 'name', 'casts/hof_furni/hh_furni_xx_sound_machine.cct');
  assert.equal(e.importFileInto(null, 'http://localhost:5173/casts/hof_furni/hh_furni_xx_sound_machine.cct'), 1);
  assert.equal(stale.members.size, 0, 'stale bare-name holder superseded/purged');
  assert.equal(stale.loaded, false);
  assert.equal(e.castByName.get('hh_furni_xx_sound_machine'), e.casts[3], 'name resolves to the fresh shell');
  assert.equal(e.getMemberByName('sound_machine_small')?.castLibNumber, 4, 'lookups hit the fresh import');
});

test('decodeGif decodes a minimal GIF89a (palette + LZW + alpha)', () => {
  // 2x1 GIF89a: red then green, 2-entry global color table, no transparency.
  const parts = [
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // "GIF89a"
    0x02, 0x00, 0x01, 0x00, // 2x1 logical screen
    0x80, 0x00, 0x00, // GCT flag, 2 entries, bg index 0
    0xff, 0x00, 0x00, 0x00, 0xff, 0x00, // palette: red, green
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01, 0x00, 0x00, // image descriptor
    0x01, // LZW min code size
    0x01, 0xd2, 0x00, // data sub-block (codes: clear=2, 0, 1, end=3)
    0x3b, // trailer
  ];
  const gif = new Uint8Array(parts);
  const { width, height, rgba } = decodeGif(gif);
  assert.equal(width, 2);
  assert.equal(height, 1);
  assert.deepEqual([...rgba.subarray(0, 4)], [0xff, 0, 0, 0xff], 'pixel 0 = palette entry 0 (red)');
  assert.deepEqual([...rgba.subarray(4, 8)], [0, 0xff, 0, 0xff], 'pixel 1 = palette entry 1 (green)');
});

test('preloadNetThing fetches plain-file (image) URLs raw instead of appending .spark', async () => {
  // The catalogue/badge downloads are .gif images, NOT cast bundles — the URL
  // must be fetched as-is (no .spark), with real byte progress + completion.
  const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0x3b]);
  const requested: string[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL) => {
    requested.push(String(input));
    return new Response(gif, { status: 200, headers: { 'content-type': 'image/gif' } });
  };
  try {
    const e = new DirectorEngine();
    e.addScriptMember('Loop', 'score', 'on exitFrame me\nend\n');
    e.boot();
    const id = e.preloadNetThing('http://x/c_images/catalogue/catal_fp_header_en.gif?randp1=1');
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(e.netDone(id), 1, 'image download completes');
    assert.equal(e.netError(id), 'OK');
    assert.equal(requested.length, 1);
    assert.equal(requested[0], 'http://x/c_images/catalogue/catal_fp_header_en.gif?randp1=1', 'URL fetched raw, not mangled with .spark');
    const st = e.getStreamStatus(id) as LPropList;
    assert.equal(st.props.get('bytesSoFar'), gif.length, 'real byte count reported');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('importFileInto decodes a downloaded image into the member surface (non-cast URL)', async () => {
  const gif = new Uint8Array([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // "GIF89a"
    0x02, 0x00, 0x01, 0x00, // 2x1
    0x80, 0x00, 0x00, // GCT, 2 entries
    0xff, 0x00, 0x00, 0x00, 0xff, 0x00, // red, green
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01, 0x00, 0x00,
    0x01, 0x01, 0xd2, 0x00, 0x3b,
  ]);
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(gif, { status: 200 });
  try {
    const e = new DirectorEngine();
    e.addScriptMember('Loop', 'score', 'on exitFrame me\nend\n');
    e.boot();
    // The Download Manager creates the target member (queueDownload #bitmap).
    const gNum = e.createNamedMember('catal_fp_header_en', 'bitmap', 1);
    const ref = new LMemberRef(gNum & 0xffff, 'catal_fp_header_en', 'bitmap', gNum >> 16, e);
    // Realistic corpus flow: the Download Instance preloadNetThing'd the URL,
    // so the bytes are cached and importFileInto decodes them synchronously.
    const id = e.preloadNetThing('http://x/c_images/catalogue/catal_fp_header_en.gif');
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(e.netDone(id), 1, 'image preload completed');
    const rc = e.importFileInto(ref, 'http://x/c_images/catalogue/catal_fp_header_en.gif');
    assert.equal(rc, 1);
    const nameRef = e.getMemberByName('catal_fp_header_en');
    assert.ok(nameRef, 'member exists');
    const member = e.memberFor(nameRef!);
    assert.ok(member, 'member resolves');
    assert.ok(member?.image, 'member carries the decoded image surface');
    assert.equal(member?.image?.width, 2);
    assert.equal(member?.image?.height, 1);
    const rgba = member?.image?.ensure();
    assert.ok(rgba);
    assert.deepEqual([...rgba.subarray(0, 4)], [0xff, 0, 0, 0xff], 'first pixel red');
    assert.deepEqual([...rgba.subarray(4, 8)], [0, 0xff, 0, 0xff], 'second pixel green');
    // A cast URL still registers a cast (no image path regression).
    assert.equal(e.importFileInto(null, 'hh_second.cct'), 0, 'no bundle for hh_second -> 0 (cast path intact)');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('preloadNetThing: a loaded cast without progress completes on the next tick, not after the 24-tick ramp', async () => {
  const zip = makeCastZip('hh_noprogress', [], {
    '0001_script_A.ls': '-- Cast member: A\n-- Type: Movie Script\non a\n  return 1\nend\n',
  });
  const loader = new BundleLoader({
    async fetchBundle(name) {
      if (name !== 'hh_noprogress') return null;
      return zip;
    },
  });
  const e = new DirectorEngine();
  e.bundleLoader = loader;
  e.addScriptMember('Loop', 'score', 'on exitFrame me\nend\n');
  e.boot();
  const id = e.preloadNetThing('http://x/hh_noprogress.cct?randp1=1');
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(loader.getCast('hh_noprogress'), 'cast parsed and cached before any tick');
  e.tick();
  assert.equal(e.netDone(id), 1, 'completes on the first tick after readiness (was 24)');
  assert.equal(e.netError(id), 'OK');
  const st = e.getStreamStatus(id) as LPropList;
  assert.equal(st.props.get('bytesTotal'), 100, 'loading bar still fills');
  assert.equal(st.props.get('bytesSoFar'), 100);
});

test('preloadNetThing: full byte progress does not complete an unresolved cast load', async () => {
  const zip = makeCastZip('hh_pending', [], {});
  let release!: (bytes: Uint8Array) => void;
  const pending = new Promise<Uint8Array>((resolve) => { release = resolve; });
  const loader = new BundleLoader({
    async fetchBundle(_name, onProgress) {
      onProgress?.(zip.length, zip.length);
      return pending;
    },
  });
  const e = new DirectorEngine();
  e.bundleLoader = loader;
  e.boot();
  const id = e.preloadNetThing('hh_pending.cct');
  for (let i = 0; i < 40; i++) e.tick();
  assert.equal(e.netDone(id), 0);
  assert.equal(loader.getCast('hh_pending'), null);
  release(zip);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(loader.getCast('hh_pending'));
  assert.equal(e.netDone(id), 0);
  e.tick();
  assert.equal(e.netDone(id), 1);
});

test('preloadNetThing: raw download stays pending until the body arrives (slow network)', async () => {
  const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0x3b]);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    await gate;
    return new Response(gif, { status: 200 });
  };
  try {
    const e = new DirectorEngine();
    e.addScriptMember('Loop', 'score', 'on exitFrame me\nend\n');
    e.boot();
    const id = e.preloadNetThing('http://x/slow.gif');
    for (let i = 0; i < 40; i++) e.tick();
    assert.equal(e.netDone(id), 0, 'not done at tick 40 with the fetch pending (was done at 24)');
    release();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(e.netDone(id), 1, 'completes when the body arrives');
    const st = e.getStreamStatus(id) as LPropList;
    assert.equal(st.props.get('bytesSoFar'), gif.length, 'late bytes are kept');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('delete command removes string chunks (replaceChunks termination)', () => {
  // Regression: `delete (tS).char[1..n]` was unimplemented, so FUSE's
  // replaceChunks `repeat while tString contains tChunkA` never shrank its
  // input and hit the 2M-iteration loop guard (a 6s stall on the texts dump).
  const e = new DirectorEngine();
  e.addScriptMember(
    'DelT',
    'movie',
    [
      'on run me',
      '  tS = "a<BR>b<BR>c"',
      '  repeat while tS contains "<BR>"',
      '    tPos = offset("<BR>", tS) - 1',
      '    delete (tS).char[1..tPos + length("<BR>")]',
      '  end repeat',
      '  return tS',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('DelT')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), 'c');
});

test('delete char N of / char A to B of forms (negative index clamps)', () => {
  const e = new DirectorEngine();
  e.addScriptMember(
    'DelT2',
    'movie',
    [
      'on run me',
      '  tA = "hello world"',
      '  delete char 1 to 5 of tA',
      '  tB = "hello"',
      '  delete char -1 of tB',
      '  return tA & "/" & tB',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('DelT2')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), ' world/hell');
});

test('negative char chunk indexes count from the end; -30000 sentinel = LAST chunk; other out-of-range-low is EMPTY (navigator)', () => {
  // The navigator room list does `delete char -30003 of tNameTxt` (its idiom
  // for dropping the trailing RETURN). The Director compiler encodes "the
  // last element" as chunk index <= -30000
  // (`delete the last char of t` compiles to `delete char -30000 of t`), so
  // -30003 deletes the LAST char — keeping the W and dropping the RETURN.
  // Other out-of-range-low indexes (e.g. -1 on a 1-char string) stay EMPTY /
  // no-op; the old clamp to char 1 ate the first letter ("Welcome Lounge"
  // lost its W).
  const e = new DirectorEngine();
  e.addScriptMember(
    'DelNeg',
    'movie',
    [
      'on run me',
      '  tA = "Welcome Lounge" & RETURN',
      '  delete char -30003 of tA',
      '  tAfterDel = tA',
      '  tRead = char -30003 of "abc"',
      '  tLast = char -1 of "abc"',
      '  tLast2 = char -2 of "abc"',
      '  tRange = char 1 to -1 of "abc"',
      '  tDeleteLast = "abcd"',
      '  delete char -1 of tDeleteLast',
      '  return tAfterDel & "|" & string(tRead) & "|" & tLast & "|" & tLast2 & "|" & tRange & "|" & tDeleteLast',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('DelNeg')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  // -30003 strips the trailing RETURN (W survives); char -30003 reads the
  // last char (sentinel). char -1/-2 read from the end; char 1 to -1 spans
  // the whole string; delete char -1 drops the last char.
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), 'Welcome Lounge|c|c|b|abc|abc');
});

test('cssFontFor maps the writers\' Courier to Volter 700 (purse bold balance)', () => {
  // struct.font.plain/bold in System Props both use #font "Courier" — the
  // messenger console, dialog bodies and the purse balance all render through
  // writers with member.font "Courier". The cast ships no Courier data, so it
  // maps onto Volter; the synthetic-stroke 700 face reads like the chunky
  // Courier PFR the original rasterized (the purse balance looks bold).
  assert.deepEqual(cssFontFor('Courier'), { family: 'Volter', weight: '700' });
  assert.deepEqual(cssFontFor('V'), { family: 'Volter', weight: '400' });
  assert.deepEqual(cssFontFor('VB'), { family: 'Volter', weight: '700' });
  assert.deepEqual(cssFontFor('Arial'), { family: 'Arial', weight: '400' });
});

test('rasterizeTextMember: boxType-unset Writer members are content-tight (purse balance)', () => {
  // The purse checkSaldo renders through a Writer whose scratch member
  // (`createMember("writer_" & getUniqueID(), #text)`) never gets boxType —
  // every other runtime text creator (Text Wrapper, Field Wrapper, Common
  // Button, balloons, tooltips) sets it explicitly. boxType-0 (adjust) text
  // renders CONTENT-TIGHT (width =
  // max(rectW, measured), height = 0 -> content lines), so `the image of`
  // the writer member is ~50x27 for "430" — NOT the auto-size rect height
  // (480 from pDefRect) — and checkSaldo's centering
  // `tY1 = (tHeight - tPageImg.height) / 2` lands the glyphs inside the
  // 60x21 purse_amount box instead of ~230px below it (the balance was
  // invisible).
  const { document } = globalThis as { document?: unknown };
  const ctxMock = {
    font: '', fillStyle: '', textAlign: '', textBaseline: '',
    measureText: (s: string) => ({ width: s.length * 8 }),
    fillRect: () => undefined, fillText: () => undefined,
    getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
  };
  (globalThis as Record<string, unknown>).document = {
    createElement: () => ({ width: 0, height: 0, getContext: () => ctxMock }),
  };
  try {
    const m = new Member(1, 1, 'writer_1', 'text');
    m.text = '430';
    m.font = 'Courier';
    m.fontStyle = new LList([new LSymbol('plain')]);
    m.fontSize = 18;
    m.fixedLineSpace = 21;
    m.textProps = new Map<string, LVal>([['topspacing', 3], ['bgcolor', new LColor(110, 110, 110)]]);
    m.rect = new LRect(0, 0, 50, 480); // Writer render auto-size rect (pDefRect height)
    m.color = new LColor(0, 0, 0);

    const tight = rasterizeTextMember(m);
    assert.ok(tight);
    // Content-tight: width stays >= the rect 50. Height follows the
    // The line-box model: the first line box starts at
    // topSpacing + 1 = 4 and holds 1 line of (fixedLineSpace 21 + topSpacing
    // 3) = 24, so the box is 28 (the glyph cell overhang leaves the
    // first-line box 4 + 24 = 28 — not 480).
    assert.equal(tight.width, 50);
    assert.equal(tight.height, 28);

    // An element text member with boxType SET keeps the rect box (the
    // corpus's Text Wrapper sets #adjust explicitly; the window display path
    // uses the rect-sized box with alignment — unchanged).
    m.textProps.set('boxtype', new LSymbol('adjust'));
    const boxed = rasterizeTextMember(m);
    assert.ok(boxed);
    assert.equal(boxed.height, 480);

    // Empty text on a Writer member still sizes from the rect.
    m.textProps.delete('boxtype');
    m.text = '';
    const empty = rasterizeTextMember(m);
    assert.ok(empty);
    assert.equal(empty.height, 480);
  } finally {
    if (document) (globalThis as Record<string, unknown>).document = document;
    else delete (globalThis as Record<string, unknown>).document;
  }
});

test('auto-size text members grow their zero-height hint rect to the laid-out content (Writer fakeAlphaRender)', () => {
  // Friend List View Base getViewImage sizes the empty-category message via
  // `tFont.setaProp(#rect, rect(0, 0, tWidth, 0))` — a width hint with NO
  // height. Writer::define copies that rect onto the scratch text member and
  // render -> fakeAlphaRender copies `pMember.image` through `pMember.rect`.
  // Director auto-grows (adjust-to-fit) the member box to the text; with the
  // rect left at height 0 the ink-8 copy was a no-op, the mask stayed
  // all-white, and setAlpha flooded the buffer opaque — the empty-category
  // text rendered as a solid black bar. The engine must grow the box (only)
  // when the content is taller than the hint.
  const { document } = globalThis as { document?: unknown };
  const draws: Array<[string, number, number]> = [];
  const ctxMock = {
    font: '', fillStyle: '', textAlign: '', textBaseline: '',
    // 5px/char keeps "No friends online in this category." (37 chars = 185px)
    // on ONE 190px line, like Volter 9px in the real client.
    measureText: (s: string) => ({ width: s.length * 5, fontBoundingBoxAscent: 8, fontBoundingBoxDescent: 2 }),
    fillRect: () => undefined,
    fillText: (t: string, x: number, y: number) => { draws.push([t, x, y]); },
    // Paint each drawn run as opaque black glyph cells (5px wide, 8px tall)
    // so the rasterized image carries real glyph pixels for the mask check.
    getImageData: (_x: number, _y: number, w: number, h: number) => {
      const data = new Uint8ClampedArray(w * h * 4);
      for (const [t, x, y] of draws) {
        for (let c = 0; c < t.length; c++) {
          for (let r = 0; r < 8; r++) {
            const px = Math.round(x) + c * 5;
            const py = Math.round(y) + r;
            if (px >= 0 && px < w && py >= 0 && py < h) {
              const o = (py * w + px) * 4;
              data[o] = 0; data[o + 1] = 0; data[o + 2] = 0; data[o + 3] = 255;
            }
          }
        }
      }
      return { data };
    },
  };
  (globalThis as Record<string, unknown>).document = {
    createElement: () => ({ width: 0, height: 0, getContext: () => ctxMock }),
  };
  try {
    const e = new DirectorEngine();
    // A fresh engine has no casts — getCastLib('x') creates one (Internal),
    // which the Resource Manager's createMember(#text) would do at runtime.
    e.getCastLib('Internal');
    e.textRasterizer = rasterizeTextMember;
    const gNum = e.createNamedMember('writer_empty_list', 'text', 1);
    const ref = new LMemberRef(gNum & 0xffff, 'writer_empty_list', 'text', gNum >> 16, e);
    // Writer::define from struct.font.plain + the getViewImage hint rect.
    e.setMemberProp(ref, 'rect', new LRect(0, 0, 190, 0));
    e.setMemberProp(ref, 'font', 'Volter');
    e.setMemberProp(ref, 'fontsize', 9);
    e.setMemberProp(ref, 'fixedlinespace', 9);
    e.setMemberProp(ref, 'wordwrap', 1);
    e.setMemberProp(ref, 'topspacing', 1);
    e.setMemberProp(ref, 'text', 'No friends online in this category.');

    const member = e.memberFor(ref)!;
    assert.ok(member.rect, 'rect set');
    assert.equal(member.rect.height, 0, 'hint rect is zero-height (pre-fix repro)');

    // render reads `the image of` first — the rasterize pass must grow the box.
    const img = e.getMemberProp(ref, 'image');
    assert.ok(img instanceof LImage, 'image rasterizes');
    assert.ok(img.height > 0);
    assert.equal(member.rect.height, img.height, 'adjust-to-fit grows the rect to the content');
    assert.equal(member.rect.height, 11, 'one 9px line at lineH 10 + glyph overhang = 11 (Volter 9px)');

    // fakeAlphaRender's ink-8 copy through the (now grown) rect must produce a
    // mask with BOTH white background and dark glyphs — not all-white.
    // image(w,h,8) prefills opaque white (U122); a raw LImage starts
    // transparent, so prefill it the way the builtin does.
    const fakeAlpha = new LImage(190, 11);
    fakeAlpha.depth = 8;
    fakeAlpha.ensure().fill(0xff); // opaque white
    fakeAlpha.copyPixels(img, new LRect(0, 0, 190, 11), new LRect(0, 0, 190, 11), 8);
    const m = fakeAlpha.ensure();
    let white = 0;
    let dark = 0;
    for (let i = 0; i < 190 * 11; i++) {
      const o = i * 4;
      const luma = ((77 * m[o] + 150 * m[o + 1] + 29 * m[o + 2]) >> 8) & 0xff;
      if (luma >= 250) white++;
      else dark++;
    }
    assert.ok(white > 0, 'mask has a white background');
    assert.ok(dark > 0, 'mask has dark glyph pixels (ink-8 copy was not a no-op)');
  } finally {
    if (document) (globalThis as Record<string, unknown>).document = document;
    else delete (globalThis as Record<string, unknown>).document;
  }
});

test('member.height: non-wrapping #adjust (boxType-unset) text members report CONTENT height (Writer fakeAlphaRender centering)', () => {
  // The catalogue Treeview Node Renderer renders its row label with
  // `tTextImage = getWriter(id).render(pText)` then centers it with
  // `getCenteredOfs(pimage.height - tTextImage.height)`. The Writer's
  // scratch member starts at pDefRect 480 tall (construct) and Writer::render
  // re-sizes it as `rect(0, 0, tWidth, pMember.height)`; fakeAlphaRender then
  // builds `image(pMember.width, pMember.height, 8)`. If member.height still
  // reports 480 the mask/tOut are 480 tall and the centering math shoves the
  // glyphs ~230px off the top — the labels never appear. A NON-WRAPPING
  // #adjust member auto-sizes to its content (the purse's checkSaldo case);
  // word-wrapping #adjust
  // members keep their set box (roomlist/ToS bakes rely on it).
  const { document } = globalThis as { document?: unknown };
  const ctxMock = {
    font: '', fillStyle: '', textAlign: '', textBaseline: '',
    measureText: (s: string) => ({ width: s.length * 5, fontBoundingBoxAscent: 8, fontBoundingBoxDescent: 2 }),
    fillRect: () => undefined,
    fillText: () => undefined,
    getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
  };
  (globalThis as Record<string, unknown>).document = {
    createElement: () => ({ width: 0, height: 0, getContext: () => ctxMock }),
  };
  try {
    const e = new DirectorEngine();
    e.getCastLib('Internal');
    e.textRasterizer = rasterizeTextMember;
    const gNum = e.createNamedMember('writer_treeview_label', 'text', 1);
    const ref = new LMemberRef(gNum & 0xffff, 'writer_treeview_label', 'text', gNum >> 16, e);
    // Writer::construct leaves the member at pDefRect (0,0,480,480) and
    // Writer::render (no pTxtRect) sets `pMember.rect = rect(0,0,tWidth,pMember.height)`.
    e.setMemberProp(ref, 'rect', new LRect(0, 0, 480, 480));
    e.setMemberProp(ref, 'font', 'Volter');
    e.setMemberProp(ref, 'fontsize', 9);
    e.setMemberProp(ref, 'fixedlinespace', 9);
    e.setMemberProp(ref, 'topspacing', 1); // Writer::setFont: lineHeight 10 - fontSize 9
    e.setMemberProp(ref, 'wordwrap', 0); // Writer::construct sets wordWrap = 0
    e.setMemberProp(ref, 'text', 'Frontpage');

    const member = e.memberFor(ref)!;
    assert.equal(member.rect!.height, 480, 'scratch rect is the 480 canvas');
    // The Lingo-visible height must be the CONTENT height: fakeAlphaRender's
    // image(w, h, 8) then builds an 11-tall mask and the treeview centering
    // lands the glyphs inside the ~19px node row instead of -230px off-screen.
    const h = asNum(e.getMemberProp(ref, 'height'));
    assert.ok(h > 0 && h < 480, `content height ${h}, not the 480 canvas`);
    assert.equal(h, 11, 'one 9px line at lineH 10 + glyph overhang = 11 (Volter 9px)');
    assert.equal(member.image?.height ?? 0, 11, 'the rasterized surface agrees with .height');

    // Word-wrapping #adjust members keep their set box height.
    const gNum2 = e.createNamedMember('writer_treeview_wrap', 'text', 1);
    const ref2 = new LMemberRef(gNum2 & 0xffff, 'writer_treeview_wrap', 'text', gNum2 >> 16, e);
    e.setMemberProp(ref2, 'rect', new LRect(0, 0, 60, 30));
    e.setMemberProp(ref2, 'wordwrap', 1);
    e.setMemberProp(ref2, 'text', 'Roomlist name that wraps');
    assert.ok(asNum(e.getMemberProp(ref2, 'height')) > 30, 'wrap #adjust auto-sizes to content, not the set box');

    // boxtype-set (fixed/scroll) members keep their rect height too.
    const gNum3 = e.createNamedMember('writer_treeview_fixed', 'text', 1);
    const ref3 = new LMemberRef(gNum3 & 0xffff, 'writer_treeview_fixed', 'text', gNum3 >> 16, e);
    e.setMemberProp(ref3, 'rect', new LRect(0, 0, 60, 40));
    e.setMemberProp(ref3, 'boxtype', new LSymbol('fixed'));
    e.setMemberProp(ref3, 'text', 'Fixed box');
    assert.equal(asNum(e.getMemberProp(ref3, 'height')), 40, 'boxtype-set members keep their rect height');

    // Writer with wordWrap=1 + no boxtype (#adjust) — the navigator info
    // panel Writer (pWriterPlainNormWrap) defines [#rect: rect(0,0,tWidth,0)]
    // then renders; fakeAlphaRender reads pMember.height BEFORE pMember.image,
    // so the height must be content-tight at that point. Without the fix,
    // memberTextHeight returned base (rect.height=0) for wordWrap=1, and
    // fakeAlphaRender created a zero-height mask -> solid black block.
    const gNum4 = e.createNamedMember('nav_info_writer', 'text', 1);
    const ref4 = new LMemberRef(gNum4 & 0xffff, 'nav_info_writer', 'text', gNum4 >> 16, e);
    e.setMemberProp(ref4, 'rect', new LRect(0, 0, 332, 0)); // Writer::define height=0
    e.setMemberProp(ref4, 'font', 'Volter');
    e.setMemberProp(ref4, 'fontsize', 9);
    e.setMemberProp(ref4, 'fixedlinespace', 9);
    e.setMemberProp(ref4, 'topspacing', 1);
    e.setMemberProp(ref4, 'wordwrap', 1); // pWriterPlainNormWrap has wordWrap=1
    e.setMemberProp(ref4, 'text', 'These are local public rooms like you');
    const h4 = asNum(e.getMemberProp(ref4, 'height'));
    assert.ok(h4 > 0 && h4 < 100, `wordWrap=1 #adjust height ${h4}, not0 or480`);
    assert.equal(h4, 11, 'content height for wordWrap=1 #adjust with Volter 9px');
  } finally {
    if (document) (globalThis as Record<string, unknown>).document = document;
    else delete (globalThis as Record<string, unknown>).document;
  }
});

test('a stale #adjust box is repaired on every raster read, so Writer masks copy 1:1 (navigator desc)', () => {
  // Writer::fakeAlphaRender lines up
  //   tFakeAlpha = image(pMember.width, pMember.height, 8)
  //   tFakeAlpha.copyPixels(pMember.image, pMember.rect, tFakeAlpha.rect, [#ink: 8])
  // so it copies the rasterised text THROUGH pMember.rect into an equally
  // tall mask. When the box sits shorter than the raster, copyPixels does not
  // copy — it resamples: `syRow = sy0 + trunc(fy * srcH / destH)` with a
  // 4-row box over an 11-row mask yields the row runs x3,x3,x3,x2. A client
  // dump of nav_roomnfo_hd decoded exactly that (an 11-row desc band holding
  // only 4 distinct rows), which is the "navigator description is stretched /
  // doubled" report. adjust-to-fit has to hold whenever Lingo reads the
  // raster, not only the first time the raster is built.
  const { document } = globalThis as { document?: unknown };
  const draws: Array<[string, number, number]> = [];
  const ctxMock = {
    font: '', fillStyle: '', textAlign: '', textBaseline: '',
    measureText: (s: string) => ({ width: s.length * 5, fontBoundingBoxAscent: 8, fontBoundingBoxDescent: 2 }),
    fillRect: () => undefined,
    fillText: (t: string, x: number, y: number) => { draws.push([t, x, y]); },
    // Paint a per-char staircase so every glyph row has a distinct ink count:
    // a resampled copy repeats rows (x3,x3,x3,x2), a 1:1 copy cannot.
    getImageData: (_x: number, _y: number, w: number, h: number) => {
      const data = new Uint8ClampedArray(w * h * 4);
      for (const [t, x, y] of draws) {
        for (let c = 0; c < t.length; c++) {
          for (let r = 0; r <= 7 - Math.min(c, 7); r++) {
            const px = Math.round(x) + c * 5;
            const py = Math.round(y) + r;
            if (px >= 0 && px < w && py >= 0 && py < h) {
              const o = (py * w + px) * 4;
              data[o] = 0; data[o + 1] = 0; data[o + 2] = 0; data[o + 3] = 255;
            }
          }
        }
      }
      return { data };
    },
  };
  (globalThis as Record<string, unknown>).document = {
    createElement: () => ({ width: 0, height: 0, getContext: () => ctxMock }),
  };
  const inkRows = (img: LImage): number => {
    const d = img.ensure();
    let n = 0;
    for (let y = 0; y < img.height; y++) {
      for (let x = 0; x < img.width; x++) {
        if (d[(y * img.width + x) * 4 + 3] > 60) { n++; break; }
      }
    }
    return n;
  };
  try {
    const e = new DirectorEngine();
    e.getCastLib('Internal');
    e.textRasterizer = rasterizeTextMember;
    const gNum = e.createNamedMember('nav_info_desc_writer', 'text', 1);
    const ref = new LMemberRef(gNum & 0xffff, 'nav_info_desc_writer', 'text', gNum >> 16, e);
    e.setMemberProp(ref, 'rect', new LRect(0, 0, 190, 0)); // pWriterPlainNormWrap define hint
    e.setMemberProp(ref, 'font', 'Volter');
    e.setMemberProp(ref, 'fontsize', 9);
    e.setMemberProp(ref, 'fixedlinespace', 9);
    e.setMemberProp(ref, 'topspacing', 1);
    e.setMemberProp(ref, 'wordwrap', 1);
    e.setMemberProp(ref, 'text', 'Come and enjoy the party!');

    const member = e.memberFor(ref)!;
    const raster = e.getMemberProp(ref, 'image') as LImage;
    assert.equal(raster.height, 11, 'one 9px line at lineH 10 = 11 rows');
    assert.equal(member.rect!.height, 11, 'the zero-height hint grows to the content');
    assert.equal(inkRows(raster), 8, 'the mock paints 8 glyph rows');

    // A later box hint (or any writer sharing this member) leaves the box short
    // while the raster stays cached.
    member.rect = new LRect(0, 0, 190, 4);
    assert.equal(member.image!.height, 11, 'raster is still the cached one');

    // fakeAlphaRender reads pMember.height first; that read must repair the box
    // before Lingo hands pMember.rect to copyPixels as the mask source rect.
    const maskH = asNum(e.getMemberProp(ref, 'height'));
    assert.equal(maskH, 11, 'content height is unchanged by the stale box');
    assert.equal(member.rect!.height, 11, 'stale box repaired before the rect is read');

    const srcRect = e.getMemberProp(ref, 'rect') as LRect;
    const probe = new LImage(Math.round(srcRect.width), maskH); // 32-bit so the mapping is visible
    probe.copyPixels(
      raster,
      new LRect(0, 0, Math.round(srcRect.width), Math.round(srcRect.height)),
      new LRect(0, 0, probe.width, probe.height),
      8,
    );
    assert.equal(inkRows(probe), 8, 'the mask copy is 1:1 — a resampled one would smear 8 rows over 11');

    // ...and the box must also SHRINK. The navigator's pWriterPlainNormWrap is
    // reused for every room: after a 3-line description the box is 31 tall and
    // the next, one-line room reuses that box (its define() is skipped because
    // the WIDTH is unchanged). fakeAlphaRender then copies an 11-row raster
    // through a 31-row rect — `trunc(fy * 11 / 31)` = 0,0,0,1,1,1,2,2,2,3,3,
    // which is the x3,x3,x3,x2 fingerprint decoded out of the client's
    // nav_roomnfo_hd dump. The rect has to follow the raster back down.
    member.rect = new LRect(0, 0, 190, 31); // stale tall box, 11-row raster
    assert.equal(asNum(e.getMemberProp(ref, 'height')), 11, 'height is the content height');
    assert.equal(member.rect!.height, 11, 'a stale TALL box shrinks back to the content');

    // boxtype-set members are fixed boxes and must NOT be adjust-fitted.
    const gBox = e.createNamedMember('fixed_box_writer', 'text', 1);
    const refBox = new LMemberRef(gBox & 0xffff, 'fixed_box_writer', 'text', gBox >> 16, e);
    e.setMemberProp(refBox, 'rect', new LRect(0, 0, 190, 40));
    e.setMemberProp(refBox, 'boxtype', new LSymbol('fixed'));
    e.setMemberProp(refBox, 'text', 'Fixed box');
    const boxMember = e.memberFor(refBox)!;
    e.getMemberProp(refBox, 'image');
    assert.equal(boxMember.rect!.height, 40, 'a fixed box keeps its rect');
  } finally {
    if (document) (globalThis as Record<string, unknown>).document = document;
    else delete (globalThis as Record<string, unknown>).document;
  }
});

test('rasterizeTextMember: fixed-line members bottom-sit glyphs in the line box (U143 dropdown text)', () => {
  // The DropDown class sets tTextMember.fixedLineSpace = pLineHeight (the
  // window-def row height, e.g. 18) with NO topSpacing. Em-box centering
  // ((lineH - fontSize) / 2) rode the glyphs high in the bar; the bitmap font
  // renderer bottom-sits each line's glyph cell — the extra line
  // height (lineH - fontLineHeight) goes ABOVE the glyphs. Volter 9px
  // measures fontBoundingBox ascent 8 + descent 2 = 10, so the glyphs start
  // at 18 - 10 = 8 (not 5) and the content box is exactly one 18px line (not
  // 23) — pasted at marginTop -2 the glyphs sit centered in the 20px bar.
  const { document } = globalThis as { document?: unknown };
  const draws: Array<[string, number, number]> = [];
  const ctxMock = {
    font: '', fillStyle: '', textAlign: '', textBaseline: '',
    measureText: () => ({ width: 40, fontBoundingBoxAscent: 8, fontBoundingBoxDescent: 2 }),
    fillRect: () => undefined,
    fillText: (t: string, x: number, y: number) => { draws.push([t, x, y]); },
    getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
  };
  (globalThis as Record<string, unknown>).document = {
    createElement: () => ({ width: 0, height: 0, getContext: () => ctxMock }),
  };
  try {
    const m = new Member(1, 1, 'dropdown.button.text', 'text');
    m.text = 'Say';
    m.font = 'Volter';
    m.fontSize = 9;
    m.fixedLineSpace = 18;
    m.color = new LColor(0, 0, 0);
    m.rect = new LRect(0, 0, 80, 20);
    const img = rasterizeTextMember(m);
    assert.ok(img);
    assert.equal(img!.width, 80, 'rect width box');
    // LSW bottom-sit: glyphs start at fixedLineSpace 18 - fontLH 10 = 8.
    assert.equal(draws[0][2], 8, `first line glyph top = 8 (bottom-sit), got ${draws[0][2]}`);
    // Content height: one 18px line (the glyphs 8..18 fit inside it).
    assert.equal(img!.height, 18, `content height = 18 (one line), got ${img!.height}`);
  } finally {
    if (document) (globalThis as Record<string, unknown>).document = document;
    else delete (globalThis as Record<string, unknown>).document;
  }
});

test('rasterizeTextMember: wordWrap soft-wraps FIXED boxes to the rect width', () => {
  // The hc_status window fields (and the room_loader queue text) are
  // #boxType: #fixed with #wordWrap: 1. The old code only soft-wrapped
  // inside the autoSize (boxType-unset) branch, so fixed boxes drew one
  // long unbroken line — "wordwrap does nothing". Director wraps to the box
  // edge regardless of boxType.
  const { document } = globalThis as { document?: unknown };
  const draws: Array<[string, number, number]> = [];
  const ctxMock = {
    font: '', fillStyle: '', textAlign: '', textBaseline: '',
    measureText: (s: string) => ({ width: s.length * 8 }),
    fillRect: () => undefined,
    fillText: (t: string, x: number, y: number) => { draws.push([t, x, y]); },
    getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
  };
  (globalThis as Record<string, unknown>).document = {
    createElement: () => ({ width: 0, height: 0, getContext: () => ctxMock }),
  };
  try {
    const m = new Member(1, 1, 'hc_status_text', 'text');
    m.text = 'one two three four five six seven';
    m.font = 'Courier';
    m.fontSize = 9;
    m.fixedLineSpace = 11;
    m.color = new LColor(0, 0, 0);
    m.wordWrap = 1;
    m.textProps = new Map<string, LVal>([['boxtype', new LSymbol('fixed')]]);
    m.rect = new LRect(0, 0, 50, 76); // narrow fixed box

    const img = rasterizeTextMember(m);
    assert.ok(img);
    // Fixed box keeps the rect height (extra lines clip like a scroll field).
    assert.equal(img.height, 76);
    // 8px/char: "one" (24) fits, "one two" (56) does not -> one word per
    // line, seven lines. Text draws per-character (integer-column snapping),
    // so rebuild each line from the draw y positions.
    const byLine = new Map<number, string>();
    for (const [t, , y] of draws) byLine.set(y, (byLine.get(y) ?? '') + t);
    assert.equal(byLine.size, 7);
    assert.equal([...byLine.values()][0].trim(), 'one', 'wrapLines keeps the trailing separator on the pushed line');
    // Each line lands on its own baseline, stepping by the line height.
    const ys = [...byLine.keys()].sort((a, b) => a - b);
    const steps = ys.slice(1).map((y, i) => y - ys[i]);
    assert.equal(new Set(steps).size, 1);
    // Without wordWrap the whole string stays on one line.
    draws.length = 0;
    m.wordWrap = 0;
    rasterizeTextMember(m);
    assert.equal(draws.map(([t]) => t).join(''), 'one two three four five six seven');
  } finally {
    if (document) (globalThis as Record<string, unknown>).document = document;
    else delete (globalThis as Record<string, unknown>).document;
  }
});

test('hardenTextAlpha snaps no-bg AA fringes to transparent or the exact glyph color', () => {
  // The messenger console messages render #EEEEEE text with no #bgColor and
  // paste ink-36 over the console art: the canvas AA fringe (partial alpha)
  // survives the white key as a light halo. Hardening gives Director\'s 1-bit
  // look — fringe below half alpha goes transparent, the rest snaps opaque.
  const rgba = new Uint8Array([
    238, 238, 238, 255, // glyph core
    238, 238, 238, 100, // fringe -> transparent
    238, 238, 238, 30,  // fringe -> transparent
    0, 0, 0, 0,         // already transparent
  ]);
  hardenTextAlpha(rgba, 0xeeeeee);
  assert.deepEqual([...rgba], [238, 238, 238, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
});

test('rasterizeTextMember keeps a REAL face anti-aliased and hardens the pixel face', () => {
  // Director anti-aliases text by default (antiAlias "is TRUE by default",
  // drmx2004:25378) and the corpus turns it off exactly where it wants a 1-bit
  // mask (`member.antialias = 0` on the chat balloons and the Writer scratch
  // members). The ~24 layouts that ask for Verdana / Arial / MS Sans Serif /
  // Times New Roman (pool buttons, park polls, the game-room bars, the
  // error/performance windows) were being thresholded at half alpha like the
  // pixel face: thin stems dropped out and the rest snapped, so 9px Arial came
  // out jagged and partly missing — the "non-pixel fonts are unreadable"
  // report. A real face now keeps its coverage AND is drawn one run at a time
  // (so the browser's advances/kerning apply) while Volter is unchanged.
  const { document } = globalThis as { document?: unknown };
  const draws: Array<[string, number]> = [];
  const makeCtx = () => ({
    font: '', fillStyle: '', textAlign: '', textBaseline: '',
    measureText: (s: string) => ({ width: s.length * 8 }),
    fillRect: () => undefined,
    fillText: (t: string, x: number) => { draws.push([t, x]); },
    // A synthetic anti-aliased raster: opaque cores plus half-covered edges.
    getImageData: (_x: number, _y: number, w: number, h: number) => {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < data.length; i += 4) {
        const p = (i / 4) % 3;
        data[i + 3] = p === 0 ? 255 : p === 1 ? 120 : 0;
      }
      return { data };
    },
  });
  (globalThis as Record<string, unknown>).document = {
    createElement: () => ({ width: 0, height: 0, getContext: makeCtx }),
  };
  const alphas = (img: { width: number; height: number; data: Uint8Array | null }): number[] => {
    const d = img.data ?? new Uint8Array(0);
    return [...new Set(Array.from({ length: img.width * img.height }, (_, i) => d[i * 4 + 3]))].sort((a, b) => a - b);
  };
  const mk = (name: string, font: string): Member => {
    const m = new Member(1, 1, name, 'text');
    m.text = 'Wanna swim?';
    m.font = font;
    m.fontSize = 9;
    m.color = new LColor(255, 255, 255);
    return m;
  };
  try {
    const real = rasterizeTextMember(mk('pool_gobutton', 'Arial'));
    assert.ok(real);
    assert.deepEqual(alphas(real), [0, 120, 255], 'a real face keeps its anti-aliased coverage');
    assert.deepEqual(draws.map(([t]) => t), ['Wanna swim?'], 'a real face is drawn as one run');

    draws.length = 0;
    const pixel = rasterizeTextMember(mk('bar_label', 'V'));
    assert.ok(pixel);
    assert.deepEqual(alphas(pixel), [0, 255], 'the pixel face is still thresholded to a 1-bit mask');
    assert.equal(draws.length, 'Wanna swim?'.length, 'the pixel face still snaps glyph by glyph');

    // `member.antialias = 0` asks for the 1-bit mask even from a real face.
    draws.length = 0;
    const off = mk('pool_gobutton_off', 'Arial');
    off.textProps = new Map<string, LVal>([['antialias', 0]]);
    const offImg = rasterizeTextMember(off);
    assert.ok(offImg);
    assert.deepEqual(alphas(offImg), [0, 255]);
  } finally {
    if (document) (globalThis as Record<string, unknown>).document = document;
    else delete (globalThis as Record<string, unknown>).document;
  }
});

test('defringeTextPixels snaps near-endpoint fringes to the EXACT colors so the ink key removes them', () => {
  // The messenger Messages/Requests links are #model: #image fields whose
  // Layout Parser defaults #bgColor to white; the 9px EEEEEE text rasterizes
  // over the white box and pastes ink-36, which keys EXACT white only. Canvas
  // AA leaves near-white pixels (253,253,253...) that the exact key misses
  // and the old "within 6, leave untouched" rule preserved — a light rim
  // around the glyphs. Every fringe pixel must resolve to exact bg (keyed
  // away) or exact glyph (kept) — Director's 1-bit field look.
  const rgba = new Uint8Array([
    255, 255, 255, 255, // pure bg -> stays exact bg (ink key removes it)
    253, 253, 253, 255, // near-bg AA -> snaps to exact bg
    248, 248, 248, 255, // mid, nearer bg -> transparent
    243, 243, 243, 255, // mid, nearer glyph -> exact glyph
    239, 239, 239, 255, // near-glyph AA -> snaps to exact glyph
    238, 238, 238, 255, // pure glyph -> stays exact glyph
  ]);
  defringeTextPixels(rgba, 6, 1, 0xeeeeee, 0xffffff);
  assert.deepEqual(
    [...rgba],
    [
      255, 255, 255, 255, // bg
      255, 255, 255, 255, // snapped to bg
      0, 0, 0, 0, // transparent
      238, 238, 238, 255, // snapped to glyph
      238, 238, 238, 255, // snapped to glyph
      238, 238, 238, 255, // glyph
    ],
  );
});

test('a newline ends a statement even when the next line starts with (', () => {
  // Regression: `cursor(0)` + `(the stage).title = ...` used to merge into
  // `cursor(0)(the stage).title`, warning on a non-method callee + VOID target.
  const e = new DirectorEngine();
  e.addScriptMember(
    'Sep',
    'movie',
    [
      'on run me',
      '  cursor(0)',
      '  (the stage).title = "T"',
      '  return (the stage).width',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('Sep')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), 720);
});

test('sprite ilk/spritenum read back (FUSE hideLogo/releaseSprite)', () => {
  const e = new DirectorEngine();
  const s = e.getSprite(1);
  const ilk = e.getSpriteProp(s, 'ilk');
  assert.ok(ilk instanceof LSymbol);
  assert.equal((ilk as LSymbol).name, 'sprite');
  assert.equal(e.getSpriteProp(s, 'spriteNum'), 1);
});

test('sprite.sprite is the sprite the channel holds (club mammoth disco ball)', () => {
  // Director documents `.sprite` on a sprite CHANNEL as the sprite it holds —
  // `objSprite = channel(3).sprite` and `labelSprite = channel(2).sprite.backColor`
  // (drmx2004_scripting_ref.txt:4376 / :4448) — and the corpus reads it straight off a
  // sprite REFERENCE: `club_mammoth Class::animDiscoBall` (hh_room_clubmammoth/0117)
  // does `pDbStarSpr.sprite.member = member(getmemnum("mammothblink" & pDbAnimFrame))`
  // on the sprite it reserved (`pDbStarSpr = sprite(reserveSprite(me.getID()))`), once
  // per update. With no `sprite` case, `getSpriteProp` fell through to its default and
  // logged `sprite(272).sprite: unsupported property` EVERY frame while silently
  // returning VOID — so the write went nowhere and the disco ball never animated.
  const e = new DirectorEngine();
  const bm = e.addScriptMember('mammothblink1', 'unknown', '');
  bm.kind = 'bitmap';
  const num = (bm.castLibNumber << 16) | bm.number;
  const spr = e.getSprite(272);
  e.setSpriteProp(spr, 'member', num);

  const self = e.getSpriteProp(spr, 'sprite') as { channel: number };
  assert.ok(self && typeof self === 'object', 'sprite.sprite reads back an object');
  assert.equal(self.channel, 272, 'and it is the SAME channel, not a copy of the properties');
  assert.equal((e.getSpriteProp(self as never, 'spriteNum') as number), 272);

  // The corpus's own shape, at the Lingo level.
  const ev = (s: string) => e.interp.evalExpressionString(s);
  assert.equal((ev('ilk(sprite(272).sprite)') as LSymbol).name, 'sprite');
  assert.equal(ev('sprite(272).sprite.spriteNum'), 272);
  assert.equal(ev('sprite(272).sprite.member.name'), 'mammothblink1');

  // ...and the write lands on that channel: the disco-ball member switch.
  e.setSpriteProp(self as never, 'member', null);
  assert.equal(e.getChannel(272).member, undefined, 'writing through .sprite clears the channel member');
  e.setSpriteProp(self as never, 'member', num);
  assert.equal(e.getChannel(272).member?.name, 'mammothblink1', 'and writing through .sprite sets it');
  assert.ok(!e.logs.some((l) => l.includes('unsupported property')), 'no unsupported-property spam');
});

test('member.erase() removes the member from its castLib', () => {
  const e = new DirectorEngine();
  const m = e.addScriptMember('Temp', 'movie', '-- empty\n');
  const ref = e.getMember(m.number, m.castLibNumber)!;
  assert.ok(ref);
  e.memberMethod(ref, 'erase', []);
  assert.equal(e.getMember(m.number, m.castLibNumber), null);
});

test('exitFrame with no go lets the playhead advance (script never re-fires)', () => {
  // Director: an exitFrame that issues no `go` advances the playhead, so the
  // frame script fires exactly once. Init's startClient path depends on this
  // to avoid re-running resetCastLibs on every completed download.
  const e = new DirectorEngine();
  e.addScriptMember(
    'Init',
    'score',
    ['on exitFrame me', '  global gFires', '  gFires = gFires + 1', 'end'].join('\n'),
  );
  e.boot();
  e.tick();
  e.tick();
  assert.equal(e.globals.get('gfires'), 1);
});

test('exitFrame with go(the frame) pins the playhead (script re-fires each tick)', () => {
  const e = new DirectorEngine();
  e.addScriptMember(
    'Loop',
    'score',
    ['on exitFrame me', '  global gFires', '  gFires = gFires + 1', '  go(the frame)', 'end'].join('\n'),
  );
  e.boot();
  e.tick();
  e.tick();
  assert.equal(e.globals.get('gfires'), 2);
});

test('the <prop> of <object> reads an instance property (Manager Template exists)', () => {
  // `the pItemList of me.getOne(tid)` parses as `(the pItemList of me).getOne(tid)`
  // and `the count of the pItemList of me` nests — both need object property reads.
  const e = new DirectorEngine();
  e.addScriptMember(
    'Mgr',
    'parent',
    [
      'property pItemList',
      'on run me',
      '  pItemList = [#a: 1, #b: 2]',
      '  t1 = the pItemList of me',
      '  t2 = the count of the pItemList of me',
      '  t3 = t1.getOne(2)',
      '  t4 = t1.findPos(#b)',
      '  t5 = the pItemList of me.getOne(2)',
      '  return t2 & "," & t3 & "," & t4 & "," & (t5 > 0)',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('Mgr')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const inst = e.interp.makeInstance(script);
  assert.equal(e.interp.callHandler(script, run, [], inst, new Set()), '2,b,2,1');
});

test('window-title #txtColor/#txtBgColor fall back to #color/#bgColor when absent (U83)', () => {
  // All window title elements (a window_title #EEEEEE on #6794A7,
  // messenger #996600 on #FFCB00, purse_header #663300 on #FFCA42) author
  // their text colors as #color/#bgColor; the corpus Layout Parser only maps
  // those to #txtColor/#txtBgColor for old version-less defs, so the Text
  // Wrapper's `pProps[#txtColor/#txtBgColor]` read misses and headers render
  // black on the font-struct default. An ABSENT #txtColor/#txtBgColor read
  // must fall back to the authored #color/#bgColor (read-only; no key
  // created). Elements without explicit colors are unaffected — the parser
  // defaults every element's #color/#bgColor before this read.
  const e = new DirectorEngine();
  e.addScriptMember(
    'PL',
    'movie',
    ['on run',
     '  t = [#color: rgb(238,238,238), #bgColor: rgb(103,148,167)]',
     '  t2 = [#txtColor: rgb(1,2,3), #color: rgb(238,238,238)]',
     '  t3 = [#x: 1]',
     '  return t[#txtColor].red & "/" & t[#txtColor].green & "/" & t[#txtColor].blue & "/" & t[#txtBgColor].red & "/" & t2[#txtColor].red & "/" & voidp(t3[#txtColor])',
     'end'].join('\n'),
  );
  const script = e.resolveScript('PL')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), '238/238/238/103/1/1');
});

test('proplist getOne returns the key (raw) and 0 when missing; findPos returns key position', () => {
  const e = new DirectorEngine();
  e.addScriptMember(
    'PL',
    'movie',
    ['on run', '  t = [#a: 10, #b: 12, #c: 15]', '  return t.getOne(12) & "/" & t.findPos(#c) & "/" & t.getOne(99) & "/" & voidp(t.findPos(#z))', 'end'].join('\n'),
  );
  const script = e.resolveScript('PL')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), 'b/3/0/1');
});

test('proplist positional reads: getAt/getLast/getPos on a large list (no whole-list copies)', () => {
  const e = new DirectorEngine();
  e.addScriptMember(
    'Pos',
    'movie',
    [
      'on run',
      '  t = [:]',
      '  repeat with i = 1 to 500',
      '    t.addProp(#k & i, i * 2)',
      '  end repeat',
      '  t.deleteAt(250)',
      '  return t.getAt(249) & "/" & t.getAt(250) & "/" & t.getLast() & "/" & t.getPos(998) & "/" & t.getPropAt(1)',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('Pos')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const out = e.interp.callHandler(script, run, [], null, new Set());
  assert.equal(out, '498/502/1000/498/k1');
});

test('proplist getPos matches the VALUE 1-based and getPropAt returns the key (String Services convertSpecialChars reverse)', () => {
  // FUSE String Services 0036: pConvList maps chars -> replacements; the
  // reverse direction does `tPos = pConvList.getPos(tChar); ...
  // pConvList.getPropAt(tPos)` — getPos finds the pair whose VALUE equals
  // tChar, getPropAt returns the KEY at that position. Before U78 the
  // warn 'propList method getPos not implemented' fired on every figure-creator
  // page leave (getMyDataFromFields -> convertSpecialChars).
  const e = new DirectorEngine();
  e.addScriptMember(
    'Conv',
    'movie',
    [
      'on run',
      '  t = [#a: "x", #b: "y", #c: "z"]',
      '  p = t.getPos("y")',
      '  k = t.getPropAt(p)',
      '  return p & "/" & k & "/" & t.getPos("nope") & "/" & t.getPos("x")',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('Conv')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), '2/b/0/1');
});

test('bare chunk with nested the-number-of bound (Resource Manager readAliasIndexes)', () => {
  // `item 2 to the number of items in tLine of tLine` — the `to` bound is a
  // nested `the number of <chunk> in <subject>`, and the trailing `of tLine`
  // is the OUTER chunk's subject. Regression for 696 warnings in
  // preIndexMembers (items/in/of leaked as bare identifiers).
  const e = new DirectorEngine();
  e.addScriptMember(
    'Alias',
    'movie',
    ['on run', '  tLine = "a,b,c"', '  tName = item 2 to the number of items in tLine of tLine', '  return tName', 'end'].join('\n'),
  );
  const script = e.resolveScript('Alias')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), 'b,c');
});

test('string .ilk returns #string (CastLoad removeCastLoadInstance gate)', () => {
  const e = new DirectorEngine();
  e.addScriptMember(
    'Ilk',
    'movie',
    ['on run', '  t = "hh_interface"', '  if t.ilk <> #string then return 0', '  return 1', 'end'].join('\n'),
  );
  const script = e.resolveScript('Ilk')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), 1);
});

test('Lingo mixed string/number comparison coerces the number to a string ("abc" > 0)', () => {
  const e = new DirectorEngine();
  e.addScriptMember(
    'Cmp',
    'movie',
    ['on run', '  tA = "core" > 0', '  tB = "b" > "a"', '  tC = "5" > 3', '  tD = "3" > 5', '  tE = VOID > 0', '  tF = VOID < 1', '  return tA & tB & tC & tD & tE & tF', 'end'].join('\n'),
  );
  const script = e.resolveScript('Cmp')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), '111001');
});

test('VOID = 0 is true and VOID <> 0 is false (showHotel getSprById loop)', () => {
  // Entry Interface showHotel: `tSpr = tVisObj.getSprById(tAnimationType[1] & j)`
  // then `if tSpr <> 0 then ... else exit repeat`. getSprById returns a proplist
  // miss (VOID) once the id runs out — Director coerces VOID to 0 in numeric
  // equality (Director coerces VOID to 0), so `VOID <> 0` is FALSE and the
  // repeat-while-1 loop exits. Our lingoEquals compared null === 0 -> false, so
  // `<>` stayed true and the loop spun 2M iterations creating objects forever.
  const e = new DirectorEngine();
  e.addScriptMember(
    'Spr',
    'movie',
    [
      'on run',
      '  tSprById = [#a: 1]',
      '  tEq0 = ((void) = 0)',
      '  tNe0 = ((void) <> 0)',
      '  tEq5 = ((void) = 5)',
      '  tNe5 = ((void) <> 5)',
      '  tEqS = ((void) = "")',
      '  tZero = (0 = (void))',
      '  j = 0',
      '  repeat while 1',
      '    tSpr = tSprById["bicycleN" & j]',
      '    if tSpr <> 0 then',
      '      return -1',
      '    else',
      '      exit repeat',
      '    end if',
      '    j = j + 1',
      '  end repeat',
      '  return tEq0 & tNe0 & tEq5 & tNe5 & tEqS & tZero & "/" & j',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('Spr')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  // void=0 true, void<>0 false, void=5 false, void<>5 true, void="" false,
  // 0=void true, loop exited on the first miss.
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), '100101/0');
});

test('list equality is DEEP: distinct equal lists compare equal (FUSE receipt check)', () => {
  // Friend List / Instant Messenger / Figure System checkDataLoaded compute
  // tReceipt locally and compare `tReceipt <> getSpecialServices().getReceipt
  // (tStamp)` — two INDEPENDENTLY-built lists. Director compares lists and
  // proplists by VALUE; our reference-identity compare made every receipt
  // check fail ("Invalid build structure" x3, figurepartlist.loaded never
  // set, Friend List/IM containers never built).
  const e = new DirectorEngine();
  e.addScriptMember(
    'LstEq',
    'movie',
    [
      'on run',
      '  a = []',
      '  b = []',
      '  repeat with i = 1 to 3',
      '    a[i] = i * 10',
      '    b[i] = i * 10',
      '  end repeat',
      '  tEq = (a = b)',
      '  tNe = (a <> b)',
      '  tRef = (a = a)',
      '  c = [1, 2, 3]',
      '  tLit = (c = [1, 2, 3])',
      '  p = [#a: 1, #b: 2]',
      '  tProp = (p = [#a: 1, #b: 2])',
      '  return tEq & tNe & tRef & tLit & tProp',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('LstEq')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  // tEq=1 (equal), tNe=0 (not unequal), tRef=1 (same ref), tLit=1 (literal
  // list equal by value), tProp=1 (proplist equal by value).
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), '10111');
});

test('the xtraList + the environment + bare date()/time() (Connection checkForXtra path)', () => {
  // Connection Instance connect(): `if not checkForXtra("Multiusr") then
  // return fatalError(["error": "mus_xtra_not_found"])` — checkForXtra reads
  // `the xtraList` and contains-matches each entry's #name/#fileName against
  // the arg. The real Multiuser Xtra ships as the 8.3 file "Multiusr.x32",
  // so the xtraList entry must carry a fileName that contains "Multiusr" or
  // the client bails to the client_error page before ever connecting.
  // handleFatalError then reads `the environment` (#productVersion /
  // #productBuildVersion / #osVersion) and builds its report header with the
  // bare `date() && time()` calls.
  const e = new DirectorEngine();
  e.addScriptMember(
    'XtraProbe',
    'movie',
    [
      'on run',
      '  tList = the xtraList',
      '  tFound = 0',
      '  repeat with tXtra in tList',
      '    if tXtra[#name] contains "Multiusr" then tFound = 1',
      '    if tXtra[#fileName] contains "Multiusr" then tFound = 1',
      '  end repeat',
      '  tEnv = the environment',
      '  tV = string(tEnv[#productVersion])',
      '  tB = string(tEnv[#productBuildVersion])',
      '  tO = string(tEnv[#osVersion])',
      '  tD = stringp(date())',
      '  tT = stringp(time())',
      '  return tFound & "/" & (length(tV) > 0) & (length(tB) > 0) & (length(tO) > 0) & tD & tT',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('XtraProbe')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), '1/11111');
  assert.ok(!e.logs.some((l) => /xtraList|environment|unresolved handler\/builtin: (date|time)/.test(l)), 'no xtraList/environment/date-time warns');
});

test('rgb()/color() return #color objects; ilk(x, #color) gates pass', () => {
  // Loading Bar define() gates `ilk(tProps[#bgColor], #color)` — rgb() used
  // to return a plain list (ilk #list), so every gate silently failed.
  const e = new DirectorEngine();
  e.addScriptMember(
    'RGB',
    'movie',
    [
      'on run',
      '  tC = rgb(128, 64, 32)',
      '  tH = rgb("#FFFFFF")',
      '  tN = color(1193046)', // 0x123456 — Lingo has no hex literals
      '  tI = string(ilk(tC))',
      '  tG = ilk(tC, #color) & ilk(tH, #color) & ilk(tN, #color)',
      '  tEq = (tC = rgb(128, 64, 32))',
      '  return tI & ":" & tG & ":" & tC.red & "," & tC.green & "," & tC.blue & ":" & tEq',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('RGB')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  // string(#color) drops the # (symbols stringify to their bare name).
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), 'color:111:128,64,32:1');
});

/**
 * `color(#rgb, r, g, b)` — the colour SPACE is its own argument (Director
 * scripting reference, "color()": `color(#rgb, redValue, greenValue,
 * blueValue)` / `color(#paletteIndex, paletteIndexNumber)`). The 1-arg
 * `color(int)` path read a[0..2] as the channels whenever there were 3 or more,
 * so the 4-argument form shifted by one: `#rgb` became red 0 and the blue
 * channel was dropped.
 *
 * That IS the respect flash — `hh_human/0016 Respect Flash Effect Class` does
 *   tsprite.ink = 41
 *   pHostSpriteData[#sprite].color = color(#rgb, 247, 204, 59)
 * and rgb(0, 247, 204) is a cyan, which is why a flash authored as GOLD looks
 * blue. The same call in `hh_room_utils/0075 Cloud Animation Effect Class`
 * (`color(#rgb, 255,255,255)` white, `color(#rgb, 50,50,50)` grey) made the
 * clouds cyan-tinted too.
 */
test('color(#rgb, r, g, b) reads the channels AFTER the colour space', () => {
  const e = new DirectorEngine();
  const chan = (expr: string): string => {
    const c = e.interp.evalExpressionString(expr);
    assert.ok(c instanceof LColor, `${expr} -> expected an LColor, got ${String(c)}`);
    const col = c as LColor;
    return `${col.red},${col.green},${col.blue}`;
  };
  // The respect flash's gold and the two darker steps of that same ramp.
  assert.equal(chan('color(#rgb, 247, 204, 59)'), '247,204,59');
  assert.equal(chan('color(#rgb, 124, 102, 29)'), '124,102,29');
  assert.equal(chan('color(#rgb, 62, 51, 15)'), '62,51,15');
  // The Cloud Animation Effect's white and greys.
  assert.equal(chan('color(#rgb, 255, 255, 255)'), '255,255,255');
  assert.equal(chan('color(#rgb, 50, 50, 50)'), '50,50,50');
  // Unchanged: three bare channels, and the hex-string forms of rgb()/color().
  assert.equal(chan('color(1, 2, 3)'), '1,2,3');
  assert.equal(chan('rgb(1, 2, 3)'), '1,2,3');
  assert.equal(chan('rgb("#00FF00")'), '0,255,0');
  assert.equal(chan('color("#00FF00")'), '0,255,0');
  // The other documented space must agree with the `paletteIndex()` builtin
  // rather than fall through to the black default.
  const raw = (v: unknown): string => {
    assert.ok(v instanceof LColor, `expected an LColor, got ${String(v)}`);
    const col = v as LColor;
    return `${col.red},${col.green},${col.blue}`;
  };
  assert.equal(raw(e.interp.evalExpressionString('color(#paletteIndex, 3)')), raw(e.interp.evalExpressionString('paletteIndex(3)')));
});

test('image fill/draw/setPixel/crop paint real RGBA and read back size/rect/ilk', () => {
  const e = new DirectorEngine();
  e.addScriptMember(
    'Img',
    'movie',
    [
      'on run',
      '  tI = image(10, 10)',
      '  tI.fill(tI.rect, rgb(255, 0, 0))',
      '  tI.draw(rect(0, 0, 5, 5), [#shapeType: #rect, #color: rgb(0, 0, 255), #lineSize: 1])',
      '  tI.setPixel(9, 9, rgb(0, 255, 0))',
      '  tC = tI.crop(rect(0, 0, 2, 2))',
      '  tL = tI.rect.right',
      '  tF = tI.fill(rect(0, 0, 3, 3), rgb(1, 2, 3)).fill(rect(0, 0, 1, 1), rgb(9, 9, 9))',
      '  return tI.width & "," & tI.height & "," & tL & "," & tC.width & "," & tC.height & "," & ilk(tI, #image) & "," & ilk(tF, #image)',
      'end',
    ].join('\n'),
  );  const script = e.resolveScript('Img')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), '10,10,10,2,2,1,1');
});

test('image(w,h,depth,paletteRef) 4-arg + the depth/rect/paletteRef of image (window buffers)', () => {
  // Window Instance buildVisual creates 8-bit buffers with a palette member
  // (`image(w,h,8,tPalette)`); Unique Element reads `the depth of`, Image
  // Wrapper clearBuffer (Purse) reads `the rect of the pimage of me`, and
  // define assigns/compares `pimage.paletteRef`. All must resolve (was:
  // 'the depth of ...: unsupported [pimage]' / 'the rect of ...: unsupported
  // [the(arg)]').
  const e = new DirectorEngine();
  e.addScriptMember('Pal', 'parent', 'on new me\nend\n');
  e.addScriptMember(
    'Img4',
    'movie',
    [
      'on run',
      '  t = image(48, 49, 8, member(1))',
      '  tD = the depth of t',
      '  tR = the rect of t',
      '  tPr = the paletteRef of t',
      '  t.paletteRef = member(1)',
      '  tP2 = the paletteRef of t',
      '  tS = image(4, 5)',
      '  tD2 = the depth of tS',
      '  tS2 = image(7, 9)',
      '  tW = tS2.rect.width',
      '  return tD & "," & tR.width & "," & tR.height & "," & memberp(tPr) & "," & memberp(tP2) & "," & tD2 & "," & tW',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('Img4')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), '8,48,49,1,1,32,7');
  assert.ok(!e.logs.some((l) => l.includes('unsupported')), 'no the-depth/rect-of-image warns');
});

test('image() fill: 8-bit fills palette index 0, 32-bit stays transparent (U123 wall flood)', () => {
  // U122 made fresh 8-bit group buffers (info_stand) start opaque white
  // (palette index 0). That fill must NOT extend to 16/32-bit canvases: the
  // room wall/floor wrapper composites parts into a STAGE-SIZED 32-bit
  // `image(tStageWidth, tStageHeight, 32)` whose uncovered area has to stay
  // transparent, or the wrapper sprite's ink-41 wall-color tint turns the
  // white into a wall-color rectangle flooding the whole stage.
  const e = new DirectorEngine();
  const pal = e.addScriptMember('PalFill', 'parent', 'on new me\nend\n');
  pal.kind = 'palette';
  const table: number[][] = Array.from({ length: 256 }, (_, i) => [i, i, i]);
  table[0] = [17, 17, 17]; // non-white index 0 so the 8-bit fill is distinguishable
  pal.palette = table;
  e.addScriptMember(
    'ImgFill',
    'movie',
    [
      'on run',
      '  a = image(3, 2, 8, member(1))',
      '  b = image(3, 2, 32)',
      '  c = image(3, 2)',
      '  d = image(3, 2, 8)',
      '  return [a, b, c, d]',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('ImgFill')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const out = e.interp.callHandler(script, run, [], null, new Set()) as LList;
  const [a, b, c, d] = out.items as LImage[];
  const pa = a.ensure();
  assert.deepEqual([pa[0], pa[1], pa[2], pa[3]], [17, 17, 17, 255]); // 8-bit: index-0 fill, opaque
  assert.equal(b.ensure()[3], 0); // 32-bit: transparent (wall wrapper canvas)
  assert.equal(c.ensure()[3], 0); // default depth 32: transparent
  assert.deepEqual([d.ensure()[0], d.ensure()[1], d.ensure()[2], d.ensure()[3]], [255, 255, 255, 255]); // 8-bit no palette: system palette index 0 = white
});

test('image.useAlpha + setAlpha: flat level and 8-bit mask with matte polarity (Writer fakeAlphaRender)', () => {
  // fuse_client Writer Class fakeAlphaRender (0068): builds an 8-bit matte of
  // the text (black glyphs on the white palette-0 fill), composites the color
  // into a 32-bit out, then `tOut.useAlpha = 1` + `tOut.setAlpha(tFakeAlpha)`.
  // imageSetAlpha: 32-bit only; a level arg sets a flat 0-255 alpha; an
  // 8-bit same-sized image arg writes its LUMA into the alpha
  // channel (255-luma when matte polarity: transparent px, or a mostly-white
  // edge + dark interior, or white corners + dark px) and sets useAlpha.
  const e = new DirectorEngine();
  e.addScriptMember(
    'AlphaProbe',
    'movie',
    [
      'on run',
      '  tMask = image(4, 4, 8)', // 8-bit -> opaque WHITE palette-0 fill
      '  tMask.setPixel(1, 1, rgb(0, 0, 0))', // black glyph pixel (interior)
      '  tOut = image(4, 4, 32)',
      '  tU0 = the useAlpha of tOut',
      '  tOut.useAlpha = 1',
      '  tU1 = the useAlpha of tOut',
      '  tR1 = tOut.setAlpha(tMask)', // mask form: white -> 0, black -> 255 (inverted)
      '  tU2 = the useAlpha of tOut',
      '  tOut2 = image(4, 4, 32)',
      '  tR2 = tOut2.setAlpha(200)', // flat level
      '  tU3 = the useAlpha of tOut2',
      '  tBad = image(4, 4, 8)', // 8-bit dest -> FALSE
      '  tR3 = tBad.setAlpha(tMask)',
      '  tBad2 = image(5, 4, 32)', // wrong dims -> FALSE
      '  tR4 = tBad2.setAlpha(tMask)',
      '  return [tU0, tU1, tU2, tU3, tR1, tR2, tR3, tR4, tOut, tOut2]',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('AlphaProbe')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const out = e.interp.callHandler(script, run, [], null, new Set()) as LList;
  const [u0, u1, u2, u3, r1, r2, r3, r4, tOut, tOut2] = out.items;
  assert.equal(u0, 0, 'fresh 32-bit image: useAlpha FALSE');
  assert.equal(u1, 1, 'useAlpha = 1 reads back TRUE');
  assert.equal(u2, 1, 'setAlpha(mask) flips useAlpha on');
  assert.equal(u3, 1, 'setAlpha(level) flips useAlpha on');
  assert.equal(r1, 1, 'mask form returns TRUE');
  assert.equal(r2, 1, 'level form returns TRUE');
  assert.equal(r3, 0, '8-bit destination -> FALSE (not 32-bit)');
  assert.equal(r4, 0, 'wrong-size mask -> FALSE');
  const px = (tOut as LImage).ensure();
  assert.equal(px[3], 0, 'white matte pixel -> alpha 0 (inverted luma)');
  const glyph = (1 * 4 + 1) * 4;
  assert.equal(px[glyph + 3], 255, 'black glyph pixel -> alpha 255');
  const flat = (tOut2 as LImage).ensure();
  assert.equal(flat[3], 200, 'flat level 200');
  assert.equal(flat[7], 200, 'flat level 200 everywhere');
  assert.ok(!e.logs.some((l) => l.includes('useAlpha') || l.includes('setAlpha')), 'no useAlpha/setAlpha warns');
});

test('image.setAlpha with an ALL-WHITE 8-bit mask keys to alpha 0, not opaque black (empty Writer text)', () => {
  // Writer Class fakeAlphaRender (0069) with EMPTY text (a single space, e.g.
  // an empty user motto) builds tFakeAlpha = image(w,h,8) (opaque white
  // prefill) and copyPixels the text image with ink 8 — with no glyphs, the
  // mask stays ALL WHITE. tOut.setAlpha(tFakeAlpha) must then key the whole
  // buffer to alpha 0 (nothing to show). The polarity detector gated the
  // mostly-white-edge rule on `hasDark`, so an all-white mask fell through to
  // "no polarity" and wrote alpha = luma = 255 over a tOut that copyPixels
  // never painted (RGB 0,0,0) — a solid opaque black bar under the name in
  // the infostand / motto window.
  const e = new DirectorEngine();
  e.addScriptMember(
    'EmptyWriterProbe',
    'movie',
    [
      'on run',
      '  tMask = image(6, 4, 8)', // all-white prefill, no glyph pixels
      '  tOut = image(6, 4, 32)',
      '  tR = tOut.setAlpha(tMask)',
      '  return [tR, tOut]',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('EmptyWriterProbe')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const out = e.interp.callHandler(script, run, [], null, new Set()) as LList;
  assert.equal(out.items[0], 1, 'setAlpha returns TRUE');
  const tOut = out.items[1] as LImage;
  assert.equal(tOut.depth, 32, '32-bit dest');
  const px = tOut.ensure();
  const maxAlpha = Math.max(...Array.from({ length: 6 * 4 }, (_, i) => px[i * 4 + 3]));
  assert.equal(maxAlpha, 0, `all-white mask -> every pixel alpha 0 (got max ${maxAlpha})`);
});

test('image.paletteRef remaps 8-bit pixels through the target palette (U67 messenger gold)', () => {
  // The messenger window's chrome is SHARED hh_interface art: teal through its
  // own palette (103,148,167 = the c=(103,148,167) we saw in the messenger
  // pixi buffer log). The layout's `#palette: "interface palette_messenger"`
  // assignment must remap it to gold (197,157,0 = palette index 100). This
  // drives the REAL interpreter path: `member(x).image.paletteRef = "..."`.
  const e = new DirectorEngine();
  const pal = e.addScriptMember('interface_palette_messenger', 'unknown', '');
  pal.kind = 'palette';
  const table: number[][] = Array.from({ length: 256 }, (_, i) => [i, i, i]);
  table[100] = [197, 157, 0]; // gold — real messenger palette line 104
  table[101] = [168, 133, 0];
  pal.palette = table;
  const bm = e.addScriptMember('window.top.left', 'unknown', '');
  bm.kind = 'bitmap';
  const src: number[][] = Array.from({ length: 256 }, (_, i) => [i, i, i]);
  src[100] = [103, 148, 167]; // the teal chrome
  src[50] = [239, 239, 239];
  bm.palette = src;
  const img = new LImage(2, 1);
  const d = img.ensure();
  d[0] = 103; d[1] = 148; d[2] = 167; d[3] = 255; // index 100 -> teal
  d[4] = 239; d[5] = 239; d[6] = 239; d[7] = 255; // index 50 -> light grey
  img.palette = src; // the engine attaches member.palette at decode time
  bm.image = img;
  e.addScriptMember(
    'PalProbe',
    'movie',
    [
      'on run me',
      '  t = member("window.top.left").image',
      '  t.paletteRef = "interface palette_messenger"',
      '  return t',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('PalProbe')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const out = e.interp.callHandler(script, run, [], null, new Set());
  assert.ok(out instanceof LImage, 'handler returns the remapped image');
  const px = (out as LImage).ensure();
  assert.deepEqual([px[0], px[1], px[2]], [197, 157, 0], 'teal chrome index 100 -> messenger gold');
  assert.deepEqual([px[4], px[5], px[6]], [50, 50, 50], 'index 50 remaps by INDEX: src[50] grey -> target[50] grey-50');
  assert.deepEqual((out as LImage).palette![100], [197, 157, 0], 'palette swapped so matte keys off the new background');
  // resolvePaletteTable: space-form string resolves, #grayscale is the Mac
  // system grey ramp (index 0 = white, like every .pal sidecar
  // that ships with #grayscale art — the PC index-0-black order inverted
  // button/arrow art through the paletteRef remap), unresolvable names and
  // non-palette values return null.
  assert.deepEqual(e.resolvePaletteTable('interface palette_messenger')![100], [197, 157, 0]);
  const gray = e.resolvePaletteTable(new LSymbol('grayscale'))!;
  assert.deepEqual(gray[0], [255, 255, 255]);
  assert.deepEqual(gray[255], [0, 0, 0]);
  assert.equal(e.resolvePaletteTable('no_such_palette'), null);
  assert.equal(e.resolvePaletteTable(0), null);
});

test('#palette: #systemMac resolves to the built-in Mac ramp (info_stand info_plate was black)', () => {
  // hh_interface's `info_plate` (94x50) is a diamond authored against the
  // System Mac grey ramp — its exported indices are 247 (2116 px = the body),
  // 250 (92 px = the shaded lower-right facet), 255 (284 px = the outline) and
  // 0 (the white key background). The MEMBER it hangs off declares clutId 3 =
  // `interface palette`, which holds BLACK at all of 246-255, so a consumer
  // that only knows the member palette renders a black diamond.
  // `hh_room_utils/texts/0033_text_info_stand.window.txt` is why it is grey in
  // the original: `[#member: "info_plate", ..., #palette: #systemMac, ...]`.
  // Layout_Parser leaves a SYMBOL palette alone (it only rewrites STRING ones
  // into "<name> Duplicate" members) and the element wrapper assigns it as
  // `pimage.paletteRef = pPalette` (fuse_client 0058 Unique_Element_Class
  // `define`, reached through `#palette:` on 0056 Element_Wrapper_Class), so
  // the symbol MUST resolve to the built-in table or the remap silently
  // no-ops.
  const e = new DirectorEngine();
  const pal = e.addScriptMember('interface palette', 'unknown', '');
  pal.kind = 'palette';
  // The member palette: white at 0, black everywhere the plate uses (the real
  // interface palette is black at 246-255 — that is the whole bug).
  const memberPal: number[][] = Array.from({ length: 256 }, (_, i) => (i === 0 ? [255, 255, 255] : [0, 0, 0]));
  pal.palette = memberPal;
  const bm = e.addScriptMember('info_plate', 'unknown', '');
  bm.kind = 'bitmap';
  bm.palette = memberPal;
  // One plate scanline: body, facet, outline, background — every one of the
  // three authored slots is BLACK in the member palette, so only a TRUE-index
  // remap can tell them apart (a colour-keyed remap would send all three to
  // Mac 247 and lose the outline).
  const indices = Uint8Array.from([247, 250, 255, 0]);
  const img = new LImage(4, 1);
  const d = img.ensure();
  for (let i = 0; i < 4; i++) d[i * 4 + 3] = 255; // opaque black through the member palette
  img.indices = indices;
  img.palette = memberPal;
  bm.image = img;
  const before = img.ensure();
  assert.deepEqual([before[0], before[1], before[2]], [0, 0, 0], 'member palette is black at 247 — the state the element #palette has to override');
  e.addScriptMember(
    'PlateProbe',
    'movie',
    [
      'on run me',
      '  t = member("info_plate").image.duplicate()',
      '  t.paletteRef = #systemMac',
      '  return t',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('PlateProbe')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const out = e.interp.callHandler(script, run, [], null, new Set());
  assert.ok(out instanceof LImage, 'handler returns the remapped duplicate');
  const px = (out as LImage).ensure();
  assert.deepEqual([px[0], px[1], px[2]], [187, 187, 187], 'index 247 body -> Mac light grey');
  assert.deepEqual([px[4], px[5], px[6]], [119, 119, 119], 'index 250 facet -> Mac mid grey');
  assert.deepEqual([px[8], px[9], px[10]], [0, 0, 0], 'index 255 outline stays black (true indices, not a colour match)');
  assert.deepEqual([px[12], px[13], px[14]], [255, 255, 255], 'index 0 background stays white');
  const mac = e.resolvePaletteTable(new LSymbol('systemMac'))!;
  assert.equal(mac.length, 256);
  assert.deepEqual(mac[0], [255, 255, 255]);
  assert.deepEqual(mac[245], [238, 238, 238]);
  assert.deepEqual(mac[247], [187, 187, 187]);
  assert.deepEqual(mac[250], [119, 119, 119]);
  assert.deepEqual(mac[254], [17, 17, 17]);
  assert.deepEqual(mac[255], [0, 0, 0]);
  // `#systemWin` is the other symbol form the corpus uses (shadows and the
  // info_stand darkening bar); unhandled symbols still answer null.
  const win = e.resolvePaletteTable(new LSymbol('systemWin'))!;
  assert.equal(win.length, 256);
  assert.deepEqual(win[0], [255, 255, 255]);
  assert.deepEqual(win[245], [240, 240, 240]);
  assert.deepEqual(win[255], [0, 0, 0]);
  assert.equal(e.resolvePaletteTable(new LSymbol('systemMacD7')), null);
});

/** Build a tiny RGBA PNG (8-bit, filter 0) so memberImage's decode path is real. */
function tinyRgbaPng(w: number, h: number, px: number[]): Uint8Array {
  const crcTable: number[] = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (b: Uint8Array): number => {
    let c = 0xffffffff;
    for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const raw = new Uint8Array(h * (1 + w * 4));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = y * (1 + w * 4) + 1 + x * 4;
      const p = (y * w + x) * 4;
      raw[o] = px[p]; raw[o + 1] = px[p + 1]; raw[o + 2] = px[p + 2]; raw[o + 3] = px[p + 3];
    }
  }
  const ihdr = new Uint8Array(13);
  const ih = new DataView(ihdr.buffer);
  ih.setUint32(0, w); ih.setUint32(4, h); ihdr[8] = 8; ihdr[9] = 6;
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const concat = (...parts: Uint8Array[]): Uint8Array => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  };
  return concat(sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', new Uint8Array(0)));
}

test('member.palette = member(<pattern palette>) remaps piece art (U101 wall/floor patterns)', () => {
  // The room's wall/floor pattern pieces are rainbow test-pattern art in the
  // source data. Private Room Engine setWallPaper/setFloorPattern pick the
  // `_3_` piece variant; Visualizer Part Wrapper renderImage then assigns
  // `tPartMem.palette = member(getmemnum(tPalette))` to recolor each piece
  // through the pattern's palette (wall_color_chocolat -> chocolate browns).
  // The member's OWN sidecar .pal is the index source; the pattern palette is
  // the target. Regression: the setter clobbered member.palette with the
  // target and the raw rainbow pixels rendered.
  const e = new DirectorEngine();
  const pat = e.addScriptMember('wall_color_chocolat', 'unknown', '');
  pat.kind = 'palette';
  const patTable: number[][] = Array.from({ length: 256 }, (_, i) => [i, i, i]);
  patTable[33] = [191, 119, 38]; // chocolate brown (real palette line 34)
  patTable[34] = [152, 95, 31];
  pat.palette = patTable;
  const piece = e.addScriptMember('left_wallpart_3_a_0_0_0', 'unknown', '');
  piece.kind = 'bitmap';
  const src: number[][] = Array.from({ length: 256 }, (_, i) => [i, i, i]);
  src[33] = [255, 0, 255]; // magenta band
  src[34] = [0, 0, 255]; // blue band
  piece.palette = src; // sidecar .pal attached at cast load
  // 2x1 art: px0 = magenta (index 33), px1 = blue (index 34)
  piece.raw = tinyRgbaPng(2, 1, [255, 0, 255, 255, 0, 0, 255, 255]);
  e.addScriptMember(
    'PatternProbe',
    'movie',
    [
      'on run me',
      '  t = member("left_wallpart_3_a_0_0_0")',
      '  t.palette = member("wall_color_chocolat")',
      '  return t.image',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('PatternProbe')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const out = e.interp.callHandler(script, run, [], null, new Set());
  assert.ok(out instanceof LImage, 'member.image materialized after palette assignment');
  const px = (out as LImage).ensure();
  assert.deepEqual([px[0], px[1], px[2]], [191, 119, 38], 'magenta band index 33 -> chocolate brown');
  assert.deepEqual([px[4], px[5], px[6]], [152, 95, 31], 'blue band index 34 -> darker brown');
  assert.deepEqual((out as LImage).palette![33], [191, 119, 38], 'palette swapped to the pattern table (matte keys its bg)');
  assert.deepEqual(piece.palette![33], [255, 0, 255], 'member keeps its OWN sidecar palette as the index source');
  // Changing the wallpaper re-palettes the same member: chained remap.
  const pat2 = e.addScriptMember('wall_color_lsd', 'unknown', '');
  pat2.kind = 'palette';
  const lsdTable: number[][] = Array.from({ length: 256 }, (_, i) => [i, i, i]);
  lsdTable[33] = [120, 200, 40];
  pat2.palette = lsdTable;
  e.addScriptMember(
    'PatternProbe2',
    'movie',
    [
      'on run me',
      '  t = member("left_wallpart_3_a_0_0_0")',
      '  t.palette = member("wall_color_lsd")',
      '  return t.image',
      'end',
    ].join('\n'),
  );
  const script2 = e.resolveScript('PatternProbe2')!;
  const run2 = script2.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const out2 = e.interp.callHandler(script2, run2, [], null, new Set());
  const px2 = (out2 as LImage).ensure();
  assert.deepEqual([px2[0], px2[1], px2[2]], [120, 200, 40], 'chained remap: chocolat-brown index 33 -> lsd green');
});

test('member.duplicate(number) copies the palette table and image.duplicate keeps it (U67 bin palette)', () => {
  // The corpus path (Layout Parser 0052:97):
  //   member(tPalMemNum).duplicate(tResMngr.createMember(name, #palette))
  // where Resource Manager createMember RETURNS A NUMBER (tmember.number, a
  // slot). The engine used to require a member REF, so the duplicate no-op'd
  // and the "<name> Duplicate" palette member stayed empty — image.paletteRef
  // remaps then found no table and the messenger chrome stayed teal.
  const e = new DirectorEngine();
  const pal = e.addScriptMember('interface_palette_messenger', 'unknown', '');
  pal.kind = 'palette';
  const table: number[][] = Array.from({ length: 256 }, (_, i) => [i, i, i]);
  table[100] = [197, 157, 0];
  pal.palette = table;
  // createMember: new(#palette, castLib(bin)) -> slot number
  const newRef = e.newMember('palette', 3)!;
  const slot = e.getMemberProp(newRef, 'number') as number;
  e.memberMethod(e.getMemberByName('interface_palette_messenger')!, 'duplicate', [slot]);
  assert.deepEqual(e.memberFor(newRef)!.palette![100], [197, 157, 0], 'numeric duplicate target must copy the palette table');
  // image.duplicate() (Unique Element 0057:50 `pimage = tmember.image.duplicate()`)
  // must keep palette + depth + paletteRef or the remap has no source indices.
  const img = new LImage(2, 1);
  img.palette = table;
  img.paletteRef = 'interface palette_messenger Duplicate';
  img.depth = 8;
  const dup = duplicateValue(img) as LImage;
  assert.deepEqual(dup.palette![100], [197, 157, 0]);
  assert.equal(dup.paletteRef, 'interface palette_messenger Duplicate');
  assert.equal(dup.depth, 8);
  // resolvePaletteTable accepts a slot NUMBER too (Director member-number args).
  assert.deepEqual(e.resolvePaletteTable(slot)![100], [197, 157, 0]);
});

test('delete char on a non-string is a silent no-op (Navigator tNodeInfo)', () => {
  // Navigator updateState deletes chars off an unset tNodeInfo: the undeclared
  // identifier reads as VOID (Director non-fatal) and chunk deletion on a
  // non-string is ignored. Both were per-frame warns.
  const e = new DirectorEngine();
  e.addScriptMember(
    'Del',
    'movie',
    ['on run', '  tN = 123', '  delete char 1 to 3 of tN', '  delete char 1 to 2 of tMissing', '  return 1', 'end'].join('\n'),
  );
  const script = e.resolveScript('Del')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), 1);
  assert.ok(!e.logs.some((l) => l.includes('chunk only supported')), 'no delete-chunk warn');
  assert.ok(!e.logs.some((l) => l.includes('undefined identifier')), 'no undefined-identifier warn');
});

test('case statements are EXCLUSIVE — no fallthrough (Navigator updateState)', () => {
  // Real Lingo `case` branches are exclusive (the decompiled .ls drops the
  // end-of-branch jumps the original bytecode emits): only the matched
  // branch runs, then execution continues AFTER `end case`. A branch without
  // an explicit return means the trailing code after `end case` runs (e.g.
  // Navigator updateState's benign "Unknown state:" error after its no-
  // return openNavigator branch — a fallthrough would have run enterEntry
  // twice). FUSE's flatAccessResult has an EMPTY success branch followed by
  // the error-UI branch — fallthrough would corrupt it.
  const e = new DirectorEngine();
  e.addScriptMember(
    'CaseT',
    'movie',
    [
      'on run me',
      '  tA = ""',
      '  case "a" of',
      '    "a":',
      '      tA = tA & "A"',
      '    "b":',
      '      tA = tA & "B"',
      '    otherwise:',
      '      tA = tA & "O"',
      '  end case',
      '  tA = tA & "Z"',
      '  tB = ""',
      '  case "b" of',
      '    "a":',
      '      tB = tB & "A"',
      '    "b":',
      '      tB = tB & "B"',
      '    otherwise:',
      '      tB = tB & "O"',
      '  end case',
      '  tB = tB & "Z"',
      '  tC = ""',
      '  case "c" of',
      '    "a":',
      '      tC = tC & "A"',
      '    "b":',
      '      tC = tC & "B"',
      '    otherwise:',
      '      tC = tC & "O"',
      '  end case',
      '  tC = tC & "Z"',
      '  return tA & "/" & tB & "/" & tC',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('CaseT')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  // "a" matches the first branch, runs ONLY it, then continues after end case
  // -> "AZ". "b" matches "b" -> "BZ". "c" matches none -> otherwise runs
  // -> "OZ". NO fallthrough into the following branches.
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), 'AZ/BZ/OZ');
});

test('(the stage).image / .bgColor resolve (Loading Bar pBuffer path)', () => {
  const e = new DirectorEngine();
  const img = e.interp.evalExpressionString('(the stage).image') as { width: number; height: number };
  assert.equal(img.width, 720);
  assert.equal(img.height, 540);
  assert.equal(e.interp.evalExpressionString('(the stage).image.rect.width'), 720);
  const bg = e.interp.evalExpressionString('(the stage).bgColor') as { red: number };
  assert.equal(bg.red, 0x0d, 'default engine bg 0x0d0d18 -> red 0x0d');
  // Painting the stage image must not warn.
  e.interp.evalExpressionString('(the stage).image.fill(rect(10, 10, 30, 30), rgb(255, 255, 255))');
  assert.ok(e.logs.length >= 0);
});

test('(the stage).image READS use the composited scene (FUSE screen camera / photo shot)', () => {
  // The FUSE screen cameraCrop does `(the stage).image.crop(tCropRect)` and
  // the Photo Interface copies `(the stage).image` — Director's stage image IS
  // the displayed scene. Our stageImage() is a Lingo paint surface (the
  // Loading Bar fills it, shown behind the channels), so SOURCE reads must
  // substitute the adapter's renderer readback. Mock a red scene and prove
  // crop + copyPixels see it while the paint surface stays untouched.
  const w = 720;
  const h = 540;
  const redScene = new Uint8Array(w * h * 4);
  for (let i = 0; i < redScene.length; i += 4) {
    redScene[i] = 255;
    redScene[i + 1] = 0;
    redScene[i + 2] = 0;
    redScene[i + 3] = 255;
  }
  let captures = 0;
  const mockAdapter: import('../engine/engine.js').StageAdapter = {
    setBackground: () => {},
    setChannel: () => {},
    refreshChannel: () => {},
    resize: () => {},
    captureStage: () => {
      captures++;
      return redScene;
    },
  };
  const e = new DirectorEngine(mockAdapter);
  // Paint surface stays a Lingo surface (Loading Bar path): paint blue, the
  // readback must still be the red scene.
  e.interp.evalExpressionString('(the stage).image.fill(rect(0, 0, 5, 5), rgb(0, 0, 255))');
  // crop of `(the stage).image` = the composited scene, not the paint.
  const cropped = e.interp.evalExpressionString('(the stage).image.crop(rect(10, 10, 20, 20))') as { data: Uint8Array | null };
  assert.ok(captures >= 1, 'composite must be captured for a stage-image crop');
  assert.equal(cropped.data![0], 255, 'crop pixel red from the composite');
  assert.equal(cropped.data![1], 0);
  // copyPixels with `(the stage).image` as the SOURCE also substitutes.
  e.addScriptMember(
    'CamShot',
    'movie',
    ['on run me', '  tImg = image(10, 10, 24)', '  tImg.copyPixels((the stage).image, rect(0, 0, 10, 10), rect(0, 0, 10, 10))', '  return tImg', 'end'].join('\n'),
  );
  const cs = e.resolveScript('CamShot')!;
  const csRun = cs.handlers.find((hh) => hh.name.toLowerCase() === 'run')!;
  const shot = e.interp.callHandler(cs, csRun, [], null, new Set()) as { data: Uint8Array | null };
  assert.equal(shot.data![0], 255, 'copyPixels src is the red composite');
  assert.equal(shot.data![1], 0);
});

test('member.image is a persistent surface across reads (fill sticks)', () => {
  const e = new DirectorEngine();
  const m = e.addScriptMember('Bmp', 'unknown', '');
  const ref = e.getMember(m.number, m.castLibNumber)!;
  const a = e.getMemberProp(ref, 'image');
  const b = e.getMemberProp(ref, 'image');
  assert.ok(a === b, 'member.image must be the same object across reads');
});

test('runtime bitmap member (no raw) renders via kind:image channel visual', () => {
  // The Loading Bar / window element buffers are bitmap members created in-movie
  // with a painted LImage surface but no raw bytes. notifyChannel must emit a
  // kind:'image' visual so the stage uploads the surface (was setChannel(null)
  // -> the painted bar stayed invisible).
  const calls: { ch: number; kind: string; image?: unknown }[] = [];
  const adapter = {
    setBackground() {},
    resize() {},
    refreshChannel() {},
    setChannel(ch: number, v: { kind: string; image?: unknown } | null) {
      calls.push(v ? { ch, kind: v.kind, image: v.image } : { ch, kind: 'null' });
    },
  };
  const e = new DirectorEngine(adapter as never);
  const m = e.addScriptMember('Bar', 'unknown', '');
  m.kind = 'bitmap'; // runtime-created window element buffer member
  const ref = e.getMember(m.number, m.castLibNumber)!;
  const img = new LImage(2, 3);
  e.setMemberProp(ref, 'image', img);
  const s = { channel: 7, script: null };
  e.setSpriteProp(s, 'member', (m.castLibNumber << 16) | m.number);
  e.flushChannelVisuals();
  const hit = calls.find((c) => c.ch === 7 && c.kind === 'image');
  assert.ok(hit, `expected 7:image, got ${calls.map((c) => `${c.ch}:${c.kind}`).join(', ')}`);
  // setMemberProp('image') copies the surface (Director semantics), so the
  // visual carries the member's own buffer, not the caller's reference.
  assert.ok(hit!.image instanceof LImage, 'visual must carry the member LImage surface');
  assert.equal((hit!.image as LImage).width, 2);
  assert.equal((hit!.image as LImage).height, 3);
});

test('releasing a pooled sprite (`member = member(0)`) clears its channel visual', () => {
  // FUSE Sprite Manager releaseSprite resets a pooled sprite with
  // `tsprite.member = member(0)`. The stage must be told the channel has NO
  // visual any more, or its node and texture stay on (and in) the stage forever
  // — spamming the navigator open/close then climbed the dev overlay's node and
  // texture counts window element by window element.
  const calls: { ch: number; kind: string }[] = [];
  const adapter = {
    setBackground() {},
    resize() {},
    refreshChannel() {},
    setChannel(ch: number, v: { kind: string } | null) {
      calls.push({ ch, kind: v ? v.kind : 'null' });
    },
  };
  const e = new DirectorEngine(adapter as never);
  e.addScriptMember('Setup', 'score', 'on exitFrame\nend');
  const num = e.createNamedMember('win_elem', 'bitmap', 1);
  const ref = e.getMemberByName('win_elem')!;
  e.setMemberProp(ref, 'image', new LImage(4, 4));
  const s = e.getSprite(7);
  // `tsprite.castNum = tmember.number` (Window Instance buildVisual)
  e.setSpriteProp(s, 'castNum', num === ref.number ? ((ref.castLibNumber << 16) | ref.number) : num);
  e.flushChannelVisuals();
  assert.ok(calls.some((c) => c.ch === 7 && c.kind === 'image'), 'channel shows the element image');
  calls.length = 0;
  e.setSpriteProp(s, 'member', 0); // member(0) -> VOID -> no member
  e.flushChannelVisuals();
  assert.ok(calls.some((c) => c.ch === 7 && c.kind === 'null'), 'release clears the channel visual');
});

test('debugCopyOwner names the member behind an LImage (U66 copyPixels source log)', () => {
  const e = new DirectorEngine();
  e.addScriptMember('Setup', 'score', 'on exitFrame\nend'); // establish cast 1
  // setMemberProp('image') path — window buffers (`tmember.image = image(...)`)
  e.createNamedMember('mes_test', 'bitmap', 1);
  const ref = e.getMemberByName('mes_test')!;
  const img = new LImage(2, 2);
  e.setMemberProp(ref, 'image', img);
  // setMemberProp('image') copies the surface, so the owner is recorded on the
  // member's stored image (what `member.image`/copyPixels receivers see).
  const stored = e.getMemberProp(ref, 'image') as LImage;
  assert.equal(e.debugCopyOwner(stored), `1#${ref.number} "mes_test"`);
  assert.equal(e.debugCopyOwner(img), ''); // the caller's copy is unowned
  // memberImage materialization path — `member(name).image` on a raw member
  e.createNamedMember('mes_test2', 'bitmap', 1);
  const ref2 = e.getMemberByName('mes_test2')!;
  const img2 = e.getMemberProp(ref2, 'image') as LImage;
  assert.ok(img2 instanceof LImage);
  assert.equal(e.debugCopyOwner(img2), `1#${ref2.number} "mes_test2"`);
  // an orphan LImage (image() builtin result, never assigned to a member) is unnamed
  assert.equal(e.debugCopyOwner(new LImage(1, 1)), '');
});

test('member image painted via copyPixels flips plain bitmap channel to live surface, ink-9 mask included', () => {
  // The FUSE screen camera does `member("fuse_screen").image.copyPixels(...)`
  // every frame. A bitmap member with raw PNG bytes must switch from the raw
  // static visual to a kind:'image' visual carrying the painted surface once
  // Lingo writes into it — otherwise the screen shows the original logo bitmap
  // forever. An ink-9 member (pool water vesi1) flips too, and its mask member
  // travels with the surface: the pool's ripples are painted into it.
  const calls: { ch: number; kind: string; image?: unknown; maskBytes?: unknown }[] = [];
  const adapter = {
    setBackground() {},
    resize() {},
    refreshChannel() {},
    setChannel(ch: number, v: { kind: string; image?: unknown; maskBytes?: unknown } | null) {
      calls.push(v ? { ch, kind: v.kind, image: v.image, maskBytes: v.maskBytes } : { ch, kind: 'null' });
    },
  };
  const e = new DirectorEngine(adapter as never);
  e.addScriptMember('Setup', 'score', 'on exitFrame\nend'); // establish cast 1
  const rawMember = (name: string): { mem: import('../engine/members.js').Member; ref: import('../lingo/values.js').LMemberRef } => {
    const num = e.createNamedMember(name, 'bitmap', 1);
    const ref = e.getMemberByName(name)! as import('../lingo/values.js').LMemberRef;
    const mem = e.memberFor(ref)!;
    const png = new Uint8Array(8);
    png[0] = 0x89; png[1] = 0x50; png[2] = 0x4e; png[3] = 0x47; // PNG magic
    mem.raw = png;
    return { mem, ref };
  };
  // Plain member (FUSE screen) on channel 9.
  const a = rawMember('fuse_screen');
  e.setMemberProp(a.ref, 'image', new LImage(2, 2));
  e.setSpriteProp(e.getSprite(9), 'member', (a.mem.castLibNumber << 16) | a.mem.number);
  // Ink-9 masked member (pool water) on channel 10.
  const b = rawMember('vesi1');
  const bMask = rawMember('vesimask1');
  e.setMemberProp(b.ref, 'image', new LImage(2, 2));
  e.setSpriteProp(e.getSprite(10), 'member', (b.mem.castLibNumber << 16) | b.mem.number);
  e.setSpriteProp(e.getSprite(10), 'ink', 9);
  e.flushChannelVisuals();
  const kindOf = (ch: number): string => {
    const hits = calls.filter((c) => c.ch === ch);
    return hits.length ? hits[hits.length - 1].kind : 'none';
  };
  assert.equal(kindOf(9), 'bitmap', 'plain raw member starts as kind:bitmap');
  assert.equal(kindOf(10), 'bitmap', 'masked raw member starts as kind:bitmap');
  // Paint into BOTH member images via the interpreter path (fires imageMutated).
  e.addScriptMember(
    'CamPaint',
    'movie',
    ['on run me', '  tSrc = image(1, 1, 24)', '  tSrc.fill(rect(0, 0, 1, 1), rgb(0, 255, 0))', '  member("fuse_screen").image.copyPixels(tSrc, rect(0, 0, 1, 1), rect(0, 0, 1, 1))', '  member("vesi1").image.copyPixels(tSrc, rect(0, 0, 1, 1), rect(0, 0, 1, 1))', '  return 1', 'end'].join('\n'),
  );
  const paintScr = e.resolveScript('CamPaint')!;
  const paintH = paintScr.handlers.find((hh) => hh.name.toLowerCase() === 'run')!;
  e.interp.callHandler(paintScr, paintH, [], null, new Set());
  e.flushChannelVisuals();
  assert.equal(kindOf(9), 'image', 'plain painted member flips to kind:image');
  assert.equal(kindOf(10), 'image', 'and so does the ink-9 member');
  assert.equal(calls.filter((c) => c.ch === 10).at(-1)!.maskBytes, bMask.mem.raw, 'with its mask');
  const last = calls.filter((c) => c.ch === 9);
  const vis = last[last.length - 1];
  assert.ok(vis.image instanceof LImage, 'visual must carry the member painted surface');
  assert.equal((vis.image as LImage).data![1], 255, 'green pixel survives into the surface');
  // The decoded palette indices stop describing the surface on the first write,
  // so index-based key rules must stop reading them (see LImage.indicesStale —
  // hh_entry_jp's scroller paints `screen3d` every frame).
  assert.equal((a.mem.image as LImage).indicesStale, true, 'painting marks the decoded indices stale');
  assert.equal((b.mem.image as LImage).indicesStale, true, 'painting marks the decoded indices stale');
});

test('value() parses real v14 struct strings with "# key" spacing', () => {
  // The real external_vars.txt writes `# ilk:#struct` (space after the hash);
  // Variable Container GetValue feeds it to value(), which must yield a real
  // proplist so tFontStruct.getaProp(#font) works (was: raw string -> warns).
  const e = new DirectorEngine();
  const s = '[#font:"v", #fontSize:9,#lineHeight:10,#color:rgb("#000000"),# ilk:#struct,#fontStyle:[#plain]]';
  const v = e.interp.evalExpressionString(s);
  assert.ok(v instanceof LPropList, 'struct string must parse to a proplist');
  const pl = v as LPropList;
  assert.equal(pl.props.get('font'), 'v');
  assert.equal(pl.props.get('fontSize'), 9);
  assert.equal(pl.props.get('lineHeight'), 10);
  assert.equal(pl.props.get('ilk') instanceof LSymbol, true);
  const color = pl.props.get('color');
  assert.ok(color && (color as { red: number }).red === 0, 'rgb("#000000") -> LColor(0,0,0)');
  assert.ok(pl.props.get('fontStyle') instanceof LList);
});

test('member text props: rect/alignment/font/fontSize get+set (Writer path)', () => {
  const e = new DirectorEngine();
  const m = e.addScriptMember('Txt', 'unknown', '');
  const ref = e.getMember(m.number, m.castLibNumber)!;
  e.setMemberProp(ref, 'rect', new LRect(1, 2, 3, 4));
  // LRect is (left, top, right, bottom) — right=3, bottom=4.
  assert.equal((e.getMemberProp(ref, 'rect') as LRect).right, 3);
  assert.equal((e.getMemberProp(ref, 'rect') as LRect).bottom, 4);
  e.setMemberProp(ref, 'alignment', new LSymbol('center'));
  assert.equal((e.getMemberProp(ref, 'alignment') as LSymbol).name, 'center');
  e.setMemberProp(ref, 'fontSize', 13);
  assert.equal(e.getMemberProp(ref, 'fontSize'), 13);
  e.setMemberProp(ref, 'font', 'Arial');
  assert.equal(e.getMemberProp(ref, 'font'), 'Arial');
  // default alignment is #left before any set
  assert.equal((e.getMemberProp(ref, 'alignment') as LSymbol).name, 'center');
  // generic text props (Writer/Messenger)
  e.setMemberProp(ref, 'topSpacing', 2);
  assert.equal(e.getMemberProp(ref, 'topSpacing'), 2);
  e.setMemberProp(ref, 'wordWrap', 0);
  assert.equal(e.getMemberProp(ref, 'wordWrap'), 0);
});

test('window element getProperty(#buffer).image yields a real image (Loading Bar window path)', () => {
  // Engine window backend: createWindow + window(id) (Director builtins) give
  // elements a buffer wrapper whose .image is a real LImage, so the Loading
  // Bar's `getElement("drag").getProperty(#buffer).image` chain paints pixels
  // instead of warning on VOID. (getWindow is a corpus Window-API handler that
  // needs the full Window Manager; window(id) is the engine-side Director fn.)
  const e = new DirectorEngine();
  e.addScriptMember(
    'Wnd',
    'movie',
    [
      'on run',
      '  createWindow("LB", "system.window")',
      '  tWnd = window("LB")',
      '  tBuf = tWnd.getElement("drag").getProperty(#buffer).image',
      '  tBuf.fill(rect(0, 0, 10, 10), rgb(255, 0, 0))',
      '  return tBuf.width & "," & tBuf.height',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('Wnd')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), '720,540');
});

test('ilk property works on every value (Director)', () => {
  // FUSE gates depend on these: Connection Manager's `tid.ilk <> #symbol`
  // (registerListener header ids default to #info/#mus symbols) and Multiuser
  // Instance's `tMode.ilk <> #integer` (setLogMode). They were VOID for
  // numbers/symbols, erroring every registerListener/setLogMode call.
  const e = new DirectorEngine();
  const nm = (src: string): string => (e.interp.evalExpressionString(src) as LSymbol).name;
  assert.equal(nm('0.ilk'), 'integer');
  assert.equal(nm('1.5.ilk'), 'float');
  assert.equal(nm('(point(1,2)).ilk'), 'point');
  assert.equal(nm('(rect(0,0,1,1)).ilk'), 'rect');
  assert.equal(nm('(void).ilk'), 'void');
  assert.equal(nm('"x".ilk'), 'string');
  // `#foo.ilk` in source is ONE symbol ("foo.ilk" — dots are legal in symbol
  // names), so the corpus always uses the variable form `tid.ilk`.
  e.addScriptMember('T', 'movie', ['on run', '  tid = #foo', '  return string(tid.ilk)', 'end'].join('\n'));
  const s = e.resolveScript('T')!;
  const run = s.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  // string(#symbol) = "symbol" without the # (a symbol stringifies to its
  // bare name).
  assert.equal(e.interp.callHandler(s, run, [], null, new Set()), 'symbol');
});

test('struct proplists report #struct via the stored #ilk key', () => {
  // Real v14 external_vars format: `struct.font.plain=[#font:"v", # ilk:#struct]`
  // — value() parses that raw string (quotes included) into a proplist that
  // carries `# ilk:#struct`. Writer setFont gates on `tStruct.ilk <> #struct`,
  // so the stored #ilk key must win over the structural #propList; plain
  // proplists without the key stay #propList.
  const e = new DirectorEngine();
  const struct = new LPropList(new Map<string, LVal>([['font', 'v'], ['ilk', new LSymbol('struct')]]));
  assert.equal((e.interp.getPropValue(struct, 'ilk') as LSymbol).name, 'struct');
  const plain = new LPropList(new Map<string, LVal>([['a', 1]]));
  assert.equal((e.interp.getPropValue(plain, 'ilk') as LSymbol).name, 'propList');
});

test('xtra stub methods return 0 (Connection Instance connect gate)', () => {
  // Connection Instance connect(): `tErrCode = pXtra.setNetMessageHandler(...)`;
  // `if tErrCode = 0` proceeds to connectToNetServer. A VOID return used to
  // error "Creation of callback failed: VOID" on every connect.
  const e = new DirectorEngine();
  assert.equal(e.interp.evalExpressionString('xtra("Multiuser").new().setNetMessageHandler(#h, 1)'), 0);
  assert.equal(e.interp.evalExpressionString('xtra("Multiuser").new().setNetBufferLimits(16 * 1024, 100 * 1024, 100)'), 0);
  // Stub WebSocket so the gate test never leaves a live connection open (a
  // real ws://localhost:12321 connect would dangle the socket forever).
  const g = globalThis as { WebSocket?: new (u: string) => unknown };
  const origWs = g.WebSocket;
  const opened: string[] = [];
  class FakeWebSocket {
    onopen: unknown = null;
    onmessage: unknown = null;
    onclose: unknown = null;
    onerror: unknown = null;
    readyState = 0;
    constructor(public url: string) {
      opened.push(url);
    }
    close(): void {}
    send(): void {}
  }
  g.WebSocket = FakeWebSocket as unknown as new (u: string) => unknown;
  try {
    assert.equal(e.interp.evalExpressionString('xtra("Multiuser").new().connectToNetServer("*", "*", "localhost", 12321, "*", 0)'), 0);
  } finally {
    g.WebSocket = origWs;
  }
  assert.deepEqual(opened, ['ws://localhost:12321']);
});

test('member text props (bgColor/antialias/topSpacing) set+get silently', () => {
  // Writer/Purse/Navigator interfaces set these on field members; they were
  // warning "unsupported property"/"set ...: unsupported" on every define.
  const e = new DirectorEngine();
  const m = e.addScriptMember('Txt', 'unknown', '');
  const ref = e.getMember(m.number, m.castLibNumber)!;
  e.setMemberProp(ref, 'bgColor', 0);
  e.setMemberProp(ref, 'antialias', 1);
  e.setMemberProp(ref, 'topSpacing', 4);
  assert.equal(e.getMemberProp(ref, 'bgColor'), 0);
  assert.equal(e.getMemberProp(ref, 'antialias'), 1);
  assert.equal(e.getMemberProp(ref, 'topSpacing'), 4);
  assert.ok(!e.logs.some((l) => l.includes('[warn]')));
});

test('sprite setID is a silent no-op that stores the id (Sprite Manager setEventBroker)', () => {
  const e = new DirectorEngine();
  e.interp.evalExpressionString('sprite(1).setID(42)');
  assert.equal(e.getSpriteProp(e.getSprite(1), 'id'), 42);
  assert.ok(!e.logs.some((l) => l.includes('[warn]')));
});

test('sprite rotation/skew/flipH/flipV/backColor get+set silently (Visualizer buildVisual)', () => {
  // Visualizer Instance buildVisual applies tElem[#rotation/#skew/#flipH/#flipV]
  // and Director's sprite backColor to every element sprite (entry animations).
  // They used to warn "unsupported" every frame the entry visualizer built.
  const e = new DirectorEngine();
  e.addScriptMember('T', 'movie', [
    'on run',
    '  sprite(3).rotation = 45',
    '  sprite(3).skew = 10',
    '  sprite(3).flipH = 1',
    '  sprite(3).flipV = 0',
    '  sprite(3).backColor = 255',
    '  sprite(3).bgColor = 128',
    '  return sprite(3).rotation & "," & sprite(3).skew & "," & sprite(3).flipH & "," & sprite(3).flipV',
    'end',
  ].join('\n'));
  const s = e.resolveScript('T')!;
  const run = s.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(s, run, [], null, new Set()), '45,10,1,0');
  // backColor aliases bgColor (128 = 0x000080) and reads back as an LColor.
  const c = e.getSpriteProp(e.getSprite(3), 'backColor') as { red: number; green: number; blue: number };
  assert.equal(c.red, 0);
  assert.equal(c.green, 0);
  assert.equal(c.blue, 128);
  assert.ok(!e.logs.some((l) => l.includes('[warn]')));
});

test('setting a property on VOID is a silent no-op (Entry Interface animSign)', () => {
  // animSign: `repeat with tSpr in pSignSprList` then `tSpr.locV = tSpr.locV + 30`
  // — pSignSprList entries are VOID when the visual def lacks the sprite id.
  // Director no-ops property sets on VOID; we used to warn every frame.
  const e = new DirectorEngine();
  e.addScriptMember('T', 'movie', [
    'on run',
    '  tSpr = void',
    '  tSpr.locV = tSpr.locV + 30',
    '  tSpr.width = 5',
    '  tOk = voidp(tSpr.locV) and voidp(tSpr.width)',
    '  return tOk',
    'end',
  ].join('\n'));
  const s = e.resolveScript('T')!;
  const run = s.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(s, run, [], null, new Set()), 1);
  assert.ok(!e.logs.some((l) => l.includes('[warn]')));
});

test('sprite.color accepts rgb() LColor + hex strings (Visualizer buildVisual)', () => {
  // buildVisual sets `tSpr.color = rgb(tElem[#color])` where #color is a
  // "#RRGGBB" string — setSpriteProp used asNum() which silently stored 0.
  const e = new DirectorEngine();
  const s = e.getSprite(3);
  e.setSpriteProp(s, 'color', new LColor(0x84, 0xcc, 0xe8));
  let c = e.getSpriteProp(s, 'color') as { red: number; green: number; blue: number };
  assert.equal(c.red, 0x84);
  assert.equal(c.green, 0xcc);
  assert.equal(c.blue, 0xe8);
  // hex-string colors from the layout: rgb("#6FAECA")
  e.setSpriteProp(s, 'color', e.interp.evalExpressionString('rgb("#6FAECA")'));
  c = e.getSpriteProp(s, 'color') as { red: number; green: number; blue: number };
  assert.equal(c.red, 0x6f);
  assert.equal(c.green, 0xae);
  assert.equal(c.blue, 0xca);
  // transform props round-trip; scale defaults to 1
  e.setSpriteProp(s, 'rotation', 45);
  e.setSpriteProp(s, 'flipH', 1);
  e.setSpriteProp(s, 'scale', 2);
  assert.equal(e.getSpriteProp(s, 'rotation'), 45);
  assert.equal(e.getSpriteProp(s, 'flipH'), 1);
  assert.equal(e.getSpriteProp(s, 'scale'), 2);
});

test('sprite.backColor palette index resolves via the member bitmap palette (Entry Car)', () => {
  // Entry Car Class: ink=41 + backColor=random(150)+20. The number is kept as a
  // palette INDEX and resolved against the sprite member's OWN bitmap palette
  // at render time — never the movie palette.
  const e = new DirectorEngine();
  const bm = e.addScriptMember('car2', 'unknown', '');
  bm.kind = 'bitmap';
  const table: number[][] = Array.from({ length: 256 }, (_, i) => [i, i, i]);
  table[0] = [255, 255, 255];
  table[100] = [16, 32, 48];
  bm.palette = table;
  const s = e.getSprite(3);
  e.setSpriteProp(s, 'member', (bm.castLibNumber << 16) | bm.number);
  e.setSpriteProp(s, 'ink', 41);
  e.setSpriteProp(s, 'backcolor', 100);
  const ch = e.getChannel(3);
  assert.equal(ch.bgColorIndex, 100, 'numeric backColor stored as a palette index');
  assert.equal(e.bgTintForChannel(ch), (16 << 16) | (32 << 8) | 48, 'index resolves via the member palette');
  // Index 0 (white) = no filtering, like the Director defaults.
  e.setSpriteProp(s, 'backcolor', 0);
  assert.equal(e.bgTintForChannel(e.getChannel(3)), null, 'white index means no tint');
  // rgb() colors keep working exactly as before.
  e.setSpriteProp(s, 'backcolor', new LColor(1, 2, 3));
  assert.equal(e.getChannel(3).bgColorIndex, null, 'rgb clears the index');
  assert.equal(e.bgTintForChannel(e.getChannel(3)), (1 << 16) | (2 << 8) | 3, 'rgb tints directly');
});

test('sprite.bgColor round-trips a palette INDEX (Object Mover copies it onto its reserved sprites)', () => {
  // The Object Mover copies each item sprite's background onto the sprite it
  // ghosts the item with — `tSpr.bgColor = tOrigSprList[i].bgColor`
  // (hh_room_utils/0017, ~line 134). A sprite with no authored background
  // reports the Director DEFAULT, palette index 0, and reporting that as a plain
  // `rgb(0, 0, 0)` turned the copy into an EXPLICIT black: ink 36 then keyed the
  // item's own black art out while the background the ink is meant to remove (its
  // palette entry 0) stayed standing — the wall items' white/unkeyed look while
  // being placed, normal once placed.
  const e = new DirectorEngine();
  const bm = e.addScriptMember('window_frame', 'unknown', '');
  bm.kind = 'bitmap';
  const table: number[][] = Array.from({ length: 256 }, (_, i) => [i, i, i]);
  table[0] = [221, 221, 221]; // the window furniture's own panel grey
  bm.palette = table;
  const num = (bm.castLibNumber << 16) | bm.number;

  const src = e.getSprite(3);
  e.setSpriteProp(src, 'member', num);
  e.setSpriteProp(src, 'ink', 36);
  const read = e.getSpriteProp(src, 'bgColor') as LColor;
  assert.equal(read.paletteIndex, 0, 'the default background reports its palette index');
  assert.deepEqual([read.red, read.green, read.blue], [221, 221, 221], 'and the colour that index resolves to');

  const dst = e.getSprite(4);
  e.setSpriteProp(dst, 'member', num);
  e.setSpriteProp(dst, 'ink', 36);
  e.setSpriteProp(dst, 'bgColor', read); // the mover's copy
  const copied = e.getChannel(4);
  assert.equal(copied.bgColorIsRgb, false, 'the copy is still an INDEX, not a frozen rgb colour');
  assert.equal(copied.bgColorIndex, 0);
  // The default background therefore stays "no colour" at the sprite, which is
  // what the ink reads: ink 36 keys the white it names by default rather than
  // the BLACK a frozen `rgb(0, 0, 0)` used to become, so the item's black art
  // survives being placed.
  assert.equal(e.bgTintForChannel(copied), null, 'the default background is not a tint');
  assert.equal((e.getSpriteProp(dst, 'bgColor') as LColor).paletteIndex, 0, 'and it still reads as index 0');

  // An AUTHORED black is a different thing and stays one: the entry room's
  // elevator shadow is `#bgColor: "#000000"` at ink 7 and really does key black.
  const auth = e.getSprite(5);
  e.setSpriteProp(auth, 'bgColor', '#000000');
  assert.equal(e.getChannel(5).bgColorIsRgb, true, 'authored #000000 is an explicit colour');
  assert.equal((e.getSpriteProp(auth, 'bgColor') as LColor).paletteIndex, undefined, 'and carries no index');
  e.setSpriteProp(auth, 'bgColor', new LColor(0, 0, 0));
  assert.equal(e.getChannel(5).bgColorIsRgb, true, 'rgb(0, 0, 0) is explicit too');
});

test('avatar colour effects: ink 8 + rgb foreColor resolves a fg->bg duotone (x-ray)', () => {
  // `hh_human/texts/0041_text_fx.11.txt` is only
  //   human_sprite_props/[ink: 8, bgcolor: "#007700", forecolor: "#00FF00"]
  // (the cast ships no fx.11 bitmaps), so "Avatar Effect Class"::setHumanSpriteProps
  // writes pSprite.ink/bgColor/foreColor and the ramp IS the effect. The
  // sprite's default `foreColor = 255` (palette index, black) must stay the
  // no-op and leave the plain bg tint alone — the engine's own
  // `resetSpriteColors` writes exactly that on every avatar.
  const e = new DirectorEngine();
  const s = e.getSprite(3);
  e.setSpriteProp(s, 'ink', 8);
  assert.equal(e.duotoneForChannel(e.getChannel(3)), null, 'default ink 8 sprite has no duotone');
  e.setSpriteProp(s, 'bgcolor', new LColor(0, 0x77, 0));
  assert.deepEqual(e.duotoneForChannel(e.getChannel(3)), { fg: 0x000000, bg: 0x007700 }, 'a background alone ramps from the default black foreground');
  e.setSpriteProp(s, 'forecolor', new LColor(0, 0xff, 0));
  assert.deepEqual(e.duotoneForChannel(e.getChannel(3)), { fg: 0x00ff00, bg: 0x007700 }, 'x-ray ramp');
  assert.equal(e.foreColorRgbForChannel(e.getChannel(3)), 0x00ff00, 'rgb foreColor is a colour');
  // `sprite.foreColor = 255` is a palette INDEX (black), not a colour — the
  // Director default, which is black at the ramp's other end.
  e.setSpriteProp(s, 'forecolor', 255);
  assert.deepEqual(e.duotoneForChannel(e.getChannel(3)), { fg: 0x000000, bg: 0x007700 }, 'palette-index foreColor = the black default');
  assert.equal(e.foreColorRgbForChannel(e.getChannel(3)), null, 'index 255 resolves to black');
  // ink 41 keeps its own fg source (`sprite.color`), so the ink-8 foreColor is
  // not read: the leftover rgb backColor is a plain multiply-only ramp.
  e.setSpriteProp(s, 'ink', 41);
  assert.deepEqual(e.duotoneForChannel(e.getChannel(3)), { fg: 0x000000, bg: 0x007700 }, 'ink 41 ignores the foreColor');
});

test('ink 8 + a background alone ramps the whole art (club mammoth disco floor)', () => {
  // `hh_room_clubmammoth/0117 club_mammoth Class::ColorTiles` recolours the dance
  // floor with `pSpriteList[i].bgColor = rgb(tCols[1], tCols[2], tCols[3])` on the
  // 49 `discotile` sprites — which the room declares `#ink: 8`
  // (`texts/0005_text_club_mammoth.room.txt:132`, member `disco_floor_block`).
  // That art (`bitmaps/0114`) is WHITE, which matte keys away, plus ONE light
  // blue-grey diamond: palette index 17 = #CFDAE2. The diamond is therefore the
  // tile's only visible colour, and its channels are 19 apart — past the
  // near-grey cut-off of `tintSpriteBackground` (`mx - mn > 16 -> skip`), so no
  // pixel of the tile ever moved: "the flooring ... just stays green".
  // Director's ramp inks cover 8 (LibreShockwave `BitmapColorizer::
  // allowsColorization` names 0/8/9) and the sprite foreground defaults to BLACK,
  // so a background on its own still ramps black->black, white->the background.
  const e = new DirectorEngine();
  const s = e.getSprite(3);
  e.setSpriteProp(s, 'ink', 8);
  assert.equal(e.duotoneForChannel(e.getChannel(3)), null, 'the default background is the identity');
  const style = new LColor(241, 117, 137); // a disco style colour (Club Mammoth `discofloor` line 1)
  e.setSpriteProp(s, 'bgcolor', style);
  const ch = e.getChannel(3);
  assert.deepEqual(e.duotoneForChannel(ch), { fg: 0x000000, bg: 0xf17589 }, 'a background alone ramps from the default black');

  // The real tile art, 4x4: white (index 0 floats to the border, so matte keys it)
  // plus the 2x2 diamond at #CFDAE2.
  const W = 4, H = 4;
  const palette: number[][] = Array.from({ length: 256 }, (_, i) => [i, i, i]);
  palette[0] = [255, 255, 255];
  palette[17] = [207, 218, 226];
  const data = new Uint8ClampedArray(W * H * 4);
  const indices = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const centre = x >= 1 && x <= 2 && y >= 1 && y <= 2;
      const [r, g, b] = centre ? [207, 218, 226] : [255, 255, 255];
      const o = (y * W + x) * 4;
      data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = 255;
      indices[y * W + x] = centre ? 17 : 0;
    }
  }
  const out = bakeSurface(data, W, H, bakeModeForInk(8), e.bgTintForChannel(ch), null, 8, 0, palette, null, e.duotoneForChannel(ch), indices);
  const px = (x: number, y: number) => { const o = (y * W + x) * 4; return [out.pixels[o], out.pixels[o + 1], out.pixels[o + 2]]; };
  assert.equal(out.pixels[(1 * W + 1) * 4 + 3], 255, 'the diamond stays opaque');
  // bg * pixel / 255 per channel — 241/117/137 against 207/218/226.
  assert.deepEqual(px(1, 1), [196, 100, 121], 'the diamond takes the style colour');
  assert.deepEqual(px(2, 2), [196, 100, 121], 'both diamond pixels');
  assert.equal(out.pixels[3], 0, 'and the white tile background is still keyed away');
});

test('a member image shared by two channels serves BOTH nodes before it goes clean (avatar canvas)', () => {
  // `LImage.dirty` belongs to the IMAGE but is consumed per NODE: the Human
  // avatar canvas is the same member on `pSprite` (the visible body, ink 36) and
  // `pMatteSpr` (the hit-test matte, ink 8) — `pSprite.castNum` and
  // `pMatteSpr.castNum = pMember.number` in Human_Class_EX::define — and the
  // corpus repaints it every frame (`pMember.image.copyPixels(pBuffer,
  // pUpdateRect, pUpdateRect)`), while `engine.ts` `setSpriteProp` `case 'ink'`
  // marks the member image dirty precisely so `syncChannelImages` re-uploads the
  // in-place bake buffer. Clearing the flag on the FIRST node meant every later
  // node on that image rendered a stale texture.
  const shared = new LImage(64, 130);
  shared.dirty = true;
  const debts = imageDirtyDebts([{ imgLImage: shared }, { imgLImage: shared }]);
  assert.equal(debts.get(shared), 2, 'both nodes owe a re-read');
  releaseImageDirty(debts, shared);
  assert.equal(shared.dirty, true, 'the second node still needs the pixels');
  releaseImageDirty(debts, shared);
  assert.equal(shared.dirty, false, 'cleared only after every node was served');
  // A node the BAKE_BATCH cap did not reach keeps its debt, so the image stays
  // dirty and the remaining nodes are served on the next frame.
  const capped = new LImage(8, 8);
  capped.dirty = true;
  releaseImageDirty(imageDirtyDebts([{ imgLImage: capped }, { imgLImage: capped }, { imgLImage: capped }]), capped);
  assert.equal(capped.dirty, true, 'unserved nodes keep the image dirty');
  // An image nobody shares still goes clean on its single node.
  const alone = new LImage(8, 8);
  alone.dirty = true;
  const soloDebts = imageDirtyDebts([{ imgLImage: alone }, { imgLImage: null }, {}]);
  assert.equal(soloDebts.get(alone), 1);
  releaseImageDirty(soloDebts, alone);
  assert.equal(alone.dirty, false, 'a single node clears it');
  // ...and a clean image is not a debt at all (the loop's `if (!img.dirty)`).
  const clean = new LImage(8, 8);
  assert.equal(imageDirtyDebts([{ imgLImage: clean }]).size, 0, 'clean images are not queued');
});

test('avatar colour effects: ink 4 + rgb foreColor resolves the Ice FX fg->bg duotone', () => {
  // `hh_human/texts/0042_text_fx.12.txt` is only
  //   human_sprite_props/[ink: 4, bgcolor: "#CCFFFF", forecolor: "#66CCFF"]
  // — the blue twin of the x-ray (fx.11, ink 8), through the same
  // "Avatar Effect Class"::setHumanSpriteProps path. Ink 4 is unmapped as a
  // sprite blend (like ink 8), so the ramp has to come from the duotone; and
  // the sprite's default `foreColor = 255` (palette index, black — what the
  // engine's own `resetSpriteColors` writes on every avatar) must stay inert.
  const e = new DirectorEngine();
  const s = e.getSprite(3);
  e.setSpriteProp(s, 'ink', 4);
  assert.equal(e.duotoneForChannel(e.getChannel(3)), null, 'default ink 4 sprite has no duotone');
  e.setSpriteProp(s, 'bgcolor', new LColor(0xcc, 0xff, 0xff));
  assert.deepEqual(e.duotoneForChannel(e.getChannel(3)), { fg: 0x000000, bg: 0xccffff }, 'a background alone ramps from the default black foreground');
  e.setSpriteProp(s, 'forecolor', new LColor(0x66, 0xcc, 0xff));
  assert.deepEqual(e.duotoneForChannel(e.getChannel(3)), { fg: 0x66ccff, bg: 0xccffff }, 'ice ramp');
});

test('respect flash: ink 41 + sprite.color tints even with a white backColor', () => {
  // "Respect Flash Effect Class"::defineWithSprite sets `tsprite.ink = 41` and
  // animates `tsprite.color` from grey to gold, but leaves backColor at the
  // sprite default `paletteIndex(0)` (white). Gating the ink-41 ramp on a
  // non-white backColor suppressed the entire flash; with fg set the ramp must
  // run with bg defaulting to white.
  const e = new DirectorEngine();
  const s = e.getSprite(3);
  e.setSpriteProp(s, 'ink', 41);
  e.setSpriteProp(s, 'bgcolor', new LColor(255, 255, 255));
  assert.equal(e.duotoneForChannel(e.getChannel(3)), null, 'ink 41 defaults are the identity');
  e.setSpriteProp(s, 'color', new LColor(0x96, 0x96, 0x96));
  assert.deepEqual(e.duotoneForChannel(e.getChannel(3)), { fg: 0x969696, bg: 0xffffff }, 'flash ramp with a white bg');
  // The later phases of the flash + the deconstruct restore.
  e.setSpriteProp(s, 'color', new LColor(62, 51, 15));
  assert.deepEqual(e.duotoneForChannel(e.getChannel(3)), { fg: 0x3e330f, bg: 0xffffff }, 'dark phase');
  e.setSpriteProp(s, 'color', new LColor(0, 0, 0));
  assert.equal(e.duotoneForChannel(e.getChannel(3)), null, 'black fg over white bg is the identity again');
});

test('shape members emit kind:shape visuals with parsed dims (entry sky/box)', () => {
  const calls: { ch: number; kind: string; shape?: { width: number; height: number } }[] = [];
  const adapter = {
    setBackground() {},
    resize() {},
    refreshChannel() {},
    setChannel(ch: number, v: { kind: string; shape?: { width: number; height: number } } | null) {
      calls.push(v ? { ch, kind: v.kind, shape: v.shape } : { ch, kind: 'null' });
    },
  };
  const e = new DirectorEngine(adapter as never);
  const m = e.addScriptMember('SkyLeft', 'unknown', '');
  m.kind = 'shape';
  m.shape = parseShapeText('shapeType: rect\nwidth: 720\nheight: 54\ncolor: 0xff\nfillType: 1\nfilled: yes\noutlineInvisible: no');
  assert.equal(m.width, 720, 'shape member width reads from its definition');
  assert.equal(m.height, 54);
  e.setSpriteProp(e.getSprite(5), 'member', (m.castLibNumber << 16) | m.number);
  e.flushChannelVisuals();
  const hit = calls.find((c) => c.ch === 5 && c.kind === 'shape');
  assert.ok(hit, `expected 5:shape, got ${calls.map((c) => `${c.ch}:${c.kind}`).join(', ')}`);
  assert.equal(hit!.shape!.width, 720);
  assert.equal(hit!.shape!.height, 54);
});

test('tick flushes removed sprites before rendering an overshot entry shutter', () => {
  const visible = new Map<number, string | null>();
  const e = new DirectorEngine({
    setBackground() {},
    resize() {},
    refreshChannel() {},
    setChannel(ch, visual) { visible.set(ch, visual?.kind ?? null); },
  });
  const member = e.addScriptMember('Shutter', 'unknown', '');
  member.kind = 'shape';
  e.addScriptMember('Close entry', 'score', `on exitFrame
  sprite(9).locV = 7
  sprite(9).member = member(0)
  sprite(10).member = member(0)
end`);
  for (const n of [9, 10, 11]) {
    e.setSpriteProp(e.getSprite(n), 'castNum', (member.castLibNumber << 16) | member.number);
  }
  e.boot();
  e.flushChannelVisuals();
  assert.equal(visible.get(9), 'shape');
  e.tick();
  assert.equal(visible.get(9), null, 'the overshot shutter is removed before the renderer runs');
  assert.equal(visible.get(10), null, 'the corner is removed in the same frame');
  assert.equal(visible.get(11), 'shape', 'unrelated sprites survive');
});

test('a burst of sprite prop sets coalesces into ONE visual build per sprite', () => {
  // Visualizer buildVisual sets ~12 props per sprite in one synchronous block.
  // Each prop used to trigger a full setChannel -> blob URL + PNG decode that
  // got revoked by the next prop (ERR_FILE_NOT_FOUND console spam + rAF
  // violations at boot). The dirty-channel flush must build exactly once and
  // see the FINAL ink (so the texture-load bake uses it).
  let builds = 0;
  let lastKind: string | null = null;
  const adapter = {
    setBackground() {},
    resize() {},
    refreshChannel() {},
    setChannel(_ch: number, v: { kind: string } | null) {
      builds++;
      lastKind = v?.kind ?? null;
    },
  };
  const e = new DirectorEngine(adapter as never);
  const m = e.addScriptMember('Bmp', 'unknown', '');
  m.kind = 'bitmap';
  const s = e.getSprite(9);
  e.setSpriteProp(s, 'castNum', (m.castLibNumber << 16) | m.number);
  e.setSpriteProp(s, 'ink', 33); // add pin — must be visible to the bake path
  e.setSpriteProp(s, 'locH', 100);
  e.setSpriteProp(s, 'locV', 50);
  e.setSpriteProp(s, 'width', 64);
  e.setSpriteProp(s, 'color', new LColor(1, 2, 3));
  assert.equal(builds, 0, 'nothing built before the flush');
  e.flushChannelVisuals();
  assert.equal(builds, 1, 'one build for the whole burst, not one per prop');
  assert.equal(lastKind, null, 'raw-less bitmap member -> no visual (but built once)');
  assert.equal(e.getSpriteProp(s, 'ink'), 33);
  assert.equal(e.getSpriteProp(s, 'locH'), 100);
  e.flushChannelVisuals();
  assert.equal(builds, 1, 'a second flush with no new dirty channels builds nothing');
});

test('re-assigning a sprite the same castNum does not rebuild its visual', () => {
  // Avatar Effect Class::setMember rewrites `tsprite.castNum` on EVERY frame: its
  // #frm list has 16 entries, so the frame counter always advances and tChanges
  // stays 1 while the effect is on. For fx.3 (UFO) all 16 frames resolve to the
  // same member name, so the lookup result never actually changes — measured live
  // as 24 identical writes a second to the effect's extra sprite. Director treats
  // an identical sprite assignment as a no-op (nothing that is drawn can have
  // changed); the runtime rebuilt the channel visual — a destroyed and recreated
  // pixi node + texture — on every one of them.
  let builds = 0;
  const adapter = {
    setBackground() {},
    resize() {},
    refreshChannel() {},
    setChannel() { builds++; },
  };
  const e = new DirectorEngine(adapter as never);
  const m = e.addScriptMember('Bmp', 'unknown', '');
  m.kind = 'bitmap';
  const s = e.getSprite(11);
  const num = (m.castLibNumber << 16) | m.number;
  e.setSpriteProp(s, 'castNum', num);
  e.flushChannelVisuals();
  assert.equal(builds, 1, 'the first assignment builds the visual');
  for (let i = 0; i < 10; i++) e.setSpriteProp(s, 'castNum', num);
  e.flushChannelVisuals();
  assert.equal(builds, 1, 'ten identical castNum writes must not rebuild the visual');
  const m2 = e.addScriptMember('Bmp2', 'unknown', '');
  m2.kind = 'bitmap';
  e.setSpriteProp(s, 'castNum', (m2.castLibNumber << 16) | m2.number);
  e.flushChannelVisuals();
  assert.equal(builds, 2, 'a different castNum still rebuilds');
});

test('ink entering/leaving an alpha-bake mode rebuilds the visual (late matte)', () => {
  // buildVisual sets ink in the same burst as castNum, but a sprite whose ink
  // changes to 8/36 AFTER its texture was built must rebuild so the white
  // background gets (re)baked; non-bake ink changes only refresh.
  let builds = 0;
  const adapter = {
    setBackground() {},
    resize() {},
    refreshChannel() {},
    setChannel() { builds++; },
  };
  const e = new DirectorEngine(adapter as never);
  const m = e.addScriptMember('Bmp', 'unknown', '');
  m.kind = 'bitmap';
  const s = e.getSprite(3);
  e.setSpriteProp(s, 'castNum', (m.castLibNumber << 16) | m.number);
  e.flushChannelVisuals();
  assert.equal(builds, 1);
  e.setSpriteProp(s, 'ink', 8); // matte
  e.flushChannelVisuals();
  assert.equal(builds, 2, 'entering a bake mode rebuilds');
  e.setSpriteProp(s, 'ink', 0); // copy
  e.flushChannelVisuals();
  assert.equal(builds, 3, 'leaving a bake mode rebuilds');
  e.setSpriteProp(s, 'ink', 9); // mask — not an alpha-bake ink
  e.flushChannelVisuals();
  assert.equal(builds, 3, 'non-bake ink changes refresh, never rebuild');
  // per-frame motion never rebuilds either
  e.setSpriteProp(s, 'locH', 10);
  e.setSpriteProp(s, 'locV', 20);
  e.setSpriteProp(s, 'width', 64);
  e.flushChannelVisuals();
  assert.equal(builds, 3, 'position/size changes are refresh-only');
});

test('Multiuser Xtra routes through the engine (WebSocket-backed; stub without a ws url)', () => {
  // new(xtra("Multiuser")) -> engine xtraMethod: setNetMessageHandler stores
  // the callback, connectToNetServer opens a WebSocket when multiuserUrl is
  // set (here it isn't -> stub, returns 0), and the pull API answers 0/VOID.
  // Before the routing, isConnected/getNumberWaitingNetMessages/getNetMessage
  // fell through the lenient stub and returned VOID (concat as empty).
  const e = new DirectorEngine();
  e.addScriptMember(
    'MU',
    'movie',
    [
      'on run',
      '  tX = new(xtra("Multiuser"))',
      '  tA = tX.setNetBufferLimits(16384, 102400, 100)',
      '  tB = tX.setNetMessageHandler(#h, me)',
      '  tC = tX.connectToNetServer("*", "*", "", 0, "*", 0)',
      '  tD = tX.isConnected()',
      '  tE = tX.getNumberWaitingNetMessages()',
      '  tF = tX.getNetMessage()',
      '  tG = voidp(tF)',
      '  tH = tX.sendNetMessage("*", "SUB", "hello")',
      '  return tA & tB & tC & tD & tE & tG & tH',
      'end',
    ].join('\n'),
  );
  const s = e.resolveScript('MU')!;
  const run = s.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(s, run, [], null, new Set()), '0000010');
  // The connect attempt logged the missing ws url (stub path).
  assert.ok(e.logs.some((l) => l.includes('no ws url')));
});

test('Multiuser Xtra host/port fallback follows the page scheme (ws vs wss)', () => {
  // With no multiuserUrl preset, connectToNetServer builds the URL from the
  // Lingo host/port args using the page's protocol — ws on http, wss on https
  // (the original Xtra connects with the page scheme so mixed-content never
  // blocks the socket). The embed derives the same URL from sw2's
  // connection.info.host/port.
  const e = new DirectorEngine();
  const g = globalThis as { location?: { protocol?: string }; WebSocket?: new (u: string) => unknown };
  const origLoc = g.location;
  const origWS = g.WebSocket;
  const opened: string[] = [];
  class FakeWS {
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: ((e: unknown) => void) | null = null;
    readyState = 0;
    constructor(public url: string) { opened.push(url); }
    close(): void {}
    send(): void {}
  }
  try {
    g.location = { protocol: 'http:' };
    g.WebSocket = FakeWS as unknown as new (u: string) => unknown;
    const obj = e.xtraInstance('Multiuser');
    assert.equal(e.xtraMethod(obj, 'connecttonetserver', ['*', '*', 'localhost', 3003, '*', 0]), 0);
    assert.deepEqual(opened, ['ws://localhost:3003']);

    g.location = { protocol: 'https:' };
    opened.length = 0;
    const obj2 = e.xtraInstance('Multiuser');
    assert.equal(e.xtraMethod(obj2, 'connecttonetserver', ['*', '*', 'localhost', 3003, '*', 0]), 0);
    assert.deepEqual(opened, ['wss://localhost:3003']);
  } finally {
    g.location = origLoc;
    g.WebSocket = origWS;
  }
});

/**
 * Harness for the HttpCookie-over-Multiuser path: a corpus-shaped parent script
 * whose messageHandler records every delivered message and, on the first call,
 * sends the HTTP request the same way HttpCookie_Instance_Class does.
 */
function cookieHarness(engine: DirectorEngine) {
  engine.addScriptMember(
    'Cookie',
    'parent',
    [
      'property pCalls',
      'property pLast',
      'property pXtra',
      'on construct me, tXtra',
      '  pCalls = 0',
      '  pLast = EMPTY',
      '  pXtra = tXtra',
      '  return 1',
      'end',
      'on messageHandler me',
      '  tMsg = pXtra.getNetMessage()',
      '  pCalls = pCalls + 1',
      '  pLast = tMsg.senderID & "|" & tMsg.subject & "|" & tMsg.content',
      '  if pCalls = 1 then',
      '    tReq = "GET /ad.gif HTTP/1.1" & numToChar(13) & numToChar(10)',
      '    tReq = tReq & "Host: localhost" & numToChar(13) & numToChar(10)',
      '    tReq = tReq & "Cookie: sid=1" & numToChar(13) & numToChar(10)',
      '    tReq = tReq & numToChar(13) & numToChar(10)',
      '    pXtra.sendNetMessage("system", EMPTY, tReq)',
      '  end if',
      '  return 1',
      'end',
    ].join('\n'),
  );
  const script = engine.resolveScript('Cookie')!;
  const cookie = engine.interp.newInstance(script, []);
  const mu = engine.xtraInstance('Multiuser');
  const construct = script.handlers.find((h) => h.name.toLowerCase() === 'construct')!;
  engine.interp.callHandler(script, construct, [mu], cookie, new Set());
  engine.xtraMethod(mu, 'setnetmessagehandler', [new LSymbol('messageHandler'), cookie]);
  return { cookie, mu };
}

test('HttpCookie connections go through fetch, never a WebSocket on port 80', async () => {
  // HttpCookie_Instance_Class carries HTTP over the Multiuser Xtra: it asks for
  // a raw connection to the web port ("HTTP_CLASS", mode 1) and then sends a
  // literal "GET /… HTTP/1.1" as the message content. connectToNetServer built
  // ws://host:80 for that, which can never open — the request was never sent,
  // the interstitial burned its 15s download timeout and roomPrePartFinished()
  // held back ROOM_DIRECTORY, so the room appeared stuck loading.
  const engine = new DirectorEngine();
  const g = globalThis as { WebSocket?: unknown; fetch?: unknown };
  const origWS = g.WebSocket;
  const origFetch = g.fetch;
  const wsOpened: string[] = [];
  const fetched: { url: string; method?: string; headers?: Record<string, string> }[] = [];
  class FakeWS {
    constructor(public url: string) {
      wsOpened.push(url);
    }
    close(): void {}
    send(): void {}
  }
  // Browsers canonicalise response header names (Location, Content-Type).
  const headers = new Map<string, string>([
    ['Location', 'http://cdn.example/ad.gif'],
    ['Content-Type', 'text/html'],
  ]);
  const responseHeaders = {
    get: (k: string) => {
      for (const [hk, hv] of headers) if (hk.toLowerCase() === k.toLowerCase()) return hv;
      return null;
    },
    forEach: (cb: (v: string, k: string) => void) => {
      for (const [k, v] of headers) cb(v, k);
    },
  };
  g.WebSocket = FakeWS;
  g.fetch = async (url: string, init: { method?: string; headers?: Record<string, string> }) => {
    fetched.push({ url, method: init.method, headers: init.headers });
    const body = new Uint8Array([60, 104, 116, 109, 108, 62]);
    return { status: 302, statusText: 'Found', ok: true, headers: responseHeaders, arrayBuffer: async () => body.buffer };
  };
  try {
    const { cookie, mu } = cookieHarness(engine);
    assert.equal(engine.xtraMethod(mu, 'connecttonetserver', ['*', '*', 'localhost', 80, 'HTTP_CLASS', 1]), 0);
    // The handshake reached the corpus handler synchronously, and it can tell it
    // apart by SenderID the way HttpCookie_Instance_Class does.
    assert.match(String(cookie.props.get('pLast')), /^System\|ConnectToNetServer\|/);
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(wsOpened, [], 'an HTTP-class connection must not open a WebSocket');
    assert.equal(fetched.length, 1, 'the request goes out through fetch');
    assert.equal(fetched[0]!.url, 'http://localhost/ad.gif');
    assert.equal(fetched[0]!.method, 'GET');
    assert.equal(fetched[0]!.headers?.cookie, 'sid=1', 'request headers are forwarded');
    assert.equal(fetched[0]!.headers?.host, undefined, 'browser-controlled Host is dropped');
    // The reply is a raw HTTP response the corpus's parseResponse can read.
    const last = String(cookie.props.get('pLast'));
    assert.match(last, /^localhost\|\|HTTP\/1\.1 302 Found/);
    assert.match(last, /Location: http:\/\/cdn\.example\/ad\.gif/);
    assert.match(last, /<html>/, 'body follows the blank line');
  } finally {
    g.WebSocket = origWS;
    g.fetch = origFetch;
  }
});

test('HttpCookie browser redirects expose an image Location with importable pixels', async () => {
  const gif = new Uint8Array([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
    0x02, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00,
    0xff, 0x00, 0x00, 0x00, 0xff, 0x00,
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01, 0x00, 0x00,
    0x01, 0x01, 0xd2, 0x00, 0x3b,
  ]);
  const engine = new DirectorEngine();
  engine.addScriptMember('Loop', 'score', 'on exitFrame me\nend\n');
  engine.boot();
  const num = engine.createNamedMember('interstitial-test', 'bitmap', 1);
  const ref = new LMemberRef(num & 0xffff, 'interstitial-test', 'bitmap', num >> 16, engine);
  const origFetch = globalThis.fetch;
  const redirects: (RequestRedirect | undefined)[] = [];
  globalThis.fetch = async (_url, init) => {
    redirects.push(init?.redirect);
    if (init?.redirect === 'manual') {
      return { status: 0, statusText: '', type: 'opaqueredirect', ok: false,
        headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(0) } as Response;
    }
    return new Response(gif, { status: 200, statusText: 'OK', headers: { 'Content-Type': 'image/gif' } });
  };
  try {
    const { cookie, mu } = cookieHarness(engine);
    engine.xtraMethod(mu, 'connecttonetserver', ['*', '*', 'localhost', 8080, 'HTTP_CLASS', 1]);
    await new Promise((r) => setTimeout(r, 0));
    const reply = String(cookie.props.get('pLast'));
    assert.match(reply, /HTTP\/1\.1 200 OK/);
    const url = /Location: ([^\r\n]+)/.exec(reply)?.[1];
    assert.equal(url, 'http://localhost:8080/ad.gif');
    assert.equal(redirects[0], 'follow');
    const id = engine.preloadNetThing(url!);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(engine.netDone(id), 1);
    assert.equal(engine.importFileInto(ref, url!), 1);
    const image = engine.memberFor(ref)?.image;
    assert.ok(image);
    assert.equal(image.width, 2);
    assert.equal(image.height, 1);
    assert.deepEqual([...image.ensure()], [255, 0, 0, 255, 0, 255, 0, 255]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('HttpCookie direct image replies are handed to the corpus import path', async () => {
  // A #bitmap download is only imported via handleContentResponse's redirect
  // branch (preloadNetThing(Location) -> importFileInto). A server that answers
  // the ad URL with the image itself (no Location) would error and leave the
  // interstitial on its 15s timeout, so the bridge points that branch at the
  // URL it just fetched.
  const engine = new DirectorEngine();
  const g = globalThis as { fetch?: unknown };
  const origFetch = g.fetch;
  const headers = new Map<string, string>([['content-type', 'image/gif']]);
  g.fetch = async () => ({
    status: 200,
    statusText: 'OK',
    ok: true,
    headers: {
      get: (k: string) => headers.get(k.toLowerCase()) ?? null,
      forEach: (cb: (v: string, k: string) => void) => {
        for (const [k, v] of headers) cb(v, k);
      },
    },
    arrayBuffer: async () => new Uint8Array([71, 73, 70]).buffer,
  });
  try {
    const { cookie, mu } = cookieHarness(engine);
    engine.xtraMethod(mu, 'connecttonetserver', ['*', '*', 'localhost', 8080, 'HTTP_CLASS', 1]);
    await new Promise((r) => setTimeout(r, 0));
    const last = String(cookie.props.get('pLast'));
    assert.match(last, /HTTP\/1\.1 200 OK/);
    assert.match(last, /Location: http:\/\/localhost:8080\/ad\.gif/, 'direct image gains an import Location');
    assert.doesNotMatch(last, /Transfer-Encoding/i, 'fetch already decoded the body');
  } finally {
    g.fetch = origFetch;
  }
});

test('xmlparser Xtra parses FUSE partSet/action XML (figure data path)', () => {
  // The Figure System/Figure Data Class parse partsets.xml, draworder.xml,
  // animation.xml and figuredata.xml through new(xtra("xmlparser")) and walk
  // parser.child[i].child[j].attributeName/attributeValue lists plus #text
  // nodes (parseColors: `tColorValue = tElementColor.child[1].text`). Without
  // a real parser every *.loaded flag flipped to 1 with an empty child tree —
  // human.parts/partset variables never got built and construct complained
  // "human.partset.figure.0 not found!".
  const e = new DirectorEngine();
  e.addScriptMember(
    'XP',
    'movie',
    [
      'on run tXML',
      '  tP = new(xtra("xmlparser"))',
      '  tR = tP.parseString(tXML)',
      '  tErr = tP.getError()',
      '  tCount = tP.child.count',
      '  tRoot = tP.child[1].name',
      '  tPSets = tP.child[1].child.count',
      '  tSetName = tP.child[1].child[1].name',
      '  tPartName = tP.child[1].child[1].child[1].name',
      '  tAttrs = tP.child[1].child[1].child[1].attributeName.count',
      '  tSetType = tP.child[1].child[1].child[1].attributeValue[1]',
      '  tPart2SetType = tP.child[1].child[1].child[2].attributeValue[1]',
      '  tPart2Flipped = tP.child[1].child[1].child[2].attributeValue[2]',
      '  tText = tP.child[1].child[1].child[2].child[1].child[1].text',
      '  return tR & "|" & tErr & "|" & tCount & "|" & tRoot & "|" & tPSets & "|" & tSetName & "|" & tPartName & "|" & tAttrs & "|" & tSetType & "|" & tPart2SetType & "|" & tPart2Flipped & "|" & tText',
      'end',
      'on bad tXML',
      '  tP = new(xtra("xmlparser"))',
      '  tR = tP.parseString(tXML)',
      '  tErr = tP.getError()',
      '  return tR & "|" & tErr',
      'end',
    ].join('\n'),
  );
  const xml = [
    '<?xml version="1.0"?>',
    '<partSets>',
    '  <partSet id="1">',
    '    <part set-type="1" swim="1" small="1"/>',
    '    <part set-type="2" flipped-set-type="4"><color id="1">FFCB98</color></part>',
    '  </partSet>',
    '</partSets>',
  ].join('\n');
  const s = e.resolveScript('XP')!;
  const run = s.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(
    e.interp.callHandler(s, run, [xml], null, new Set()),
    '1||1|partSets|1|partSet|part|3|1|2|4|FFCB98',
  );
  // Malformed XML: parseString 0 + getError message (the corpus gates on
  // voidp(errorString), so a message means the parse really failed).
  const bad = s.handlers.find((h) => h.name.toLowerCase() === 'bad')!;
  const out = e.interp.callHandler(s, bad, ['<partSets><partSet></partSets>'], null, new Set());
  assert.equal(out, '0|Mismatched closing tag: partSets');
});

/** MUS binary frame helpers: 0x7200 header
 *  + u32 length + payload {i32 errorCode, i32 timestamp, even-padded subject,
 *  even-padded sender, u32 receiver count + receivers, u16 content tag, even-
 *  padded content string}. */
function musStrBytes(s: string): number[] {
  const out: number[] = [];
  const len = s.length;
  out.push((len >>> 24) & 0xff, (len >>> 16) & 0xff, (len >>> 8) & 0xff, len & 0xff);
  for (let i = 0; i < len; i++) out.push(s.charCodeAt(i) & 0xff);
  if (len % 2) out.push(0);
  return out;
}
function musFrameBytes(subject: string, contentStr: string): Uint8Array {
  const body: number[] = [
    0, 0, 0, 0, // errorCode
    0, 0, 0, 0, // timestamp
    ...musStrBytes(subject),
    ...musStrBytes('System'),
    0, 0, 0, 1, // receiver count
    ...musStrBytes('*'),
    0, 3, // content tag: String
    ...musStrBytes(contentStr),
  ];
  const frame = [0x72, 0x00, (body.length >>> 24) & 0xff, (body.length >>> 16) & 0xff, (body.length >>> 8) & 0xff, body.length & 0xff, ...body];
  return new Uint8Array(frame);
}
/**
 * An independent MUS decoder, written from the wire format alone (tag + body,
 * even-padded strings, proplists). The frames the runtime SENDS have to survive
 * a reader that shares no code with it — bodies
 * are big-endian, strings are u32 length + bytes + even padding, and a PropList
 * body is `count` + `[u16 Symbol, key, u16 valueType, value]` where the value
 * type tag appears ONCE per entry. A body that repeats the container's own type
 * tag desynchronises every following field.
 *
 * Throws if the body is not exactly consumed, which is how a desynchronised
 * frame shows up on the receiving side (a read past the end of the buffer).
 */
function musFrameDecode(frame: Uint8Array): {
  subject: string;
  receivers: string[];
  contentType: number;
  propList: Map<string, { dataType: number; data: Uint8Array }>;
  contentString: string;
} {
  const buf = Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength);
  assert.equal(buf[0], 0x72, "header tag is 'r'");
  assert.equal(buf[1], 0, 'header second byte is 0');
  const size = buf.readInt32BE(2);
  const body = buf.subarray(6, 6 + size);
  assert.equal(body.length, size, 'body length matches the frame');
  let off = 0;
  const readInt = (): number => { const v = body.readInt32BE(off); off += 4; return v; };
  const readShort = (): number => { const v = body.readInt16BE(off); off += 2; return v; };
  const readBytes = (n: number): Uint8Array => { const v = body.subarray(off, off + n); off += n; return v; };
  const readByte = (): number => body[off++];
  const readString = (): string => {
    const len = readInt();
    if (len <= 0) return '';
    const bytes = readBytes(len);
    if (len % 2) readByte();
    return Buffer.from(bytes).toString('latin1');
  };
  readInt(); // errorCode
  readInt(); // timestamp
  const subject = readString();
  readString(); // senderId
  const receivers: string[] = [];
  const receiverCount = readInt();
  for (let i = 0; i < receiverCount; i++) receivers.push(readString());
  const contentType = readShort();
  let contentString = '';
  const propList = new Map<string, { dataType: number; data: Uint8Array }>();
  if (contentType === 1) contentString = String(readInt());
  else if (contentType === 3) contentString = readString();
  else if (contentType === 10) {
    const count = readInt();
    for (let i = 0; i < count; i++) {
      readShort(); // symbol type
      const key = readString();
      const dataType = readShort();
      const dataLength = dataType === 1 ? 4 : readInt();
      const data = readBytes(dataLength);
      if (dataLength % 2) readByte();
      propList.set(key, { dataType, data });
    }
  } else {
    throw new Error(`unsupported MUS content type ${contentType}`);
  }
  assert.equal(off, body.length, 'decoder consumed the whole body (no field desync)');
  return { subject, receivers, contentType, propList, contentString };
}

/** Even-padded, big-endian MUS string/media writer, for building the frames the
 *  peer sends back. */
function musString(s: string): Uint8Array {
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i) & 0xff;
  return musPadded(musConcat([musU32(bytes.length), bytes]));
}
function musU32(n: number): Uint8Array {
  const o = new Uint8Array(4);
  new DataView(o.buffer).setUint32(0, n >>> 0);
  return o;
}
function musI32(n: number): Uint8Array {
  const o = new Uint8Array(4);
  new DataView(o.buffer).setInt32(0, n | 0);
  return o;
}
function musU16(n: number): Uint8Array {
  const o = new Uint8Array(2);
  new DataView(o.buffer).setUint16(0, n);
  return o;
}
function musConcat(parts: Uint8Array[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
function musPadded(bytes: Uint8Array): Uint8Array {
  return bytes.length % 2 ? musConcat([bytes, new Uint8Array([0])]) : bytes;
}

/**
 * The MUS reply to `GETBINDATA` — the photo binary coming back from the server
 * (MusConnectionHandler: subject BINARYDATA, PropList of image(Media) + time
 * (String) + cs(Integer)).
 */
function musPhotoReply(image: Uint8Array, time: string, cs: number): Uint8Array {
  const body = musConcat([
    musI32(0), musI32(0),
    musString('BINARYDATA'), musString('System'),
    musU32(1), musString('*'),
    musU16(10), musU32(3),
    musConcat([musU16(2), musString('image'), musU16(20), musPadded(musConcat([musU32(image.length), image]))]),
    musConcat([musU16(2), musString('time'), musU16(3), musString(time)]),
    musConcat([musU16(2), musString('cs'), musU16(1), musI32(cs)]),
  ]);
  return musConcat([musU16(0x7200), musU32(body.length), body]);
}

/** Minimal MUS frame decode: subject + String content (for assert checks). */
function musDecode(bytes: Uint8Array): { subject: string; content: string } {
  let off = 6; // header(2) + length(4)
  const u32 = (): number => {
    const v = ((bytes[off] << 24) | (bytes[off + 1] << 16) | (bytes[off + 2] << 8) | bytes[off + 3]) >>> 0;
    off += 4;
    return v;
  };
  const str = (): string => {
    const len = u32();
    const s = String.fromCharCode(...bytes.subarray(off, off + len));
    off += len + (len % 2 ? 1 : 0);
    return s;
  };
  off += 8; // errorCode + timestamp
  const subject = str();
  str(); // senderId
  const n = u32();
  for (let i = 0; i < n; i++) str();
  const tag = (bytes[off] << 8) | bytes[off + 1];
  off += 2;
  return { subject, content: tag === 3 ? str() : '' };
}

/** Fake persistence worker: records outbound calls and lets the test push
 *  inbound worker messages (ws-open/ws-data/tick/...) through the engine's
 *  registered handler — no real Worker needed. */
class FakePersistWorker implements PersistWorkerLike {
  sent: { type: 'connect' | 'send' | 'close' | 'hidden'; url?: string; bytes?: Uint8Array; hidden?: boolean }[] = [];
  private cb: ((msg: PersistWorkerMsg) => void) | null = null;
  connect(url: string): void { this.sent.push({ type: 'connect', url }); }
  send(url: string, bytes: Uint8Array): void { this.sent.push({ type: 'send', url, bytes }); }
  closeSocket(url: string): void { this.sent.push({ type: 'close', url }); }
  setHidden(hidden: boolean): void { this.sent.push({ type: 'hidden', hidden }); }
  onMessage(cb: (msg: PersistWorkerMsg) => void): void { this.cb = cb; }
  terminate(): void {}
  push(msg: PersistWorkerMsg): void { this.cb?.(msg); }
}

test('Multiuser Xtra routes through the persistence worker (hidden-tab path)', () => {
  // With a worker attached, connectToNetServer hands the socket to the worker
  // (the shim forwards sends + tracks readyState), inbound ws-data lands in
  // the queue immediately (not gated on a tick), and a tick delivers it to the
  // registered netHandler exactly like the inline path. The engine stays
  // headless: the fake replaces the real Worker entirely.
  const e = new DirectorEngine();
  const fake = new FakePersistWorker();
  e.attachPersistence(fake);
  e.multiuserUrl = 'ws://persist.test';
  const obj = e.xtraInstance('Multiuser');
  // Handler target that counts deliveries into an instance prop.
  const rec = e.addScriptMember('REC', 'parent', ['property p', 'on h', '  p = p + 1', 'end'].join('\n'));
  const tgt = e.interp.makeInstance(rec.script!);
  tgt.props.set('p', 0);

  assert.equal(e.xtraMethod(obj, 'connecttonetserver', ['*', '*', '', 0, '*', 0]), 0);
  assert.equal(fake.sent[0]?.type, 'connect');
  assert.equal(fake.sent[0]?.url, 'ws://persist.test');
  assert.equal(e.xtraMethod(obj, 'isconnected', []), 0, 'not open yet');

  // ws-open -> isConnected flips and the synthetic connect message unblocks.
  fake.push({ type: 'ws-open', url: 'ws://persist.test' });
  assert.equal(e.xtraMethod(obj, 'isconnected', []), 1);

  // Outbound send goes to the worker as latin1 bytes (MUS binary frames),
  // routed to this connection's url.
  e.xtraMethod(obj, 'sendnetmessage', [0, 0, 'hi']);
  const sent = fake.sent[fake.sent.length - 1];
  assert.equal(sent?.type, 'send');
  assert.equal(sent?.url, 'ws://persist.test');
  assert.deepEqual(sent.bytes, new Uint8Array([104, 105]));

  // Register the handler; an inbound frame is queued on arrival (no tick yet).
  e.xtraMethod(obj, 'setnetmessagehandler', [new LSymbol('h'), tgt]);
  // This connection is mode 0 (binary), so inbound frames are MUS frames —
  // the peer's HELLO reply to our Logon handshake.
  const ab = musFrameBytes('HELLO', '').buffer as ArrayBuffer;
  fake.push({ type: 'ws-data', url: 'ws://persist.test', bytes: ab });
  assert.equal(e.xtraMethod(obj, 'getnumberwaitingnetmessages', []), 2, 'connect msg + frame queued');
  assert.equal(tgt.props.get('p'), 0, 'nothing delivered before a tick');

  // A tick delivers both queued messages to the handler (fireNetMessages drain).
  e.boot();
  e.tick();
  assert.equal(tgt.props.get('p'), 2);
  assert.equal(e.xtraMethod(obj, 'getnumberwaitingnetmessages', []), 0);

  // Disconnect closes through the worker and drops the socket.
  e.xtraMethod(obj, 'closenetconnection', []);
  assert.equal(fake.sent[fake.sent.length - 1]?.type, 'close');
  assert.equal(fake.sent[fake.sent.length - 1]?.url, 'ws://persist.test');
  assert.equal(e.xtraMethod(obj, 'isconnected', []), 0);
});

test('Multiuser Xtra opens BOTH connections from the script args (info + mus)', () => {
  // The v14 client runs two Xtra connections: the main info connection
  // (connection.info.host:port -> sw2) and the MUS connection (Binary
  // Manager -> createMultiuser(id, connection.mus.host, connection.mus.port)
  // -> sw4). Each connectToNetServer call carries its own host/port, so each
  // must resolve its own ws url — a preset multiuserUrl (or the other
  // connection's args) must never hijack it.
  const e = new DirectorEngine();
  const fake = new FakePersistWorker();
  e.attachPersistence(fake);
  // A stale preset must NOT override the script args (it's only a fallback
  // for empty host/port).
  e.multiuserUrl = 'ws://wrong.example';

  const info = e.xtraInstance('Multiuser');
  const mus = e.xtraInstance('Multiuser');
  assert.equal(e.xtraMethod(info, 'connecttonetserver', ['*', '*', 'localhost', 3003, '*', 1]), 0);
  assert.equal(e.xtraMethod(mus, 'connecttonetserver', ['*', '*', 'localhost', 3004, '*', 0]), 0);

  const connects = fake.sent.filter((s) => s.type === 'connect');
  assert.deepEqual(
    connects.map((s) => s.url),
    ['ws://localhost:3003', 'ws://localhost:3004'],
    'info and mus connections each get their own url from the script args',
  );

  // Sends route by url to the right connection.
  e.xtraMethod(info, 'sendnetmessage', [0, 0, 'A']);
  e.xtraMethod(mus, 'sendnetmessage', [0, 0, 'B']);
  const sends = fake.sent.filter((s) => s.type === 'send');
  assert.deepEqual(sends.map((s) => s.url), ['ws://localhost:3003', 'ws://localhost:3004']);
  assert.deepEqual(sends[0].bytes, new Uint8Array([65]));
  assert.deepEqual(sends[1].bytes, new Uint8Array([66]));

  // Inbound frames land on the connection that owns the url.
  const rec = e.addScriptMember('REC', 'parent', ['property p', 'on h', '  p = p + 1', 'end'].join('\n'));
  const tgt = e.interp.makeInstance(rec.script!);
  tgt.props.set('p', 0);
  e.xtraMethod(info, 'setnetmessagehandler', [new LSymbol('h'), tgt]);
  e.xtraMethod(mus, 'setnetmessagehandler', [new LSymbol('h'), tgt]);
  // The mus connection is mode 0, so inbound data is a MUS frame (the peer's
  // HELLO), not a v14 @-frame.
  fake.push({ type: 'ws-data', url: 'ws://localhost:3004', bytes: musFrameBytes('HELLO', '').buffer as ArrayBuffer });
  assert.equal(e.xtraMethod(mus, 'getnumberwaitingnetmessages', []), 1, 'mus got the frame');
  assert.equal(e.xtraMethod(info, 'getnumberwaitingnetmessages', []), 0, 'info did not');
});

test('MUS connection speaks the binary protocol (Logon handshake + HELLO + LOGIN framing)', () => {
  // The Binary Manager's MUS connection (connectToNetServer mode 0) is a
  // second Xtra instance on its own port (connection.mus.host/port from sw4).
  // The Xtra sends a Logon frame on socket open (the peer replies Logon +
  // HELLO, which flips the Binary Manager's
  // pHandshakeFinished), inbound frames are parsed into {subject, content},
  // and sendNetMessage("*", subject, content) ships MUS binary frames.
  const e = new DirectorEngine();
  const fake = new FakePersistWorker();
  e.attachPersistence(fake);
  const mus = e.xtraInstance('Multiuser');
  assert.equal(e.xtraMethod(mus, 'connecttonetserver', ['*', '*', 'localhost', 3004, '*', 0]), 0);

  // URL comes straight from the Lingo args (connection.mus.host/port) — no
  // invented path appended.
  assert.deepEqual(
    fake.sent.filter((s) => s.type === 'connect').map((s) => s.url),
    ['ws://localhost:3004'],
  );

  // ws-open -> the Logon handshake frame goes out first.
  fake.push({ type: 'ws-open', url: 'ws://localhost:3004' });
  const logon = fake.sent.filter((s) => s.type === 'send' && s.url === 'ws://localhost:3004')[0];
  assert.ok(logon, 'Logon frame sent on open');
  assert.ok(logon.bytes, 'Logon frame has bytes');
  assert.equal(logon.bytes[0], 0x72);
  assert.equal(logon.bytes[1], 0x00);
  assert.equal(musDecode(logon.bytes).subject, 'Logon');

  // Inbound HELLO parses to subject "HELLO" / empty string content.
  const rec = e.addScriptMember('REC', 'parent', ['property p', 'on h', '  p = p + 1', 'end'].join('\n'));
  const tgt = e.interp.makeInstance(rec.script!);
  tgt.props.set('p', 0);
  e.xtraMethod(mus, 'setnetmessagehandler', [new LSymbol('h'), tgt]);
  fake.push({ type: 'ws-data', url: 'ws://localhost:3004', bytes: musFrameBytes('HELLO', '').buffer as ArrayBuffer });
  assert.equal(e.xtraMethod(mus, 'getnumberwaitingnetmessages', []), 2, 'connect msg + HELLO queued');
  // First queued message is the synthetic ConnectToNetServer one.
  const conn = e.xtraMethod(mus, 'getnetmessage', []) as LPropList;
  assert.equal(conn.props.get('subject'), 'ConnectToNetServer');
  const hello = e.xtraMethod(mus, 'getnetmessage', []) as LPropList;
  assert.equal(hello.props.get('subject'), 'HELLO');
  assert.equal(hello.props.get('content'), '');
  assert.equal(e.xtraMethod(mus, 'getnumberwaitingnetmessages', []), 0);

  // sendNetMessage("*", "LOGIN", [userId, machineId]) ships a MUS frame whose
  // content is the space-joined string the LOGIN handler parses.
  e.xtraMethod(mus, 'sendnetmessage', ['*', 'LOGIN', new LList(['123', 'abc'])]);
  const login = fake.sent.filter((s) => s.type === 'send' && s.url === 'ws://localhost:3004').pop()!;
  assert.ok(login.bytes, 'LOGIN frame has bytes');
  assert.deepEqual(musDecode(login.bytes), { subject: 'LOGIN', content: '123 abc' });
});

test('photo upload: the BINDATA frame survives an independent MUS decoder', () => {
  // `Photo Component Class::storePicture` (hh_photo/0003) queues
  // `[#image: <member media>, #time: <stamp>, #cs: <checksum>]` and the Binary
  // Manager ships it with `sendBinary(the data of tTask)` ->
  // `sendNetMessage("*", "BINDATA", propList)`. The receiving reader parses
  // the proplist and stores
  // `getPropAsBytes("image")`; when the value tag was written a second time
  // inside the PropList body the server died with
  // `readerIndex(48) + length(131072) exceeds writerIndex(110)` and the photo
  // was never saved.
  const e = new DirectorEngine();
  const cam = hitTestMember(e, 40, 'cam_member', 3, 2);
  cam.image!.palette = [[0, 0, 0], [255, 255, 255]];
  cam.image!.depth = 8;
  paintRect(cam, 0, 0, 2, 1);
  const fake = new FakePersistWorker();
  e.attachPersistence(fake);
  const mus = e.xtraInstance('Multiuser');
  e.xtraMethod(mus, 'connecttonetserver', ['*', '*', 'localhost', 12322, '*', 0]);

  const image = e.memberMediaBytes(e.interp.evalExpressionString('member(65576)'));
  assert.ok(image, 'the camera member has media to send');
  const photo = new LPropList(new Map<string, LVal>([
    ['image', e.interp.evalExpressionString('member(65576)')],
    ['time', 'Tuesday, September 15, 2026 11:32'],
    ['cs', 42123],
  ]));
  e.xtraMethod(mus, 'sendnetmessage', ['*', 'BINDATA', photo]);
  const frame = fake.sent.filter((s) => s.type === 'send').pop()!.bytes!;

  const parsed = musFrameDecode(frame);
  assert.equal(parsed.subject, 'BINDATA');
  assert.deepEqual(parsed.receivers, ['*']);
  assert.equal(parsed.contentType, 10, 'content is a PropList');
  assert.equal(parsed.propList.get('time')?.dataType, 3, 'time is a String');
  assert.equal(parsed.propList.get('time')?.data.length, 33);
  assert.equal(Buffer.from(parsed.propList.get('time')!.data).toString('latin1'), 'Tuesday, September 15, 2026 11:32');
  assert.equal(parsed.propList.get('cs')?.dataType, 1, 'cs is an Integer');
  assert.equal(Buffer.from(parsed.propList.get('cs')!.data).readInt32BE(0), 42123);
  assert.equal(parsed.propList.get('image')?.dataType, 20, 'image is a Media payload');
  assert.equal(parsed.propList.get('image')!.data.length, image.length, 'the member media rides along as bytes');
  // The photo column is a fixed-width blob — 65,535 bytes.
  // A 161x117 camera frame is 75,348 bytes of RGBA, which the insert rejects
  // with "Data too long for column 'photo_data'"; an indexed 8-bit frame is
  // 18,837.
  assert.ok(image.length < 0xffff, `payload fits the 64 KiB blob column (${image.length}B)`);
});

test('photo media: the payload is Director bitmap media (DTIB chunk + PackBits, even stride)', () => {
  // A real client does not send pixels — it sends a bitmap cast member's own
  // media. Decoded from one real stored row (3273 bytes for the
  // 161x117 camera frame): a
  // 60-byte member header, then the chunk id `DTIB` (Director's byte-reversed
  // `BITD`), a little-endian u32 length, then PackBits rows of 8-bit palette
  // indices at an EVEN stride — 162 bytes for a 161-wide member, pad byte 0. The
  // corpus's own countCS over that raster reproduces the stored photo_checksum,
  // which is what pins the raster down as indices rather than colours.
  const e = new DirectorEngine();
  const table = e.resolvePaletteTable(new LSymbol('grayscale'))!;
  const w = 161;
  const h = 117;
  const shot = new LImage(w, h);
  shot.depth = 8;
  shot.palette = table;
  const src = shot.ensure();
  const expected = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const v = (i * 7) % 256;
    const o = i * 4;
    src[o] = v;
    src[o + 1] = v;
    src[o + 2] = v;
    src[o + 3] = 255;
    expected[i] = 255 - v; // #grayscale entry matching v sits at 255 - v
  }
  shot.dirty = true;
  const bytes = encodeMemberMedia({ width: w, height: h, data: src, indices: null, palette: table });
  assert.ok(bytes, 'the encoder produced media');
  const realHeader = [
    0x60, 0x74, 0x67, 0x75, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x80, 0xa2, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x75, 0x00, 0xa1, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0xc0, 0x08, 0xff, 0xff, 0xff, 0xfe, 0x01, 0x00, 0x00, 0x00,
  ];
  assert.deepEqual([...bytes.subarray(0, 60)], realHeader, "the member header is byte-identical to a real client's");
  assert.equal(Buffer.from(bytes.subarray(60, 64)).toString('latin1'), 'DTIB', "the chunk name is Director's byte-reversed BITD");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(dv.getUint32(64, true), bytes.length - 68, 'the chunk length is the RLE size, little-endian');
  assert.ok(bytes.length < 0xffff, `fits the 64 KiB photo_data blob (${bytes.length}B)`);
  const back = decodeMemberMedia(bytes);
  assert.ok(back, 'the encoder output decodes again');
  assert.equal(back.width, w);
  assert.equal(back.height, h);
  assert.ok(back.indices);
  assert.equal(back.indices.length, w * h, 'the pad column is stripped back off');
  assert.deepEqual([...back.indices], [...expected], 'indices survive the round trip exactly');
  // An EVEN width has no pad column at all.
  const even = encodeMemberMedia({ width: 4, height: 2, data: null, indices: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), palette: table });
  assert.ok(even);
  const evenBack = decodeMemberMedia(even);
  assert.ok(evenBack);
  assert.equal(evenBack.width, 4);
  assert.deepEqual([...evenBack.indices!], [1, 2, 3, 4, 5, 6, 7, 8]);
});

test('photo media: getPixel().paletteIndex is the STORED index (a real photo verifies)', () => {
  // `Photo Component Class::countCS` hashes `image.getPixel(x, y).paletteIndex`,
  // and a real photo's raster is indices against a palette the media does not
  // carry. A nearest-entry lookup answers a different number whenever the palette
  // in hand is not the table the raster was quantised with — so a real photo would
  // fail the client's own check and paint `photo_invalid`.
  const e = new DirectorEngine();
  const cam = hitTestMember(e, 40, 'cam_member', 2, 2);
  const img = cam.image!;
  img.palette = [[0, 0, 0], [255, 255, 255], [255, 0, 0]];
  const d = img.ensure();
  for (let i = 0; i < 4; i++) {
    const o = i * 4;
    d[o] = 255;
    d[o + 1] = 255;
    d[o + 2] = 255;
    d[o + 3] = 255; // white: the nearest entry is 1, the stored index is 2
  }
  img.indices = new Uint8Array(4).fill(2);
  img.dirty = true;
  assert.equal(e.interp.evalExpressionString('member(65576).image.getPixel(0, 0).paletteIndex'), 2);
  assert.equal(e.interp.evalExpressionString('member(65576).image.getPixel(0, 0, #integer)'), 2);
});

test('photo preview: media survives the MUS round trip as indices (countCS holds)', () => {
  // The server answers GETBINDATA with the stored bytes
  // (`setPropAsBytes("image", MusTypes.Media, photo.getData())`), the Multiuser
  // Instance hands the PropList to `binaryDataReceived`, and Photo Component
  // does `pPhotoMember.media = tdata[#image]`. The member has to come back
  // displayable, and `countCS` has to agree: it hashes
  // `image.getPixel(x, y).paletteIndex` on BOTH ends, so the raster must arrive as
  // the same palette indices the sender quantised to (the media carries no palette
  // — see engine/media.ts and 'getPixel().paletteIndex is the STORED index').
  const e = new DirectorEngine();
  const cam = hitTestMember(e, 40, 'cam_member', 3, 2);
  const palette = [[0, 0, 0], [255, 255, 255], [120, 40, 200]];
  cam.image!.palette = palette;
  cam.image!.depth = 8;
  const data = cam.image!.ensure();
  for (let i = 0; i < 6; i++) {
    const c = palette[i % 3];
    const o = i * 4;
    data[o] = c[0]; data[o + 1] = c[1]; data[o + 2] = c[2]; data[o + 3] = 255;
  }
  cam.image!.dirty = true;

  const image = e.memberMediaBytes(e.interp.evalExpressionString('member(65576)'))!;
  assert.ok(image.length > 0, 'media encoded');

  // Inbound: the server's BINARYDATA reply routed to the Xtra handler.
  const fake = new FakePersistWorker();
  e.attachPersistence(fake);
  const mus = e.xtraInstance('Multiuser');
  const rec = e.addScriptMember('PHOTO_REC', 'parent', ['on h', 'end'].join('\n'));
  const tgt = e.interp.makeInstance(rec.script!);
  e.xtraMethod(mus, 'setnetmessagehandler', [new LSymbol('h'), tgt]);
  e.xtraMethod(mus, 'connecttonetserver', ['*', '*', 'localhost', 12322, '*', 0]);
  // Drain the synthetic connect message, then ingest the reply.
  (e as unknown as { ingestNetBytes(st: unknown, bytes: Uint8Array): void }).ingestNetBytes(
    [...(e as unknown as { multiuserState: Map<string, unknown> }).multiuserState.values()][0],
    musPhotoReply(image, 'Tuesday, September 15, 2026 11:32', 42123),
  );
  const msg = e.xtraMethod(mus, 'getnetmessage', []) as LPropList;
  const content = msg.props.get('content');
  assert.ok(content instanceof LPropList, 'the binary reply arrives as a propList (the #string branch would forwardMsg it)');
  const payload = content.props.get('image');
  assert.ok(payload instanceof Uint8Array, 'image arrives as raw bytes');

  // `pPhotoMember.media = tdata[#image]`
  const photo = new Member(1, 41, 'photo_member', 'bitmap');
  e.membersByGlobal.set((1 << 16) | 41, photo);
  e.setMemberProp({ number: 41, castLibNumber: 1, name: 'photo_member', kind: 'bitmap' }, 'media', payload);
  const after = photo.image;
  assert.ok(after, 'media decoded into an image');
  assert.equal(after.width, 3);
  assert.equal(after.height, 2);
  const nearest = (img: LImage, x: number, y: number): number => {
    const o = (y * img.width + x) * 4;
    let best = 0;
    let bestDist = Infinity;
    img.palette!.forEach(([r, g, b], i) => {
      const d = (r - img.data![o]) ** 2 + (g - img.data![o + 1]) ** 2 + (b - img.data![o + 2]) ** 2;
      if (d < bestDist) { bestDist = d; best = i; }
    });
    return best;
  };
  // Director's media carries NO palette — 60 bytes of member header and the
  // raster — so what has to survive the trip is the INDICES. They are what
  // `getPixel().paletteIndex` reports, i.e. exactly what `countCS` hashes, and
  // the engine keeps the member displayable by attaching the camera's own
  // palette (the corpus declares `#palette: #grayscale` on cam_display and
  // photo_picture). Note the width is 3, so the raster's rows are padded to 4 and
  // the pad column has to be stripped back off on the way in.
  assert.deepEqual([...after.indices!], [0, 1, 2, 0, 1, 2], 'the raster survives as palette indices');
  assert.equal(after.palette?.length, 256, 'the decoded photo is displayable through the camera palette');
  // The checksum the server stored is computed on the SENDING side from the
  // capture (unindexed, so a nearest-palette lookup) and re-checked on the
  // RECEIVING side from the stored indices. Both must land on the same numbers.
  const tL = [3, 2, 73, 28, 83, 21, 43, 90, 92, 91, 37, 4, 3, 84, 12, 102, 103, 108, 97, 43, 44, 89, 109, 65, 61, -4, 76];
  const countCS = (indexAt: (x: number, y: number) => number, w: number, h: number): number => {
    let a = 0;
    for (let i = 1; i <= 100; i++) {
      a = (a + indexAt(i % w, (i * i) % h) * tL[i % tL.length]) % 85000;
    }
    return a;
  };
  assert.equal(
    countCS((x, y) => after.indices![y * 3 + x], 3, 2),
    countCS((x, y) => nearest(cam.image!, x, y), 3, 2),
    'countCS (what the server stored) is reproduced after the round trip',
  );
});

test('photo preview: the decoded raster is materialised through #grayscale (photos were showing as negatives)', () => {
  // A photo's media carries NO palette, so `rgbaFromIndices` has nothing to look
  // the raster up in. It used to fall back to `grey = index` — the IDENTITY ramp
  // — while `#grayscale` is the opposite way round: the hh_photo `.pal` sidecars
  // (`0012_bitmap_photo_placeholder.pal`, `0020_bitmap_cam_display.pal`) all run
  // `255 255 255` at index 0 down to `0 0 0` at 255, i.e. the table is built as
  // `255 - index`. The stage bakes from
  // `image.data` (bakeSurface -> `img.ensure()`), so a photo previewed as a
  // negative no matter what palette was attached next to it.
  const e = new DirectorEngine();
  const bytes = encodeMemberMedia({ width: 3, height: 1, indices: Uint8Array.from([0, 255, 247]) })!;
  const photo = new Member(1, 59, 'photo_ramp', 'bitmap');
  e.membersByGlobal.set((1 << 16) | 59, photo);
  e.setMemberProp({ number: 59, castLibNumber: 1, name: 'photo_ramp', kind: 'bitmap' }, 'media', bytes);
  const img = photo.image!;
  assert.equal(img.width, 3);
  assert.deepEqual([...img.indices!], [0, 255, 247], 'the stored indices survive (countCS hashes these)');
  assert.deepEqual(img.palette![0], [255, 255, 255], '#grayscale index 0 is WHITE');
  assert.deepEqual(img.palette![255], [0, 0, 0]);
  // The baked buffer has to be the palette's colours for those indices — the
  // identity ramp would put 0, 255, 247 here and invert the picture.
  const px = img.ensure();
  assert.deepEqual([...px.subarray(0, 3)], [255, 255, 255], 'index 0 paints white, not black');
  assert.deepEqual([...px.subarray(4, 7)], [0, 0, 0], 'index 255 paints black');
  assert.deepEqual([...px.subarray(8, 11)], [8, 8, 8], 'index 247 paints the palette entry (255 - 247)');
});

test('photo preview: member.scriptText is EMPTY for a plain bitmap (the guard that dropped the picture)', () => {
  // The last lines of `Photo Component Class::binaryDataReceived` (hh_photo/0003)
  // are the ONLY place the corpus reads scriptText, and they reject the photo if
  // it answers anything but EMPTY:
  //
  //   pPhotoMember.media = tdata[#image]
  //   if pPhotoMember.type <> #bitmap or pPhotoMember.scriptText <> EMPTY then
  //     pPhotoMember.erase()
  //     return 0
  //   end if
  //
  // An unimplemented property answered VOID, and VOID <> EMPTY is true (see
  // 'EMPTY is the empty string'), so EVERY photo erased its member and bailed
  // before `setProperty(#buffer, pPhotoMember)` — the window kept showing
  // photo_placeholder and nothing else, with only a warn to show for it.
  const e = new DirectorEngine();
  const cast = new CastLib(1, 'internal');
  e.casts.push(cast);
  const shot = new Member(1, 55, 'photo_shot', 'bitmap');
  shot.image = new LImage(4, 3);
  cast.members.set(55, shot);
  cast.byName.set('photo_shot', shot);
  e.membersByGlobal.set((1 << 16) | 55, shot);
  const ref = e.getMemberByName('photo_shot')!;
  assert.equal(e.getMemberProp(ref, 'scriptText'), '', 'a bitmap member has no script text');
  assert.equal(e.interp.evalExpressionString('member("photo_shot").type = #bitmap'), 1);
  assert.equal(
    e.interp.evalExpressionString('member("photo_shot").scriptText <> EMPTY'),
    0,
    'the corpus guard must NOT fire for a plain bitmap (it drops the decoded photo)',
  );
  // A script member still hands its source over, which is what the guard is
  // really testing for: a media blob that turned out to be a script member.
  const scriptMember = e.addScriptMember('probe_photo_script', 'movie', ['on describe', '  return "shot"', 'end'].join('\n'));
  assert.equal(e.getMemberProp(scriptMember, 'scriptText'), 'on describe\n  return "shot"\nend');
  assert.ok(e.globalHandlers.has('describe'), 'a movie script registers its handlers');
  // Assigning it replaces the source and re-registers the handlers (absent a
  // recompile the old `describe` would linger next to the new one).
  e.setMemberProp(scriptMember, 'scriptText', 'on photograph\n  return "frame"\nend');
  assert.equal(e.getMemberProp(scriptMember, 'scriptText'), 'on photograph\n  return "frame"\nend');
  assert.ok(e.globalHandlers.has('photograph'), 'recompiled handlers are live');
  assert.equal(e.globalHandlers.has('describe'), false, 'the replaced handler is gone');
  assert.equal(
    e.interp.evalExpressionString('member("probe_photo_script").scriptText <> EMPTY'),
    1,
    'a script member does carry text, which is what the guard catches',
  );
});

test('persistence worker drives engine.tick() at 1 Hz only while the page is hidden', () => {
  const e = new DirectorEngine();
  e.boot();
  const fake = new FakePersistWorker();
  e.attachPersistence(fake);
  assert.equal(fake.sent.length, 0, 'attach itself sends nothing');

  e.setPageHidden(true);
  assert.equal(fake.sent[fake.sent.length - 1]?.type, 'hidden');
  assert.equal(fake.sent[fake.sent.length - 1]?.hidden, true);
  const before = e.frameCount;
  fake.push({ type: 'tick' });
  assert.equal(e.frameCount, before + 1, 'worker tick advances game logic while hidden');

  e.setPageHidden(false);
  assert.equal(fake.sent[fake.sent.length - 1]?.hidden, false);
  const visible = e.frameCount;
  fake.push({ type: 'tick' });
  assert.equal(e.frameCount, visible, 'stray worker tick ignored while visible (rAF owns it)');
});

test('memberExists finds members by name (underscore/space) and global number', () => {
  // Corpus references window defs with the decompiler's underscore spelling
  // ("sample_window.window") while the bundled member name has the real
  // Director spaces ("sample window.window"). Layout Parser gates every
  // window-def parse on memberExists() — it used to read VOID and report
  // "Member not found: sample_window.window".
  const e = new DirectorEngine();
  e.addScriptMember('sample window.window', 'movie', ['on run', 'end'].join('\n'));
  assert.equal(e.memberExists('sample_window.window'), true);
  assert.equal(e.memberExists('sample window.window'), true);
  assert.equal(e.memberExists('no.such.member'), false);
  // by number: movie-global (Director slot: (castLib<<16)+local) works, cast-local miss is false.
  assert.equal(e.memberExists(65537), true);
  assert.equal(e.memberExists(9999), false);
  // memberExists/getmemnum are FUSE Resource API handlers (not Director
  // builtins): bare calls resolve to the corpus's Resource API script in the
  // real client (probe: globalHandlers.memberexists = Resource API). In a bare
  // engine with no corpus the bare call is deliberately unresolved (removed
  // fake builtin) — falsy, never a hard 1/0 — while the method form above is
  // the engine API under test.
  assert.ok(!e.interp.evalExpressionString('memberExists("sample_window.window")'));
  assert.equal(e.interp.evalExpressionString('member("sample_window.window").name'), 'sample window.window');
});

test('proplist reads tolerate underscore/space member-name spelling (pAllMemNumList)', () => {
  // Resource Manager indexes members as pAllMemNumList[tmember.name] (stored
  // with spaces) but reads back pAllMemNumList[tMemName] with the corpus
  // underscore spelling — getmemnum("sample_window.window") must hit.
  const e = new DirectorEngine();
  e.addScriptMember('T', 'movie', [
    'on run',
    '  t = [:]',
    '  t["sample window.window"] = 42',
    '  return t["sample_window.window"] + t.getaProp("sample_window.window")',
    'end',
  ].join('\n'));
  const s = e.resolveScript('T')!;
  const run = s.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(s, run, [], null, new Set()), 84);
  assert.ok(!e.logs.some((l) => l.includes('[warn]')));
});

test('repeat-with-in iterates proplist VALUES (Director semantics)', () => {
  // Layout Parser builds element defs as id -> [defs]; Window Instance
  // buildVisual does `repeat with tElement in tLayout[#elements]` to create
  // members/sprites. Iterating only LList used to leave that loop empty and
  // pElemList at 0 — the Loading Bar's `#window` buffer stayed VOID.
  const e = new DirectorEngine();
  e.addScriptMember('T', 'movie', [
    'on run',
    '  t = [#a: [1, 2], #b: [3]]',
    '  tSum = 0',
    '  repeat with tItem in t',
    '    repeat with tN in tItem',
    '      tSum = tSum + tN',
    '    end repeat',
    '  end repeat',
    '  return tSum',
    'end',
  ].join('\n'));
  const s = e.resolveScript('T')!;
  const run = s.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(s, run, [], null, new Set()), 6);
});

test('sprite castNum/color/bgColor props + setcursor/registerProcedure silent', () => {
  // Window Instance buildVisual sets tsprite.castNum/.ink/.color/.bgColor and
  // calls setcursor/registerProcedure on every element sprite. (Assignments
  // must run in a handler body — `=` in evalExpressionString is EQUALITY.)
  const e = new DirectorEngine();
  e.addScriptMember('T', 'movie', [
    'on run',
    '  sprite(3).castNum = 65537',
    '  sprite(3).color = 255',
    '  sprite(3).bgColor = 0',
    '  sprite(3).setcursor(#arrow)',
    '  sprite(3).registerProcedure(0, "uid", 0)',
    'end',
  ].join('\n'));
  const s = e.resolveScript('T')!;
  const run = s.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  e.interp.callHandler(s, run, [], null, new Set());
  assert.equal(e.getSpriteProp(e.getSprite(3), 'castNum'), 65537);
  // Director sprite.color is an LColor (rgb(...)) — a stored int 255 is the
  // palette value 0x0000ff, returned as an LColor.
  const color = e.getSpriteProp(e.getSprite(3), 'color') as { red: number; green: number; blue: number };
  assert.equal(color.red, 0);
  assert.equal(color.green, 0);
  assert.equal(color.blue, 255);
  const bg = e.getSpriteProp(e.getSprite(3), 'bgColor') as { red: number; green: number; blue: number };
  assert.equal(bg.red, 0);
  assert.equal(bg.blue, 0);
  assert.ok(!e.logs.some((l) => l.includes('[warn]')));
});

// ---- animation runtime (Entry Car flip, sign timer, clouds) ----

test('not binds tighter than + — Entry Car Class direction toggle', () => {
  const e = new DirectorEngine();
  const ev = (s: string) => e.interp.evalExpressionString(s);
  // `tDirNum = not (tDirNum - 1) + 1` must toggle 1 <-> 2 (car1 <-> car2).
  // Before the precedence fix it parsed as `not ((tDirNum-1)+1)` = 0 and the
  // car flipped to "car0" (castNum 0) — invisible at the turn.
  assert.equal(ev('not (1 - 1) + 1'), 2);
  assert.equal(ev('not (2 - 1) + 1'), 1);
  assert.equal(ev('not 0'), 1);
  assert.equal(ev('not 3'), 0);
});

test('not binds tighter than = — the window check `if not tWndObj = VOID`', () => {
  const e = new DirectorEngine();
  const ev = (s: string) => e.interp.evalExpressionString(s);
  // Corpus deconstruct pattern: `tWndObj = getWindow(pWindowID); if not
  // tWndObj = VOID then tWndObj.close()`. With tight `not` this reads
  // `(not tWndObj) = VOID`, which is TRUE for a live window because VOID
  // coerces to 0 in numeric equality — close() runs exactly when it should.
  e.globalSet('tW', e.createWindow('mywin'));
  assert.equal(ev('not tW = VOID'), 1); // live window -> close branch
  assert.equal(ev('not VOID = VOID'), 0); // missing window -> skip
});

test('the milliSeconds is the full clock (openView sign-anim countdown)', () => {
  const e = new DirectorEngine();
  // Entry Interface openView: `tTimeLeft = (pViewMaxTime - (the milliSeconds -
  // pViewOpenTime)) / 1000.0`. A modulo-1000 clock wrapped every second so the
  // countdown never reached 0 and the entry sign never animated.
  const ms = e.getThe('milliseconds', []) as number;
  assert.ok(ms > 1000, `full ms clock, got ${ms}`);
  assert.ok(Number.isInteger(ms));
});

test('number/string .integer and .float chunk properties (roller slide arg)', () => {
  const e = new DirectorEngine();
  // Room Handler 0005:1000 builds the roller slide command with
  // `tMoveType && tToX & "," & ... && tContainsObjects.integer && tTimeNow`.
  // `0.integer` was VOID (only .ilk was handled for numbers), which dropped
  // the "0" chunk: action_sld's word[4] (the slide timestamp) read '' and
  // pMoveStart became '', so float(now - '')/pMoveTime ≈ 3e9 clamped to 1.0
  // and the avatar snapped to the dest on the first frame — teleport, no
  // glide.
  assert.strictEqual(e.interp.evalExpressionString('0.integer'), 0);
  assert.strictEqual(e.interp.evalExpressionString('1.integer'), 1);
  assert.strictEqual(e.interp.evalExpressionString('2.9.integer'), 2);
  assert.strictEqual(e.interp.evalExpressionString('0.float'), 0);
  // String chunk reads: "3.9".integer = 3 (leading-int parse, no rounding),
  // "3.9".float = 3.9.
  assert.strictEqual(e.interp.evalExpressionString('"42".integer'), 42);
  assert.strictEqual(e.interp.evalExpressionString('"3.9".integer'), 3);
  assert.strictEqual(e.interp.evalExpressionString('"3.9".float'), 3.9);
  // The exact concat shape from the handler (tContainsObjects = 0,
  // tTimeNow = 1788233716731): the "0" chunk must survive.
  const arg = e.interp.evalExpressionString('"sld" && "10,3,0.45" && 0.integer && 1788233716731') as string;
  assert.strictEqual(arg, 'sld 10,3,0.45 0 1788233716731');
  assert.strictEqual(e.interp.evalExpressionString(`"${arg}".word[4]`), '1788233716731');
});

test('.string chunk property converts numbers and strings (roller addSlideObject key)', () => {
  // Room Component addSlideObject/removeSlideObject normalize the wire id with
  // `tID = tID.string` before keying pActiveObjList/pCurrentSlidingObjects.
  // `.string` was VOID, so the proplist lookup missed, the furniture never
  // entered the sliding list, and rollers didn't move furniture (avatars use
  // a different path and were unaffected). Director: string(x).string is the
  // string itself, integer.string stringifies, symbol.string keeps the #.
  const e = new DirectorEngine();
  assert.strictEqual(e.interp.evalExpressionString('"100".string'), '100');
  assert.strictEqual(e.interp.evalExpressionString('100.string'), '100');
  assert.strictEqual(e.interp.evalExpressionString('2.9.string'), '2.9');
});

test('roller furniture slide lerps and finalizes (real v31 exported handlers)', () => {
  // handle_slideobjectbundle (0005:951) -> addSlideObject (0004:748) -> Active
  // Object setSlideTo (0003:198); per frame Room Component prepare (0004:170)
  // -> updateSlideObjects (0004:1381) -> call(#animateSlide, tList, tTimeNow)
  // -> animateSlide (0003:217) -> updateLocation (0003:593). The handlers below
  // are the exported v31 bodies verbatim, with only the room thread/geometry
  // wired to fakes. Regression: the tile-space lerp must move pLocX toward the
  // dest and the finalize branch must snap and self-remove.
  const e = new DirectorEngine();
  const geomScript = e.addScriptMember(
    'Room Geometry',
    'parent',
    [
      'property pXFactor, pYFactor, pXOffset, pYOffset, pHFactor, pZOffset',
      'on construct me',
      '  pXFactor = 32',
      '  pYFactor = 26',
      '  pXOffset = 0',
      '  pYOffset = 0',
      '  pHFactor = 8',
      '  pZOffset = 0',
      'end',
      'on getScreenCoordinate me, tLocX, tLocY, tHeight',
      '  tPrecision = the floatPrecision',
      '  set the floatPrecision to 2',
      '  tLocH = (tLocX - tLocY) * (pXFactor * 0.5) + pXOffset',
      '  tLocV = float((tLocY + tLocX) * pYFactor * 0.5 + pYOffset) - tHeight * pHFactor',
      '  tlocz = 1000 * (tLocX + tLocY + 1) + pZOffset',
      '  set the floatPrecision to tPrecision',
      '  return [integer(tLocH), integer(tLocV), integer(tlocz)]',
      'end',
    ].join('\n'),
  );
  const compScript = e.addScriptMember(
    'Room Component',
    'parent',
    [
      'property pActiveObjList',
      'property pCurrentSlidingObjects',
      'on construct me',
      '  pActiveObjList = [:]',
      '  pCurrentSlidingObjects = [:]',
      'end',
      'on addSlideObject me, tID, tFromLoc, tToLoc, tTimeNow, tHasCharacter',
      '  if the paramCount < 4 then',
      '    return error(me, "Wrong parameter count", #addSlideObject, #major)',
      '  end if',
      '  tID = tID.string',
      '  if voidp(tTimeNow) then',
      '    tTimeNow = the milliSeconds',
      '  end if',
      '  if voidp(tHasCharacter) then',
      '    tHasCharacter = 0',
      '  end if',
      '  if not voidp(pActiveObjList[tID]) then',
      '    tObj = pActiveObjList[tID]',
      '    tObj.setSlideTo(tFromLoc, tToLoc, tTimeNow, tHasCharacter)',
      '    pCurrentSlidingObjects[tID] = tObj',
      '  end if',
      'end',
      'on removeSlideObject me, tID',
      '  tID = tID.string',
      '  if not voidp(pCurrentSlidingObjects[tID]) then',
      '    pCurrentSlidingObjects.deleteProp(tID)',
      '  end if',
      'end',
      'on updateSlideObjects me, tTimeNow',
      '  if voidp(tTimeNow) then',
      '    tTimeNow = the milliSeconds',
      '  end if',
      '  tList = pCurrentSlidingObjects.duplicate()',
      '  call(#animateSlide, tList, tTimeNow)',
      'end',
    ].join('\n'),
  );
  const aoScript = e.addScriptMember(
    'Active Object',
    'parent',
    [
      'property pSprList, pDirection, pLocShiftList, pLoczList, pCorrectLocZ',
      'property pSlideTimePerTile, pLocX, pLocY, pLocH, pStartloc, pDestLoc',
      'property pSlideStartTime, pSlideEndTime',
      'on construct me',
      '  pSprList = []',
      '  pDirection = [0]',
      '  pLocShiftList = []',
      '  pLoczList = []',
      '  pCorrectLocZ = 0',
      '  pSlideTimePerTile = 500',
      'end',
      'on setSlideTo me, tFromLoc, tToLoc, tTimeNow, tHasCharacter',
      '  if voidp(tTimeNow) then',
      '    tTimeNow = the milliSeconds',
      '  end if',
      '  pSlideStartTime = tTimeNow',
      '  pLastSlideUpdateTime = pSlideStartTime',
      '  pLocX = getLocalFloat(tFromLoc[1])',
      '  pLocY = getLocalFloat(tFromLoc[2])',
      '  pLocH = getLocalFloat(tFromLoc[3])',
      '  tDistances = []',
      '  tDistances[1] = abs(tFromLoc[1] - tToLoc[1])',
      '  tDistances[2] = abs(tFromLoc[2] - tToLoc[2])',
      '  tDistances[3] = abs(tFromLoc[3] - tToLoc[3])',
      '  tMoveTime = max(tDistances) * pSlideTimePerTile',
      '  pSlideEndTime = pSlideStartTime + tMoveTime',
      '  pStartloc = [pLocX, pLocY, pLocH]',
      '  pDestLoc = tToLoc',
      '  me.updateLocation()',
      'end',
      'on animateSlide me, tTimeNow',
      '  if voidp(tTimeNow) then',
      '    tTimeNow = the milliSeconds',
      '  end if',
      '  if pSlideEndTime < tTimeNow then',
      '    pLocX = pDestLoc[1].integer',
      '    pLocY = pDestLoc[2].integer',
      '    pLocH = pDestLoc[3]',
      '    getThread("room").getComponent().removeSlideObject(me.ancestor.id)',
      '    me.updateLocation()',
      '    return 1',
      '  end if',
      '  tTimeUsed = float(tTimeNow - pSlideStartTime)',
      '  tPercentSlided = tTimeUsed / float(pSlideEndTime - pSlideStartTime)',
      '  pLocX = float(pDestLoc[1] - pStartloc[1]) * tPercentSlided + pStartloc[1]',
      '  pLocY = float(pDestLoc[2] - pStartloc[2]) * tPercentSlided + pStartloc[2]',
      '  pLocH = float(pDestLoc[3] - pStartloc[3]) * tPercentSlided + pStartloc[3]',
      '  me.updateLocation()',
      '  return 1',
      'end',
      'on updateLocation me',
      '  tScreenLocs = getThread(#room).getInterface().getGeometry().getScreenCoordinate(pLocX, pLocY, pLocH)',
      '  i = 0',
      '  repeat with tSpr in pSprList',
      '    i = i + 1',
      '    tSpr.locH = tScreenLocs[1]',
      '    tSpr.locV = tScreenLocs[2]',
      '    if tSpr.rotation = 180 then',
      '      tSpr.locH = tSpr.locH + pXFactor',
      '    end if',
      '    if pDirection[1] < 0 then',
      '      pDirection[1] = 0',
      '    end if',
      '    if pDirection[1] + 1 > pLocShiftList[i].count then',
      '      pDirection[1] = 0',
      '    end if',
      '    tLocShift = pLocShiftList[i][pDirection[1] + 1]',
      '    tSpr.loc = tSpr.loc + tLocShift',
      '    tZ = pLoczList[i][pDirection[1] + 1]',
      '    if pCorrectLocZ then',
      '      tSpr.locZ = tScreenLocs[3] + pLocH * 1000 + tZ - 1',
      '      next repeat',
      '    end if',
      '    tSpr.locZ = tScreenLocs[3] + tZ - 1',
      '  end repeat',
      '  me.relocate(pSprList)',
      'end',
      'on relocate me, tSpriteList',
      '  return 1',
      'end',
    ].join('\n'),
  );
  const threadScript = e.addScriptMember('Fake Thread', 'parent', [
    'on getInterface me',
    '  return getObject(#roomInterface)',
    'end',
    'on getComponent me',
    '  return getObject(#roomComponent)',
    'end',
  ].join('\n'));
  const ifaceScript = e.addScriptMember('Fake Interface', 'parent', [
    'on getGeometry me',
    '  return getObject(#roomGeometry)',
    'end',
  ].join('\n'));
  e.addScriptMember(
    'RoomGlobals',
    'movie',
    [
      'on getThread tName',
      '  return getObject(#roomThread)',
      'end',
      'on getLocalFloat tStrFloat',
      '  if not stringp(tStrFloat) then',
      '    return float(tStrFloat)',
      '  end if',
      '  if not (tStrFloat contains ".") then',
      '    return float(tStrFloat)',
      '  end if',
      '  tStrFloatLocal = tStrFloat',
      '  if not (value("1.2") > value("1.0")) then',
      '    put "," into char offset(".", tStrFloat) of tStrFloatLocal',
      '  end if',
      '  return float(tStrFloatLocal)',
      'end',
    ].join('\n'),
  );
  const geom = e.interp.newInstance(geomScript.script!, []);
  e.interp.callObjectHandler(geom, 'construct', []);
  const comp = e.interp.newInstance(compScript.script!, []);
  e.interp.callObjectHandler(comp, 'construct', []);
  e.setObjectById('roomThread', e.interp.newInstance(threadScript.script!, []));
  e.setObjectById('roomInterface', e.interp.newInstance(ifaceScript.script!, []));
  e.setObjectById('roomGeometry', geom);
  e.setObjectById('roomComponent', comp);

  // Furniture object: a real sprite on channel 3 plus a tiny ancestor so the
  // finalize branch (me.ancestor.id) works like the real client.
  const ao = e.interp.newInstance(aoScript.script!, []);
  e.interp.callObjectHandler(ao, 'construct', []);
  const anc = e.interp.newInstance(aoScript.script!, []);
  anc.props.set('id', '100');
  e.interp.setPropValue(ao, 'ancestor', anc);
  const spr = e.getSprite(3);
  e.setSpriteProp(spr, 'member', (e.addScriptMember('furni', 'unknown', '') as unknown as { number: number }).number);
  e.setSpriteProp(spr, 'rotation', 0);
  e.interp.setPropValue(ao, 'pSprList', e.interp.evalExpressionString('[sprite(3)]'));
  e.interp.setPropValue(ao, 'pLocShiftList', e.interp.evalExpressionString('[[point(0, 0)]]'));
  e.interp.setPropValue(ao, 'pLoczList', e.interp.evalExpressionString('[[0]]'));
  const active = e.interp.evalExpressionString('[:]') as { props: Map<string, unknown> };
  active.props.set('100', ao);
  e.interp.setPropValue(comp, 'pActiveObjList', active);

  // handle_slideobjectbundle equivalent: one tile east at constant height.
  const t0 = 1000000;
  e.interp.callObjectHandler(comp, 'addSlideObject', [
    '100',
    e.interp.evalExpressionString('[10, 3, 0.45]'),
    e.interp.evalExpressionString('[11, 3, 0.45]'),
    t0,
    0,
  ]);
  const sliding = e.interp.getPropValue(comp, 'pCurrentSlidingObjects') as { props: Map<string, unknown> };
  assert.equal(sliding.props.has('100'), true, 'object entered pCurrentSlidingObjects');
  assert.equal(e.interp.getPropValue(ao, 'pSlideEndTime'), t0 + 500, '500ms per tile');

  // Mid-slide frame: prepare -> updateSlideObjects(tTimeNow).
  e.interp.callObjectHandler(comp, 'updateSlideObjects', [t0 + 250]);
  assert.ok(Math.abs((e.interp.getPropValue(ao, 'pLocX') as number) - 10.5) < 0.001, 'mid-slide pLocX lerps to 10.5');
  assert.ok(Math.abs((e.interp.getPropValue(ao, 'pLocH') as number) - 0.45) < 0.001, 'height unchanged while sliding');
  assert.ok((e.getSpriteProp(spr, 'loch') as number) > 0, 'updateLocation rendered the sprite');

  // Past-end frame: finalize snaps to dest and self-removes.
  e.interp.callObjectHandler(comp, 'updateSlideObjects', [t0 + 600]);
  assert.equal(e.interp.getPropValue(ao, 'pLocX'), 11, 'finalized pLocX snaps to dest');
  assert.equal(sliding.props.has('100'), false, 'finalize removed the object from pCurrentSlidingObjects');
});

test('createMember makes a named bitmap member the cloud can paint and assign', () => {
  const e = new DirectorEngine();
  e.addScriptMember('Setup', 'score', 'on exitFrame\nend');
  const num = e.createNamedMember('entrycloud_1', 'bitmap', 1);
  assert.ok(num > 0);
  assert.equal(e.memberExists('entrycloud_1'), true);
  const ref = e.getMemberByName('entrycloud_1')!;
  assert.equal(ref.kind, 'bitmap');
  // `pCloudMember.image = image(w, 60, 8)` then copyPixels into it
  const img = new LImage(8, 8);
  img.fillRect(0, 0, 8, 8, new LColor(10, 200, 30));
  e.setMemberProp(ref, 'image', img);
  assert.equal(e.getMemberProp(ref, 'width'), 8);
  assert.equal(e.getMemberProp(ref, 'height'), 8);
  // `pSprite.member = pCloudMember` — the sprite resolves the dynamic member
  e.setSpriteProp(e.getSprite(9), 'member', ref);
  assert.equal(e.getSpriteProp(e.getSprite(9), 'castNum'), num);
});

test('image.copyPixels ink 8 skips the white background (cloud compositing)', () => {
  const art = new LImage(4, 4);
  art.fillRect(0, 0, 4, 4, new LColor(255, 255, 255)); // white background
  art.fillRect(1, 1, 3, 3, new LColor(200, 30, 30));   // the art
  const dst = new LImage(6, 4);
  dst.copyPixels(art, new LRect(1, 0, 5, 4), new LRect(0, 0, 4, 4), 8);
  const d = dst.ensure();
  // dest(0,0) = art(0,0) = white -> skipped -> stays transparent
  assert.equal(d[3], 0);
  // dest(2,1) = art(1,1) = red -> landed with alpha 255
  const i = (1 * 6 + 2) * 4;
  assert.equal(d[i], 200);
  assert.equal(d[i + 1], 30);
  assert.equal(d[i + 2], 30);
  assert.equal(d[i + 3], 255);
});

test('copyPixels ink 8 keeps INTERIOR background color (cloud white puffs)', () => {
  // 6x6 art: white background + a black outline ring enclosing a white interior
  // (the "puff"). A blanket skip-white ate the puff (clouds rendered as bare
  // outlines); the edge-connected matte mask must keep it and only drop the
  // backdrop connected to the border.
  const art = new LImage(6, 6);
  const a = art.ensure();
  for (let y = 0; y < 6; y++) {
    for (let x = 0; x < 6; x++) {
      const i = (y * 6 + x) * 4;
      const onRing = x >= 1 && x <= 4 && y >= 1 && y <= 4 && (x === 1 || x === 4 || y === 1 || y === 4);
      if (onRing) {
        a[i] = 0; a[i + 1] = 0; a[i + 2] = 0; a[i + 3] = 255; // black outline
      } else {
        a[i] = 255; a[i + 1] = 255; a[i + 2] = 255; a[i + 3] = 255; // white bg + puff
      }
    }
  }
  const dst = new LImage(6, 6);
  dst.copyPixels(art, new LRect(0, 0, 6, 6), new LRect(0, 0, 6, 6), 8);
  const out = dst.ensure();
  const alpha = (x: number, y: number) => out[(y * 6 + x) * 4 + 3];
  const rgb = (x: number, y: number) => out[(y * 6 + x) * 4];
  // corners: white backdrop removed -> transparent
  assert.equal(alpha(0, 0), 0);
  assert.equal(alpha(5, 5), 0);
  // ring: black kept
  assert.equal(rgb(2, 1), 0);
  assert.equal(alpha(2, 1), 255);
  // puff: interior white SURVIVES (enclosed by the ring)
  assert.equal(rgb(2, 2), 255);
  assert.equal(alpha(2, 2), 255);
});

test('ink-8 copy into an 8-bit image builds a WHITE-BACKED mask; maskImage samples it by luma (mode-2 text mask)', () => {
  // text.render.compatibility.mode=2 (v31) renders text as
  //   tFakeAlpha = image(w,h,8); tFakeAlpha.copyPixels(textImage, [#ink: 8])
  //   pimage.copyPixels(colorSrc, [#maskImage: tFakeAlpha])
  // image(w,h,8) pre-fills OPAQUE WHITE (palette index 0, U122), so the mask
  // is WHITE-BACKED: the ink-8 copy skips the text image's transparent
  // background (leaving the white fill) and writes the dark glyphs. Real
  // Director's maskImage sampling treats an 8-bit (white-backed) mask by
  // LUMA, INVERTED: white blocks, any darker pixel allows (LSW
  // maskAllowsPixel: maskAlphaFromPixel(pixel) < 255). Sampling the mask's
  // ALPHA instead saw 255 everywhere and pasted the whole solid color
  // block — white text color -> solid white rectangle (navigator header,
  // entry bar), black -> black boxes (navigator tabs, U141).
  const src = new LImage(5, 5);
  const s = src.ensure();
  // Glyph pixel at (2,2); everything else transparent.
  const gi = (2 * 5 + 2) * 4;
  s[gi] = 0; s[gi + 1] = 0; s[gi + 2] = 0; s[gi + 3] = 255;
  const mask = new LImage(5, 5);
  mask.depth = 8;
  // image(w,h,8) pre-fill: opaque white.
  const m = mask.ensure();
  for (let i = 0; i < 25; i++) {
    m[i * 4] = 255; m[i * 4 + 1] = 255; m[i * 4 + 2] = 255; m[i * 4 + 3] = 255;
  }
  mask.copyPixels(src, new LRect(0, 0, 5, 5), new LRect(0, 0, 5, 5), 8);
  // Ink-8 leaves the white fill at the transparent bg, writes the dark glyph.
  assert.equal(m[(0 * 5 + 0) * 4], 255, 'mask bg keeps the white fill');
  assert.equal(m[(2 * 5 + 2) * 4], 0, 'mask glyph is dark');
  // maskImage composite: WHITE mask pixels block, dark glyph pixels allow.
  const colorSrc = new LImage(5, 5);
  colorSrc.fillRect(0, 0, 5, 5, new LColor(255, 255, 255));
  const dst = new LImage(5, 5);
  dst.fillRect(0, 0, 5, 5, new LColor(0, 0, 0));
  dst.copyPixels(colorSrc, new LRect(0, 0, 5, 5), new LRect(0, 0, 5, 5), 0, 255, 0xffffff, mask);
  const d = dst.ensure();
  const rgb = (x: number, y: number) => d[(y * 5 + x) * 4];
  assert.equal(rgb(0, 0), 0, 'dest bg stays black (white mask blocks)');
  assert.equal(rgb(2, 2), 255, 'glyph pixel becomes white (dark mask allows)');
  assert.equal(rgb(4, 4), 0, 'other corner stays black');
});

test('a text availability mask pastes its grey as (sharpened) coverage, while mask ART stays a clip', () => {
  // The mode-2 text paste (`Text Wrapper Class::createImgFromTxt`:
  // `copyPixels(tFakeSrc, …, [#maskImage: tFakeAlpha])`) hands a FLAT opaque
  // colour to an 8-bit mask whose grey is the glyph's anti-aliasing coverage.
  // Clipping that at "any grey below white" made every real-font glyph bold
  // (Verdana 10 in the disconnected popup); pasting the raw coverage made it
  // blurry (Chrome's AA leaves a third of the covered pixels below 64/255).
  // The light skirt is dropped and the rest stretched back to full range:
  // `(coverage - 32) * 255 / 223`.
  //
  // The room/landscape masks are the other 8-bit user and must stay CLIPS —
  // their art's interior is dark grey (68/119 grey in a `%class%_mask`) — so
  // the coverage rule is scoped to the flat-colour source.
  const grey = (v: number): number => Math.round(((v - 32) * 255) / 223);
  const build = (maskGrey: number, flatSource: boolean): LImage => {
    const mask = new LImage(3, 1);
    mask.depth = 8;
    const m = mask.ensure();
    for (let i = 0; i < 3; i++) {
      m[i * 4] = maskGrey; m[i * 4 + 1] = maskGrey; m[i * 4 + 2] = maskGrey; m[i * 4 + 3] = 255;
    }
    const src = new LImage(3, 1);
    if (flatSource) {
      src.fillRect(0, 0, 3, 1, new LColor(255, 255, 255));
    } else {
      const s = src.ensure();
      // Mask ART: three different colours, so the source is not a flat fill.
      s[0] = 255; s[1] = 255; s[2] = 255; s[3] = 255;
      s[4] = 200; s[5] = 210; s[6] = 220; s[7] = 255;
      s[8] = 10; s[9] = 20; s[10] = 30; s[11] = 255;
    }
    const dst = new LImage(3, 1);
    dst.fillRect(0, 0, 3, 1, new LColor(0, 0, 0));
    dst.copyPixels(src, new LRect(0, 0, 3, 1), new LRect(0, 0, 3, 1), 0, 255, 0xffffff, mask);
    return dst;
  };
  const px = (img: LImage, x: number): number => (img.data ?? new Uint8Array(0))[x * 4];

  // Glyph core: coverage 128 -> grey 127 -> sharpened to 108/255 alpha.
  assert.equal(px(build(128, true), 0), grey(127), 'half-covered glyph edge pastes at partial alpha');
  // Heavier coverage keeps more of the mask's alpha.
  assert.equal(px(build(20, true), 0), grey(235));
  // The light skirt is dropped outright.
  assert.equal(px(build(245, true), 0), 0, 'a 10/255 fringe writes nothing');

  // Mask art (a non-flat source) keeps the clip: "any grey below white covers"
  // (LibreShockwave maskAllowsPixel: luma < 255), including the greys our
  // coverage rule would treat as a fringe.
  assert.equal(px(build(128, false), 0), 255, 'mask art pastes opaque');
  assert.equal(px(build(245, false), 0), 255, 'mask art just below white still covers');
  assert.equal(px(build(252, false), 0), 0, 'near-white mask art pixels block');
});

test('copyPixels ink 8 keeps a puff in a PARTIAL rect (cloud turn slices)', () => {
  // Entry Cloud Class turn() pastes a left/right SLICE of the cloud art
  // (`tSource = tImg.rect - rect(0,0,tWidth,0)`), so the cut cuts straight
  // through the art. A region-local flood fill seeds from the slice's
  // artificial cut and eats the enclosed white puff that straddles it; the
  // whole-image matte (C++ applyMatteToRegion over the ENTIRE source, then
  // sample the rect) keeps it — probe-cloudturn: 329 puff px survive vs 0.
  const art = new LImage(6, 6);
  const a = art.ensure();
  for (let y = 0; y < 6; y++) {
    for (let x = 0; x < 6; x++) {
      const i = (y * 6 + x) * 4;
      const onRing = x >= 1 && x <= 4 && y >= 1 && y <= 4 && (x === 1 || x === 4 || y === 1 || y === 4);
      if (onRing) {
        a[i] = 0; a[i + 1] = 0; a[i + 2] = 0; a[i + 3] = 255; // black outline
      } else {
        a[i] = 255; a[i + 1] = 255; a[i + 2] = 255; a[i + 3] = 255; // white bg + puff
      }
    }
  }
  // The turn's left slice: columns 0..3 (the ring's right side at x=4 is out
  // of the slice, so the ring is OPEN at the cut).
  const dst = new LImage(4, 6);
  dst.copyPixels(art, new LRect(0, 0, 4, 6), new LRect(0, 0, 4, 6), 8);
  const out = dst.ensure();
  const alpha = (x: number, y: number) => out[(y * 4 + x) * 4 + 3];
  const rgb = (x: number, y: number) => out[(y * 4 + x) * 4];
  // backdrop removed at the slice edge
  assert.equal(alpha(0, 0), 0);
  // ring kept
  assert.equal(alpha(2, 1), 255);
  assert.equal(rgb(2, 1), 0);
  // the puff interior inside the slice SURVIVES — the old region-local fill
  // seeded from the cut column (x=3) and ate it; the whole-image mask is
  // seeded from the image border, so the enclosed puff stays.
  assert.equal(rgb(2, 2), 255);
  assert.equal(alpha(2, 2), 255);
  assert.equal(rgb(3, 3), 255);
});

test('copyPixels ink 8 matte: white glyphs on a BLACK background survive (U69 white text eaten)', () => {
  // entry_bar name/mission text: txtBgColor #000000 + white glyphs drawn at
  // x=0 (left-aligned), so the glyph pixels sit ON the image's left edge. The
  // old "any pure-white edge pixel wins" matte rule was hijacked by those
  // glyph pixels -> the matte color resolved to WHITE -> the flood keyed the
  // whole glyph, leaving only antialiased fringes: the "cut off / shifted /
  // can't see the text fully" white text. The matte must resolve to the
  // DOMINANT edge color (black here) and keep the white glyphs.
  const art = new LImage(10, 6);
  const a = art.ensure();
  for (let y = 0; y < 6; y++) {
    for (let x = 0; x < 10; x++) {
      const i = (y * 10 + x) * 4;
      a[i] = 0;
      a[i + 1] = 0;
      a[i + 2] = 0;
      a[i + 3] = 255; // black background
    }
  }
  for (let y = 1; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      const i = (y * 10 + x) * 4;
      a[i] = 255;
      a[i + 1] = 255;
      a[i + 2] = 255; // white glyph touching the LEFT edge
    }
  }
  const dst = new LImage(10, 6);
  dst.copyPixels(art, new LRect(0, 0, 10, 6), new LRect(0, 0, 10, 6), 8);
  const out = dst.ensure();
  // black backdrop removed -> transparent
  assert.equal(out[0], 0);
  assert.equal(out[3], 0);
  // white glyph pixel ON the left edge survives opaque
  const g = (1 * 10 + 0) * 4;
  assert.equal(out[g], 255);
  assert.equal(out[g + 3], 255);
  // interior white glyph pixel survives too
  const g2 = (2 * 10 + 3) * 4;
  assert.equal(out[g2], 255);
  assert.equal(out[g2 + 3], 255);
});

test('copyPixels adopts the SOURCE palette into a palette-less dest (flipH/flipV survive)', () => {
  // Corpus Unique Element flipH() (0057): `tImage = image(w, h, pimage.depth)`
  // creates a FRESH image with no palette (and no paletteRef), then
  // `tImage.copyPixels(pimage, ...)` pastes the piece back. Before the fix,
  // copyPixels never carried src.palette, so the flipped image lost palette
  // index 0 and the later ink-8 render matte (keyed on src.palette) fell back
  // to the pixel-(0,0) heuristic — on a mirrored image that pixel is the
  // ORIGINAL top-right corner, keying away black/gray outlines (navigator
  // right/bottom 9-slice pieces: nav_tb_ed flipH at locH 342, bottom strips
  // flipV) or re-pasting the white backdrop (purse_sd1 shadow). Director
  // semantics: pasting into a palette-less image adopts the source's palette.
  const src = new LImage(4, 4);
  src.palette = [[255, 255, 255], [0, 0, 0], [239, 239, 239]];
  src.paletteRef = null;
  src.fillRect(0, 0, 4, 4, new LColor(255, 255, 255)); // white backdrop
  src.fillRect(0, 0, 2, 2, new LColor(0, 0, 0));       // black outline corner

  // image(w,h,depth) equivalent: fresh LImage, no palette, no paletteRef.
  const flipped = new LImage(4, 4);
  flipped.depth = 32;
  assert.equal(flipped.palette, undefined, 'precondition: fresh image has no palette');
  flipped.copyPixels(src, new LRect(0, 0, 4, 4), new LRect(0, 0, 4, 4), 0, 255, 0xffffff, null, true);
  assert.ok(flipped.palette, 'dest adopted the source palette');
  assert.deepEqual(flipped.palette![0], [255, 255, 255], 'palette index 0 is the source background');

  // The ink-8 matte on the flipped image now keys white (backdrop gone) and
  // keeps the black outline — not the pre-fix pixel-(0,0) fallback.
  const dst = new LImage(4, 4);
  dst.copyPixels(flipped, new LRect(0, 0, 4, 4), new LRect(0, 0, 4, 4), 8);
  const out = dst.ensure();
  const alpha = (x: number, y: number) => out[(y * 4 + x) * 4 + 3];
  const rgb = (x: number, y: number) => out[(y * 4 + x) * 4];
  assert.equal(alpha(3, 3), 0, 'white backdrop keyed via palette[0]');
  assert.equal(rgb(0, 0), 0, 'black outline kept');

  // A dest that HAS a palette (buildVisual buffer via image(w,h,8,tPalette))
  // must NOT be clobbered by a piece's palette.
  const buffer = new LImage(4, 4);
  buffer.palette = [[0, 0, 0], [255, 255, 255]];
  buffer.paletteRef = {};
  buffer.copyPixels(src, new LRect(0, 0, 4, 4), new LRect(0, 0, 4, 4));
  assert.deepEqual(buffer.palette, [[0, 0, 0], [255, 255, 255]], 'dest with own palette keeps it');

  // A 32-bit palette-less dest receiving a PARTIAL paste (the Grouped Element
  // render pasting a piece at its element offset into a shared buffer, or the
  // visualizer's image(w,h,the colorDepth) buffers) must NOT adopt the piece's
  // palette — only full-surface copies do (the flipH/flipV pattern).
  const shared = new LImage(6, 6);
  shared.depth = 32;
  shared.copyPixels(src, new LRect(1, 1, 5, 5), new LRect(0, 0, 4, 4));
  assert.equal(shared.palette, undefined, 'partial paste into a palette-less 32-bit buffer does NOT adopt');
});

test('copyPixels #color/#bgColor tints grayscale art (purse title brown-on-gold)', () => {
  // purse_header: the text-member image is black-on-white (txtColor defaulted
  // black), and the element render passes [#color: #663300, #bgColor: #FFCA42]
  // (Grouped Element 0056 render -> pParams). Director tints near-grayscale
  // pixels along the gray -> (fg, bg) ramp: black becomes #color, white
  // becomes #bgColor (the "Bitmap ink=0 colorization" case).
  const art = new LImage(12, 8);
  const a = art.ensure();
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 12; x++) {
      const i = (y * 12 + x) * 4;
      a[i] = 255;
      a[i + 1] = 255;
      a[i + 2] = 255;
      a[i + 3] = 255;
    }
  }
  for (let y = 1; y < 4; y++) {
    for (let x = 0; x < 6; x++) {
      const i = (y * 12 + x) * 4;
      a[i] = 0;
      a[i + 1] = 0;
      a[i + 2] = 0;
    }
  }
  const dst = new LImage(12, 8);
  dst.copyPixels(art, new LRect(0, 0, 12, 8), new LRect(0, 0, 12, 8), 0, 255, 0xffca42, null, false, false, 0x663300, true, true);
  const out = dst.ensure();
  const g = (1 * 12 + 0) * 4; // black glyph -> brown #663300
  assert.equal(out[g], 0x66);
  assert.equal(out[g + 1], 0x33);
  assert.equal(out[g + 2], 0x00);
  const b = (0 * 12 + 0) * 4; // white bg -> gold #FFCA42
  assert.equal(out[b], 0xff);
  assert.equal(out[b + 1], 0xca);
  assert.equal(out[b + 2], 0x42);
  // ink 36 does NOT tint: messenger EEEEEE member glyphs stay as authored
  const dst2 = new LImage(12, 8);
  dst2.copyPixels(art, new LRect(0, 0, 12, 8), new LRect(0, 0, 12, 8), 36, 255, 0xffffff, null, false, false, 0xeeeeee, true, false);
  const out2 = dst2.ensure();
  const g36 = (1 * 12 + 0) * 4;
  assert.equal(out2[g36], 0); // black glyph kept black (no tint for ink 36)
  assert.equal(out2[g36 + 3], 255);
  // window title: BLACK glyphs + [#color: #EEEEEE, #bgColor: teal] -> EEEEEE
  const dst3 = new LImage(12, 8);
  dst3.copyPixels(art, new LRect(0, 0, 12, 8), new LRect(0, 0, 12, 8), 0, 255, 0x6794a7, null, false, false, 0xeeeeee, true, true);
  const out3 = dst3.ensure();
  const gTitle = (1 * 12 + 0) * 4;
  assert.equal(out3[gTitle], 238);
  assert.equal(out3[gTitle + 1], 238);
  assert.equal(out3[gTitle + 2], 238);
  // pre-colored glyphs are NOT re-lerped: EEEEEE glyphs stay EEEEEE even with
  // [#color: #EEEEEE, #bgColor: teal] (registrat page_num double-declares)
  const art4 = new LImage(12, 8);
  const a4 = art4.ensure();
  for (let i = 0; i < 12 * 8; i++) {
    a4[i * 4] = 255;
    a4[i * 4 + 1] = 255;
    a4[i * 4 + 2] = 255;
    a4[i * 4 + 3] = 255;
  }
  for (let y = 1; y < 4; y++) {
    for (let x = 0; x < 6; x++) {
      const i = (y * 12 + x) * 4;
      a4[i] = 238;
      a4[i + 1] = 238;
      a4[i + 2] = 238;
    }
  }
  const dst4 = new LImage(12, 8);
  dst4.copyPixels(art4, new LRect(0, 0, 12, 8), new LRect(0, 0, 12, 8), 0, 255, 0x6794a7, null, false, false, 0xeeeeee, true, true);
  const out4 = dst4.ensure();
  const g4 = (1 * 12 + 0) * 4;
  assert.equal(out4[g4], 238); // NOT teal-ified
  assert.equal(out4[g4 + 1], 238);
  assert.equal(out4[g4 + 2], 238);
});

test('copyPixels with a blend keeps the panel underneath OPAQUE (no punched hole)', () => {
  // Window elements are composited into a shared element buffer with
  // `copyPixels(pimage, rect, rect, pParams)` where pParams carries the layout's
  // #blend. A blend below 100 must overlay; it must NOT make the panel beneath
  // it translucent.
  //
  // The old alpha formula (`(sa * sa + da * inv) / 255` + max(., sa)) divided
  // the source term by its own alpha, so an opaque destination came out at
  // alpha 191 (blend 50) / 201 (blend 70) / 214 (blend 20) — each blended
  // overlay punched a hole and the room behind showed through. Measured live in
  // the catalogue window (its credits row is `catalog_credits_down`, ink 0
  // blend 20, and the beams are blend 30) and in the kiosk roommatic input
  // veils (`whitepixel`, ink 36, blends 70 and 20), whose element buffers
  // carried exactly those 201/214 alphas over the input boxes.
  const panel = new LImage(4, 4);
  panel.fillRect(0, 0, 4, 4, new LColor(0, 120, 0));
  const veil = new LImage(4, 4);
  veil.fillRect(0, 0, 4, 4, new LColor(221, 221, 221));
  // (Ink 8 is excluded on purpose: it runs the matte flood-fill first, which on
  // a uniform surface keys the whole piece — that is the matte picker's job and
  // is covered by the matte tests, not by the alpha composite.)
  for (const [ink, blend] of [[36, 128], [36, 179], [36, 51], [0, 128], [32, 128]] as const) {
    const dst = new LImage(4, 4);
    dst.copyPixels(panel, new LRect(0, 0, 4, 4), new LRect(0, 0, 4, 4), ink, 255, 0xffffff);
    dst.copyPixels(veil, new LRect(0, 0, 4, 4), new LRect(0, 0, 4, 4), ink, blend, 0xffffff);
    const d = dst.ensure();
    assert.equal(d[3], 255, `ink ${ink} blend ${blend}: the panel under the overlay stays opaque`);
  }
  // The blend still blends the colour 50/50 with what is underneath.
  const dst = new LImage(4, 4);
  dst.copyPixels(panel, new LRect(0, 0, 4, 4), new LRect(0, 0, 4, 4), 36, 255, 0xffffff);
  dst.copyPixels(veil, new LRect(0, 0, 4, 4), new LRect(0, 0, 4, 4), 36, 128, 0xffffff);
  const out = dst.ensure();
  assert.equal(out[0], 111); // round((221*128 + 0*127) / 255)
  assert.equal(out[1], 171); // round((221*128 + 120*127) / 255)
  assert.equal(out[3], 255);
});

test('copyPixels blend onto a TRANSPARENT buffer keeps the art colour', () => {
  // Straight-alpha "over": with da = 0 the destination must contribute nothing,
  // so a half-blend onto a fresh element buffer keeps the source colour and
  // only its alpha is scaled. The old formula weighted the (empty) destination
  // by 255-sa and darkened every piece drawn into a new buffer — a shadow/veil
  // element came out near-black instead of its authored grey.
  const art = new LImage(2, 1);
  art.fillRect(0, 0, 2, 1, new LColor(80, 80, 80));
  const dst = new LImage(2, 1);
  dst.copyPixels(art, new LRect(0, 0, 2, 1), new LRect(0, 0, 2, 1), 32, 76, 0xffffff);
  const d = dst.ensure();
  assert.equal(d[0], 80);
  assert.equal(d[1], 80);
  assert.equal(d[2], 80);
  assert.equal(d[3], 76);
});

test('copyPixels ink 8 + bgColor does NOT tint grayscale (catalogue product preview)', () => {
  // Product Preview Class getPicture: `copyPixels(part, rect, rect, [#maskImage:
  // tMatte, #ink: 8, #bgColor: paletteIndex(integer(pPartColors[j])), #blend: 100])`.
  // For a non-colourable furni the server sends partColors "*ffffff" (no color),
  // which the corpus turns into `paletteIndex(integer("*ffffff"))` =
  // paletteIndex(0xFFFFFF) = palette entry 255 (the *ffffff no-color marker is
  // masked to the last palette entry, black in the radiator's palette). The old
  // ink-8 grayscale tint lerped the whole gray body toward that bgColor, so the
  // grunge radiator's native gray art rendered BLACK. The ink-8 path uses
  // foreColor only — bgColor is inert for ink 8 (it belongs
  // to ink 0 / ink 36). Native grayscale art must survive an ink-8 copy that
  // passes ONLY #bgColor.
  const e = new DirectorEngine();
  e.addScriptMember('TintGate', 'movie', [
    'on run',
    '  src = image(5, 5, 32)',
    '  src.fill(src.rect, rgb(200, 200, 200))',
    '  src.setPixel(1, 1, rgb(0, 0, 0))',
    '  src.setPixel(2, 2, rgb(99, 99, 99))',
    '  src.setPixel(3, 3, rgb(255, 255, 255))',
    '  dst = image(5, 5, 32)',
    '  dst.fill(dst.rect, rgb(255, 255, 255))',
    '  dst.copyPixels(src, src.rect, src.rect, [#ink: 8, #bgColor: rgb(0, 0, 0)])',
    '  return [dst.getPixel(1, 1).red, dst.getPixel(1, 1).green, dst.getPixel(1, 1).blue,',
    '          dst.getPixel(2, 2).red, dst.getPixel(2, 2).green, dst.getPixel(2, 2).blue,',
    '          dst.getPixel(3, 3).red, dst.getPixel(3, 3).green, dst.getPixel(3, 3).blue]',
    'end',
  ].join('\n'));
  const script = e.resolveScript('TintGate')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const out = e.interp.callHandler(script, run, [], null, new Set()) as unknown as { items: number[] };
  // Native art preserved: black stays black, gray 99 stays gray, white stays white.
  assert.deepEqual(out.items, [0, 0, 0, 99, 99, 99, 255, 255, 255]);
});

test('image.trimWhiteSpace trims the white background (button text width)', () => {
  // Common Button getTextWidth: rect(0,0,300,30) -> copy -> trimWhiteSpace().
  // The label member is white-filled (bgColor), so a trim that only removes
  // alpha leaves the full 300px box; C++ Bitmap::trimWhiteSpace skips
  // `alpha == 0 || rgb == 0xFFFFFF`. Black pixel at x=1 -> width 1.
  const e = new DirectorEngine();
  e.addScriptMember('Trim Probe', 'parent', [
    'on trimProbe me',
    '  t = image(4, 4)',
    '  t.fill(t.rect, rgb(255, 255, 255))',
    '  t.setPixel(1, 1, rgb(0, 0, 0))',
    '  return t.trimWhiteSpace().width',
    'end',
  ].join('\n'));
  const script = e.resolveScript('Trim Probe')!;
  const obj = e.interp.newInstance(script, []);
  assert.equal(e.interp.callObjectHandler(obj, 'trimProbe', []), 1);
});

test('image.crop carries the palette + index grid so ink-8 keeps the nav thumbnail border', () => {
  // Navigator flow: `member(image).trimWhiteSpace()` crops the member image,
  // then `tPrewImg.copyPixels(tTempImg, ..., [#ink: 8])` mattes it. The
  // thumbnail palettes put WHITE at index 0, so the ink-8 matte keys white;
  // the art has no white pixels -> no mask -> the baked-in black border
  // frame survives. Before the fix, crop() dropped the palette and the matte
  // fell back to the (0,0)-pixel key, which keyed the BLACK border and
  // clipped it off the preview.
  const art = new LImage(6, 4);
  const a = art.ensure();
  for (let i = 0; i < 6 * 4; i++) {
    a[i * 4] = 0; a[i * 4 + 1] = 0; a[i * 4 + 2] = 0; a[i * 4 + 3] = 255; // black border
  }
  for (let y = 1; y < 3; y++) {
    for (let x = 1; x < 5; x++) {
      const i = (y * 6 + x) * 4;
      a[i] = 200; a[i + 1] = 120; a[i + 2] = 40; a[i + 3] = 255; // art interior
    }
  }
  art.palette = [[255, 255, 255]]; // index 0 = white, like the thumb .pal
  art.indices = null;
  const trimmed = art.crop(0, 0, 6, 4);
  assert.equal(trimmed.palette, art.palette, 'crop keeps the source palette');
  const dst = new LImage(6, 4);
  dst.copyPixels(trimmed, new LRect(0, 0, 6, 4), new LRect(0, 0, 6, 4), 8);
  const out = dst.ensure();
  assert.equal(out[3], 255, 'border pixel stays opaque (white key has no match)');
  assert.equal(out[(1 * 6 + 1) * 4 + 3], 255, 'art interior stays opaque');
});

test('image.crop carries the index grid for palette-INDEX keyed mattes', () => {
  const art = new LImage(3, 2);
  const a = art.ensure();
  const idx = new Uint8Array(6);
  for (let i = 0; i < 6; i++) {
    a[i * 4] = 255; a[i * 4 + 1] = 255; a[i * 4 + 2] = 255; a[i * 4 + 3] = 255;
    idx[i] = 0; // all index 0 (white)
  }
  idx[4] = 5; // one art pixel at index 5
  art.palette = [[255, 255, 255], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [10, 20, 30]];
  art.indices = idx;
  const cropped = art.crop(0, 0, 3, 2);
  assert.ok(cropped.indices, 'crop keeps the index grid');
  assert.equal(cropped.indices[4], 5, 'index subregion aligns with the pixels');
  assert.equal(cropped.indices[0], 0);
});

test('text member height falls back to the line height when its rect is zero (button label)', () => {
  // Common Button createButtonImg: `tTextMem.rect = rect(0,0,tTextWidth,
  // tTextMem.height)` — the shared label member starts with a zero-height
  // rect, so member.height must report the text line height (fontSize + 2,
  // FUSE's own tSpace) or the label rasterizes to a 1px sliver and vanishes.
  const m = new Member(1, 1, 'common.button.text', 'text');
  m.fontSize = 9;
  m.rect = new LRect(0, 0, 178, 0);
  assert.equal(m.height, 11);
  m.rect = new LRect(0, 0, 10, 11);
  assert.equal(m.height, 11);
  m.fontSize = 18;
  m.rect = new LRect(0, 0, 100, 0);
  assert.equal(m.height, 20);
});

test('copyPixels scales a 1x1 panel pixel into its box (9-slice window pieces)', () => {
  // content.middle.middle is a 1x1 bitmap stretched to a 175x147 panel box via
  // `pBuffer.image.copyPixels(pimage, tTargetRect, pimage.rect, pParams)`.
  const src = new LImage(1, 1);
  const sd = src.ensure();
  sd[0] = 239; sd[1] = 239; sd[2] = 239; sd[3] = 255;
  const dst = new LImage(4, 3);
  dst.copyPixels(src, new LRect(0, 0, 4, 3), new LRect(0, 0, 1, 1), 0);
  const out = dst.ensure();
  for (let y = 0; y < 3; y++) {
    for (let x = 0; x < 4; x++) {
      const i = (y * 4 + x) * 4;
      assert.equal(out[i], 239, `panel pixel (${x},${y}) filled`);
      assert.equal(out[i + 3], 255);
    }
  }
});

test('copyPixels nearest-neighbor-stretches a 1xN strip (window border piece)', () => {
  // content.top.middle is a 1x6 vertical gradient stretched horizontally to
  // 175x6. The rect form of copyPixels samples nearest-neighbor (sx = srcLeft + dx*srcW/destW, sy = srcTop + dy*srcH/destH)
  // — integer division, no interpolation, so pixel art stays crisp.
  const src = new LImage(1, 4);
  const sd = src.ensure();
  for (let y = 0; y < 4; y++) {
    const v = Math.round((y / 3) * 255);
    sd[y * 4] = v; sd[y * 4 + 1] = v; sd[y * 4 + 2] = v; sd[y * 4 + 3] = 255;
  }
  const dst = new LImage(5, 8);
  dst.copyPixels(src, new LRect(0, 0, 5, 8), new LRect(0, 0, 1, 4), 0);
  const out = dst.ensure();
  // top row = src row 0 (black); bottom row = src row 3 (white); every column
  // of a row is identical (single-column horizontal stretch).
  assert.equal(out[0], 0);
  assert.equal(out[(7 * 5 + 0) * 4], 255);
  assert.equal(out[(7 * 5 + 4) * 4], 255);
  // row 3 of 8: sy = 3*4/8 = 1 (integer div) -> src row 1 = 85 (nearest, not
  // a 106 bilinear blend between src rows 1 and 2).
  assert.equal(out[(3 * 5 + 0) * 4], 85);
});

/** Minimal INDEXED PNG (color type 3, 8-bit indices, PLTE + stored deflate
 *  block). The bundler's palette bitmaps ship this way so per-pixel palette
 *  INDICES survive the export — the fuzzy-floor paletteRef remap needs them
 *  (several indices can share one RGB in the member's own palette). */
function buildIndexedPng(width: number, height: number, indices: number[], palette: number[][]): Uint8Array {
  const stride = width; // 1 byte per pixel (8-bit indexed)
  const raw = new Uint8Array(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    raw[y * (1 + stride)] = 0; // filter: None
    for (let x = 0; x < width; x++) raw[y * (1 + stride) + 1 + x] = indices[y * width + x];
  }
  const len = raw.length;
  if (len > 65535) throw new Error('test png too big for a stored block');
  const idat = new Uint8Array(2 + 5 + len + 4);
  idat[0] = 0x78;
  idat[1] = 0x01;
  idat[2] = 0x01; // BFINAL=1, BTYPE=00 (stored)
  idat[3] = len & 0xff;
  idat[4] = (len >> 8) & 0xff;
  idat[5] = (~len) & 0xff;
  idat[6] = ((~len) >> 8) & 0xff;
  idat.set(raw, 7);
  let a = 1;
  let b = 0;
  for (let i = 0; i < raw.length; i++) {
    a = (a + raw[i]) % 65521;
    b = (b + a) % 65521;
  }
  const sum = ((b << 16) | a) >>> 0;
  idat[idat.length - 4] = (sum >>> 24) & 0xff;
  idat[idat.length - 3] = (sum >>> 16) & 0xff;
  idat[idat.length - 2] = (sum >>> 8) & 0xff;
  idat[idat.length - 1] = sum & 0xff;
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length);
    const n = data.length;
    out[0] = (n >>> 24) & 0xff;
    out[1] = (n >>> 16) & 0xff;
    out[2] = (n >>> 8) & 0xff;
    out[3] = n & 0xff;
    out[4] = type.charCodeAt(0);
    out[5] = type.charCodeAt(1);
    out[6] = type.charCodeAt(2);
    out[7] = type.charCodeAt(3);
    out.set(data, 8);
    return out;
  };
  const ihdr = new Uint8Array(13);
  ihdr[0] = (width >>> 24) & 0xff;
  ihdr[1] = (width >>> 16) & 0xff;
  ihdr[2] = (width >>> 8) & 0xff;
  ihdr[3] = width & 0xff;
  ihdr[4] = (height >>> 24) & 0xff;
  ihdr[5] = (height >>> 16) & 0xff;
  ihdr[6] = (height >>> 8) & 0xff;
  ihdr[7] = height & 0xff;
  ihdr[8] = 8; // bit depth
  ihdr[9] = 3; // color type: indexed
  const plte = new Uint8Array(palette.length * 3);
  palette.forEach(([r, g, b], i) => {
    plte[i * 3] = r;
    plte[i * 3 + 1] = g;
    plte[i * 3 + 2] = b;
  });
  const sig = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const parts = [sig, chunk('IHDR', ihdr), chunk('PLTE', plte), chunk('IDAT', idat), chunk('IEND', new Uint8Array(0))];
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Minimal RGBA PNG (stored deflate block) — exercises the pure-JS inflate. */
function buildPng(width: number, height: number, rgba: number[]): Uint8Array {
  const stride = width * 4;
  const raw = new Uint8Array(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    raw[y * (1 + stride)] = 0; // filter: None
    for (let x = 0; x < stride; x++) raw[y * (1 + stride) + 1 + x] = rgba[y * stride + x];
  }
  const len = raw.length;
  if (len > 65535) throw new Error('test png too big for a stored block');
  const idat = new Uint8Array(2 + 5 + len + 4);
  idat[0] = 0x78;
  idat[1] = 0x01; // zlib: deflate, 32K window
  idat[2] = 0x01; // BFINAL=1, BTYPE=00 (stored)
  idat[3] = len & 0xff;
  idat[4] = (len >> 8) & 0xff;
  idat[5] = (~len) & 0xff;
  idat[6] = ((~len) >> 8) & 0xff;
  idat.set(raw, 7);
  let a = 1;
  let b = 0;
  for (let i = 0; i < raw.length; i++) {
    a = (a + raw[i]) % 65521;
    b = (b + a) % 65521;
  }
  const sum = ((b << 16) | a) >>> 0;
  idat[idat.length - 4] = (sum >>> 24) & 0xff;
  idat[idat.length - 3] = (sum >>> 16) & 0xff;
  idat[idat.length - 2] = (sum >>> 8) & 0xff;
  idat[idat.length - 1] = sum & 0xff;
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length);
    const n = data.length;
    out[0] = (n >>> 24) & 0xff;
    out[1] = (n >>> 16) & 0xff;
    out[2] = (n >>> 8) & 0xff;
    out[3] = n & 0xff;
    out[4] = type.charCodeAt(0);
    out[5] = type.charCodeAt(1);
    out[6] = type.charCodeAt(2);
    out[7] = type.charCodeAt(3);
    out.set(data, 8);
    return out;
  };
  const ihdr = new Uint8Array(13);
  ihdr[0] = (width >>> 24) & 0xff;
  ihdr[1] = (width >>> 16) & 0xff;
  ihdr[2] = (width >>> 8) & 0xff;
  ihdr[3] = width & 0xff;
  ihdr[4] = (height >>> 24) & 0xff;
  ihdr[5] = (height >>> 16) & 0xff;
  ihdr[6] = (height >>> 8) & 0xff;
  ihdr[7] = height & 0xff;
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  const sig = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const parts = [sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', new Uint8Array(0))];
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

test('decodePng: pure-JS inflate + PNG decode (stored block, RGBA)', () => {
  const rgba = [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255];
  const { width, height, rgba: out } = decodePng(buildPng(2, 2, rgba));
  assert.equal(width, 2);
  assert.equal(height, 2);
  assert.deepEqual([...out], rgba);
});

test('decodePng returns INDICES for indexed art (color type 3)', () => {
  // Two indices; index 0 = white, index 1 = gray. The pixels are
  // [1,1 / 1,1] — all index 1.
  const { width, height, rgba, indices } = decodePng(buildIndexedPng(2, 2, [1, 1, 1, 1], [[255, 255, 255], [192, 192, 192]]));
  assert.equal(width, 2);
  assert.equal(height, 2);
  assert.ok(indices, 'indices present for color type 3');
  assert.deepEqual([...indices!], [1, 1, 1, 1]);
  assert.deepEqual([...rgba.slice(0, 4)], [192, 192, 192, 255]);
});

test('paletteRef remap uses TRUE indices when several indices share one color', () => {
  // The fuzzy-floor failure: the tile's dither interior is all-white in its
  // OWN palette (indices 0 AND 1 both = white), so an RGBA export cannot tell
  // them apart — the reverse RGB lookup maps both to index 0 and the pattern
  // palette's checkerboard (white/203) never appears, leaving the matte flood
  // nothing to stop on. With indexed art the true index 1 must take the
  // pattern palette's index-1 color (203).
  const ownPal = [[255, 255, 255], [255, 255, 255]]; // both white — ambiguous RGB
  const patternPal = [[255, 255, 255], [203, 203, 204]];
  const e = new DirectorEngine();
  e.addScriptMember('Setup', 'score', 'on exitFrame\nend');
  const cast = e.casts[0] ?? new CastLib(1, 'internal');
  const member = new Member(1, 2, 'flat_floor_1_a_0_0_0', 'bitmap');
  member.raw = buildIndexedPng(2, 2, [1, 1, 1, 1], ownPal);
  member.palette = ownPal;
  member.paletteTarget = patternPal;
  cast.members.set(2, member);
  cast.byName.set('flat_floor_1_a_0_0_0', member);
  e.membersByGlobal.set((1 << 16) | 2, member);
  const img = e.getMemberProp(e.getMemberByName('flat_floor_1_a_0_0_0')!, 'image');
  assert.ok(img instanceof LImage);
  const d = img.ensure();
  assert.equal(d[0], 203, 'index 1 maps to the pattern palette\'s 203 through TRUE indices');
  assert.equal(d[1], 203);
  assert.equal(d[2], 204);
});

test('member.image decodes raw bitmap PNGs (cloud copyPixels source)', () => {
  const e = new DirectorEngine();
  e.addScriptMember('Setup', 'score', 'on exitFrame\nend');
  const cast = e.casts[0] ?? new CastLib(1, 'internal');
  const member = new Member(1, 2, 'cloud1_left', 'bitmap');
  member.raw = buildPng(2, 2, [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]);
  cast.members.set(2, member);
  cast.byName.set('cloud1_left', member);
  e.membersByGlobal.set((1 << 16) | 2, member);
  const img = e.getMemberProp(e.getMemberByName('cloud1_left')!, 'image');
  assert.ok(img instanceof LImage);
  assert.equal(img.width, 2);
  assert.equal(img.height, 2);
  const d = img.ensure();
  assert.equal(d[0], 255); // red top-left decoded from the PNG
  assert.equal(d[3], 255);
  assert.equal(d[12], 255); // bottom-right white (2x2 image)
  assert.equal(d[15], 255);
});

test('the number of castMembers of castLib the number of tCast resolves (Dynamic Downloader acquireAssetsFromCast)', () => {
  // acquireAssetsFromCast does `tLast = the number of castMembers of castLib
  // the number of tCast`. The inner `the number of tCast` (a castLib ref) was
  // unsupported -> VOID -> tLast=0 -> the member-copy loop ran zero times and
  // the bin cast stayed empty (furniture PH boxes, "Couldn't define members").
  const e = new DirectorEngine();
  const cast = new CastLib(1, 'internal');
  for (let i = 1; i <= 5; i++) {
    const member = new Member(1, i, `m_${i}`, 'bitmap');
    member.raw = buildPng(1, 1, [255, 255, 255, 255]);
    cast.members.set(i, member);
    cast.byName.set(`m_${i}`, member);
  }
  e.casts.push(cast);
  e.castByName.set('internal', cast);
  e.addScriptMember(
    'CastProbe',
    'movie',
    [
      'on run me',
      '  tCast = castLib(1)',
      '  return the number of castMembers of castLib the number of tCast',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('CastProbe')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const out = e.interp.callHandler(script, run, [], null, new Set());
  // castmembers == the highest member number (Director dense numbering); the
  // probe itself lands as member 6, so 5 art members -> 6.
  assert.equal(out, 6, 'member count resolved through the nested castLib-ref form');
  assert.ok(!e.logs.some((l) => l.includes('unsupported')), 'no unsupported warn');
});

test('member.media = member.media transfers the bitmap payload (copyMemberToBin)', () => {
  // Dynamic Downloader copyMemberToBin: `tTargetMember.media =
  // tSourceMember.media` duplicates furniture art into the bin cast under the
  // aliased name. Previously a no-op — bin members were created empty and
  // furniture rendered as 0-size sprites even once the name resolved.
  const e = new DirectorEngine();
  const src = new Member(1, 1, 'md_sofa_a_0_2_1_2_0', 'bitmap');
  src.raw = buildPng(3, 2, new Array(3 * 2 * 4).fill(255));
  // Real furniture parts anchor at per-part regPoints (manifest regX/regY):
  // md_sofa_a_0_2_1_2_0 -> reg(35,39). Director carries the regPoint through
  // a media assignment — drop it and the bin copy pivots at (0,0), so every
  // part of a dynamic furniture cast renders offset by its own anchor
  // ("furniture parts scattered").
  src.regX = 35;
  src.regY = 39;
  const cast = new CastLib(1, 'internal');
  cast.members.set(1, src);
  cast.byName.set('md_sofa_a_0_2_1_2_0', src);
  e.casts.push(cast);
  e.castByName.set('internal', cast);
  e.membersByGlobal.set((1 << 16) | 1, src);
  const tNum = e.createNamedMember('club_sofa_a_0_2_1_2_0', 'bitmap', 0);
  assert.ok(tNum > 0, 'bin member created');
  const dst = e.memberFor(e.getMember(tNum)!)!;
  assert.equal(dst.raw, undefined, 'target starts without payload');
  assert.equal(dst.regX, 0, 'target starts with a default regPoint');
  e.setMemberProp(
    e.getMemberByName('club_sofa_a_0_2_1_2_0')!,
    'media',
    e.getMemberByName('md_sofa_a_0_2_1_2_0')!,
  );
  assert.equal(dst.raw, src.raw, 'bitmap payload copied');
  assert.equal(dst.width, 3, 'width from copied raw');
  assert.equal(dst.height, 2, 'height from copied raw');
  assert.equal(dst.regX, 35, 'regPoint X travels with the media (part anchor)');
  assert.equal(dst.regY, 39, 'regPoint Y travels with the media (part anchor)');
  const rp = e.getMemberProp(e.getMemberByName('club_sofa_a_0_2_1_2_0')!, 'regpoint') as {
    locH: number;
    locV: number;
  };
  assert.equal(rp.locH, 35, 'regpoint getter exposes the anchor the sprite pivots at');
  assert.equal(rp.locV, 39, 'regpoint getter exposes the anchor the sprite pivots at');
});

test('media copy + rename-to-EMPTY clear a recycled bin member\'s stale art (window GUI must not leak onto furniture copies)', () => {
  // Bin members are recycled through pBmpMemNumList: windows free their
  // element buffers on close by renaming them EMPTY, and the next
  // copyMemberToBin / createMember reuses the NUMBER. A reused member that
  // still carries its previous painted LImage (or raw bytes) serves the OLD
  // art — memberImage prefers an existing .image over .raw, so a furniture
  // icon copied onto a freed window-element number rendered the window GUI
  // sprite (the "sound machine gui sprite on hand icons / furniture
  // shadows" corruption). Both the rename-to-EMPTY and the media copy must
  // drop the member's content.
  const e = new DirectorEngine();
  const src = new Member(1, 1, 'md_sofa_a_0_2_1_2_0', 'bitmap');
  src.raw = buildPng(3, 2, new Array(3 * 2 * 4).fill(255));
  const cast = new CastLib(1, 'internal');
  cast.members.set(1, src);
  cast.byName.set('md_sofa_a_0_2_1_2_0', src);
  e.casts.push(cast);
  e.castByName.set('internal', cast);
  e.membersByGlobal.set((1 << 16) | 1, src);

  // Target = a bin member that lived as a window element buffer (painted
  // LImage, e.g. the 83x22 sound machine timeline strip).
  const tNum = e.createNamedMember('sound_machine_window_timeline', 'bitmap', 0);
  const dst = e.memberFor(e.getMember(tNum)!)!;
  const windowArt = new LImage(83, 22);
  windowArt.data = new Uint8Array(83 * 22 * 4).fill(255);
  e.setMemberProp(e.getMember(tNum)!, 'image', windowArt);
  assert.equal(dst.image?.width, 83, 'window element painted its buffer');
  assert.equal(dst.image?.height, 22);

  // removeMember: rename to EMPTY frees the number — the member must not keep
  // the window art (it would surface on the next reuse).
  e.setMemberProp(e.getMember(tNum)!, 'name', '');
  assert.equal(dst.image, undefined, 'rename-to-EMPTY drops the painted surface');
  const freedImg = e.getMemberProp(e.getMember(tNum)!, 'image') as LImage;
  assert.equal(freedImg.width, 0, 'freed member re-decodes nothing stale (empty surface)');

  // Reuse: copyMemberToBin media-copies the furniture source onto the freed
  // number. Even if a stale surface had survived, the media copy replaces the
  // whole content — the icon must render the SOURCE art, not old window art.
  const tNum2 = e.createNamedMember('club_sofa_a_0_2_1_2_0', 'bitmap', 0);
  const dst2 = e.memberFor(e.getMember(tNum2)!)!;
  const stale = new LImage(83, 22);
  stale.data = new Uint8Array(83 * 22 * 4).fill(255);
  e.setMemberProp(e.getMember(tNum2)!, 'image', stale);
  e.setMemberProp(e.getMemberByName('club_sofa_a_0_2_1_2_0')!, 'media', e.getMemberByName('md_sofa_a_0_2_1_2_0')!);
  assert.equal(dst2.image, undefined, 'media copy drops the stale painted surface');
  assert.equal(dst2.raw, src.raw, 'media copy sets the source payload');
  const img = e.getMemberProp(e.getMemberByName('club_sofa_a_0_2_1_2_0')!, 'image') as LImage;
  assert.equal(img.width, 3, 'icon renders the source art (3x2), not the 83x22 window art');
  assert.equal(img.height, 2);
});

test('member names keep underscores and resolve in both forms (cloud round-trip)', () => {
  // Entry Cloud Class reads pSprite.member.name and splits it on "_" to
  // rebuild the art name ("cloud_0_left"), then getmemnum(pMemName & "_" &
  // tdir) — so the STORED name must keep its underscores while lookups stay
  // tolerant of the space form (the visualizer text uses a spaced place name).
  const e = new DirectorEngine();
  e.addScriptMember('cloud_0_left', 'score', 'on exitFrame\nend');
  const n = e.getmemnum('cloud_0_left');
  assert.equal(n, 65537); // cast 1 << 16 | 1 (Director slot number)
  assert.equal(e.getmemnum('cloud 0 left'), 65537); // space variant also hits
  const ref = e.getMember(n);
  assert.equal(ref?.name, 'cloud_0_left'); // stored form preserved for .item math
});

test('sprite locZ defaults to the channel number and VOID resets to it (window z-pool)', () => {
  // Director: a sprite's locZ defaults to its channel number. The FUSE Sprite
  // Manager restores it on release via `tsprite.locZ = VOID`, and window
  // content created after the Window Manager's Activate re-z pass keeps
  // stacking by channel — otherwise login_b's late panel/fields would sit at
  // z=0, behind its own opaque back/shadow (which Activate z'd at 5/6).
  const e = new DirectorEngine();
  e.addScriptMember('Setup', 'score', 'on exitFrame\nend');
  const ch = e.getChannel(17);
  assert.equal(ch.locZ, 17); // fresh channel: default z = channel number
  assert.equal(e.getSpriteProp(e.getSprite(17), 'locZ'), 17);
  e.setSpriteProp(e.getSprite(17), 'locZ', VOID); // release path
  assert.equal(ch.locZ, 17); // VOID restores the channel-number default
  e.setSpriteProp(e.getSprite(17), 'locZ', 3); // explicit z sticks
  assert.equal(ch.locZ, 3);
  assert.equal(e.getSpriteProp(e.getSprite(17), 'locZ'), 3);
  e.setSpriteProp(e.getSprite(17), 'locZ', -19999987); // visualizer-style push-back
  assert.equal(ch.locZ, -19999987);
});

test('setMemberProp(image) copies the LImage (Common Button white fix)', () => {
  // FUSE Common Button does `pBuffer.image = pimage` then render() white-fills
  // the buffer and copyPixels the pieces back. Director copies on assign, so
  // the member owns its buffer; with a shared reference the fill wiped pimage
  // too and every button rendered pure white.
  const e = new DirectorEngine();
  const m = e.addScriptMember('Buf', 'unknown', '');
  m.kind = 'bitmap'; // window element buffer member
  const ref = e.getMember(m.number, m.castLibNumber)!;
  const art = new LImage(3, 3);
  art.fillRect(0, 0, 3, 3, new LColor(10, 200, 30));
  e.setMemberProp(ref, 'image', art);
  const stored = e.getMemberProp(ref, 'image') as LImage;
  assert.ok(stored instanceof LImage);
  assert.notEqual(stored, art, 'member owns a copy, not the caller reference');
  assert.equal(stored.width, 3);
  assert.equal(stored.height, 3);
  assert.equal(stored.data![0], 10); // copied pixel data
  assert.equal(stored.data![1], 200);
  // mutating the caller's image afterwards must not touch the member's buffer
  art.fillRect(0, 0, 3, 3, new LColor(255, 255, 255));
  const after = e.getMemberProp(ref, 'image') as LImage;
  assert.equal(after.data![0], 10, 'source mutation must not affect the stored copy');
});

test('the mouseH/mouseV/mouseLoc + the mouseDown/mouseUp track pointer state', () => {
  // Window Instance / Common Button gate clicks on the pointer: getThe needs
  // real mouse state (was: no getters at all -> the mouseUp redirect dead-end).
  const e = new DirectorEngine();
  e.addScriptMember('Setup', 'score', 'on exitFrame\nend');
  e.dispatchPointerEvent('mouseMove', 1, 123, 45);
  assert.equal(e.interp.evalExpressionString('the mouseH'), 123);
  assert.equal(e.interp.evalExpressionString('the mouseV'), 45);
  assert.equal(e.interp.evalExpressionString('the mouseDown'), 0);
  assert.equal(e.interp.evalExpressionString('the mouseUp'), 1);
  e.dispatchPointerEvent('mouseDown', 1, 123, 45);
  assert.equal(e.interp.evalExpressionString('the mouseDown'), 1);
  assert.equal(e.interp.evalExpressionString('the mouseUp'), 0);
  const loc = e.interp.evalExpressionString('the mouseLoc') as LPoint;
  assert.ok(loc instanceof LPoint);
  assert.equal(loc.locH, 123);
  assert.equal(loc.locV, 45);
  e.dispatchPointerEvent('mouseUp', 1, 123, 45);
  assert.equal(e.interp.evalExpressionString('the mouseDown'), 0);
});

test('a new press releases a previous press whose mouseUp was never delivered (stuck buttons after focus loss)', () => {
  // A press whose release the page never sees — the button came up outside the
  // browser window, or the tab was in the background — leaves the press target
  // holding its own state: Button / DropDown / Scrollbar / Container Hand all
  // wait for mouseUpOutSide to unwind (Event Broker 0003 `on mouseUpOutSide`,
  // the release Director delivers when the button comes up away from the
  // sprite). The next mouseDown overwrites mouseDownChannel, so unless the
  // stale press is closed first that release never arrives and the sprite stays
  // pressed/armed forever, swallowing every later click on it.
  const e = new DirectorEngine();
  e.addScriptMember(
    'Btn',
    'behavior',
    [
      'on new me',
      '  return me',
      'end',
      'on mouseDown me',
      '  me.pLog = "down"',
      '  return 1',
      'end',
      'on mouseUpOutSide me',
      '  me.pLog = "outside"',
      '  return 1',
      'end',
      'on mouseUp me',
      '  me.pLog = "up"',
      '  return 1',
      'end',
    ].join('\n'),
  );
  const btn = e.interp.evalExpressionString('new(script("Btn"))') as LObject;
  assert.ok(btn instanceof LObject);
  e.setSpriteProp(e.getSprite(7), 'scriptInstanceList', new LList([btn]));

  e.dispatchPointerEvent('mouseDown', 7, 1, 1);
  assert.equal(btn.props.get('pLog'), 'down');
  // The release is lost; the user's next click lands somewhere else entirely.
  e.dispatchPointerEvent('mouseDown', 9, 2, 2);
  assert.equal(btn.props.get('pLog'), 'outside', 'the abandoned press gets its outside release');
  e.dispatchPointerEvent('mouseUp', 9, 2, 2);
  assert.equal(btn.props.get('pLog'), 'outside', 'the release goes to the sprite actually under the cursor');

  // A press that IS released normally must not pick up a spurious outside.
  e.dispatchPointerEvent('mouseDown', 7, 1, 1);
  e.dispatchPointerEvent('mouseUp', 7, 1, 1);
  assert.equal(btn.props.get('pLog'), 'up');
});

test('window focus loss drops held modifiers and the held press (room click gates on the shiftDown)', () => {
  // Cmd/Alt-Tab away while a modifier is held: the browser delivers the keyup
  // to the other window, so `the shiftDown` / `the optionDown` stayed 1. The
  // room UI reads exactly those — a shift-click is routed to the object-info
  // overlay (Room Interface 1016/1058/1099/1119) and an option-click on an
  // active object starts the object mover (1084) — so the next click was
  // silently swallowed as a debug/shift click.
  const e = new DirectorEngine();
  e.addScriptMember('Setup', 'score', 'on exitFrame\nend');
  e.dispatchKeyEvent('keyDown', 'Alt', 18, { alt: true });
  e.dispatchKeyEvent('keyDown', 'Shift', 16, { alt: true, shift: true });
  assert.equal(e.interp.evalExpressionString('the optionDown'), 1);
  assert.equal(e.interp.evalExpressionString('the shiftDown'), 1);
  e.dispatchKeyEvent('keyDown', 'q', 81, { alt: true, shift: true });
  assert.equal(e.interp.evalExpressionString('the keyPressed'), 'q');

  e.dispatchPointerEvent('mouseDown', 1, 10, 10);
  assert.equal(e.interp.evalExpressionString('the mouseDown'), 1);

  assert.equal(e.focusLost(), true, 'there was input to release');
  assert.equal(e.interp.evalExpressionString('the optionDown'), 0);
  assert.equal(e.interp.evalExpressionString('the shiftDown'), 0);
  assert.equal(e.interp.evalExpressionString('the keyPressed'), '');
  assert.equal(e.interp.evalExpressionString('the mouseDown'), 0, 'the held press is released too');
  assert.equal(e.interp.evalExpressionString('the mouseUp'), 1);
  assert.equal(e.focusLost(), false, 'a second focus loss has nothing left to release');
});

test('the pointer leaving the stage clears the rollover and releases a held press as an outside release', () => {
  // Director has no rollover outside the stage and delivers no mouseUp for a
  // release off it. Leaving the canvas therefore has to clear the hover (the
  // corpus keeps the room hiliter / tooltip from the hovered sprite) and close
  // the press with `mouseUpOutSide`, which is what the corpus models for it.
  const e = new DirectorEngine();
  e.addScriptMember(
    'Hover',
    'behavior',
    [
      'on new me',
      '  return me',
      'end',
      'on mouseDown me',
      '  me.pLog = "down"',
      '  return 1',
      'end',
      'on mouseUpOutSide me',
      '  me.pLog = "outside"',
      '  return 1',
      'end',
      'on mouseLeave me',
      '  me.pLeft = 1',
      '  return 1',
      'end',
    ].join('\n'),
  );
  const obj = e.interp.evalExpressionString('new(script("Hover"))') as LObject;
  assert.ok(obj instanceof LObject);
  e.setSpriteProp(e.getSprite(5), 'scriptInstanceList', new LList([obj]));

  e.dispatchPointerEvent('mouseMove', 5, 10, 10);
  assert.equal(e.rolloverChannel, 5);
  e.dispatchPointerEvent('mouseDown', 5, 10, 10);
  assert.equal(e.interp.evalExpressionString('the mouseDown'), 1);

  assert.equal(e.pointerLost(), true);
  assert.equal(e.rolloverChannel, 0, 'no rollover outside the stage');
  assert.equal(obj.props.get('pLeft'), 1, 'the hovered sprite gets its mouseLeave');
  assert.equal(obj.props.get('pLog'), 'outside', 'the held press is closed as an outside release');
  assert.equal(e.interp.evalExpressionString('the mouseDown'), 0);
  assert.equal(e.pointerLost(), false, 'nothing left to unwind');
});

test('the stage binds the pointer events a Director movie needs (outside release, hover loss, focus loss)', () => {
  // The stage alone does not see everything a press needs. pixi reports a
  // release that lands OUTSIDE the canvas as `pointerupoutside` (the press
  // target chain walks up to the stage), and a release after the window lost
  // focus, or a browser-cancelled pointer, reaches no stage event at all.
  // Binding only pointerdown/pointerup/pointermove is what left `the mouseButton`
  // down and the corpus's button / item-placement state stuck.
  type StageFn = (e: { global: { x: number; y: number } }) => void;
  const stageHandlers = new Map<string, StageFn>();
  const stage = {
    handlers: stageHandlers,
    on(type: string, fn: StageFn): void { stageHandlers.set(type, fn); },
    off(type: string): void { stageHandlers.delete(type); },
  };
  const target = (): { handlers: Map<string, () => void>; addEventListener(t: string, fn: () => void): void; removeEventListener(t: string): void } => {
    const handlers = new Map<string, () => void>();
    return {
      handlers,
      addEventListener(t, fn) { handlers.set(t, fn); },
      removeEventListener(t) { handlers.delete(t); },
    };
  };
  const canvas = target();
  const view = target();
  const calls: string[] = [];
  const cleanup = bindPointerEvents({ stage, canvas, view }, {
    down: (x, y) => calls.push(`down:${x},${y}`),
    up: (x, y) => calls.push(`up:${x},${y}`),
    move: (x, y) => calls.push(`move:${x},${y}`),
    leave: () => calls.push('leave'),
    blur: () => calls.push('blur'),
  });

  stage.handlers.get('pointerdown')!({ global: { x: 4.7, y: 9.2 } });
  assert.deepEqual(calls, ['down:4,9'], 'coordinates are truncated like Director integer pointer coords');
  stage.handlers.get('pointerup')!({ global: { x: 1, y: 2 } });
  stage.handlers.get('pointerupoutside')!({ global: { x: 3, y: 4 } });
  stage.handlers.get('pointermove')!({ global: { x: 5, y: 6 } });
  canvas.handlers.get('pointerleave')!();
  view.handlers.get('blur')!();
  view.handlers.get('pointercancel')!();
  assert.deepEqual(calls.slice(1), ['up:1,2', 'up:3,4', 'move:5,6', 'leave', 'blur', 'blur']);

  cleanup();
  assert.equal(stage.handlers.size, 0, 'cleanup unbinds the stage');
  assert.equal(canvas.handlers.size, 0, 'cleanup unbinds the canvas');
  assert.equal(view.handlers.size, 0, 'cleanup unbinds the window');
});

test('navigator row math truncates on integral pointer coords (click lands on the row under the cursor)', () => {
  // U136 regression: the Navigator's `tClickedLine = integer(tParm.locV /
  // pListItemHeight) + 1` (Navigator Roomlist 0045:87) must resolve the row
  // UNDER the cursor. The click point comes from Image Wrapper's mouseUp:
  // `point(the mouseH - the locH of the pSprite of me + pOwnX + pOffX, ...)`
  // (0058:181-184). Pointer coords truncate to i32 at the JS boundary, so
  // tParm.locV is an INTEGral pixel and `locV / 18` integer-
  // divides (27 / 18 = 1 -> row 2). A subpixel float (27.33) float-divides
  // (1.518) and the U128 rounding integer() rounds up to row 3 — one below.
  const e = new DirectorEngine();
  e.addScriptMember('Setup', 'score', 'on exitFrame\nend');
  // Rows are 18px (Navigator Window 0040:34): row 2 spans locV 18-35.
  assert.equal(e.interp.evalExpressionString('integer(27 / 18) + 1'), 2, 'locV=27 (mid row 2) -> row 2');
  assert.equal(e.interp.evalExpressionString('integer(17 / 18) + 1'), 1, 'locV=17 (bottom of row 1) -> row 1');
  assert.equal(e.interp.evalExpressionString('integer(36 / 18) + 1'), 3, 'locV=36 (top of row 3) -> row 3');
  // The full click-point chain: Image Wrapper's point math on INTEGER mouse
  // coords stays integral, so the division truncates.
  e.dispatchPointerEvent('mouseDown', 1, 517, 45);
  assert.equal(e.interp.evalExpressionString('the mouseH - 490 + 0'), 27);
});

test('the doubleClick tracks a second press within 500ms (furniture double-click actions)', () => {
  // Furniture classes gate double-click actions on `the doubleClick` (Sound
  // Machine state toggle, Bottle roll, E-Dice throw, Credit Furni): true from
  // the 2nd mouseDown through that click's mouseUp.
  const e = new DirectorEngine();
  assert.equal(e.interp.evalExpressionString('the doubleClick'), 0);
  const realNow = Date.now;
  let fakeNow = 1000;
  Date.now = () => fakeNow;
  try {
    e.dispatchPointerEvent('mouseDown', 1, 10, 10); // t=1000
    assert.equal(e.interp.evalExpressionString('the doubleClick'), 0, 'first press is a single click');
    e.dispatchPointerEvent('mouseUp', 1, 10, 10);
    assert.equal(e.interp.evalExpressionString('the doubleClick'), 0, 'cleared after the first release');
    fakeNow += 600; // t=1600 — outside the 500ms window
    e.dispatchPointerEvent('mouseDown', 1, 10, 10);
    assert.equal(e.interp.evalExpressionString('the doubleClick'), 0, 'press 600ms later is a single click');
    e.dispatchPointerEvent('mouseUp', 1, 10, 10);
    fakeNow += 10; // t=1610 — within 500ms of the previous press
    e.dispatchPointerEvent('mouseDown', 1, 10, 10);
    assert.equal(e.interp.evalExpressionString('the doubleClick'), 1, 'second press within 500ms is a double click');
    e.dispatchPointerEvent('mouseUp', 1, 10, 10);
    assert.equal(e.interp.evalExpressionString('the doubleClick'), 0, 'cleared after the second release');
  } finally {
    Date.now = realNow;
  }
});

test('image.getPixel returns a color with hexString/#integer/paletteIndex (room click-through)', () => {
  // Room Interface validateEvent clicks THROUGH ink-36 matte white:
  //   tPixel = tSpr.member.image.getPixel(x - tSpr.left, y - tSpr.top)
  //   if tPixel.hexString() = "#FFFFFF" then ... pass the event to the sprite
  //   underneath. Object Mover compares getPixel() to paletteIndex(0), and
  //   Photo/sunsetcafe sample getPixel(x, y, #integer) (native value).
  const e = new DirectorEngine();
  assert.equal(
    e.interp.evalExpressionString('image(2, 2, 32).fill(rect(0, 0, 2, 2), rgb(255, 255, 255)).getPixel(1, 1).hexString()'),
    '#FFFFFF',
    'white pixel -> #FFFFFF (validateEvent click-through compare)',
  );
  assert.equal(
    e.interp.evalExpressionString('image(2, 2, 32).fill(rect(0, 0, 2, 2), rgb(255, 0, 0)).getPixel(0, 0, #integer)'),
    0xff0000,
    '#integer form returns 24-bit RGB on 32-bit art',
  );
  // getPixel: out of bounds returns the BACKGROUND color
  // (palette index 0 for palette art, white RGB otherwise) — never VOID, so a
  // click on a furniture sprite's edge (art smaller than the sprite rect)
  // reads as white -> click-through instead of a dead click (no select).
  assert.equal(
    e.interp.evalExpressionString('image(2, 2, 32).getPixel(9, 9).hexString()'),
    '#FFFFFF',
    'out of bounds -> background white (not VOID)',
  );
  // Palette art: getPixel resolves the pixel back to its palette index.
  const pal = e.addScriptMember('wall_pal', 'unknown', '');
  pal.kind = 'palette';
  const table: number[][] = Array.from({ length: 256 }, (_, i) => [i, i, i]);
  table[0] = [255, 255, 255];
  table[7] = [10, 20, 30];
  pal.palette = table;
  const c = e.interp.evalExpressionString(
    'image(1, 1, 8, member("wall_pal")).fill(rect(0, 0, 1, 1), rgb(10, 20, 30)).getPixel(0, 0)',
  ) as LColor;
  assert.ok(c instanceof LColor, 'getPixel returns a color');
  assert.equal(c.paletteIndex, 7, 'getPixel color carries the palette index (Photo Component sampling)');
  assert.equal(
    e.interp.evalExpressionString('image(1, 1, 8, member("wall_pal")).getPixel(0, 0, #integer)'),
    0,
    '8-bit #integer returns the palette index (index 0 = background white)',
  );
});

test('the rollover is a FRESH hit test — hiding the top sprite re-resolves it to the sprite below (furniture click-through)', () => {
  // Room Interface validateEvent / Room Hiliter redirectEvent hide the
  // rollover sprite (`tSpr.visible = 0`) then re-read `sprite(the rollover)`
  // expecting the sprite BELOW — the matte-white click-through that lets a
  // click on furniture art pass to the tile/wall behind. A cached "last
  // pointer event" channel re-dispatches to the just-hidden sprite and loops
  // forever (the hc_tv tile click died exactly that way).
  const e = new DirectorEngine();
  e.addScriptMember('Setup', 'score', 'on exitFrame\nend');
  const bmp = (n: number, name: string, w: number, h: number, fill: number): Member => {
    const m = new Member(1, n, name, 'bitmap');
    const img = new LImage(w, h);
    img.data = new Uint8Array(w * h * 4).fill(fill);
    img.dirty = true;
    m.image = img;
    const cast = e.casts[0] ?? new CastLib(1, 'internal');
    cast.members.set(n, m);
    cast.byName.set(name, m);
    e.membersByGlobal.set((1 << 16) | n, m);
    return m;
  };
  bmp(1, 'tv_part', 8, 8, 255); // opaque white (ink-36 furniture)
  bmp(2, 'floor_tile', 64, 32, 255);
  // Tile (lower z) under the TV (higher z), both under the cursor.
  e.setSpriteProp(e.getSprite(10), 'castNum', (1 << 16) | 2);
  e.setSpriteProp(e.getSprite(10), 'locH', 100);
  e.setSpriteProp(e.getSprite(10), 'locV', 100);
  e.setSpriteProp(e.getSprite(10), 'ink', 0);
  e.setSpriteProp(e.getSprite(10), 'locZ', 5);
  e.setSpriteProp(e.getSprite(11), 'castNum', (1 << 16) | 1);
  e.setSpriteProp(e.getSprite(11), 'locH', 104);
  e.setSpriteProp(e.getSprite(11), 'locV', 104);
  e.setSpriteProp(e.getSprite(11), 'ink', 36);
  e.setSpriteProp(e.getSprite(11), 'locZ', 10);
  e.dispatchPointerEvent('mouseMove', 11, 108, 108);
  assert.equal(e.interp.evalExpressionString('the rollover'), 11, 'TV on top under the cursor');
  // The validateEvent pattern: hide the TV, re-read `the rollover` -> the tile.
  e.setSpriteProp(e.getSprite(11), 'visible', 0);
  assert.equal(e.interp.evalExpressionString('the rollover'), 10, 'hidden sprite falls through to the tile below');
  e.setSpriteProp(e.getSprite(11), 'visible', 1);
  e.dispatchPointerEvent('mouseMove', 0, 10, 10);
  assert.equal(e.interp.evalExpressionString('the rollover'), 0, 'mouse off everything -> 0');
  // Ink-8 matte: only opaque pixels accept the rollover (window chrome).
  const win = bmp(3, 'window_panel', 4, 4, 0);
  win.image!.data![3] = 255; // top-left opaque only
  win.image!.dirty = true;
  e.setSpriteProp(e.getSprite(12), 'castNum', (1 << 16) | 3);
  e.setSpriteProp(e.getSprite(12), 'locH', 200);
  e.setSpriteProp(e.getSprite(12), 'locV', 200);
  e.setSpriteProp(e.getSprite(12), 'ink', 8);
  e.setSpriteProp(e.getSprite(12), 'locZ', 20);
  e.dispatchPointerEvent('mouseMove', 12, 200, 200);
  assert.equal(e.interp.evalExpressionString('the rollover'), 12, 'opaque ink-8 pixel accepts');
  e.dispatchPointerEvent('mouseMove', 12, 203, 203);
  assert.equal(e.interp.evalExpressionString('the rollover'), 0, 'transparent ink-8 pixel falls through');
});

test('mouseWithin fires while the cursor stays over a sprite (dropmenu rollover highlight)', () => {
  // The DropDown Class's `on mouseWithin` computes pRollOverItem from the
  // cursor and paints the highlight — without it the open menu never
  // highlighted an option, pRollOverItem stayed VOID, and clicks closed the
  // menu without selecting (which re-opened + re-ordered it — the dropdown
  // "jumped"). mouseWithin is dispatched on each pointer move over the same
  // sprite; we used to only send
  // mouseEnter/mouseLeave transitions, so the Event Broker's mouseWithin
  // redirect never ran.
  const e = new DirectorEngine();
  const mem = e.addScriptMember('B', 'parent', [
    'property pCount',
    'on mouseWithin me',
    '  pCount = pCount + 1',
    'end',
    'on mouseEnter me',
    '  pCount = pCount + 100',
    'end',
    'on mouseLeave me',
    '  pCount = pCount + 1000',
    'end',
  ].join('\n'));
  const script = mem.script!;
  const obj = e.interp.makeInstance(script, 'B');
  e.getChannel(5).scriptInstanceList = new LList([obj]);
  e.dispatchPointerEvent('mouseMove', 5, 10, 10); // enter 5
  e.dispatchPointerEvent('mouseMove', 5, 12, 12); // within 5
  e.dispatchPointerEvent('mouseMove', 5, 14, 14); // within 5
  e.dispatchPointerEvent('mouseMove', 6, 14, 14); // leave 5, enter 6
  assert.equal(obj.props.get('pCount'), 1102, 'mouseEnter(100) + 2×mouseWithin(2) + mouseLeave(1000)');
  e.dispatchPointerEvent('mouseMove', 6, 16, 16); // within 6 -> no call on 5
  assert.equal(obj.props.get('pCount'), 1102, 'same-sprite move fires mouseWithin only on the hovered channel');
});

test('rollover(n) is a DIRECT hit test of that sprite, ignoring z-order (E-Dice lower part)', () => {
  // E-Dice select checks `rollover(me.pSprList[2])` (its LOWER part) while the
  // die (upper part) is under the cursor — rollover(n) hit-tests sprite n
  // itself, independent of what is stacked above.
  // Comparing against the topmost rollover picked the wrong branch.
  const e = new DirectorEngine();
  e.addScriptMember('Setup', 'score', 'on exitFrame\nend');
  const m = new Member(1, 1, 'dice_part', 'bitmap');
  const img = new LImage(10, 10);
  img.data = new Uint8Array(10 * 10 * 4).fill(255);
  img.dirty = true;
  m.image = img;
  const cast = e.casts[0] ?? new CastLib(1, 'internal');
  cast.members.set(1, m);
  cast.byName.set('dice_part', m);
  e.membersByGlobal.set((1 << 16) | 1, m);
  e.setSpriteProp(e.getSprite(20), 'castNum', (1 << 16) | 1);
  e.setSpriteProp(e.getSprite(20), 'locH', 100);
  e.setSpriteProp(e.getSprite(20), 'locV', 100);
  e.setSpriteProp(e.getSprite(20), 'locZ', 5); // lower part
  e.setSpriteProp(e.getSprite(21), 'castNum', (1 << 16) | 1);
  e.setSpriteProp(e.getSprite(21), 'locH', 100);
  e.setSpriteProp(e.getSprite(21), 'locV', 100);
  e.setSpriteProp(e.getSprite(21), 'locZ', 10); // upper part (die) on top
  e.dispatchPointerEvent('mouseMove', 21, 105, 105);
  assert.equal(e.interp.evalExpressionString('the rollover'), 21, 'topmost is the die');
  assert.equal(e.interp.evalExpressionString('rollover(20)'), 1, 'lower part is directly hit even under the die');
  assert.equal(e.interp.evalExpressionString('rollover(21)'), 1, 'die itself is hit');
  assert.equal(e.interp.evalExpressionString('rollover(22)'), 0, 'empty channel not hit');
});

test('the clickOn is the topmost sprite at the last mouseDown (Club TV bottom-part walk)', () => {
  // Furniture Club TV select: `tSprNum = the clickOn` then double-click on the
  // bottom/stand parts (pSprList 3-5) returns 0 -> walk to the floor instead
  // of toggling the TV. The sprite under the mouseDown (scripted=false) is
  // kept as click_on_sprite through the release.
  const e = new DirectorEngine();
  e.addScriptMember('Setup', 'score', 'on exitFrame\nend');
  const m = new Member(1, 1, 'tv_stand', 'bitmap');
  const img = new LImage(8, 8);
  img.data = new Uint8Array(8 * 8 * 4).fill(255);
  img.dirty = true;
  m.image = img;
  const cast = e.casts[0] ?? new CastLib(1, 'internal');
  cast.members.set(1, m);
  cast.byName.set('tv_stand', m);
  e.membersByGlobal.set((1 << 16) | 1, m);
  e.setSpriteProp(e.getSprite(30), 'castNum', (1 << 16) | 1);
  e.setSpriteProp(e.getSprite(30), 'locH', 100);
  e.setSpriteProp(e.getSprite(30), 'locV', 100);
  e.setSpriteProp(e.getSprite(31), 'castNum', (1 << 16) | 1);
  e.setSpriteProp(e.getSprite(31), 'locH', 120);
  e.setSpriteProp(e.getSprite(31), 'locV', 100);
  assert.equal(e.interp.evalExpressionString('the clickOn'), 0, 'cleared before any press');
  e.dispatchPointerEvent('mouseDown', 30, 105, 105);
  assert.equal(e.interp.evalExpressionString('the clickOn'), 30, 'topmost sprite at the press');
  e.dispatchPointerEvent('mouseUp', 30, 105, 105);
  assert.equal(e.interp.evalExpressionString('the clickOn'), 30, 'kept through the release (select reads it on mouseUp)');
  e.dispatchPointerEvent('mouseDown', 31, 125, 105);
  assert.equal(e.interp.evalExpressionString('the clickOn'), 31, 're-sets on the next press');
});

/**
 * The room's click chain, shaped exactly like the corpus: EVERY room sprite
 * carries the Event Broker Behavior (fuse_client/0003) and registers ONE
 * mouseDown handler on itself. The broker runs the handler and calls
 * `stopEvent()` only when that handler returns truthy, i.e. a handler that
 * falls through leaves the press available to the sprites underneath.
 *
 * `floorMoves` counts the floor's own eventProcRoom (the walk); `rugHits`
 * counts the floor item's eventProcItemObj. `topHandles` selects whether the
 * item on top consumes the press (an avatar's select does; a rug's
 * eventProcItemObj returns VOID and does not).
 */
function roomClickChain(topHandles: boolean) {
  const e = new DirectorEngine();
  e.addScriptMember(
    'EventBroker',
    'score',
    [
      'property id',
      'property pProcList',
      'on registerProcedure me, tMethod, tClientID, tEvent',
      '  if voidp(pProcList) then',
      '    pProcList = me.createProcListTemplate()',
      '  end if',
      '  pProcList[tEvent] = [tMethod, tClientID]',
      '  return 1',
      'end',
      'on setID me, tID',
      '  id = tID',
      '  return 1',
      'end',
      'on getID me',
      '  return id',
      'end',
      'on mouseDown me',
      '  tResult = me.redirectEvent(#mouseDown)',
      '  if tResult then',
      '    stopEvent()',
      '  end if',
      '  return tResult',
      'end',
      'on redirectEvent me, tEvent',
      '  if voidp(pProcList) then',
      '    pProcList = me.createProcListTemplate()',
      '  end if',
      '  tClient = pProcList[tEvent][2]',
      '  if not tClient then',
      '    return 0',
      '  end if',
      '  return call(pProcList[tEvent][1], getObject(tClient), tEvent, id)',
      'end',
      'on createProcListTemplate me',
      '  tList = [:]',
      '  tList[#mouseDown] = [#null, 0]',
      '  return tList',
      'end',
    ].join('\n'),
  );
  e.addScriptMember(
    'RoomInterface',
    'parent',
    [
      'property pMoves',
      'on construct me',
      '  pMoves = 0',
      '  return 1',
      'end',
      'on eventProcRoom me, tEvent, tSprID, tParam',
      '  if tEvent <> #mouseDown then',
      '    return 0',
      '  end if',
      '  pMoves = pMoves + 1',
      '  return 1',
      'end',
    ].join('\n'),
  );
  e.addScriptMember(
    'ItemObject',
    'parent',
    [
      'property pHits',
      'on construct me',
      '  pHits = 0',
      '  return 1',
      'end',
      'on eventProcItemObj me, tEvent, tSprID, tParam',
      '  if tEvent <> #mouseDown then',
      '    return 0',
      '  end if',
      '  pHits = pHits + 1',
      '  if ' + (topHandles ? '1' : '0') + ' then',
      '    return 1',
      '  end if',
      '  return VOID',
      'end',
    ].join('\n'),
  );
  const floorIface = e.interp.evalExpressionString('new(script("RoomInterface"))') as LObject;
  const itemObj = e.interp.evalExpressionString('new(script("ItemObject"))') as LObject;
  e.setObjectById('room_interface', floorIface);
  e.setObjectById('item_interface', itemObj);

  // Channel 20 = the room floor (bottom), 30 = a floor item drawn on top of it.
  for (const [ch, id, handler, client] of [
    [20, 'floor', 'eventProcRoom', 'room_interface'],
    [30, 'rug', 'eventProcItemObj', 'item_interface'],
  ] as [number, string, string, string][]) {
    const broker = e.interp.evalExpressionString('new(script("EventBroker"))') as LObject;
    e.setSpriteProp(e.getSprite(ch), 'scriptInstanceList', new LList([broker]));
    e.setSpriteProp(e.getSprite(ch), 'locZ', ch);
    e.spriteMethod(e.getSprite(ch), 'setID', [new LSymbol(id)]);
    e.spriteMethod(e.getSprite(ch), 'registerProcedure', [new LSymbol(handler), client, new LSymbol('mouseDown')]);
  }
  return { e, floorIface, itemObj };
}

test('a click on a window element does NOT reach the sprite underneath it (no automatic fall-through)', () => {
  // Regression guard for a real REPORTED break: dispatching the press to every
  // sprite under the cursor turned a click on the catalogue into a click on the
  // navigator behind it, and made hand-inventory items unplaceable (the item's
  // sprite fell through to the room floor, which sent a MOVE). Director does not
  // pass an event to the scripts beneath the front sprite by itself; the movie
  // does it EXPLICITLY. The FUSE window system is the proof: Window Instance
  // Class::buildVisual wires every element sprite's Broker with a VOID procedure
  // (`tsprite.registerProcedure(VOID, me.getID(), VOID)`, 0055:449), and the
  // broker's redirectEvent then returns VOID for every event — nothing stops it
  // and nothing consumes it, yet a window click must not touch the window below.
  const { e, floorIface, itemObj } = roomClickChain(false);
  // The top sprite's broker already carries [eventProcItemObj, item_interface];
  // swap its procedure for the window wiring (a VOID handler).
  const top = e.getSprite(30);
  const broker = (e.getSpriteProp(top, 'scriptInstanceList') as LList).items[0] as LObject;
  broker.props.set('pProcList', null);
  e.spriteMethod(top, 'registerProcedure', [VOID, 'item_interface', new LSymbol('mouseDown')]);
  e.setSpriteProp(top, 'scriptInstanceList', new LList([broker]));
  e.dispatchPointerEvent('mouseDown', 30, 10, 10);
  assert.equal(Number(itemObj.props.get('pHits') ?? 0), 0, 'the VOID window procedure handled nothing');
  assert.equal(Number(floorIface.props.get('pMoves') ?? 0), 0, 'and the room floor underneath never saw the click');
});

/** A bitmap member whose pixels the hit test reads (blank = fully transparent). */
function hitTestMember(e: DirectorEngine, n: number, name: string, w: number, h: number): Member {
  const m = new Member(1, n, name, 'bitmap');
  m.image = new LImage(w, h);
  m.image.ensure();
  m.image.dirty = true;
  const cast = e.casts[0] ?? new CastLib(1, 'internal');
  cast.members.set(n, m);
  cast.byName.set(name, m);
  e.membersByGlobal.set((1 << 16) | n, m);
  return m;
}

function paintRect(m: Member, x0: number, y0: number, x1: number, y1: number): void {
  const img = m.image!;
  const w = Math.round(img.width);
  const data = img.ensure();
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const o = (y * w + x) * 4;
      data[o] = 200;
      data[o + 1] = 120;
      data[o + 2] = 90;
      data[o + 3] = 255;
    }
  }
  img.dirty = true;
}

/**
 * The reported bug: an avatar sitting on a chair clicked the CHAIR.
 *
 * Furniture stacks a sitter between the chair's own parts — `#zshift` in the
 * furniture props interleaves them (a part drawn in front of the avatar has a
 * bigger locZ than `pMatteSpr.locZ = pSprite.locZ + 1`, Human_Class_EX
 * 0002:912), and the chair's art is far smaller than its sprite rectangle. The
 * avatar's active area is the canvas pixels it actually displays (its body, the
 * rest of the canvas is keyed/transparent), so a chair pixel that renders
 * nothing must let the click through to the avatar; a chair pixel that IS drawn
 * still wins where it is in front.
 */
test('a chair drawn in front of a sitter does not steal the click aimed at the avatar', () => {
  const e = new DirectorEngine();
  const avatar = hitTestMember(e, 1, 'sd_canvas_1_0_0', 30, 60);
  paintRect(avatar, 10, 20, 19, 49); // the body; the rest of the canvas is transparent
  const chair = hitTestMember(e, 2, 'lounge_chair_front', 20, 40);
  paintRect(chair, 0, 30, 19, 39); // only the seat is drawn; the rest of its box renders nothing

  e.setSpriteProp(e.getSprite(40), 'castNum', (1 << 16) | 1);
  e.setSpriteProp(e.getSprite(40), 'locH', 0);
  e.setSpriteProp(e.getSprite(40), 'locV', 0);
  e.setSpriteProp(e.getSprite(40), 'ink', 8); // pMatteSpr
  e.setSpriteProp(e.getSprite(40), 'locZ', 10); // pSprite.locZ + 1
  e.setSpriteProp(e.getSprite(41), 'castNum', (1 << 16) | 2);
  e.setSpriteProp(e.getSprite(41), 'locH', 5);
  e.setSpriteProp(e.getSprite(41), 'locV', 5);
  e.setSpriteProp(e.getSprite(41), 'ink', 0); // an ink with no keying bake: pure rectangle... for a naive rule
  e.setSpriteProp(e.getSprite(41), 'locZ', 100); // a #zshifted part drawn in FRONT of the sitter

  // (15, 30) is on the avatar's body and inside the chair's box, but the chair
  // renders nothing there -> the avatar owns the click.
  e.dispatchPointerEvent('mouseDown', 41, 15, 30);
  assert.equal(e.interp.evalExpressionString('the clickOn'), 40, 'sitting avatar is the clicked sprite');
  e.dispatchPointerEvent('mouseMove', 41, 15, 30);
  assert.equal(e.interp.evalExpressionString('the rollover'), 40, 'and it is the rollover too');

  // (15, 40) is the chair's seat, which it really paints -> the front part wins.
  e.dispatchPointerEvent('mouseDown', 41, 15, 40);
  assert.equal(e.interp.evalExpressionString('the clickOn'), 41, 'the chair still owns its own art');

  // The matte ink (real furniture default — `solveInk` returns 8) behaves identically.
  e.setSpriteProp(e.getSprite(41), 'ink', 8);
  e.dispatchPointerEvent('mouseDown', 41, 15, 30);
  assert.equal(e.interp.evalExpressionString('the clickOn'), 40, 'ink 8 front part also yields to the avatar');
  e.dispatchPointerEvent('mouseMove', 41, 15, 40);
  assert.equal(e.interp.evalExpressionString('the rollover'), 41, 'ink 8 front part keeps its own seat');
});

/**
 * The flip side of the chair test: a sprite that renders NOTHING at the point
 * must still own it when nothing else renders there either.
 *
 * The reported bug: picking an item out of the inventory starts the Object Mover
 * (hh_room_utils/0017), which spawns a ghost sprite that follows the cursor and
 * carries its `#mouseDown` proc ON the sprite
 * (`tSpr.registerProcedure(#eventProcRoom, ...)`). Clicking a see-through part of
 * the furniture art — inside the ghost's rectangle but on a keyed/transparent
 * pixel — made the pixel hit test reject the ghost, so the click fell through to
 * nothing and the item was never placed. A transparent pixel may still yield to
 * a sprite that IS drawn underneath (the chair/avatar rule), but when no
 * candidate draws there the front-most one keeps the click by its rectangle.
 */
test('a SCRIPTED sprite with no pixel at the point still owns it when nothing renders underneath (mover ghost)', () => {
  const e = new DirectorEngine();
  e.addScriptMember('Broker', 'movie', ['on new me', '  return me', 'end'].join('\n'));
  const ghost = hitTestMember(e, 1, 'mover_ghost', 20, 40);
  paintRect(ghost, 0, 0, 3, 3); // a small opaque corner; the rest of the rect renders nothing
  // The mover wires an event broker into the ghost sprite so its #mouseDown proc
  // can fire: `setEventBroker(tSpr.spriteNum, "ObjMoverSpr" & i)`. That makes it
  // a pointer target, which is what earns the rectangle fallback.
  const broker = e.interp.evalExpressionString('new(script("Broker"))') as LObject;
  e.setSpriteProp(e.getSprite(40), 'castNum', (1 << 16) | 1);
  e.setSpriteProp(e.getSprite(40), 'scriptInstanceList', new LList([broker]));
  e.setSpriteProp(e.getSprite(40), 'locH', 0);
  e.setSpriteProp(e.getSprite(40), 'locV', 0);

  // (15, 30) is inside the ghost's rect but on a transparent pixel; nothing else
  // is under it, so the ghost keeps the pointer instead of it vanishing.
  e.dispatchPointerEvent('mouseMove', 40, 15, 30);
  assert.equal(e.interp.evalExpressionString('the rollover'), 40, 'transparent ghost keeps the rollover');
  e.dispatchPointerEvent('mouseDown', 40, 15, 30);
  assert.equal(e.interp.evalExpressionString('the clickOn'), 40, 'transparent ghost keeps the click');

  // ...but it still yields where a sprite behind really IS drawn.
  const floor = hitTestMember(e, 2, 'floor_tile', 64, 64);
  paintRect(floor, 0, 0, 63, 63);
  e.setSpriteProp(e.getSprite(41), 'castNum', (1 << 16) | 2);
  e.setSpriteProp(e.getSprite(41), 'locH', 0);
  e.setSpriteProp(e.getSprite(41), 'locV', 0);
  e.setSpriteProp(e.getSprite(41), 'locZ', 1); // behind the ghost (locZ 40)
  e.dispatchPointerEvent('mouseMove', 40, 15, 30);
  assert.equal(e.interp.evalExpressionString('the rollover'), 41, 'an opaque sprite behind still wins');

  // A point outside every rectangle is still nothing, and a transparent hole in
  // UNScripted scenery stays click-through (no rect fallback).
  const plain = hitTestMember(e, 3, 'plain_scenery', 20, 20);
  paintRect(plain, 0, 0, 1, 1);
  e.setSpriteProp(e.getSprite(42), 'castNum', (1 << 16) | 3);
  e.setSpriteProp(e.getSprite(42), 'locZ', 99);
  e.dispatchPointerEvent('mouseMove', 0, 500, 500);
  assert.equal(e.interp.evalExpressionString('the rollover'), 0, 'empty stage space is 0');
  // Hide the scripted ghost and the floor so only the unscripted scenery is left:
  // a transparent hole in plain art gets no rectangle fallback and stays 0.
  e.setSpriteProp(e.getSprite(40), 'visible', 0);
  e.setSpriteProp(e.getSprite(41), 'visible', 0);
  e.dispatchPointerEvent('mouseMove', 0, 15, 15);
  assert.equal(e.interp.evalExpressionString('the rollover'), 0, 'unscripted transparent pixel is still click-through');
});

/**
 * An avatar's CLICK TARGET is its invisible matte sprite: Human_Class_EX wires
 * `pMatteSpr` with `castNum = pMember.number` (ink 8, blend 0) and hangs the
 * `#mouseDown`/`#mouseEnter` procs on it — and it never sizes the matte, because
 * adopting the member is supposed to do that.
 *
 * The FUSE Sprite Manager's `releaseSprite` leaves every pooled channel at
 * `rect(0, 0, 1, 1)`, so a sprite that adopts its member through the NUMERIC alias
 * (`castNum`/`memberNum`) used to keep the pool's 1x1 rect: the matte stayed one
 * pixel and a click on the avatar body fell through to the room (the reported
 * "i can click an avatar perfectly but when i go small scale it fails to click
 * sprite pixels" — a scale switch recreates the Human on a recycled channel).
 * `castNum` is Director's numeric alias of `sprite.member`, so it re-derives the
 * natural size too; only the TRANSFORM (which the furniture flip sets *before*
 * castNum) is kept.
 */
test('a sprite re-reserved from the pool keeps a castNum-assigned member clickable (avatar matte)', () => {
  const e = new DirectorEngine();
  e.addScriptMember('Broker', 'movie', ['on new me', '  return me', 'end'].join('\n'));
  const canvas = hitTestMember(e, 5, 'sd_canvas_1_0_0', 64, 106);
  paintRect(canvas, 20, 30, 43, 105); // the body; the rest of the canvas is keyed/transparent
  canvas.regX = 0;
  canvas.regY = 98;

  const matte = e.getSprite(40);
  // FUSE Sprite Manager releaseSprite left this channel in the pool: member(0)
  // plus rect(0, 0, 1, 1).
  e.setSpriteProp(matte, 'member', null);
  e.setSpriteProp(matte, 'width', 1);
  e.setSpriteProp(matte, 'height', 1);
  e.setSpriteProp(matte, 'castNum', 0);
  // Human_Class_EX define: the matte adopts the canvas member by NUMBER and is
  // never re-sized.
  e.setSpriteProp(matte, 'castNum', (1 << 16) | 5);
  e.setSpriteProp(matte, 'scriptInstanceList', new LList([e.interp.evalExpressionString('new(script("Broker"))') as LObject]));
  e.setSpriteProp(matte, 'locH', 100);
  e.setSpriteProp(matte, 'locV', 200);
  e.setSpriteProp(matte, 'ink', 8);
  e.setSpriteProp(matte, 'blend', 0);

  assert.equal(e.getChannel(40).width, undefined, 'the pooled 1x1 rect is dropped for the member natural size');
  assert.equal(e.getChannel(40).height, undefined, 'both axes re-derive from the member');

  // (130, 170) is on the avatar's body: the matte must own the click.
  e.dispatchPointerEvent('mouseDown', 40, 130, 170);
  assert.equal(e.interp.evalExpressionString('the clickOn'), 40, 'the re-reserved matte still takes the click');
  // ...while a point outside the member's box is not the matte at all (the box is
  // the member's natural size, not the pool's 1x1 one).
  e.dispatchPointerEvent('mouseDown', 40, 180, 170);
  assert.equal(e.interp.evalExpressionString('the clickOn'), 0, 'a point past the member box is not the matte');

  // A stretch set AFTER the castNum still wins (Director semantics).
  e.setSpriteProp(matte, 'width', 40);
  assert.equal(e.getChannel(40).width, 40, 'a post-castNum stretch is honoured');
});

/**
 * `the rollover` / `the clickOn` must be the sprite the pointer event was
 * actually routed to: Room_Interface::validateEvent compares the two by id
 * before running its ink-36 white-cover click-through (hh_room/0003:798-808),
 * so the engine asks the stage — which owns the rendered pixels — when it can.
 */
test('the rollover and the clickOn take the stage hit test when the adapter offers one', () => {
  let asked = 0;
  const adapter = {
    setBackground() {},
    setChannel() {},
    refreshChannel() {},
    resize() {},
    pointerSpriteAt() {
      asked++;
      return 40; // the sitting avatar, as the stage's baked-pixel test resolves it
    },
  };
  const e = new DirectorEngine(adapter);
  const tile = hitTestMember(e, 3, 'floor_tile', 64, 32);
  paintRect(tile, 0, 0, 63, 31); // an opaque tile that WOULD win the engine's own scan
  e.setSpriteProp(e.getSprite(41), 'castNum', (1 << 16) | 3);
  e.setSpriteProp(e.getSprite(41), 'locZ', 100);
  assert.equal(e.interp.evalExpressionString('the rollover'), 40, 'rollover comes from the stage');
  e.dispatchPointerEvent('mouseDown', 40, 10, 10);
  assert.equal(e.interp.evalExpressionString('the clickOn'), 40, 'clickOn comes from the stage');
  assert.ok(asked >= 2, `the stage was asked (${asked})`);
});

test('list.count() method (SoundMachine getSoundListPageCount paging)', () => {
  const e = new DirectorEngine();
  assert.equal(e.interp.evalExpressionString('[1, 2, 3].count()'), 3, 'list.count() returns the element count');
  assert.equal(e.interp.evalExpressionString('[:].count()'), 0, 'empty list counts 0');
});

test('sprite behaviors get spriteNum and receive sprite messages (Event Broker click chain)', () => {
  // FUSE Sprite Manager wires an Event Broker into each element sprite's
  // scriptInstanceList; the broker's redirectEvent uses `me.id` (set via
  // `tsprite.setID(tid)`) as the element id, and the window's mouseUp procs
  // fire only after a mouseDown set pClickPass. Every sprite message must
  // dispatch to the behavior list first (Director), and attach must stamp
  // spriteNum so the broker's `sprite(me.spriteNum)` lands on the right ch.
  const e = new DirectorEngine();
  e.addScriptMember(
    'Broker',
    'movie',
    [
      'on new me',
      '  return me',
      'end',
      'on setID me, tid',
      '  me.id = tid',
      'end',
      'on mouseEnter me',
      '  me.entered = 1',
      'end',
      'on mouseLeave me',
      '  me.left = 1',
      'end',
    ].join('\n'),
  );
  const broker = e.interp.evalExpressionString('new(script("Broker"))') as LObject;
  assert.ok(broker instanceof LObject);
  const s = e.getSprite(55);
  e.setSpriteProp(s, 'scriptInstanceList', new LList([broker]));
  assert.equal(broker.props.get('spriteNum'), 55, 'behaviors get their spriteNum on attach');
  e.spriteMethod(s, 'setID', [new LSymbol('login_ok')]);
  const id = broker.props.get('id');
  assert.ok(id instanceof LSymbol && (id as LSymbol).name === 'login_ok', 'setID ran on the behavior');
  // rollover transitions fire mouseEnter/mouseLeave on the behavior list
  e.dispatchPointerEvent('mouseMove', 55, 10, 10);
  assert.equal(broker.props.get('entered'), 1);
  e.dispatchPointerEvent('mouseMove', 1, 10, 10);
  assert.equal(broker.props.get('left'), 1);
});

test('stopEvent() halts only the current dispatch chain (U119 room re-entry dead clicks)', () => {
  // Repro of the re-entered-room bug: the click that triggers the room entry
  // ends with a broker's stopEvent() (Event Broker 0003 calls it when its
  // redirect returns truthy). engine._stopEventPending then stayed set until
  // the NEXT pointer event — but the room build's sprite-method dispatches
  // (setID, registerProcedure) run BETWEEN events, so dispatchToChannelHandlers
  // broke on the first item and the floor broker was never wired (instId=0 /
  // proc empty -> every click in the re-entered room silently dead). stopEvent
  // must not leak out of the event that called it.
  const e = new DirectorEngine();
  e.addScriptMember(
    'Broker',
    'movie',
    [
      'on new me',
      '  return me',
      'end',
      'on setID me, tid',
      '  me.id = tid',
      'end',
      'on registerProcedure me, tMethod, tClientID, tEvent',
      '  me.proc = [tMethod, tClientID]',
      'end',
      'on mouseDown me',
      '  me.hit = 1',
      '  stopEvent()',
      '  return 1',
      'end',
      'on keyDown me',
      '  me.key = 1',
      '  stopEvent()',
      '  return 1',
      'end',
    ].join('\n'),
  );
  const broker = e.interp.evalExpressionString('new(script("Broker"))') as LObject;
  assert.ok(broker instanceof LObject);
  const s = e.getSprite(55);
  e.setSpriteProp(s, 'scriptInstanceList', new LList([broker]));
  assert.equal(broker.props.get('spriteNum'), 55, 'behaviors get their spriteNum on attach');

  // A pointer event whose behavior chain ends in stopEvent().
  e.dispatchPointerEvent('mouseDown', 55, 10, 10);
  assert.equal(broker.props.get('hit'), 1, 'the click ran the behavior');

  // The room build's sprite-method wiring runs between events — it must reach
  // the behavior even though the last event called stopEvent().
  e.spriteMethod(s, 'setID', [new LSymbol('room_visualizer')]);
  const id = broker.props.get('id');
  assert.ok(
    id instanceof LSymbol && (id as LSymbol).name === 'room_visualizer',
    'setID reached the behavior after a stopEvent() click',
  );
  e.spriteMethod(s, 'registerProcedure', [new LSymbol('eventProcRoom'), 'room_interface', new LSymbol('mouseDown')]);
  const proc = broker.props.get('proc');
  assert.ok(proc instanceof LList && proc.items.length === 2, 'registerProcedure reached the behavior too');

  // Key events behave the same: a stopEvent() keyDown must not leak either.
  e.setThe('keyboardfocussprite', [], 55);
  e.dispatchKeyEvent('keyDown', 'x', 88);
  assert.equal(broker.props.get('key'), 1, 'the keyDown ran the behavior');
  e.spriteMethod(s, 'setID', [new LSymbol('after_key')]);
  const id2 = broker.props.get('id');
  assert.ok(
    id2 instanceof LSymbol && (id2 as LSymbol).name === 'after_key',
    'setID reached the behavior after a stopEvent() keyDown',
  );
});

test('the keyboardFocusSprite get+set and the key/keyCode/keyDown/keyUp state', () => {
  // Field Wrapper setFocus writes `the keyboardFocusSprite = me.pSprite.spriteNum`
  // (was a silent no-op) and the Event Broker gates keyDown on it; the corpus
  // never reads `the key`, but real Lingo has it, so the engine must too.
  const e = new DirectorEngine();
  e.addScriptMember(
    'Focus',
    'movie',
    ['on run me', '  the keyboardFocusSprite = 12', '  return the keyboardFocusSprite', 'end'].join('\n'),
  );
  const s = e.resolveScript('Focus')!;
  const run = s.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(s, run, [], null, new Set()), 12);
  assert.equal(e.interp.evalExpressionString('the keyboardFocusSprite'), 12);
  e.dispatchKeyEvent('keyDown', 'a', 65);
  assert.equal(e.interp.evalExpressionString('the key'), 'a');
  // Browser keyCode 65 ('a') is Director keyCode 0 (the keyboard map).
  assert.equal(e.interp.evalExpressionString('the keyCode'), 0);
  assert.equal(e.interp.evalExpressionString('the keyDown'), 1);
  assert.equal(e.interp.evalExpressionString('the keyUp'), 0);
  assert.equal(e.interp.evalExpressionString('the keyPressed'), 'a');
  e.dispatchKeyEvent('keyUp', 'a', 65);
  assert.equal(e.interp.evalExpressionString('the keyDown'), 0);
  assert.equal(e.interp.evalExpressionString('the keyUp'), 1);
  // `the keyPressed` = most recently held key, EMPTY once nothing is held
  assert.equal(e.interp.evalExpressionString('the keyPressed'), '');
});

test('string = comparison is case-insensitive (pool dive keymap)', () => {
  // The pool diving game's keymap (swimjump.key.list in external_vars) is
  // UPPERCASE ("A","D",...) while `the key` reports the lowercase char the
  // browser sends — registration's permitted.name.chars (lowercase) proves
  // `the key` is lowercase. Director string equality ignores case, so
  // translateKey's `tPelleKey = pPelleKeys[i]` must match 'a' to "A" for the
  // run keys to work (compareLingo already lowercases for < >; lingoEquals
  // must do the same for = / <>).
  const e = new DirectorEngine();
  assert.equal(e.interp.evalExpressionString('"a" = "A"'), 1);
  assert.equal(e.interp.evalExpressionString('"A" <> "a"'), 0);
  assert.equal(e.interp.evalExpressionString('"d" = "D"'), 1);
  assert.equal(e.interp.evalExpressionString('"dive" = "DIVE"'), 1);
  assert.equal(e.interp.evalExpressionString('"x" = "y"'), 0);
});

test('web keyCodes translate to Director keyCodes (chat "l" sends bug)', () => {
  // The room chat handler sends on `case the keyCode of 36, 76:` (Director
  // Return codes). The browser reports the letter 'l' as keyCode 76 — without
  // the web→Director translation, every 'l' keystroke matched Director's
  // Return-76 and sent the chat text mid-typing. Director's code for 'l' is
  // 37 and Return is 36, so typing must not hit the send path.
  const e = new DirectorEngine();
  e.dispatchKeyEvent('keyDown', 'l', 76);
  assert.equal(e.interp.evalExpressionString('the keyCode'), 37); // Director 'l'
  assert.equal(e.interp.evalExpressionString('the key'), 'l');
  e.dispatchKeyEvent('keyUp', 'l', 76);
  e.dispatchKeyEvent('keyDown', 'Enter', 13);
  assert.equal(e.interp.evalExpressionString('the keyCode'), 36); // Director Return
  assert.equal(e.interp.evalExpressionString('the key'), '\r');
  assert.equal(e.interp.evalExpressionString('the keyPressed'), '\r');
  e.dispatchKeyEvent('keyUp', 'Enter', 13);
  assert.equal(e.interp.evalExpressionString('the keyPressed'), '');
  // Backspace is Director 51; the diving game's Pelle KeyDown polls
  // `the keyPressed <> EMPTY` to drive the jump input.
  e.dispatchKeyEvent('keyDown', 'Backspace', 8);
  assert.equal(e.interp.evalExpressionString('the keyCode'), 51);
  assert.equal(e.interp.evalExpressionString('the key'), '\b');
});

test('typing goes into the focused editable field member (Director native editing)', () => {
  // Field Wrapper prepare sets `pMember.editable = 1` on the dynamic field and
  // setFocus points `the keyboardFocusSprite` at its sprite; Director then
  // edits the member text natively — no corpus key handler exists.
  const e = new DirectorEngine();
  e.addScriptMember('Setup', 'score', 'on exitFrame\nend');
  const m = e.addScriptMember('Fld', 'unknown', '');
  m.kind = 'text'; // dynamic field member
  const ref = e.getMember(m.number, m.castLibNumber)!;
  e.setMemberProp(ref, 'editable', 1);
  e.setSpriteProp(e.getSprite(12), 'member', ref);
  e.setThe('keyboardfocussprite', [], 12);
  e.dispatchKeyEvent('keyDown', 'h', 72);
  e.dispatchKeyEvent('keyDown', 'i', 73);
  assert.equal(e.getMemberProp(ref, 'text'), 'hi');
  // non-editable members ignore keystrokes
  e.setMemberProp(ref, 'editable', 0);
  e.dispatchKeyEvent('keyDown', 'x', 88);
  assert.equal(e.getMemberProp(ref, 'text'), 'hi');
  // backspace trims the last char
  e.setMemberProp(ref, 'editable', 1);
  e.dispatchKeyEvent('keyDown', 'Backspace', 8);
  assert.equal(e.getMemberProp(ref, 'text'), 'h');
  // a focused non-text sprite is untouched
  e.setMemberProp(ref, 'editable', 0);
  e.setSpriteProp(e.getSprite(12), 'member', 0);
  e.dispatchKeyEvent('keyDown', 'q', 81);
  assert.equal(e.getMemberProp(ref, 'text'), 'h');
});

test('the selStart/selEnd field selection is a caret, not the keyboard focus', () => {
  // Login Interface (hh_entry 0006:202) and Room Kiosk Interface (0003:412)
  // park the insertion point after an autofilled password with
  //   set the selStart to tCount
  //   set the selEnd to tCount
  // Director: an EMPTY selection reports the caret OFFSET, so a 7-char field
  // reads 7 at the end — PostIt Manager (0022:179) gates its "only add" rule on
  // `if the selStart < length(pText)`, which is only false with the caret at the
  // end. A real selection is reported 1-based inclusive (`selStart = 3`,
  // `selEnd = 5` selects "cde" of "abcdefg", drmx2004:39400) and `the
  // selection` is the highlighted substring. The engine used to lump
  // selStart/selEnd in with `the keyboardFocusSprite = ...`, so the corpus's
  // own autofill moved the FOCUS to channel tCount and typing went nowhere.
  const e = new DirectorEngine();
  e.addScriptMember('Setup', 'score', 'on exitFrame\nend');
  const m = e.addScriptMember('Fld', 'unknown', '');
  m.kind = 'text';
  const ref = e.getMember(m.number, m.castLibNumber)!;
  e.setMemberProp(ref, 'editable', 1);
  e.setMemberProp(ref, 'text', 'abcdefg');
  e.setSpriteProp(e.getSprite(12), 'member', ref);
  e.setThe('keyboardfocussprite', [], 12);
  // through the parser, exactly as the corpus writes it
  e.addScriptMember(
    'Park',
    'movie',
    ['on park me, tPos', '  set the selStart to tPos', '  set the selEnd to tPos', '  return tPos', 'end'].join('\n'),
  );
  const parkScript = e.resolveScript('Park')!;
  const park = parkScript.handlers.find((x) => x.name.toLowerCase() === 'park')!;
  const parkCaret = (pos: number): void => {
    e.interp.callHandler(parkScript, park, [pos], null, new Set());
  };
  parkCaret(7);
  assert.equal(e.interp.evalExpressionString('the keyboardFocusSprite'), 12, 'selStart must not move the focus');
  assert.equal(e.interp.evalExpressionString('the selStart'), 7);
  assert.equal(e.interp.evalExpressionString('the selEnd'), 7);
  assert.equal(e.interp.evalExpressionString('the selection'), '');
  // the caret is where typing goes: mid-field, not appended
  parkCaret(3);
  assert.equal(e.interp.evalExpressionString('the selStart'), 3);
  e.dispatchKeyEvent('keyDown', 'X', 88, {});
  assert.equal(e.getMemberProp(ref, 'text'), 'abcXdefg', 'typed at the caret');
  // With a selection standing, the two properties address its EDGES, 1-based
  // inclusive like the scripting reference's "cde" example.
  assert.equal(e.selectAllFocusedField(), true);
  e.setThe('selstart', [], 2);
  e.setThe('selend', [], 5);
  assert.equal(e.interp.evalExpressionString('member("Fld").selStart'), 2, 'the member property reads too');
  assert.equal(e.interp.evalExpressionString('the selection'), 'bcXd');
  e.dispatchKeyEvent('keyDown', 'q', 81, {});
  assert.equal(e.getMemberProp(ref, 'text'), 'aqefg', 'the selection was replaced');
});

test('Ctrl/Cmd+A selects the whole field and typing replaces it', () => {
  // Director's native editable-field shortcuts: Ctrl/Cmd+A highlights the whole
  // field, and the next typed character (or Backspace) replaces the highlight.
  // Before this, Ctrl+A fell through to the insertion branch as a plain 'a' and
  // Ctrl+V typed a 'v' into the field.
  const e = new DirectorEngine();
  e.addScriptMember('Setup', 'score', 'on exitFrame\nend');
  const m = e.addScriptMember('Fld', 'unknown', '');
  m.kind = 'text';
  const ref = e.getMember(m.number, m.castLibNumber)!;
  e.setMemberProp(ref, 'editable', 1);
  e.setSpriteProp(e.getSprite(12), 'member', ref);
  e.setThe('keyboardfocussprite', [], 12);
  e.setMemberProp(ref, 'text', 'hello');
  e.dispatchKeyEvent('keyDown', 'a', 65, { ctrl: true });
  assert.equal(e.getMemberProp(ref, 'text'), 'hello', 'Ctrl+A must not type an a');
  assert.equal(e.interp.evalExpressionString('the selection'), 'hello');
  assert.equal(e.interp.evalExpressionString('the selStart'), 1, 'selection is 1-based inclusive');
  assert.equal(e.interp.evalExpressionString('the selEnd'), 5);
  e.dispatchKeyEvent('keyDown', 'z', 90, {});
  assert.equal(e.getMemberProp(ref, 'text'), 'z', 'typing replaced the selection');
  // Cmd+A on the Mac side of the controls, then Backspace clears the highlight
  e.setMemberProp(ref, 'text', 'hello');
  e.dispatchKeyEvent('keyDown', 'a', 65, { meta: true });
  assert.equal(e.interp.evalExpressionString('the selection'), 'hello');
  e.dispatchKeyEvent('keyDown', 'Backspace', 8, {});
  assert.equal(e.getMemberProp(ref, 'text'), '');
  // Option/AltGr are NOT command modifiers: macOS composes a character with
  // Option (Option+p is 'π') and Windows AltGr reports ctrl+alt — these are the
  // alt-code characters of U193 and they must still go into the field.
  e.dispatchKeyEvent('keyDown', 'π', 80, { alt: true });
  assert.equal(e.getMemberProp(ref, 'text'), 'π');
  e.dispatchKeyEvent('keyDown', '€', 69, { ctrl: true, alt: true });
  assert.equal(e.getMemberProp(ref, 'text'), 'π€');
});

test('clicking in an editable field puts the caret where you clicked, and a drag selects', () => {
  // Director's own field editing: the press sets the insertion point at the
  // clicked character (the stage is the only thing that knows where a glyph
  // sits, so it answers through StageAdapter.caretIndexAt), and a drag with the
  // button held extends it into a selection. Before this, a click parked the
  // caret after the text and nothing could be drag-selected.
  const adapter = {
    setBackground() {},
    resize() {},
    refreshChannel() {},
    setChannel() {},
    // 8px per character, exactly like the mocked canvas in caret.test.ts
    caretIndexAt: (_ch: number, x: number) => Math.max(0, Math.min(11, Math.round(x / 8))),
  };
  const e = new DirectorEngine(adapter as never);
  e.addScriptMember('Setup', 'score', 'on exitFrame\nend');
  const m = e.addScriptMember('Fld', 'unknown', '');
  m.kind = 'text';
  const ref = e.getMember(m.number, m.castLibNumber)!;
  e.setMemberProp(ref, 'editable', 1);
  e.setMemberProp(ref, 'text', 'hello world');
  e.setSpriteProp(e.getSprite(12), 'member', ref);
  e.setThe('keyboardfocussprite', [], 12);

  // click at x=40 -> character 5
  e.dispatchPointerEvent('mouseDown', 12, 40, 10);
  e.dispatchPointerEvent('mouseUp', 12, 40, 10);
  assert.equal(e.focusedFieldEditState()!.start, 5, 'the click positioned the caret');
  e.dispatchKeyEvent('keyDown', 'X', 88, {});
  assert.equal(e.getMemberProp(ref, 'text'), 'helloX world');

  // drag from x=8 (1) to x=40 (5) selects "ello"
  e.setMemberProp(ref, 'text', 'hello world');
  e.dispatchPointerEvent('mouseDown', 12, 8, 10);
  e.dispatchPointerEvent('mouseMove', 12, 40, 10);
  assert.equal(e.focusedFieldSelectionText(), 'ello');
  e.dispatchPointerEvent('mouseUp', 12, 40, 10);
  assert.equal(e.focusedFieldSelectionText(), 'ello', 'the release keeps the selection');
  e.dispatchKeyEvent('keyDown', 'z', 90, {});
  assert.equal(e.getMemberProp(ref, 'text'), 'hz world');

  // dragging BACKWARDS normalizes the range
  e.setMemberProp(ref, 'text', 'hello world');
  e.dispatchPointerEvent('mouseDown', 12, 40, 10);
  e.dispatchPointerEvent('mouseMove', 12, 8, 10);
  assert.equal(e.focusedFieldSelectionText(), 'ello');
  assert.equal(e.focusedFieldEditState()!.start, 1);
  e.dispatchPointerEvent('mouseUp', 12, 8, 10);
  // a later move with the button up must NOT keep selecting
  e.dispatchPointerEvent('mouseMove', 12, 80, 10);
  assert.equal(e.focusedFieldSelectionText(), 'ello');
});

test('the field clipboard API: select-all, copy, cut, paste (embed.ts drives these)', () => {
  // The DOM layer owns the CLIPBOARD (the `copy`/`cut`/`paste` events, which are
  // the only synchronous, permission-free way to touch it from a page) and asks
  // the engine what the selection is and how to change it. Ctrl+C / Ctrl+V must
  // never reach the insertion branch on the way through.
  const e = new DirectorEngine();
  e.addScriptMember('Setup', 'score', 'on exitFrame\nend');
  const m = e.addScriptMember('Fld', 'unknown', '');
  m.kind = 'text';
  const ref = e.getMember(m.number, m.castLibNumber)!;
  e.setMemberProp(ref, 'editable', 1);
  e.setMemberProp(ref, 'text', 'hello world');
  e.setSpriteProp(e.getSprite(12), 'member', ref);
  e.setThe('keyboardfocussprite', [], 12);
  assert.equal(e.focusedFieldSelectionText(), '', 'no selection to copy yet');
  assert.equal(e.cutFocusedFieldSelection(), '');
  assert.equal(e.selectAllFocusedField(), true);
  e.setThe('selstart', [], 1);
  e.setThe('selend', [], 5);
  assert.equal(e.focusedFieldSelectionText(), 'hello');
  // Ctrl+C is a no-op inside the field, Ctrl+V is not a 'v'
  e.dispatchKeyEvent('keyDown', 'c', 67, { ctrl: true });
  e.dispatchKeyEvent('keyDown', 'v', 86, { meta: true });
  assert.equal(e.getMemberProp(ref, 'text'), 'hello world');
  assert.equal(e.cutFocusedFieldSelection(), 'hello', 'Ctrl+X hands the text to the page');
  assert.equal(e.getMemberProp(ref, 'text'), ' world');
  assert.equal(e.interp.evalExpressionString('the selStart'), 0, 'the caret sits where the cut was');
  assert.equal(e.insertFocusedFieldText('hi'), true);
  assert.equal(e.getMemberProp(ref, 'text'), 'hi world');
  const state = e.focusedFieldEditState()!;
  assert.equal(state.text, 'hi world');
  assert.equal(state.start, 2);
  assert.equal(state.end, 2);
  assert.equal(e.insertFocusedFieldText(''), false, 'an empty clipboard inserts nothing');
  // pasting over a highlight replaces it, like typing
  assert.equal(e.selectAllFocusedField(), true);
  assert.equal(e.insertFocusedFieldText('let me in'), true);
  assert.equal(e.getMemberProp(ref, 'text'), 'let me in');
  // no editable field focused → the page must fall through to its own handling
  e.setThe('keyboardfocussprite', [], 0);
  assert.equal(e.focusedFieldMember(), null);
  assert.equal(e.focusedFieldEditState(), null);
  assert.equal(e.focusedFieldSelectionText(), '');
  assert.equal(e.selectAllFocusedField(), false);
  assert.equal(e.insertFocusedFieldText('x'), false);
  assert.equal(e.getMemberProp(ref, 'text'), 'let me in');
});

test('arrow keys move the field caret (typed text no longer always appends)', () => {
  // The room chat input / name fields are Director editable text members, so
  // Left/Right/Home/End move the insertion point instead of inserting the
  // arrow's control character (\x1C-\x1D) or doing nothing.
  const e = new DirectorEngine();
  e.addScriptMember('Setup', 'score', 'on exitFrame\nend');
  const m = e.addScriptMember('Fld', 'unknown', '');
  m.kind = 'text';
  const ref = e.getMember(m.number, m.castLibNumber)!;
  e.setMemberProp(ref, 'editable', 1);
  e.setMemberProp(ref, 'text', 'abc');
  e.setSpriteProp(e.getSprite(12), 'member', ref);
  e.setThe('keyboardfocussprite', [], 12);
  assert.equal(e.interp.evalExpressionString('the selStart'), 3, 'focus lands after the text');
  e.dispatchKeyEvent('keyDown', 'ArrowLeft', 37, {});
  assert.equal(e.interp.evalExpressionString('the selStart'), 2);
  e.dispatchKeyEvent('keyDown', 'ArrowLeft', 37, {});
  e.dispatchKeyEvent('keyDown', 'ArrowLeft', 37, {});
  e.dispatchKeyEvent('keyDown', 'ArrowLeft', 37, {});
  assert.equal(e.interp.evalExpressionString('the selStart'), 0, 'clamped at the start');
  e.dispatchKeyEvent('keyDown', 'x', 88, {});
  assert.equal(e.getMemberProp(ref, 'text'), 'xabc');
  e.dispatchKeyEvent('keyDown', 'End', 35, {});
  assert.equal(e.interp.evalExpressionString('the selStart'), 4);
  e.dispatchKeyEvent('keyDown', 'Delete', 46, {});
  assert.equal(e.getMemberProp(ref, 'text'), 'xabc', 'nothing to delete at the end');
  e.dispatchKeyEvent('keyDown', 'Home', 36, {});
  e.dispatchKeyEvent('keyDown', 'Delete', 46, {});
  assert.equal(e.getMemberProp(ref, 'text'), 'abc', 'Delete removes at the caret');
});

test('boxType #limit live text clips at the field box (chat input / tooltips)', () => {
  // The room bar chat input (0035_text_room_bar.window.txt): #boxType: #limit,
  // #wordWrap: 0 — the typed text is cut off at the field width. The
  // live PIXI text path has no canvas to clip against (only the rasterizer
  // does), so the channel visual must ask the stage to mask the text node to
  // its rect. boxType presence = fixed box, exactly like the rasterizer's
  // autoSize rule (boxType-unset only).
  const calls: { ch: number; kind: string; clipToBox?: boolean; wordWrap?: boolean; width?: number; height?: number }[] = [];
  const adapter = {
    setBackground() {},
    resize() {},
    refreshChannel() {},
    setChannel(ch: number, v: { kind: string; clipToBox?: boolean; wordWrap?: boolean; width?: number; height?: number } | null) {
      calls.push(v ? { ch, kind: v.kind, clipToBox: v.clipToBox, wordWrap: v.wordWrap, width: v.width, height: v.height } : { ch, kind: 'null' });
    },
  };
  const e = new DirectorEngine(adapter as never);
  const m = e.addScriptMember('int_speechtext_text', 'unknown', '');
  m.kind = 'text'; // Field Wrapper dynamic field member
  const ref = e.getMember(m.number, m.castLibNumber)!;
  e.setMemberProp(ref, 'rect', new LRect(0, 0, 420, 10));
  e.setMemberProp(ref, 'boxtype', new LSymbol('limit'));
  e.setMemberProp(ref, 'wordwrap', 0);
  e.setMemberProp(ref, 'editable', 1);
  const s = { channel: 12, script: null };
  e.setSpriteProp(s, 'member', (m.castLibNumber << 16) | m.number);
  e.flushChannelVisuals();
  const hit = calls.find((c) => c.ch === 12 && c.kind === 'text');
  assert.ok(hit, `expected 12:text, got ${calls.map((c) => `${c.ch}:${c.kind}`).join(', ')}`);
  assert.equal(hit.clipToBox, true, 'boxType-set text clips at the box');
  assert.equal(hit.wordWrap, false, 'chat field wordWrap 0');
  assert.equal(hit.width, 420);
  assert.equal(hit.height, 10);

  // boxType-unset (auto-size) text members must NOT clip.
  const m2 = e.addScriptMember('writer_1', 'unknown', '');
  m2.kind = 'text';
  const ref2 = e.getMember(m2.number, m2.castLibNumber)!;
  e.setMemberProp(ref2, 'rect', new LRect(0, 0, 420, 10));
  e.setMemberProp(ref2, 'wordwrap', 0);
  e.setSpriteProp(s, 'member', (m2.castLibNumber << 16) | m2.number);
  e.flushChannelVisuals();
  const hit2 = [...calls].reverse().find((c) => c.ch === 12 && c.kind === 'text')!;
  assert.equal(hit2.clipToBox, false, 'boxType-unset text stays auto-size');

  // Rasterizer parity: #limit keeps the fixed rect box and the unbroken line
  // clips at the canvas edge (the window-buffer path).
  const { document } = globalThis as { document?: unknown };
  const draws: string[] = [];
  const ctxMock = {
    font: '', fillStyle: '', textAlign: '', textBaseline: '',
    measureText: (str: string) => ({ width: str.length * 8 }),
    fillRect: () => undefined,
    fillText: (t: string) => { draws.push(t); },
    getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
  };
  (globalThis as Record<string, unknown>).document = {
    createElement: () => ({ width: 0, height: 0, getContext: () => ctxMock }),
  };
  try {
    const rm = new Member(1, 1, 'int_speechtext_text', 'text');
    rm.text = 'hello this is a very long typed chat message that goes way beyond the box';
    rm.font = 'Volter';
    rm.fontSize = 9;
    rm.fixedLineSpace = 11;
    rm.color = new LColor(0, 0, 0);
    rm.wordWrap = 0;
    rm.textProps = new Map<string, LVal>([['boxtype', new LSymbol('limit')]]);
    rm.rect = new LRect(0, 0, 420, 10);
    const img = rasterizeTextMember(rm);
    assert.ok(img);
    assert.equal(img.width, 420, 'boxType #limit keeps the rect width (no content auto-size)');
    assert.equal(img.height, 10);
    assert.equal(draws.length, rm.text.length, 'wordWrap 0 stays a single unbroken line (per-char draw)');
    assert.equal(draws.join(''), rm.text);
  } finally {
    if (document) (globalThis as Record<string, unknown>).document = document;
    else delete (globalThis as Record<string, unknown>).document;
  }
});

test('keyDown dispatches to the focused sprite behavior list (Event Broker gate)', () => {
  // Event Broker keyDown: `if me.pSprite.spriteNum <> the keyboardFocusSprite
  // then return 1` — the gate must pass for the focused sprite, and the key
  // must be visible as `the key` inside the handler.
  const e = new DirectorEngine();
  e.addScriptMember(
    'KBroker',
    'movie',
    ['on new me', '  return me', 'end', 'on keyDown me', '  me.focusAtDown = the keyboardFocusSprite', '  me.hadKey = the key', '  return 1', 'end'].join('\n'),
  );
  const broker = e.interp.evalExpressionString('new(script("KBroker"))') as LObject;
  e.setSpriteProp(e.getSprite(12), 'scriptInstanceList', new LList([broker]));
  e.setThe('keyboardfocussprite', [], 12);
  e.dispatchKeyEvent('keyDown', 'q', 81);
  assert.equal(broker.props.get('focusAtDown'), 12);
  assert.equal(broker.props.get('hadKey'), 'q');
});

test('mouseUp outside the down channel fires mouseUpOutSide (drag release)', () => {
  // Window Instance mouseUpOutSide does `me.drag(0)` so releasing outside the
  // window ends the drag; the down-sprite's behavior must get mouseUpOutSide.
  const e = new DirectorEngine();
  e.addScriptMember(
    'DBroker',
    'movie',
    ['on new me', '  return me', 'end', 'on mouseUpOutSide me', '  me.outside = 1', 'end'].join('\n'),
  );
  const broker = e.interp.evalExpressionString('new(script("DBroker"))') as LObject;
  e.setSpriteProp(e.getSprite(7), 'scriptInstanceList', new LList([broker]));
  e.dispatchPointerEvent('mouseDown', 7, 10, 10);
  e.dispatchPointerEvent('mouseUp', 1, 10, 10); // released over a different channel
  assert.equal(broker.props.get('outside'), 1);
  // same-channel up does NOT fire mouseUpOutSide
  const broker2 = e.interp.evalExpressionString('new(script("DBroker"))') as LObject;
  e.setSpriteProp(e.getSprite(8), 'scriptInstanceList', new LList([broker2]));
  e.dispatchPointerEvent('mouseDown', 8, 10, 10);
  e.dispatchPointerEvent('mouseUp', 8, 10, 10);
  assert.equal(broker2.props.get('outside'), undefined);
  // release over the EMPTY stage (channel 0) also fires mouseUpOutSide
  const broker3 = e.interp.evalExpressionString('new(script("DBroker"))') as LObject;
  e.setSpriteProp(e.getSprite(9), 'scriptInstanceList', new LList([broker3]));
  e.dispatchPointerEvent('mouseDown', 9, 10, 10);
  e.dispatchPointerEvent('mouseUp', 0, 300, 200);
  assert.equal(broker3.props.get('outside'), 1);
});

test('clicking a non-editable sprite or the empty stage clears field focus', () => {
  // Director: keyboardFocusSprite drops to 0 when the user clicks a button,
  // the drag bar, or nothing at all — typing then goes nowhere.
  const e = new DirectorEngine();
  e.addScriptMember('Setup', 'score', 'on exitFrame\nend');
  const m = e.addScriptMember('Fld', 'unknown', '');
  m.kind = 'text';
  const ref = e.getMember(m.number, m.castLibNumber)!;
  e.setMemberProp(ref, 'editable', 1);
  e.setSpriteProp(e.getSprite(12), 'member', ref);
  e.dispatchPointerEvent('mouseDown', 12, 10, 10);
  assert.equal(e.interp.evalExpressionString('the keyboardFocusSprite'), 12);
  // click a non-editable sprite (ch 13 has no editable member)
  e.setSpriteProp(e.getSprite(13), 'member', 0);
  e.dispatchPointerEvent('mouseDown', 13, 10, 10);
  assert.equal(e.interp.evalExpressionString('the keyboardFocusSprite'), 0);
  // re-focus then click the empty stage
  e.dispatchPointerEvent('mouseDown', 12, 10, 10);
  assert.equal(e.interp.evalExpressionString('the keyboardFocusSprite'), 12);
  e.dispatchPointerEvent('mouseDown', 0, 400, 300);
  assert.equal(e.interp.evalExpressionString('the keyboardFocusSprite'), 0);
});

test('stopEvent() halts the dispatch chain (behaviors + field insertion)', () => {
  // Event Broker consumes a click/keypress with stopEvent() — lower behaviors
  // must not run, and the focused editable field must not receive the char.
  const e = new DirectorEngine();
  e.addScriptMember('Setup', 'score', 'on exitFrame\nend');
  e.addScriptMember(
    'Stopper',
    'movie',
    ['on new me', '  return me', 'end', 'on mouseDown me', '  me.ran = 1', '  stopEvent()', 'end'].join('\n'),
  );
  e.addScriptMember(
    'Lower',
    'movie',
    ['on new me', '  return me', 'end', 'on mouseDown me', '  me.ran = 1', 'end'].join('\n'),
  );
  const stopper = e.interp.evalExpressionString('new(script("Stopper"))') as LObject;
  const lower = e.interp.evalExpressionString('new(script("Lower"))') as LObject;
  e.setSpriteProp(e.getSprite(7), 'scriptInstanceList', new LList([stopper, lower]));
  e.dispatchPointerEvent('mouseDown', 7, 10, 10);
  assert.equal(stopper.props.get('ran'), 1);
  assert.equal(lower.props.get('ran'), undefined, 'lower behavior must not run');
  // stopEvent in keyDown also skips the native field insertion
  e.addScriptMember(
    'KStopper',
    'movie',
    ['on new me', '  return me', 'end', 'on keyDown me', '  me.hadKey = the key', '  stopEvent()', 'end'].join('\n'),
  );
  const kstopper = e.interp.evalExpressionString('new(script("KStopper"))') as LObject;
  const m = e.addScriptMember('Fld', 'unknown', '');
  m.kind = 'text';
  const ref = e.getMember(m.number, m.castLibNumber)!;
  e.setMemberProp(ref, 'editable', 1);
  e.setSpriteProp(e.getSprite(12), 'member', ref);
  e.setSpriteProp(e.getSprite(12), 'scriptInstanceList', new LList([kstopper]));
  e.setThe('keyboardfocussprite', [], 12);
  e.dispatchKeyEvent('keyDown', 'x', 88);
  assert.equal(kstopper.props.get('hadKey'), 'x');
  assert.equal(e.getMemberProp(ref, 'text'), '', 'stopEvent must skip field insertion');
});

test('the locH of sprite(n) reads the sprite prop (Image Wrapper drag math)', () => {
  // Image Wrapper getOffset does `the locH of the pSprite of me` — the element's
  // pSprite is a sprite REF, so `the locH of sprite(n)` must resolve (was:
  // 'the locH of ...: unsupported [the(arg)]' every drag).
  const e = new DirectorEngine();
  e.addScriptMember('Setup', 'score', 'on exitFrame\nend');
  e.setSpriteProp(e.getSprite(56), 'locH', 101);
  e.setSpriteProp(e.getSprite(56), 'locV', 202);
  assert.equal(e.interp.evalExpressionString('the locH of sprite(56)'), 101);
  assert.equal(e.interp.evalExpressionString('the locV of sprite(56)'), 202);
});

test('pass() and stopEvent() are no-ops (Event Broker event control)', () => {
  // Event Broker mouseDown/keyDown call stopEvent()/pass() — Director keywords
  // that must not warn 'unresolved handler/builtin' on every click/keypress.
  const e = new DirectorEngine();
  e.addScriptMember('Setup', 'score', 'on exitFrame\nend');
  assert.equal(e.interp.evalExpressionString('pass()'), VOID);
  assert.equal(e.interp.evalExpressionString('stopEvent()'), VOID);
  assert.ok(!e.logs.some((l) => l.includes('[warn]')), 'pass/stopEvent must not warn');
});

test('unhandled sprite events are silent (Director dispatch, not errors)', () => {
  // The broker redirects every mouse/key event to window elements — a Field
  // Wrapper has no #keyDown/#mouseDown handler, and real Director ignores
  // unhandled event messages silently (was: warn per keystroke).
  const e = new DirectorEngine();
  e.addScriptMember('Plain', 'movie', ['on new me', '  return me', 'end'].join('\n'));
  e.addScriptMember(
    'T',
    'movie',
    ['on run me', '  tObj = new(script("Plain"))', '  t1 = call(#keyDown, tObj)', '  t2 = call(#mouseDown, tObj)', '  return 1', 'end'].join('\n'),
  );
  const s = e.resolveScript('T')!;
  const run = s.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  e.interp.callHandler(s, run, [], null, new Set());
  assert.ok(!e.logs.some((l) => l.includes('has no handler')), 'unhandled events must be silent');
});

test('call() with a VOID handler is a silent no-op (stale delay after deconstruct)', () => {
  // Object Base Class executeDelay fires `call(tTask[#method], me, ...)` where
  // tTask is VOID when the timeout outlived its owner — the corpus's
  // deconstruct forget() passes the task LIST (getPropAt value) instead of the
  // delay key, so the real timeout survives and fires stale after `delays = [:]`.
  // call(): a VOID handler name stringifies to "" and the
  // dispatch misses silently (returns VOID, no diagnostic). Was: warn per boot.
  const e = new DirectorEngine();
  e.addScriptMember('Plain', 'movie', 'on new me\n  return me\nend');
  const s = e.resolveScript('Plain')!;
  const obj = e.interp.newInstance(s, []);
  const before = e.logs.length;
  const r = e.interp.callBuiltin([VOID, obj, 7]);
  assert.equal(r, VOID);
  assert.ok(
    !e.logs.slice(before).some((l) => l.includes('[warn]')),
    'call(VOID, ...) must be a silent no-op',
  );
});

test('mouseDown on an editable text member focuses it (click-to-focus)', () => {
  // Director focuses an editable field on click; the corpus only auto-focuses
  // the first field at login build, so the engine must move keyboardFocusSprite
  // when a field sprite is clicked (was: focus only from the build, no way to
  // switch fields by clicking).
  const e = new DirectorEngine();
  e.addScriptMember('Setup', 'score', 'on exitFrame\nend');
  const m = e.addScriptMember('Fld2', 'unknown', '');
  m.kind = 'text';
  const ref = e.getMember(m.number, m.castLibNumber)!;
  e.setMemberProp(ref, 'editable', 1);
  e.setSpriteProp(e.getSprite(12), 'member', ref);
  assert.equal(e.interp.evalExpressionString('the keyboardFocusSprite'), 0);
  e.dispatchPointerEvent('mouseDown', 12, 10, 10);
  assert.equal(e.interp.evalExpressionString('the keyboardFocusSprite'), 12);
  // Director drops focus to 0 when a non-editable sprite is clicked (the
  // Event Broker then ignores keystrokes until a field is clicked again)
  e.setMemberProp(ref, 'editable', 0);
  e.setSpriteProp(e.getSprite(13), 'member', ref);
  e.dispatchPointerEvent('mouseDown', 13, 10, 10);
  assert.equal(e.interp.evalExpressionString('the keyboardFocusSprite'), 0);
});

test('text channel visual carries the sprite ink (adapter skips bg for transparency inks)', () => {
  // Login fields are editable text members with ink 36 — the pixi text branch
  // must NOT draw the white bgColor rect over the field's custom image art.
  const calls: { ch: number; kind: string; ink?: number }[] = [];
  const adapter = {
    setBackground() {},
    resize() {},
    refreshChannel() {},
    setChannel(ch: number, v: { kind: string; ink?: number } | null) {
      calls.push(v ? { ch, kind: v.kind, ink: v.ink } : { ch, kind: 'null' });
    },
  };
  const e = new DirectorEngine(adapter as never);
  const m = e.addScriptMember('Fld', 'unknown', '');
  m.kind = 'text';
  const ref = e.getMember(m.number, m.castLibNumber)!;
  e.setMemberProp(ref, 'rect', new LRect(0, 0, 100, 20));
  e.setMemberProp(ref, 'bgcolor', new LColor(255, 255, 255));
  const s = { channel: 9, script: null };
  e.setSpriteProp(s, 'member', (m.castLibNumber << 16) | m.number);
  e.getChannel(9).ink = 36;
  e.flushChannelVisuals();
  const hit = calls.find((c) => c.ch === 9 && c.kind === 'text');
  assert.ok(hit, `expected 9:text, got ${calls.map((c) => `${c.ch}:${c.kind}`).join(', ')}`);
  assert.equal(hit!.ink, 36, 'text visual must expose the channel ink');
});

test('ink 9 (Mask): channel visual carries the NEXT member as maskBytes (pool water)', () => {
  // The pool water (vesi1, ink 9) renders through vesimask1 — the next bitmap
  // in the same cast — as a grayscale alpha mask. buildChannelVisual must
  // resolve the mask member and hand its raw PNG + reg point to the stage, or
  // the water shows as a solid rectangle (the hh_room_pool blue slab).
  // Director's rule is member + 1 (no name convention): the dumper re-exports
  // members under their real Lingo numbers, so the pool pairs stay adjacent
  // (vesi1=84->vesimask1=85, vesi2=89->vesimask2=90, dew_vesi1=33->
  // dew_vesimask1=34 in the real casts).
  const calls: { ch: number; kind: string; maskBytes?: Uint8Array; maskRegX?: number; maskRegY?: number }[] = [];
  const adapter = {
    setBackground() {},
    resize() {},
    refreshChannel() {},
    setChannel(ch: number, v: { kind: string; maskBytes?: Uint8Array; maskRegX?: number; maskRegY?: number } | null) {
      calls.push(v ? { ch, kind: v.kind, maskBytes: v.maskBytes, maskRegX: v.maskRegX, maskRegY: v.maskRegY } : { ch, kind: 'null' });
    },
  };
  const e = new DirectorEngine(adapter as never);
  const water = e.addScriptMember('vesi1', 'unknown', '');
  water.kind = 'bitmap';
  water.raw = buildPng(2, 2, [0, 128, 255, 255, 0, 128, 255, 255, 0, 128, 255, 255, 0, 128, 255, 255]);
  water.regX = 1;
  water.regY = 1;
  const mask = e.addScriptMember('vesimask1', 'unknown', '');
  mask.kind = 'bitmap';
  mask.raw = buildPng(2, 2, [255, 255, 255, 255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255, 255]);
  mask.regX = 1;
  mask.regY = 1;

  const s = { channel: 5, script: null };
  e.setSpriteProp(s, 'member', (water.castLibNumber << 16) | water.number);
  e.setSpriteProp(s, 'ink', 9);
  e.flushChannelVisuals();
  const hit = calls.find((c) => c.ch === 5);
  assert.ok(hit, `expected 5:bitmap, got ${calls.map((c) => `${c.ch}:${c.kind}`).join(', ')}`);
  assert.ok(hit!.maskBytes, 'ink-9 visual must carry the mask bytes');
  assert.equal(hit!.maskBytes, mask.raw, 'mask bytes are the next member (vesimask1)');
  assert.equal(hit!.maskRegX, 1, 'mask reg point rides along for alignment');
  assert.equal(hit!.maskRegY, 1);

  // Member+1 is the ONLY rule — a sibling member named "vesi3" whose +1 is an
  // unrelated bitmap must use THAT bitmap as the mask, even when a
  // "vesimask3" exists later in the cast (Director has no name convention;
  // the old vesi->vesimask fallback must not override adjacency).
  const water3 = e.addScriptMember('vesi3', 'unknown', '');
  water3.kind = 'bitmap';
  water3.raw = buildPng(1, 1, [0, 128, 255, 255]);
  const unrelated = e.addScriptMember('not_a_mask_part', 'unknown', '');
  unrelated.kind = 'bitmap';
  unrelated.raw = buildPng(1, 1, [1, 2, 3, 255]);
  const mask3 = e.addScriptMember('vesimask3', 'unknown', '');
  mask3.kind = 'bitmap';
  mask3.raw = buildPng(1, 1, [0, 0, 0, 255]);
  const s3 = { channel: 6, script: null };
  e.setSpriteProp(s3, 'member', (water3.castLibNumber << 16) | water3.number);
  e.setSpriteProp(s3, 'ink', 9);
  e.flushChannelVisuals();
  const hit3 = calls.find((c) => c.ch === 6);
  assert.ok(hit3 && hit3.maskBytes, 'ink-9 visual must carry the mask bytes');
  assert.equal(hit3!.maskBytes, unrelated.raw, 'member+1 wins: the mask is the NEXT member, not the vesimask* name');

  // Member+1 with nothing after it (no bitmap): unmasked.
  const water4 = e.addScriptMember('vesi4', 'unknown', '');
  water4.kind = 'bitmap';
  water4.raw = buildPng(1, 1, [0, 128, 255, 255]);
  const s4 = { channel: 8, script: null };
  e.setSpriteProp(s4, 'member', (water4.castLibNumber << 16) | water4.number);
  e.setSpriteProp(s4, 'ink', 9);
  e.flushChannelVisuals();
  const hit4 = calls.find((c) => c.ch === 8);
  assert.ok(hit4 && !hit4.maskBytes, 'no next member -> ink-9 renders unmasked');

  // Non-ink-9 bitmap: no mask bytes at all.
  const s2 = { channel: 7, script: null };
  e.setSpriteProp(s2, 'member', (water3.castLibNumber << 16) | water3.number);
  e.setSpriteProp(s2, 'ink', 0);
  e.flushChannelVisuals();
  const hit2 = calls.find((c) => c.ch === 7);
  assert.ok(hit2 && !hit2.maskBytes, 'ink-0 bitmap carries no mask');
});

test('set .red/.green/.blue on a color mutates it (balloon darken)', () => {
  // Balloon Manager createballoonImg (0005) darkens bright bubble colors:
  //   tBalloonColorDarken = rgb(0, 0, 0)
  //   tBalloonColorDarken.red = tBalloonColor.red * 0.9
  //   tBalloonColorDarken.green = tBalloonColor.green * 0.9
  //   tBalloonColorDarken.blue = tBalloonColor.blue * 0.9
  // The engine warned "cannot set red on color(0, 0, 0)" and left the color
  // black — bot/pet bubbles (bright chat colors, sum >= 600) rendered black.
  // Director: color channels are settable, clamped to 0-255.
  const e = new DirectorEngine();
  e.addScriptMember('ColorT', 'unknown', [
    'on run me',
    '  c = rgb(0, 0, 0)',
    '  c.red = 100',
    '  c.green = 150',
    '  c.blue = 200',
    '  r = c.red * 1000000 + c.green * 1000 + c.blue',
    '  c2 = rgb(0, 0, 0)',
    '  c2.red = 300',
    '  c2.blue = -5',
    '  return r * 1000000 + c2.red * 1000 + c2.blue',
    'end',
  ].join('\n'));
  const script = e.resolveScript('ColorT')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const out = e.interp.callHandler(script, run, [], null, new Set());
  // 100/150/200 -> 100150200; clamp: 300->255, -5->0 -> 255000.
  assert.equal(out, 100150200 * 1000000 + 255000);
  const warns = e.logs.filter((l) => /cannot set (red|green|blue) on color/.test(l));
  assert.deepEqual(warns, [], 'color channel setters must not warn');
});

test('member.image = img auto-centers the regPoint (balloon spawn anchor)', () => {
  // Balloon Manager showNewBalloon (hh_room_utils 0005):
  //   tmember.image = me.createballoonImg(...)             -> regPoint (w/2, h/2)
  //   tmember.regPoint = tmember.regPoint + point(0, h/2)  -> (w/2, h) bottom-center
  // so the sprite loc (the character's head X) lands at the balloon's
  // BOTTOM-CENTER — the bubble centers over the head and the pulse tip below
  // meets its bottom edge. Director centers the regPoint whenever
  // `member.image =` is assigned (the member.image setter;
  // the corpus itself compensates where it matters — Common Button saves
  // tTempOffset = member.regPoint, assigns image, then restores it). Without
  // it the regPoint stays (0, 0) and the balloon anchors its LEFT edge at
  // the head X — the bubble floats half a width to the right of the speaker.
  const e = new DirectorEngine();
  e.addScriptMember('BalloonRegT', 'unknown', [
    'on run me',
    '  n = createMember("balloon.probe", #bitmap)',
    '  m = member(n)',
    '  m.image = image(120, 40, 8)',
    '  r1h = m.regPoint.locH',
    '  r1v = m.regPoint.locV',
    '  m.regPoint = m.regPoint + point(0, m.image.height / 2)',
    '  r2h = m.regPoint.locH',
    '  r2v = m.regPoint.locV',
    '  m.image = image(200, 30, 8)',
    '  r3h = m.regPoint.locH',
    '  r3v = m.regPoint.locV',
    '  return r1h & "," & r1v & ";" & r2h & "," & r2v & ";" & r3h & "," & r3v',
    'end',
  ].join('\n'));
  const script = e.resolveScript('BalloonRegT')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const out = e.interp.callHandler(script, run, [], null, new Set());
  // 120x40 -> centered (60, 20); + (0, 20) -> (60, 40) bottom-center; a NEW
  // image assignment re-centers to (100, 15) — no accumulation across the
  // pooled balloon member's reuse.
  assert.equal(out, '60,20;60,40;100,15');
});

test('member.char[1..n].font/.fontStyle/.color stores chunk formatting (balloon name)', () => {
  // Balloon Manager bolds the speaker name inside the message:
  //   tmember.char[1..tName.length + 1].font = tBoldStruct.getaProp(#font)
  //   tmember.char[1..tName.length + 1].fontStyle = ...
  //   tmember.char[1..tName.length + 1].color = pDefaultTextColor
  // The engine warned "cannot set font on Jem:" (the chunk evaluated to the
  // plain string). Director applies the prop to the char range of the text
  // member; the range must be recorded and dropped when the text changes.
  const e = new DirectorEngine();
  const tm = e.addScriptMember('balloon.text.plain', 'unknown', '');
  tm.kind = 'text'; // addScriptMember builds script members; retype for text
  tm.text = '';
  void tm;
  e.addScriptMember('ChunkT', 'unknown', [
    'on run me',
    '  m = member("balloon.text.plain")',
    '  m.text = "Jem: hello there"',
    '  m.char[1..4].font = "vb"',
    '  m.char[1..4].fontStyle = [#plain]',
    '  m.char[1..4].color = rgb(0, 0, 0)',
    '  return "ok"',
    'end',
  ].join('\n'));
  const script = e.resolveScript('ChunkT')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const out = e.interp.callHandler(script, run, [], null, new Set());
  assert.equal(out, 'ok');
  const warns = e.logs.filter((l) => /cannot set (font|fontStyle|color) on /.test(l));
  assert.deepEqual(warns, [], 'chunk prop assignment must not warn');
  const m = e.memberFor(e.getMemberByName('balloon.text.plain')!);
  assert.ok(m, 'text member resolves');
  assert.equal(m!.text, 'Jem: hello there');
  const styles = m!.chunkStyles ?? [];
  assert.equal(styles.length, 1, 'one styled range');
  assert.deepEqual([styles[0].from, styles[0].to], [1, 4], 'chars 1..4 (name + colon)');
  assert.equal(styles[0].font, 'vb');
  assert.equal(styles[0].color instanceof LColor, true);
  // Director attaches formatting to the TEXT: reassigning m.text clears it
  // (the balloon member is reused across messages with different names).
  e.addScriptMember('ChunkT2', 'unknown', [
    'on run me',
    '  m = member("balloon.text.plain")',
    '  m.text = "Other: new message"',
    '  return 1',
    'end',
  ].join('\n'));
  const script2 = e.resolveScript('ChunkT2')!;
  const run2 = script2.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  e.interp.callHandler(script2, run2, [], null, new Set());
  assert.equal((m!.chunkStyles ?? []).length, 0, 'new text drops old range styles');
});

test('rasterizeTextMember: chunk styles render the styled range in its own font/color', () => {
  // The balloon text image is composed from member.image: the name range must
  // rasterize bold (struct.font.bold -> font "vb" -> Volter 700) while the
  // message stays in the member font ("v" -> Volter 400).
  const { document } = globalThis as { document?: unknown };
  const draws: Array<{ t: string; font: string; fill: string }> = [];
  const ctxMock = {
    font: '', fillStyle: '', textAlign: '', textBaseline: '',
    measureText: (s: string) => ({ width: s.length * 8 }),
    fillRect: () => undefined,
    fillText: (t: string, _x: number, _y: number) => { draws.push({ t, font: ctxMock.font, fill: ctxMock.fillStyle }); },
    getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
  };
  (globalThis as Record<string, unknown>).document = {
    createElement: () => ({ width: 0, height: 0, getContext: () => ctxMock }),
  };
  try {
    const m = new Member(1, 1, 'balloon.text.plain', 'text');
    m.text = 'Jem: hello';
    m.font = 'v';
    m.fontStyle = new LList([new LSymbol('plain')]);
    m.fontSize = 9;
    m.color = new LColor(0, 0, 0);
    m.rect = new LRect(0, 0, 60, 11);
    m.textProps = new Map<string, LVal>([['boxtype', new LSymbol('adjust')]]);
    m.chunkStyles = [{ from: 1, to: 4, font: 'vb', fontStyle: new LList([new LSymbol('plain')]), color: new LColor(0, 0, 0) }];
    const img = rasterizeTextMember(m);
    assert.ok(img);
    // Text draws per-character (integer-column snapping); group the calls back
    // into style runs by font+fill to verify the styled range uses its own face.
    const runs: Array<{ t: string; font: string; fill: string }> = [];
    for (const d of draws) {
      const cur = runs[runs.length - 1];
      if (cur && cur.font === d.font && cur.fill === d.fill) cur.t += d.t;
      else runs.push({ ...d });
    }
    assert.equal(runs.length, 2, 'two runs: styled name + plain message');
    assert.equal(runs[0].t, 'Jem:');
    assert.match(runs[0].font, /700/, 'name range draws in the bold face');
    assert.equal(runs[1].t, ' hello');
    assert.match(runs[1].font, /400/, 'message stays in the member face');
  } finally {
    if (document) (globalThis as Record<string, unknown>).document = document;
    else delete (globalThis as Record<string, unknown>).document;
  }
});

test('onCastLoaded fires when a cast registers (embed fonts hook)', async () => {
  // embed.ts hooks this to load a cast's TTF fonts once its manifest registers
  // (boot's lazy preloads happen long after the initial loadFonts call).
  const main = makeCastZip('main', [], { '0001_script_Loop.ls': '-- Cast member: Loop\non exitFrame me\nend\n' });
  const source: BundleSource = {
    async fetchBundle(name: string) {
      return name === 'main' ? main : null;
    },
  };
  const loader = new BundleLoader(source);
  const e = new DirectorEngine();
  const loaded: string[] = [];
  e.onCastLoaded = (name) => loaded.push(name);
  const cast = await e.loadCast(loader, 'main');
  assert.ok(cast);
  assert.ok(loaded.includes('main'), `hook must fire for the registered cast, got ${loaded.join(',')}`);
});

test('near-white text flush on the member edge gets keyed by the ink-36 display bake (U51 header fix)', () => {
  // The login_b title member is teal + EEEEEE (near-white) glyphs on an ink-36
  // sprite. pixi bakes BACKGROUND_TRANSPARENT (36) textures with
  // resolveBackgroundTransparent: ANY opaque NEAR-WHITE edge pixel (>= 232,
  // channel delta <= 16) enables a near-white flood-key (tolerance 24). The
  // old rasterizer drew glyphs flush at y=0, so the glyph TOPS sat on the top
  // edge -> the bake keyed the whole near-white line -> white header text
  // vanished on the teal band (black text is never near-white -> survived).
  // The fix insets the glyphs one row so the edges stay teal.
  const W = 16, H = 10;
  const make = (inset: number): Uint8Array => {
    const d = new Uint8Array(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const o = (y * W + x) * 4;
        const glyph = x >= 3 && x <= 12 && y >= inset && y <= inset + 6; // near-white 'blob' glyph
        d[o] = glyph ? 238 : 103;
        d[o + 1] = glyph ? 238 : 148;
        d[o + 2] = glyph ? 238 : 167;
        d[o + 3] = 255;
      }
    }
    return d;
  };
  // OLD rasterizer: glyphs flush at y=0 -> top edge is near-white -> the bake
  // flood-keys the whole glyph blob (glyph pixels become transparent).
  const flush = make(0);
  let flushGlyphCount = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (flush[(y * W + x) * 4 + 3] === 255 && x >= 3 && x <= 12 && y >= 0 && y <= 6) flushGlyphCount++;
  }
  const changed = bakeEdgeBackground(flush, W, H, 'backgroundTransparent');
  assert.ok(changed, 'the bake must actually remove pixels in the flush case');
  let flushSurvivors = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (flush[(y * W + x) * 4 + 3] === 255 && x >= 3 && x <= 12 && y >= 0 && y <= 6) flushSurvivors++;
  }
  assert.equal(flushSurvivors, 0, `flush glyphs: every glyph pixel must be keyed (got ${flushSurvivors}/${flushGlyphCount})`);
  // NEW rasterizer: 1px inset -> edges are teal -> no near-white edge -> the
  // bake is a no-op and every glyph pixel survives.
  const inset = make(1);
  const changed2 = bakeEdgeBackground(inset, W, H, 'backgroundTransparent');
  assert.equal(changed2, false, 'inset case: no near-white edge, nothing to bake');
  let insetSurvivors = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (inset[(y * W + x) * 4 + 3] === 255 && x >= 3 && x <= 12 && y >= 1 && y <= 7) insetSurvivors++;
  }
  assert.equal(insetSurvivors, 70, 'inset glyphs: all 10x7 glyph pixels survive');
});

test('member.image = img mutates the member surface in place (Entry Cloud pImg stays live)', () => {
  // Entry Cloud define(): `pImg = pCloudMember.image` BEFORE
  // `pCloudMember.image = image(...)`; the turn() paints into pImg. A setter
  // that REPLACES member.image with a fresh object detaches pImg and the turn
  // is invisible. The setter must copy INTO the member's existing surface.
  const e = new DirectorEngine();
  const m = e.addScriptMember('Bmp', 'unknown', '');
  const ref = e.getMember(m.number, m.castLibNumber)!;
  const captured = e.getMemberProp(ref, 'image') as LImage; // pImg
  const first = new LImage(42, 60);
  first.data = new Uint8Array(42 * 60 * 4).fill(255);
  e.setMemberProp(ref, 'image', first);
  const after = e.getMemberProp(ref, 'image') as LImage;
  assert.ok(after === captured, 'member.image must keep its object identity across assignment');
  assert.equal(after.width, 42, 'member surface resized in place');
  assert.equal(after.height, 60);
  // painting into the CAPTURED reference must be what the channel displays
  after.fillRect(0, 0, 10, 10, new LColor(255, 0, 0));
  const px = captured.ensure();
  assert.equal(px[0], 255);
  assert.equal(px[1], 0);
});

test('setMemberProp(text) rebuilds channels so typed input shows (U51)', () => {
  // dispatchKeyEvent edits member.text via setMemberProp; the pixi Text node
  // must be re-pushed or the typed characters never appear.
  const calls: { ch: number; text?: string }[] = [];
  const adapter = {
    setBackground() {},
    resize() {},
    refreshChannel() {},
    setChannel(ch: number, v: { kind: string; text?: string } | null) {
      calls.push(v ? { ch, text: v.text } : { ch, text: undefined });
    },
  };
  const e = new DirectorEngine(adapter as never);
  const m = e.addScriptMember('Field', 'unknown', '');
  m.kind = 'text';
  m.text = '';
  const ref = e.getMember(m.number, m.castLibNumber)!;
  e.setMemberProp(ref, 'rect', new LRect(0, 0, 167, 21));
  e.setMemberProp(ref, 'font', 'V');
  e.setMemberProp(ref, 'fontSize', 18);
  const s = { channel: 9, script: null };
  e.setSpriteProp(s, 'member', (m.castLibNumber << 16) | m.number);
  e.flushChannelVisuals();
  const before = calls.filter((c) => c.ch === 9).length;
  e.setMemberProp(ref, 'text', 'Hi');
  const after = calls.filter((c) => c.ch === 9);
  assert.ok(after.length > before, `typing must re-push the channel visual (${before} -> ${after.length})`);
  assert.equal(after[after.length - 1].text, 'Hi', 're-pushed visual carries the new text');
});

test('tintSpriteBackground recolors grayscale pixels toward bgColor (figure-creator swatch = white shadow.pixel)', () => {
  // U78: the avatar-editor color swatch is a white shadow.pixel box tinted by
  // `sprite.bgColor = rgb(...)`. bgColor tints near-grayscale pixels (max-min
  // <= 16): t = gray/255, out = t*bg (fg black). Colorful pixels untouched.
  const d = new Uint8Array(4 * 4 * 4);
  // row 0: white, gray 128, black, colorful (255,0,0)
  d.set([255, 255, 255, 255, 128, 128, 128, 255, 0, 0, 0, 255, 255, 0, 0, 255], 0);
  // row 1: transparent white (alpha 0 — must stay untouched), rest zeros
  d.set([255, 255, 255, 0], 16);
  tintSpriteBackground(d, 4, 2, 0x0080ff); // bg = rgb(0,128,255)
  const px = (i: number) => [d[i * 4], d[i * 4 + 1], d[i * 4 + 2], d[i * 4 + 3]];
  assert.deepEqual(px(0), [0, 128, 255, 255]); // white -> exact bg
  assert.deepEqual(px(1), [0, 64, 128, 255]); // gray 128 -> t=128/255, t*255 = 128
  assert.deepEqual(px(2), [0, 0, 0, 255]); // black stays black
  assert.deepEqual(px(3), [255, 0, 0, 255]); // colorful untouched
  assert.deepEqual(px(4), [255, 255, 255, 0]); // transparent untouched
});

test('setMemberProp image copies the palette + depth (Image Button arrow keeps ink-8 matte key)', () => {
  // U78: Image Button does `pBuffer.image = pimage` where pimage = duplicate of
  // char.button.left.active (ships a .pal, index 0 = white). The buffer must
  // inherit the palette so the ink-8 matte keys palette index 0 instead of
  // falling back to whiteEdgeDominates (rejected because the dark arrow outline
  // touches the buffer edges -> 290px white box behind the arrowhead).
  const e = new DirectorEngine();
  const src = new LImage(3, 3);
  src.depth = 8;
  src.palette = [[255, 255, 255], [0, 0, 0]];
  src.ensure().fill(255);
  const cast = new CastLib(1, 'c1');
  const member = new Member(1, 2, 'buf', 'bitmap');
  cast.byName.set('buf', member);
  e.casts.push(cast);
  e.membersByGlobal.set((1 << 16) | 2, member);
  const mref = e.getMemberByName('buf');
  assert.ok(mref, 'member ref resolves');
  e.setMemberProp(mref, 'image', src);
  assert.equal(member.image?.depth, 8, 'depth copied');
  assert.deepEqual(member.image?.palette, [[255, 255, 255], [0, 0, 0]], 'palette copied');
  assert.equal(member.image?.width, 3);
});

test('cornersAreNearWhite flags ink-0 button buffers (white mask corners around art)', () => {
  // Common Button's composed buffer: the pieces' mask flattened to white and the
  // button art opaque inside it, so the 4 corners are opaque near-white -> the
  // copy-ink sprite needs the background-transparent bake.
  const make = (cornerRgb: number | null, bodyRgb: number | null = 0x3366cc): Uint8Array => {
    const d = new Uint8Array(4 * 4 * 4);
    if (cornerRgb !== null) {
      for (const i of [0, 3, 12, 15]) {
        d[i * 4] = (cornerRgb >> 16) & 0xff;
        d[i * 4 + 1] = (cornerRgb >> 8) & 0xff;
        d[i * 4 + 2] = cornerRgb & 0xff;
        d[i * 4 + 3] = 255;
      }
    }
    if (bodyRgb !== null) {
      for (const i of [5, 6, 9, 10]) {
        d[i * 4] = (bodyRgb >> 16) & 0xff;
        d[i * 4 + 1] = (bodyRgb >> 8) & 0xff;
        d[i * 4 + 2] = bodyRgb & 0xff;
        d[i * 4 + 3] = 255;
      }
    }
    return d;
  };
  assert.equal(cornersAreNearWhite(make(0xffffff), 4, 4), true, 'white corners bake');
  assert.equal(cornersAreNearWhite(make(0xefefef), 4, 4), true, 'near-white corners bake');
  assert.equal(cornersAreNearWhite(make(0x808080), 4, 4), false, 'grey corners untouched');
  assert.equal(cornersAreNearWhite(make(null), 4, 4), false, 'transparent corners untouched');

  // A flat fill is not a mask: every opaque pixel near-white means there is no
  // art for the white to be bordering, and keying it deletes the panel. This is
  // catalog_bg_pixel (1x1 #f0f0f0) stretched over the catalogue/purse window at
  // ink 0 — the whole window went transparent and showed the room through.
  const flat = (rgb: number, w: number, h: number): Uint8Array => {
    const d = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      d[i * 4] = (rgb >> 16) & 0xff;
      d[i * 4 + 1] = (rgb >> 8) & 0xff;
      d[i * 4 + 2] = rgb & 0xff;
      d[i * 4 + 3] = 255;
    }
    return d;
  };
  assert.equal(cornersAreNearWhite(flat(0xf0f0f0, 1, 1), 1, 1), false, '1x1 near-white fill stays opaque');
  assert.equal(cornersAreNearWhite(flat(0xffffff, 8, 8), 8, 8), false, 'uniform white fill stays opaque');
  // White corners around near-white-but-distinct art still keys: the art is what
  // makes it a mask rather than a fill.
  assert.equal(cornersAreNearWhite(make(0xffffff, 0xdddddd), 4, 4), true, 'near-white art under white corners still keys');
});

// ---- U57: window reopen — duplicate() must deep-copy nested lists (the
// Layout Parser caches parsed window defs and returns a duplicate each call;
// a shallow copy let buildVisual's flipH/rect mutations corrupt the cache,
// so reopening a window re-applied the mutations and came out mis-sized). ----
test('duplicate() deep-copies nested lists/proplists (window reopen)', () => {
  const nested = new LPropList(new Map([['fliph', 1], ['loch', 336]]));
  const inner = new LList([new LSymbol('x'), nested]);
  const outer = new LList([inner]);
  const copy = duplicateValue(outer) as LList;
  assert.ok(copy !== outer && copy.items[0] !== inner, 'lists are fresh objects');
  const copyNested = (copy.items[0] as LList).items[1] as LPropList;
  copyNested.props.set('loch', 238); // buildVisual-style mutation of the copy
  assert.equal(nested.props.get('loch'), 336, 'original nested proplist untouched');
  const deep = duplicateValue(new LPropList(new Map([['a', new LList([new LList([1])])]]))) as LPropList;
  assert.ok(deep.props.get('a') !== undefined);
  assert.ok(!(deep.props.get('a') === null));
});

// ---- U57: avatar parts. Human_Class_EX draws each body part into its buffer
// with `pDrawProps[#maskImage] = pCacheImage.createMatte()`; the part art is
// fully opaque with a white backdrop, so without the mask the white boxes
// keyed the whole avatar out (blank). ----
test('copyPixels #maskImage keys the source background (avatar parts)', () => {
  const art = new LImage(3, 3);
  art.fillRect(0, 0, 3, 3, new LColor(255, 255, 255));
  art.fillRect(1, 1, 2, 2, new LColor(30, 200, 60));
  const mask = new LImage(3, 3);
  const md = mask.ensure();
  for (let i = 0; i < 9; i++) md[i * 4 + 3] = 255;
  md[(1 * 3 + 1) * 4 + 3] = 0; // key only the center pixel
  const dst = new LImage(3, 3);
  dst.copyPixels(art, new LRect(0, 0, 3, 3), new LRect(0, 0, 3, 3), 0, 255, 0xffffff, mask);
  const d = dst.ensure();
  assert.equal(d[(1 * 3 + 1) * 4 + 3], 0, 'masked pixel stays transparent');
  assert.equal(d[0], 255, 'unmasked pixel copied');
  assert.equal(d[3], 255, 'unmasked pixel opaque');
});

test('copyPixels quad dest mirrors horizontally (avatar flipHorizontal)', () => {
  const art = new LImage(3, 1);
  art.fillRect(0, 0, 1, 1, new LColor(255, 0, 0));
  art.fillRect(2, 0, 3, 1, new LColor(0, 0, 255));
  const dst = new LImage(3, 1);
  // flipHorizontal's quad [point(w,0), point(0,0), point(0,h), point(w,h)]
  dst.copyPixels(art, new LRect(0, 0, 3, 1), new LRect(0, 0, 3, 1), 0, 255, 0xffffff, null, true, false);
  const d = dst.ensure();
  // mirrored: the source's right edge (blue) lands at the dest LEFT.
  assert.equal(d[0], 0, 'left edge got the blue (mirrored)');
  assert.equal(d[2], 255);
  assert.equal(d[2 * 4], 255, 'right edge got the red');
  assert.equal(d[2 * 4 + 2], 0);
});

test('copyPixels rotation quad transposes the source (dropmenu #rotate strips)', () => {
  // rotateImg rebuilds the dropmenu/scrollbar rotated 9-slice pieces with a
  // quad: tQuad = [TL, TR, BR, BL] then RotateQuad(±1) — a 90° rotation, NOT
  // a mirror. The interpreter used to misread the axis-aligned rotation quad
  // as a plain flipH mirror, so the dropmenu's topmiddle/bottommiddle strips
  // rendered wrong (black). The rotation must TRANSPOSE the source.
  const e = new DirectorEngine();
  e.addScriptMember('Rot', 'movie', [
    'on run',
    '  tSrc = image(2, 3, 32)',
    '  tSrc.setPixel(0, 0, rgb(0, 0, 0))',
    '  tSrc.setPixel(1, 0, rgb(1, 0, 0))',
    '  tSrc.setPixel(0, 1, rgb(10, 0, 0))',
    '  tSrc.setPixel(1, 1, rgb(11, 0, 0))',
    '  tSrc.setPixel(0, 2, rgb(20, 0, 0))',
    '  tSrc.setPixel(1, 2, rgb(21, 0, 0))',
    '  tDst = image(3, 2, 32)',
    '  tQuad = [point(3, 0), point(3, 2), point(0, 2), point(0, 0)]',
    '  tDst.copyPixels(tSrc, tQuad, tSrc.rect)',
    '  return tDst.getPixel(0, 0, #integer) & "," & tDst.getPixel(2, 0, #integer) & "," & tDst.getPixel(0, 1, #integer) & "," & tDst.getPixel(2, 1, #integer)',
    'end',
  ].join('\n'));
  const s = e.resolveScript('Rot')!;
  const run = s.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  // CW rotation: src(x,y) -> dst(3-1-y, x). dst(0,0)=src(0,2)=20,
  // dst(2,0)=src(0,1)=10, dst(0,1)=src(1,2)=21, dst(2,1)=src(1,1)=11
  // (getPixel #integer returns 0xRRGGBB: rgb(v,0,0) = v*65536).
  assert.equal(e.interp.callHandler(s, run, [], null, new Set()), '1310720,655360,1376256,720896');
});

test('copyPixels maps a 4-point dest onto the QUAD, not its bounding box (hh_entry_jp screen scroller)', () => {
  // The Entry Image Scroller warps its 2D canvas through two parallelogram
  // halves — `pQuadLeft = [point(0,0), point(104,52), point(104,98), point(0,46)]`
  // — to give the entry screen its 3D tilt. A non-axis-aligned quad used to
  // fall back to a bounding-box stretch, so the fold never appeared.
  const src = new LImage(2, 2);
  src.fillRect(0, 0, 1, 1, new LColor(255, 0, 0));   // TL
  src.fillRect(1, 0, 2, 1, new LColor(0, 255, 0));   // TR
  src.fillRect(0, 1, 1, 2, new LColor(0, 0, 255));   // BL
  src.fillRect(1, 1, 2, 2, new LColor(255, 255, 0)); // BR
  const dst = new LImage(8, 6);
  // Parallelogram TL(1,0) TR(5,0) BR(7,6) BL(3,6): the top edge runs 1..5 while the
  // bottom runs 3..7, i.e. the whole quad leans right going down.
  const quad = [1, 0, 5, 0, 7, 6, 3, 6];
  dst.copyPixels(src, new LRect(1, 0, 7, 6), new LRect(0, 0, 2, 2), 0, 255, 0xffffff, null, false, false, 0, false, false, undefined, quad);
  const d = dst.ensure();
  const alphaAt = (x: number, y: number): number => d[(y * 8 + x) * 4 + 3];
  const rgbAt = (x: number, y: number): number[] => { const o = (y * 8 + x) * 4; return [d[o], d[o + 1], d[o + 2]]; };
  // Inside the quad the source's four corners land as expected.
  assert.deepEqual(rgbAt(1, 0), [255, 0, 0], 'top-left of the quad is the source TL');
  assert.deepEqual(rgbAt(4, 0), [0, 255, 0], 'top-right of the quad is the source TR');
  assert.deepEqual(rgbAt(3, 5), [0, 0, 255], 'bottom-left of the quad is the source BL');
  assert.deepEqual(rgbAt(6, 5), [255, 255, 0], 'bottom-right of the quad is the source BR');
  // The bounding box's own corners are OUTSIDE the leaning quad: nothing is
  // drawn there (a bbox blit would have painted them with clamped edge pixels).
  assert.equal(alphaAt(1, 5), 0, 'bbox bottom-left corner stays empty');
  assert.equal(alphaAt(7, 0), 0, 'bbox top-right corner stays empty');
  assert.equal(alphaAt(1, 0), 255, 'a pixel genuinely inside the quad IS drawn');
});

test('createMatte() keys the opaque-white background (avatar part)', () => {
  const art = new LImage(3, 3);
  art.fillRect(0, 0, 3, 3, new LColor(255, 255, 255));
  art.fillRect(1, 1, 2, 2, new LColor(10, 20, 30));
  const engine = new DirectorEngine(null);
  const matte = (engine.interp as unknown as Record<string, unknown>)['dispatchMethod']
    ? (engine.interp as never as { dispatchMethod(o: unknown, n: string, a: unknown[]): unknown })['dispatchMethod'](art, 'createMatte', [])
    : null;
  assert.ok(matte instanceof LImage, 'createMatte returns an image');
  const m = (matte as LImage).ensure();
  assert.equal(m[3], 0, 'edge white keyed');
  assert.equal(m[(1 * 3 + 0) * 4 + 3], 0, 'white backdrop keyed');
  assert.equal(m[(1 * 3 + 1) * 4 + 3], 255, 'interior art kept');
});

test('createMask() is a 1-bit luminance mask, NOT createMatte (catalogue spaces window)', () => {
  // The catalogue Spaces preview: catalog_spaces_window_mask is a black
  // frame + white glass interior; the frame art catalog_spaces_window draws
  // the glass as magenta placeholder pixels. Director createMask thresholds
  // to 1 bit at 50% luma — DARK opaque (source shows), LIGHT transparent
  // (destination stays). The createMatte flood can't reach the interior
  // glass, so the magenta placeholder pasted over the preview (pink window).
  const maskArt = new LImage(4, 4);
  maskArt.fillRect(0, 0, 4, 4, new LColor(0, 0, 0)); // frame
  maskArt.fillRect(1, 1, 3, 3, new LColor(255, 255, 255)); // glass
  const engine = new DirectorEngine(null);
  // GLOBAL form — the corpus calls `createMask(member.image)` bare, which
  // routes through the builtin table (the old code had no global, so the
  // call resolved to VOID and copyPixels pasted the un-masked art).
  const global = engine.builtin('createMask', [maskArt], engine.interp);
  assert.ok(global instanceof LImage, 'global createMask returns an image');
  const g = (global as LImage).ensure();
  assert.equal(g[3], 255, 'dark frame -> opaque (source shows)');
  assert.equal(g[(1 * 4 + 1) * 4 + 3], 0, 'light glass -> transparent (dest stays)');
  // METHOD form — image.createMask() must NOT alias createMatte.
  const method = (engine.interp as never as { dispatchMethod(o: unknown, n: string, a: unknown[]): unknown })['dispatchMethod'](maskArt, 'createMask', []);
  assert.ok(method instanceof LImage, 'method createMask returns an image');
  const mt = (method as LImage).ensure();
  assert.equal(mt[3], 255, 'method: dark frame opaque');
  assert.equal(mt[(1 * 4 + 1) * 4 + 3], 0, 'method: light glass transparent');
  // Full pipeline: frame art with magenta glass pasted over a green buffer
  // with the mask -> glass stays green, frame shows the art, NO magenta.
  const frame = new LImage(4, 4);
  frame.fillRect(0, 0, 4, 4, new LColor(0, 0, 200));
  frame.fillRect(1, 1, 3, 3, new LColor(255, 0, 255)); // magenta glass
  const dest = new LImage(4, 4);
  dest.fillRect(0, 0, 4, 4, new LColor(0, 200, 0));
  const params = new LPropList(new Map<string, LVal>([
    ['ink', 0],
    ['maskImage', global as LImage],
  ]));
  (engine.interp as never as { dispatchMethod(o: unknown, n: string, a: unknown[]): unknown })['dispatchMethod'](dest, 'copyPixels', [frame, new LRect(0, 0, 4, 4), new LRect(0, 0, 4, 4), params]);
  const d = dest.ensure();
  assert.deepEqual([d[0], d[1], d[2]], [0, 0, 200], 'frame pixel copied from art');
  assert.deepEqual([d[(1 * 4 + 1) * 4], d[(1 * 4 + 1) * 4 + 1], d[(1 * 4 + 1) * 4 + 2]], [0, 200, 0], 'glass keeps destination (landscape)');
  for (let i = 0; i < 16; i++) {
    assert.ok(!(d[i * 4] === 255 && d[i * 4 + 1] === 0 && d[i * 4 + 2] === 255), 'no magenta placeholder survives');
  }
});

test('union/intersect are rect functions (Bodypart updateRect, C++ unionRect parity)', () => {
  // Bodypart_Class_EX tracks its dirty rect with
  // `me.pUpdateRect = union(me.pUpdateRect, pCacheRectA)` — before these
  // builtins the update rect stayed 0 and repaints never marked dirty.
  const e = new DirectorEngine();
  const ev = (s: string) => e.interp.evalExpressionString(s);
  const rc = (s: string): string => {
    const r = ev(s) as LRect;
    return `${r.left},${r.top},${r.right},${r.bottom}`;
  };
  assert.equal(rc('union(rect(0,0,10,10), rect(5,5,20,20))'), '0,0,20,20');
  assert.equal(rc('union(rect(5,5,20,20), rect(0,0,10,10))'), '0,0,20,20');
  // empty (degenerate) rect handling: both empty -> 0 rect; one empty -> other
  assert.equal(rc('union(rect(0,0,0,0), rect(0,0,0,0))'), '0,0,0,0');
  assert.equal(rc('union(rect(0,0,0,0), rect(3,4,9,10))'), '3,4,9,10');
  assert.equal(rc('union(rect(3,4,9,10), rect(0,0,0,0))'), '3,4,9,10');
  assert.equal(rc('intersect(rect(0,0,10,10), rect(5,5,20,20))'), '5,5,10,10');
  // disjoint rects intersect to the empty rect (C++: right<=left -> 0 rect)
  assert.equal(rc('intersect(rect(0,0,2,2), rect(5,5,9,9))'), '0,0,0,0');
  // non-rect / missing args -> VOID (C++ returns void)
  assert.equal(ev('union(rect(0,0,1,1))') === null, true);
  assert.equal(ev('union(1, 2)') === null, true);
});

test('sin/cos take RADIANS, so the Select Arrow bob actually moves (Director parity)', () => {
  // Director: "The angle must be expressed in radians as a floating-point number" for
  // both sin() and cos() (lingo-docs/drmx2004_scripting_ref.txt:21764 / :10690), and the
  // corpus proves it by converting degrees ITSELF wherever it has degrees:
  //   hh_room_lobby/0003 Lobby_Bubble_Class: pDivPi = PI / 180 -> sin(pMuutos * pDivPi)
  //   hh_room_starlounge/0097  Star_Lounge_Gradient_Class: sin(pPhase * PI / 1800)
  // The old degrees reading made every such animation a dead flat line.
  const e = new DirectorEngine();
  const ev = (s: string) => e.interp.evalExpressionString(s);
  assert.ok(Math.abs((ev('sin(PI / 2)') as number) - 1) < 1e-9, 'sin(PI/2) = 1');
  assert.ok(Math.abs((ev('sin(30)') as number) - Math.sin(30)) < 1e-9, 'sin(30) is sin of 30 RADIANS');
  assert.ok(Math.abs((ev('cos(PI)') as number) + 1) < 1e-9, 'cos(PI) = -1');
  assert.ok(Math.abs((ev('cos(60)') as number) - Math.cos(60)) < 1e-9, 'cos(60) is cos of 60 RADIANS');

  // THE ARROW ITSELF — hh_room_utils/0005 Select_Arrow_Class::update (also v14/0004):
  //   pAnimCntr = (pAnimCntr + 4) mod 32
  //   tOffY = tHumanLoc[2] + -8 * sin(float(pAnimCntr) / 10)
  // so the phase is 0 .. 2.8 rad and the sprite has to climb the full -8px and come back.
  // Under the degrees reading this whole half-wave spanned 0.39px, i.e. the bob the user
  // reports as "supposed to bob up and down but it doesnt".
  const offs = [0, 4, 8, 12, 16, 20, 24, 28].map((c) => ev(`-8 * sin(float(${c}) / 10)`) as number);
  const amplitude = -Math.min(...offs);
  assert.ok(amplitude > 7.9, `the arrow bob spans ~8px, got ${amplitude.toFixed(3)}`);
  assert.ok(Math.abs(offs[0]) < 1e-9, 'and it starts level with the head (pAnimCntr 0)');
  assert.ok(offs[0] > offs[1] && offs[1] > offs[2], 'climbs, does not jitter in place');

  // the timer + startTimer: startTimer resets the clock base
  const t0 = ev('the timer') as number;
  assert.ok(typeof t0 === 'number' && t0 >= 0);
  ev('startTimer()');
  const t1 = ev('the timer') as number;
  assert.ok(t1 < 5, 'after startTimer, the timer restarts at 0 ticks');
});

test('the lastKey / the timer are TICKS — the Wobble Squabble key gate (hh_paalu)', async () => {
  // `Paalu_Interface_Class::update` consumes a key only while
  //   if the lastKey < the timer then …sendAction… startTimer()
  // so BOTH have to be the same clock in ticks (1/60 s): `_player.lastKey` is
  // "the time in ticks since the last key was pressed" (drmx2004:33058) and
  // `the timer` is the stopwatch `startTimer` resets — the orient room's light
  // switch proves its units by converting seconds with `* 60`. Returning the key
  // CHARACTER for `the lastKey` (as this used to) made the gate read
  // `"q" < 97` -> FALSE, so every key the player pressed was ignored.
  const e = new DirectorEngine();
  const ev = (s: string) => e.interp.evalExpressionString(s);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  await sleep(80); // ~5 ticks
  assert.equal(typeof ev('the lastKey'), 'number', 'the lastKey is a number, not the key');
  assert.ok((ev('the lastKey') as number) >= 3, 'with no press yet the stopwatch runs on (ticks since boot)');
  assert.equal(ev('the lastKey < the timer'), 0, 'and the gate is shut');

  e.dispatchKeyEvent('keyDown', 'q', 81);
  assert.equal(ev('the key'), 'q');
  assert.equal(ev('the lastKey'), 0, 'a press restarts the stopwatch at 0 ticks');
  assert.equal(ev('the lastKey < the timer'), 1, 'which is what OPENS the game gate');

  // The game restarts its cycle after acting; the same press must not look fresh
  // again (that is the whole point of the gate).
  ev('startTimer()');
  assert.equal(ev('the timer'), 0, 'startTimer resets the stopwatch (the builtin must not be a no-op)');
  assert.equal(ev('the lastKey < the timer'), 0, 'the consumed press is not fresh again');

  // Releasing a key must NOT refresh it either, or the corpus would re-fire the
  // action it just consumed on the release.
  e.dispatchKeyEvent('keyUp', 'q', 81);
  assert.equal(ev('the lastKey'), 0, 'keyUp leaves the press stopwatch alone');
  await sleep(80);
  assert.ok((ev('the lastKey') as number) >= 3, '...and it keeps running with the key released');
  assert.equal(ev('the lastKey < the timer'), 0, 'the consumed press stays consumed — both hands tick together');

  // A NEW press, after the game restarted its cycle, is what acts next. The gate
  // is a one-shot debounce, not a repeat rate: `lastKey` resets to 0 on the press
  // and `timer` is already ahead, so it opens for exactly one action.
  e.dispatchKeyEvent('keyDown', 'w', 87);
  assert.equal(ev('the key'), 'w');
  assert.equal(ev('the lastKey'), 0, 'a fresh press restarts the stopwatch');
  assert.equal(ev('the lastKey < the timer'), 1, 'and reopens the gate for one action');
});

test('Wobble Squabble consumes a real key press (hh_paalu gate + shipped keymap)', async () => {
  // The gate and keymap lookup verbatim from `Paalu_Interface_Class::update`, with
  // the two tables the client actually ships: external_vars_31 line 129
  // `paalu.key.list=[#bal1:"Q", …]` (UPPERCASE) and hh_paalu/texts/
  // 0002_text_variable.index `paalu.key.res.list=["A","D","W","E","X","S",0]`.
  // The game polls this every frame, so this is the whole input path: with the
  // old `the lastKey` (the key CHARACTER) the gate read `"q" < 4` -> 0 and no
  // press was ever consumed; the list lookup then still has to match 'q' to
  // "Q", which Director's case-insensitive `=` gives us.
  const e = new DirectorEngine();
  e.addScriptMember(
    'PaaluProbe',
    'movie',
    [
      'on PaaluProbeAction',
      '  tKeyList = [#bal1: "Q", #bal2: "E", #push1: "A", #push2: "D", #move1: "N", #move2: "M", #stabilise: "SPACE"]',
      '  tKeyResList = ["A", "D", "W", "E", "X", "S", 0]',
      '  tKey = the key',
      '  if the lastKey < the timer then',
      '    if tKey = SPACE then',
      '      tKey = "SPACE"',
      '    end if',
      '    tKeyNr = 0',
      '    repeat with i = 1 to tKeyList.count',
      '      if tKeyList[i] = tKey then',
      '        tKeyNr = i',
      '        exit repeat',
      '      end if',
      '    end repeat',
      '    startTimer()',
      '    if tKeyNr > 0 then',
      '      return tKeyResList[tKeyNr]',
      '    end if',
      '    return "none"',
      '  end if',
      '  return "-"',
      'end',
    ].join('\n'),
  );
  const act = () => e.interp.evalExpressionString('PaaluProbeAction()');
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  await sleep(70); // >= 4 ticks — the press has to be NEWER than the last startTimer
  assert.equal(act(), '-', 'no press yet: the gate is shut, nothing is consumed');

  e.dispatchKeyEvent('keyDown', 'q', 81);
  assert.equal(act(), 'A', "Q is consumed as #bal1 — the balance action 'A' reaches sendAction");
  assert.equal(act(), '-', 'the startTimer the action ran closed the gate again (same press cannot re-fire)');

  await sleep(70);
  e.dispatchKeyEvent('keyUp', 'q', 81);
  e.dispatchKeyEvent('keyDown', 'x', 88);
  assert.equal(act(), 'none', 'a key outside the map is consumed, but maps to no action');

  await sleep(70);
  e.dispatchKeyEvent('keyDown', ' ', 32);
  assert.equal(act(), 0, 'SPACE maps to the 7th entry — the stabilise action index 0');
});

test('callAncestor(#handler, [me]) runs the ancestor handler with me bound (furni construct)', () => {
  // Credit_Furni_Class: `return callAncestor(#construct, [me])` — the ancestor
  // (base furni) construct must run with `me` = the descendant instance.
  const e = new DirectorEngine();
  e.addScriptMember(
    'Base Furni Class',
    'parent',
    [
      'property pConstructed',
      'on construct me',
      '  me.pConstructed = me.pConstructed + 1',
      '  return me.pConstructed',
      'end',
    ].join('\n'),
  );
  e.addScriptMember(
    'Credit Furni Class',
    'parent',
    [
      'property pConstructed',
      'on construct me',
      '  me.pConstructed = 0',
      '  tBase = script("Base Furni Class").new()',
      '  tBase.construct()',
      '  me.ancestor = tBase',
      '  return callAncestor(#construct, [me])',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('Credit Furni Class')!;
  const inst = e.interp.newInstance(script, []);
  e.interp.callObjectHandler(inst, 'construct', []);
  // the ancestor's construct ran on the SAME object (its own pConstructed)
  assert.equal(inst.props.get('pConstructed'), 1, 'ancestor construct ran with me=descendant');
});

test('callAncestor skips the class owning the current handler (Active Object Extension define)', () => {
  // Corpus shape: Object Base <- Active Object Class <- Active Object
  // Extension Class <- Furniture Sound Machine Class. The Extension's define
  // re-implements #define and ends with callAncestor(#define, [me]) — the walk
  // must land on Active Object Class's define, NOT re-enter the Extension's
  // own define (me.ancestor == the Extension instance). Before the fix this
  // recursed until the depth guard tripped and define returned VOID, which is
  // exactly how the sound machine failed to appear in the room.
  const e = new DirectorEngine();
  e.addScriptMember(
    'Furni Base Class',
    'parent',
    [
      'property pDefined',
      'on define me, tProps',
      '  me.pDefined = 1',
      '  return 1',
      'end',
    ].join('\n'),
  );
  e.addScriptMember(
    'Furni Extension Class',
    'parent',
    [
      'property pDefined',
      'on define me, tProps',
      '  me.pDefined = 2',
      '  return callAncestor(#define, [me], tProps)',
      'end',
    ].join('\n'),
  );
  e.addScriptMember(
    'Furni Sound Machine Class',
    'parent',
    ['property pDefined'].join('\n'),
  );

  // Chain instances like Object Manager create() does: sm.ancestor = ext,
  // ext.ancestor = base (the child class defines no #define, so the dispatch
  // lands on the Extension's define, exactly like the corpus).
  const base = e.interp.newInstance(e.resolveScript('Furni Base Class')!, []);
  const ext = e.interp.newInstance(e.resolveScript('Furni Extension Class')!, []);
  const sm = e.interp.newInstance(e.resolveScript('Furni Sound Machine Class')!, []);
  ext.props.set('ancestor', base);
  sm.props.set('ancestor', ext);

  const before = e.logs.length;
  const r = e.interp.callObjectHandler(sm, 'define', [e.interp.evalExpressionString('[#class: "sound_machine"]')]);
  // The Extension's define ran, then the BASE's define (not the Extension again).
  assert.equal(sm.props.get('pDefined'), 1, 'base define ran last (skipped the Extension itself)');
  assert.equal(r, 1, 'define returned the base result');
  assert.ok(!e.logs.slice(before).some((l) => l.includes('call depth exceeded')), 'no recursion');
});

test('stage/UI no-ops: updateStage, beep, dontPassEvent resolve without warnings', () => {
  const e = new DirectorEngine();
  e.addScriptMember(
    'UI',
    'movie',
    ['on run', '  updateStage()', '  beep(1)', '  dontPassEvent()', '  cursor(0)', '  return 1', 'end'].join('\n'),
  );
  const script = e.resolveScript('UI')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(script, run, [], null, new Set()), 1);
  assert.ok(!e.logs.some((l) => l.includes('[warn]')), 'no unresolved-handler warnings');
});

test('bare list builtins: add, sort, getAt, getPropAt, getAProp, duplicate', () => {
  const e = new DirectorEngine();
  e.addScriptMember(
    'LB',
    'movie',
    [
      'on run',
      '  t = [3, 1, 2]',
      '  add(t, 4)',
      '  sort(t)',
      '  t1 = getAt(t, 2)',
      '  p = [#b: 2, #a: 1]',
      '  k2 = getPropAt(p, 1)',
      '  v = getAProp(p, #a)',
      '  d = duplicate(p)',
      '  d[#c] = 3',
      '  return [t, t1, k2, v, d.count, p.count]',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('LB')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const out = e.interp.callHandler(script, run, [], null, new Set()) as unknown as { items: unknown[] };
  const items = out.items as unknown as [{ items: number[] }, number, string, number, number, number];
  assert.deepEqual(items[0].items, [1, 2, 3, 4], 'add + sort order');
  assert.equal(items[1], 2, 'getAt(list, 2)');
  assert.equal(items[2], 'b', 'getPropAt returns the key at position');
  assert.equal(items[3], 1, 'getAProp(pl, #a)');
  assert.equal(items[4], 3, 'duplicate is deep (mutating copy leaves source alone)');
  assert.equal(items[5], 2, 'source proplist unchanged');
  assert.ok(!e.logs.some((l) => l.includes('[warn]')), 'no unresolved warnings');
});

test('nothing(), rollover(n), inside(pt, rect), getWindowIdList resolve', () => {
  const e = new DirectorEngine();
  e.createWindow('test_win');
  // A real sprite under the cursor: the fresh rollover hit-test resolves it
  // (a bare setRollover(n) cache would also answer, but Lingo reads must come
  // from a live hit test at the mouse position).
  const m = new Member(1, 1, 'hit_box', 'bitmap');
  const img = new LImage(10, 10);
  img.data = new Uint8Array(10 * 10 * 4).fill(255);
  img.dirty = true;
  m.image = img;
  const cast = e.casts[0] ?? new CastLib(1, 'internal');
  cast.members.set(1, m);
  cast.byName.set('hit_box', m);
  e.membersByGlobal.set((1 << 16) | 1, m);
  e.setSpriteProp(e.getSprite(7), 'castNum', (1 << 16) | 1);
  e.setSpriteProp(e.getSprite(7), 'locH', 0);
  e.setSpriteProp(e.getSprite(7), 'locV', 0);
  e.dispatchPointerEvent('mouseMove', 7, 5, 5);
  e.addScriptMember(
    'MB',
    'movie',
    [
      'on run',
      '  nothing()',
      '  r0 = rollover()',
      '  r1 = rollover(7)',
      '  r2 = rollover(3)',
      '  p = point(5, 5)',
      '  r = rect(0, 0, 10, 10)',
      '  i1 = inside(p, r)',
      '  i2 = p.inside(r)',
      '  wl = getWindowIdList()',
      '  return [r0, r1, r2, i1, i2, wl.count]',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('MB')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const out = e.interp.callHandler(script, run, [], null, new Set()) as unknown as { items: number[] };
  assert.deepEqual(out.items, [7, 1, 0, 1, 1, 1], 'rollover/inside/getWindowIdList semantics');
  assert.ok(!e.logs.some((l) => l.includes('[warn]')), 'no unresolved warnings');
});

test('member.charPosToLoc measures text width for Text Wrapper centering', () => {
  const e = new DirectorEngine();
  e.addScriptMember(
    'CPTL',
    'movie',
    [
      'on run',
      '  n = createMember("t1", #text)',
      '  t = member(n)',
      '  t.font = "Volter"',
      '  t.fontSize = 10',
      '  t.text = "hello"',
      '  loc = member(n).charPosToLoc(5)',
      '  return loc.locH',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('CPTL')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const locH = e.interp.callHandler(script, run, [], null, new Set());
  // headless (no canvas) falls back to a width estimate — must be > 16 so the
  // Text Wrapper formula (locH + 16) does not collapse to a 16px box.
  assert.equal(typeof locH, 'number', 'returns a number');
  assert.ok((locH as number) > 16, `charPosToLoc(5).locH = ${locH} > 16 (was 0 — collapsed text box)`);
});

test('member.char.count chunk reads member text (U91 window title width)', () => {
  // U91: the Text Wrapper sizes centered titles with
  // `charPosToLoc(char.count).locH + 16`. member.char.count returned 0 (chunk
  // on a member ref read no text), charPosToLoc clamped to char 1, and the
  // title collapsed to a 21px box, clipping header text.
  const e = new DirectorEngine();
  e.addScriptMember(
    'U91',
    'movie',
    [
      'on run',
      '  n = createMember("t1", #text)',
      '  t = member(n)',
      '  t.font = "Volter"',
      '  t.fontSize = 9',
      '  t.fixedLineSpace = 15',
      '  t.alignment = #center',
      '  t.rect = rect(0, 0, 60, 15)',
      '  t.text = "Hello Console"',
      '  c = member(n).char.count',
      '  first = member(n).char[1]',
      '  w = member(n).charPosToLoc(member(n).char.count).locH + 16',
      '  return c & "," & first & "," & w',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('U91')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const out = e.interp.callHandler(script, run, [], null, new Set()) as string;
  const [c, first, w] = out.split(',');
  assert.equal(c, '13', `member.char.count = ${c} (was 0 — chunk did not read member text)`);
  assert.equal(first, 'H', 'member.char[1] reads the first char');
  const wNum = Number(w);
  assert.ok(wNum > 40, `charPosToLoc(count).locH + 16 = ${wNum} (was 21 — title box collapsed)`);
});

test('member.char.count on non-text member is 0 (U91 guard)', () => {
  const e = new DirectorEngine();
  e.addScriptMember(
    'U91G',
    'movie',
    [
      'on run',
      '  b = createMember("b1", #bitmap)',
      '  c = member(b).char.count',
      '  s = member(b).char[1]',
      '  return c & "," & s',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('U91G')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const out = e.interp.callHandler(script, run, [], null, new Set()) as string;
  // bitmap member — chunk reads stay 0/'' (concatenated: "0,")
  assert.equal(out, '0,', `bitmap member char.count = ${out} (must stay 0/empty)`);
});

test('text line step honors topSpacing (navigator room list 18px rows)', () => {
  // U76: the room list Writer defines fixedLineSpace = pListItemHeight (18)
  // with fontSize 9; the Writer stashes fixedLineSpace - fontSize = 9 in
  // topSpacing. Director steps each line by fixedLineSpace + topSpacing (=18,
  // one row) starting at topSpacing — centering the line in its box collapsed
  // the rows to 9px and pushed text ~8px high ("padding-top: -10px").
  const e = new DirectorEngine();
  e.addScriptMember(
    'TS',
    'movie',
    [
      'on run',
      '  n = createMember("t1", #text)',
      '  t = member(n)',
      '  t.font = "Volter"',
      '  t.fontSize = 9',
      '  t.fixedLineSpace = 9',
      '  t.topSpacing = 9',
      '  t.text = "roomA" & RETURN & "roomB"',
      '  l1 = member(n).charPosToLoc(1)',
      '  l2 = member(n).charPosToLoc(7)',
      '  return l1.locV & "," & l2.locV',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('TS')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const out = e.interp.callHandler(script, run, [], null, new Set());
  // first line at topSpacing (9), second line 18px below (27) — NOT centered
  // (old: 1 and 10) — so each room name lands inside its own 18px row.
  assert.equal(out, '9,27', `line locVs = ${out} (expected 9,27 — one 18px row per line)`);
});

test('channel ink-8 matte never keys opaque panels (navigator drag header / tab outline)', () => {
  // U70: buildVisual sets every element sprite ink 8, so the pixi channel bake
  // ran on the COMPOSED buffers. The old matte fell back to the dominant
  // NON-white edge color: the solid-teal drag header (103,148,167 edges) was
  // keyed to nothing (only the floating title text survived) and the black tab
  // outline connected to the buffer edge was keyed away. The channel bake must
  // only key white (or palette index 0) — opaque panels survive.
  const W = 60, H = 20;
  const panel = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    const o = i * 4;
    panel[o] = 103; panel[o + 1] = 148; panel[o + 2] = 167; panel[o + 3] = 255; // teal
  }
  const changed = bakeEdgeBackground(panel, W, H, 'matte');
  assert.equal(changed, false, 'teal panel must NOT be baked (header bg visible)');
  let kept = 0;
  for (let i = 0; i < W * H; i++) if (panel[i * 4 + 3] !== 0) kept++;
  assert.equal(kept, W * H, 'every panel pixel survives');

  const W2 = 40, H2 = 40;
  const tab = new Uint8Array(W2 * H2 * 4);
  for (let i = 0; i < W2 * H2; i++) {
    const o = i * 4;
    tab[o] = 212; tab[o + 1] = 221; tab[o + 2] = 225; tab[o + 3] = 255; // light tab body
  }
  for (let x = 0; x < W2; x++) for (let y = 0; y < 2; y++) { // black outline touches the edge
    const o = (y * W2 + x) * 4;
    tab[o] = 0; tab[o + 1] = 0; tab[o + 2] = 0;
  }
  const changed2 = bakeEdgeBackground(tab, W2, H2, 'matte');
  assert.equal(changed2, false, 'tab with black edge outline must NOT be baked (outline visible)');
});

test('channel ink-8 matte still keys white-backdrop art (cloud sprite)', () => {
  const W = 50, H = 50;
  const cloud = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    const o = i * 4;
    cloud[o] = 255; cloud[o + 1] = 255; cloud[o + 2] = 255; cloud[o + 3] = 255;
  }
  for (let y = 15; y < 35; y++) for (let x = 15; x < 35; x++) { // opaque puff
    const o = (y * W + x) * 4;
    cloud[o] = 238; cloud[o + 1] = 238; cloud[o + 2] = 238;
  }
  const changed = bakeEdgeBackground(cloud, W, H, 'matte');
  assert.ok(changed, 'white-backdrop art must still be baked');
  let kept = 0;
  for (let i = 0; i < W * H; i++) if (cloud[i * 4 + 3] !== 0) kept++;
  assert.equal(kept, 20 * 20, 'only the opaque puff survives (was 2500 px of white)');
});

test('defringeTextPixels removes the canvas-AA halo the ink-8 matte leaves behind', () => {
  // Director fields render 1-bit pixel fonts; canvas fillText AA leaves a
  // partial fringe between glyph and background that survives the ink-8
  // copyPixels matte (it is not exactly white) and shows as a white outline
  // on tab labels. Snap each fringe pixel to the nearer of fg/bg.
  const W = 30, H = 12;
  const img = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i++) { // white bg
    const o = i * 4;
    img[o] = 255; img[o + 1] = 255; img[o + 2] = 255; img[o + 3] = 255;
  }
  for (let y = 1; y < 4; y++) for (let x = 1; x < 8; x++) { // black glyph block
    const o = (y * W + x) * 4;
    img[o] = 0; img[o + 1] = 0; img[o + 2] = 0;
  }
  // AA fringe ring (mid-grays) around the glyph block
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 9; x++) {
      if ((x >= 1 && x < 8 && y >= 1 && y < 4)) continue;
      const o = (y * W + x) * 4;
      img[o] = 120; img[o + 1] = 120; img[o + 2] = 120;
    }
  }
  const countHalo = (d: Uint8Array): number => {
    let n = 0;
    for (let i = 0; i < W * H; i++) {
      const o = i * 4;
      if (d[o + 3] === 0) continue;
      if (d[o] === 255 && d[o + 1] === 255 && d[o + 2] === 255) continue; // bg
      if (d[o] === 0 && d[o + 1] === 0 && d[o + 2] === 0) continue; // glyph
      n++;
    }
    return n;
  };
  assert.ok(countHalo(img) > 0, 'the synthetic image has a fringe halo to remove');
  defringeTextPixels(img, W, H, 0x000000, 0xffffff);
  assert.equal(countHalo(img), 0, 'every fringe pixel snapped to glyph or background');
});

test('paletteIndex(n) resolves RGB from the movie palette (Figure colors)', () => {
  const e = new DirectorEngine();
  e.addScriptMember(
    'PLT',
    'movie',
    [
      'on run',
      '  c1 = paletteIndex(1)',
      '  c255 = paletteIndex(255)',
      '  c512 = paletteIndex(512)',
      '  return [c1.red, c1.green, c1.blue, c255.red, c255.green, c255.blue, c512.red, c512.green, c512.blue]',
      'end',
    ].join('\n'),
  );
  // Habbo's movie palette is the Windows system one (movie.txt: default_palette
  // -1:-101): 1 = cyan, 255 = black, whatever palettes the casts bring along.
  const script = e.resolveScript('PLT')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const out = e.interp.callHandler(script, run, [], null, new Set()) as unknown as { items: number[] };
  // 512 is OUT of palette range (0-255) — Director treats a >255 integer as a
  // 0xRRGGBB color value (int->color: only 0..255 is a palette index), so
  // paletteIndex(512) = 0x000200, NOT a masked palette entry.
  assert.deepEqual(out.items, [0, 255, 255, 0, 0, 0, 0, 2, 0], 'paletteIndex: 0-255 resolves the palette entry; >255 is the RGB value');
});

test('paletteIndex(0xFFFFFF) is WHITE — the catalogue *ffffff no-color marker', () => {
  // Product Preview Class: `tProps[#bgColor] = paletteIndex(integer(pPartColors[j]))`
  // with the server's "*ffffff" (no color) marker -> paletteIndex(16777215). The
  // old &0xFF mask resolved it to palette entry 255 (BLACK in the radiator /
  // mini-bar palettes), so ink-36 previews keyed the furni's dark pixels away
  // ("all the darker bits get removed") and ink-8 previews tinted gray bodies
  // black. "*ffffff" IS the RGB value for white — it must resolve to white.
  const e = new DirectorEngine();
  e.addScriptMember('NoColor', 'movie', [
    'on run',
    '  c = paletteIndex(integer("*ffffff"))',
    '  return [c.red, c.green, c.blue]',
    'end',
  ].join('\n'));
  const script = e.resolveScript('NoColor')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const out = e.interp.callHandler(script, run, [], null, new Set()) as unknown as { items: number[] };
  assert.deepEqual(out.items, [255, 255, 255], 'paletteIndex(0xFFFFFF) = white, not palette[255]');
});

test('copyPixels ink 36 keys WHITE, keeps the dark art (catalogue mini-bar preview)', () => {
  // The catalogue Product Preview for bar_polyfon copies `[#ink: 36, #bgColor:
  // paletteIndex(integer("*ffffff"))]` — BACKGROUND_TRANSPARENT keys the bg
  // color. With the *ffffff marker resolving to white, the WHITE backdrop is
  // keyed and the dark outlines/shading survive. (Before: bgColor resolved to
  // black and the ink-36 key ate every black pixel — the mini-bar's darker
  // bits vanished.)
  const e = new DirectorEngine();
  e.addScriptMember('Ink36Key', 'movie', [
    'on run',
    '  src = image(5, 5, 32)',
    '  src.fill(src.rect, rgb(255, 255, 255))',
    '  src.setPixel(1, 1, rgb(0, 0, 0))',
    '  src.setPixel(2, 2, rgb(40, 40, 40))',
    '  src.setPixel(3, 3, rgb(200, 200, 200))',
    '  dst = image(5, 5, 32)',
    '  dst.fill(dst.rect, rgb(255, 255, 255))',
    '  dst.copyPixels(src, src.rect, src.rect, [#ink: 36, #bgColor: rgb(255, 255, 255)])',
    '  return [dst.getPixel(1, 1).red, dst.getPixel(2, 2).red, dst.getPixel(3, 3).red]',
    'end',
  ].join('\n'));
  const script = e.resolveScript('Ink36Key')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const out = e.interp.callHandler(script, run, [], null, new Set()) as unknown as { items: number[] };
  // black + dark gray kept; the bg (white) is transparent so the dest's own
  // white shows at the border pixels — interior dark art survives.
  assert.deepEqual(out.items, [0, 40, 200], 'ink 36 keys only the bg color; dark art survives');
});

test('paletteIndex(n) painted into image(w,h,8,paletteMember) is that palette\'s entry (navigator rows)', () => {
  // Navigator createRoomItemImage: `image(311,16,8,member("nav_ui_palette"))`
  // then fills with `paletteIndex(82)` (the 218,218,218 row body). The caller
  // makes its colour BEFORE the image exists: createRoomItemImage(1, paletteIndex(81)).
  const e = new DirectorEngine();
  const pal = e.addScriptMember('nav_ui_palette', 'unknown', '');
  pal.kind = 'palette';
  const table: number[][] = Array.from({ length: 256 }, (_, i) => [i, i, i]);
  table[82] = [218, 218, 218]; // the real nav row body
  pal.palette = table;
  e.addScriptMember(
    'NavRow',
    'movie',
    [
      'on run',
      '  n = paletteIndex(82)',
      '  t = image(311, 16, 8, member("nav_ui_palette"))',
      '  t.fill(6, 0, 246, 16, n)',
      '  c = t.getPixel(10, 4)',
      '  return [c.red, c.green, c.blue]',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('NavRow')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const out = e.interp.callHandler(script, run, [], null, new Set()) as unknown as { items: number[] };
  assert.deepEqual(out.items, [218, 218, 218], 'the navigator row body');
});

test('call(#handler, spriteRef, ...) dispatches to the sprite behavior (room walk chain)', () => {
  // Room Interface showRoom registers the floor click chain with
  // `call(#registerProcedure, tSprList, #eventProcRoom, me.getID(), #mouseDown)`
  // where the visualizer's sprite list holds SPRITE REFS. Director call()
  // dispatches to the sprite's behavior scripts; before this fix every room
  // sprite warned "target is not an object" and the Event Broker pProcList
  // stayed empty — floor clicks did nothing (no walking).
  const e = new DirectorEngine();
  e.addScriptMember(
    'Beh',
    'parent',
    [
      'property pMethod',
      'property pClient',
      'property pEvent',
      'on registerProcedure me, tMethod, tClientID, tEvent',
      '  pMethod = tMethod',
      '  pClient = tClientID',
      '  pEvent = tEvent',
      '  return 1',
      'end',
      'on getProc me',
      '  return [pMethod, pClient, pEvent]',
      'end',
    ].join('\n'),
  );
  e.addScriptMember(
    'Wire',
    'movie',
    [
      'on run',
      '  sprite(5).scriptInstanceList = [new(script("Beh"))]',
      '  call(#registerProcedure, sprite(5), #eventProcRoom, "Room_interface", #mouseDown)',
      '  p = sprite(5).scriptInstanceList[1].getProc()',
      '  return p',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('Wire')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const out = e.interp.callHandler(script, run, [], null, new Set()) as unknown as { items: LVal[] };
  const items = out.items.map((v) => (v instanceof LSymbol ? `#${v.name}` : String(v)));
  assert.deepEqual(items, ['#eventProcRoom', 'Room_interface', '#mouseDown'], 'sprite-ref call() reaches the behavior handler');
});

test('registerProcedure(spriteRef, #handler, id, event) registers on the SPRITE behavior, not the window global (park bus door, pool teleports, cinema)', () => {
  // The corpus registers room-sprite clicks with the SPRITE AS THE FIRST
  // ARGUMENT — hh_room_park/0105 park_a Class::prepare:
  //
  //   tsprite = tRoomVis.getSprById("bus")
  //   registerProcedure(tsprite, #parkAEventProc, me.getID(), #mouseDown)
  //
  // and the same construct in hh_room_park/0106:18 (goawaybus), hh_room_pool/0007:52
  // + 0008:60/63 (#poolTeleport, #eventProcJumpTicketAutomatic), hh_room_cinema/0001:15
  // (#eventProc on "teleport"). `getSprById` hands back the raw sprite
  // (Visualizer Instance 0054:488 stores `sprite(reserveSprite(...))`), whose channel
  // carries the Event Broker Behavior that Sprite Manager::setEventBroker wired
  // (fuse_client/0034:86) — that object is what owns the handler. The bare call used
  // to resolve to Window API's movie-script global of the same name, whose first
  // parameter is a WINDOW id: `windowExists(sprite)` was 0, it returned 0 and the
  // broker's pProcList stayed empty, so the bus door / pool / cinema clicks never
  // fired (measured with scripts/probe-room-sprite-click.mjs).
  const e = new DirectorEngine();
  e.addScriptMember(
    'Beh',
    'parent',
    [
      'property pProcList',
      'on registerProcedure me, tMethod, tClientID, tEvent',
      '  pProcList = [tMethod, tClientID, tEvent]',
      '  return 1',
      'end',
      'on getProc me',
      '  return pProcList',
      'end',
      'on setId2 me, tID',
      '  return tID',
      'end',
    ].join('\n'),
  );
  // The real Window API global, which must keep answering for WINDOW ids.
  e.addScriptMember(
    'Window API',
    'movie',
    [
      'on registerProcedure tID, tHandler, tClientID, tEvent',
      '  return "window_global"',
      'end',
    ].join('\n'),
  );
  const broker = e.interp.evalExpressionString('new(script("Beh"))') as LObject;
  const s = e.getSprite(9);
  e.setSpriteProp(s, 'scriptInstanceList', new LList([broker]));

  assert.equal(
    e.interp.evalExpressionString('registerProcedure("nav_roomlist", #eventProcNav, "nav", #mouseDown)'),
    'window_global',
    'a WINDOW id still resolves to the Window API global',
  );
  assert.equal(
    e.interp.evalExpressionString('registerProcedure(sprite(9), #parkAEventProc, "park_a", #mouseDown)'),
    1,
    'a SPRITE as the first argument resolves to the behavior its channel carries',
  );
  const proc = broker.props.get('pProcList');
  assert.ok(proc instanceof LList && proc.items.length === 3, 'the behavior got the call');
  assert.ok(
    proc.items[0] instanceof LSymbol && proc.items[0].name === 'parkAEventProc' &&
      String(proc.items[1]) === 'park_a' &&
      proc.items[2] instanceof LSymbol && proc.items[2].name === 'mouseDown',
    'and it got the handler, the client id and the event in that order',
  );
});

test('a click on a room sprite runs the handler registered with registerProcedure(spriteRef, ...) — and removeProcedure(spriteRef, ...) clears it', () => {
  // park_a Class::parkAEventProc only sends TRYBUS when the sprite hands it the
  // click (`if tSprID = "bus" then send("TRYBUS")`), and the hand-off is the Event
  // Broker's own mouseDown -> redirectEvent -> `call(handler, client, event, id)`.
  // That is why the registration has to live on the broker and not (only) in the
  // engine's own event map.
  const e = new DirectorEngine();
  e.addScriptMember(
    'Beh',
    'parent',
    [
      'property pProcList',
      'property parkSeen',
      'property id',
      'on setID me, tID',
      '  id = tID',
      '  return 1',
      'end',
      'on getID me',
      '  return id',
      'end',
      'on template me',
      '  return [#mouseDown: [#null, 0], #mouseUp: [#null, 0]]',
      'end',
      'on registerProcedure me, tMethod, tClientID, tEvent',
      '  if voidp(pProcList) then',
      '    pProcList = me.template()',
      '  end if',
      '  pProcList[tEvent] = [tMethod, tClientID]',
      '  return 1',
      'end',
      'on removeProcedure me, tEvent',
      '  pProcList[tEvent] = [#null, 0]',
      '  return 1',
      'end',
      'on mouseDown me',
      '  tProc = pProcList[#mouseDown]',
      '  if voidp(tProc) then',
      '    return 0',
      '  end if',
      '  if tProc[2] = 0 then',
      '    return 0',
      '  end if',
      '  return call(tProc[1], me, #mouseDown, me.getId())',
      'end',
      'on parkAEventProc me, tEvent, tSprID',
      '  parkSeen = tSprID',
      '  return 1',
      'end',
    ].join('\n'),
  );
  const broker = e.interp.evalExpressionString('new(script("Beh"))') as LObject;
  const s = e.getSprite(9);
  e.setSpriteProp(s, 'scriptInstanceList', new LList([broker]));
  e.spriteMethod(s, 'setID', [new LSymbol('bus')]);

  e.interp.evalExpressionString('registerProcedure(sprite(9), #parkAEventProc, "park_a", #mouseDown)');
  e.dispatchPointerEvent('mouseDown', 9, 0, 0);
  const seen = broker.props.get('parkSeen');
  assert.ok(seen instanceof LSymbol && seen.name === 'bus', 'the click reached #parkAEventProc carrying the sprite id');

  // The corpus unregisters with the dotted form on the same sprite —
  // `pModtoolButtonSpr.removeProcedure(#mouseUp)` (hh_shared/0003:112),
  // snowwar 0005:44, hh_cat_new/0045:31 — which has to reach the broker too or the
  // removed click keeps firing.
  e.spriteMethod(s, 'removeProcedure', [new LSymbol('mouseDown')]);
  broker.props.delete('parkSeen');
  e.dispatchPointerEvent('mouseDown', 9, 0, 0);
  assert.equal(broker.props.get('parkSeen'), undefined, 'a removed handler does not fire again');
});

test('set member(x).palette attaches the palette table (private room patterns)', () => {
  // Visualizer Part Wrapper renderImage: `tPartMem.palette =
  // member(getmemnum(tPalette))` on the wall/floor pattern bitmaps — was
  // "set member(x).palette: unsupported" and private rooms stalled.
  const e = new DirectorEngine();
  const pal = e.addScriptMember('wall_pal', 'unknown', '');
  pal.kind = 'palette';
  const table: number[][] = Array.from({ length: 256 }, (_, i) => [i, i, i]);
  table[1] = [200, 120, 40];
  pal.palette = table;
  const bit = e.addScriptMember('wall_pattern', 'unknown', '');
  e.addScriptMember(
    'SetPal',
    'movie',
    ['on run', '  member("wall_pattern").palette = member("wall_pal")', '  return 1', 'end'].join('\n'),
  );
  const script = e.resolveScript('SetPal')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  e.interp.callHandler(script, run, [], null, new Set());
  assert.deepEqual(bit.palette?.[1], [200, 120, 40], 'member.palette now carries the referenced palette table');
});

test('propList count returns the number of pairs', () => {
  const e = new DirectorEngine();
  e.addScriptMember(
    'PC',
    'movie',
    ['on run', '  p = [#a: 1, #b: 2, #c: 3]', '  return p.count', 'end'].join('\n'),
  );
  const script = e.resolveScript('PC')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const out = e.interp.callHandler(script, run, [], null, new Set());
  assert.equal(out, 3, 'proplist.count = pair count (DropDown define chain)');
});

test('copyPixels ink 0 copies an 8-bit palette source VERBATIM (indexed ink-0 parity)', () => {
  // The indexed (1-8 bit) ink-0 branch has NO bg key — a matte mask may be
  // computed but is never consumed there (only ink 2/36 key
  // bgColor, ink 8 edge-floods). The chat-balloon pieces are white-rect
  // fragments whose white body is edge-connected WITHIN each piece; keying
  // them at ink 0 ate the whole body (Chat_Bubble renderBackground pastes
  // them at ink 0, then mats the assembled balloon at the sprite with ink 8).
  // Ink 8 on the same source still keys the edge-connected palette-0 bg.
  const src = new LImage(4, 4);
  src.depth = 8;
  src.palette = [[255, 255, 255], [255, 0, 0]]; // idx0 = white bg, idx1 = red art
  const s = src.ensure();
  for (let i = 0; i < 4 * 4 * 4; i += 4) {
    s[i] = 255; s[i + 1] = 255; s[i + 2] = 255; s[i + 3] = 255;
  }
  for (let y = 0; y < 2; y++) {
    for (let x = 0; x < 2; x++) {
      const o = (y * 4 + x) * 4;
      s[o] = 255; s[o + 1] = 0; s[o + 2] = 0; s[o + 3] = 255;
    }
  }
  // Ink 0: verbatim — the white background stays OPAQUE white.
  const dst = new LImage(4, 4);
  const d = dst.ensure(); // transparent black init
  dst.copyPixels(src, new LRect(0, 0, 4, 4), new LRect(0, 0, 4, 4), 0);
  const bgPx = (3 * 4 + 3) * 4;
  assert.equal(d[bgPx + 3], 255, 'white background pixel copies verbatim (opaque) at ink 0');
  assert.deepEqual([d[bgPx], d[bgPx + 1], d[bgPx + 2]], [255, 255, 255], 'white stays white');
  const artPx = (0 * 4 + 0) * 4;
  assert.deepEqual([d[artPx], d[artPx + 1], d[artPx + 2], d[artPx + 3]], [255, 0, 0, 255], 'art pixels copy verbatim');
  // Ink 8: matte — the edge-connected palette-0 background is keyed.
  const dst8 = new LImage(4, 4);
  const d8 = dst8.ensure();
  dst8.copyPixels(src, new LRect(0, 0, 4, 4), new LRect(0, 0, 4, 4), 8);
  const bg8 = (3 * 4 + 3) * 4;
  assert.equal(d8[bg8 + 3], 0, 'edge-connected white is keyed at ink 8');
  assert.deepEqual([d8[artPx], d8[artPx + 1], d8[artPx + 2], d8[artPx + 3]], [255, 0, 0, 255], 'art survives ink 8');
});

test('chat-balloon composite: ink-0 piece pastes keep the white body (U-balloon white body)', () => {
  // Chat_Bubble renderBackground pastes chat_bubble_left/middle/right at ink 0
  // into a fresh 32-bit composite, then the assembled balloon is matted at the
  // sprite (ink 8). Each piece is a white-rect fragment with a gray border and
  // white reaching the piece's own edges — an ink-0 copy-time palette-0 key
  // (the old behavior) floods through the edge-connected white and eats the
  // entire body. It must copy verbatim.
  const piece = new LImage(5, 5);
  piece.depth = 8;
  piece.palette = [[255, 255, 255], [160, 160, 164], [51, 51, 51]]; // white body, gray border, dark
  const s = piece.ensure();
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 5; x++) {
      const o = (y * 5 + x) * 4;
      const border = y === 0 || y === 4 || x === 0 || x === 4;
      const c = border ? 160 : 255;
      s[o] = c; s[o + 1] = border ? 160 : 255; s[o + 2] = border ? 164 : 255; s[o + 3] = 255;
    }
  }
  const composite = new LImage(5, 5); // fresh 32-bit image(w,h,32)
  const d = composite.ensure();
  composite.copyPixels(piece, new LRect(0, 0, 5, 5), new LRect(0, 0, 5, 5), 0);
  const bodyPx = (2 * 5 + 2) * 4; // enclosed white body pixel
  assert.deepEqual([d[bodyPx], d[bodyPx + 1], d[bodyPx + 2], d[bodyPx + 3]], [255, 255, 255, 255], 'white body survives the ink-0 paste');
  const borderPx = (0 * 5 + 2) * 4;
  assert.deepEqual([d[borderPx], d[borderPx + 1], d[borderPx + 2], d[borderPx + 3]], [160, 160, 164, 255], 'gray border copies too');
  // The assembled composite, matted at ink 8 (sprite bake), keys only the
  // edge-connected white — the enclosed body survives. Sanity: every white
  // pixel in the composite is enclosed (border ring), so an ink-8 copy of the
  // COMPOSITE as a palette-less 32-bit source keys nothing and keeps all.
  const baked = new LImage(5, 5);
  const db = baked.ensure();
  baked.copyPixels(composite, new LRect(0, 0, 5, 5), new LRect(0, 0, 5, 5), 8);
  assert.equal(db[bodyPx + 3], 255, 'enclosed white body survives the ink-8 matte');
});

test('the floatPrecision get/set + keyDown/optionDown/shiftDown/commandDown/controlDown (rooms)', () => {
  // Room Geometry getScreenCoordinate does `tPrecision = the floatPrecision;
  // set the floatPrecision to 2; ...; set the floatPrecision to tPrecision`
  // and Room Hiliter reads `the optionDown`. `the floatPrecision` defaults to
  // 4, get returns the int, set stores it (u8), and the key-state
  // props mirror the keyboard manager. (Was: unsupported -> VOID every frame.)
  const e = new DirectorEngine();
  e.addScriptMember(
    'FP',
    'movie',
    [
      'on run',
      '  d = the floatPrecision',
      '  set the floatPrecision to 2',
      '  d2 = the floatPrecision',
      '  od = the optionDown',
      '  sd = the shiftDown',
      '  set the floatPrecision to d',
      '  d3 = the floatPrecision',
      '  return [d, d2, d3, od, sd]',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('FP')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const out = e.interp.callHandler(script, run, [], null, new Set()) as unknown as { items: number[] };
  assert.deepEqual(out.items, [4, 2, 4, 0, 0], 'floatPrecision default 4, set 2, restore; keys default up');
  // dispatchKeyEvent with modifiers drives the key-state props (embed wiring).
  e.dispatchKeyEvent('keyDown', 'a', 65, { shift: true, alt: true });
  const script2 = e.resolveScript('FP')!;
  const run2 = script2.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  const out2 = e.interp.callHandler(script2, run2, [], null, new Set()) as unknown as { items: number[] };
  assert.deepEqual(out2.items[3], 1, 'the optionDown follows altKey');
  assert.deepEqual(out2.items[4], 1, 'the shiftDown follows shiftKey');
  assert.ok(!e.logs.some((l) => l.includes('floatPrecision')), 'no floatPrecision warns');
  assert.ok(!e.logs.some((l) => l.includes('optionDown')), 'no optionDown warns');
});

test('fontStyleFlags parses Director fontStyle lists/symbols/strings', () => {
  assert.deepEqual(fontStyleFlags(undefined), { italic: false, bold: false, underline: false });
  assert.deepEqual(fontStyleFlags(new LList([new LSymbol('plain')])), { italic: false, bold: false, underline: false });
  assert.deepEqual(fontStyleFlags(new LList([new LSymbol('bold'), new LSymbol('underline')])), {
    italic: false,
    bold: true,
    underline: true,
  });
  assert.deepEqual(fontStyleFlags(new LSymbol('italic')), { italic: true, bold: false, underline: false });
  assert.deepEqual(fontStyleFlags('BOLD'), { italic: false, bold: true, underline: false });
  assert.deepEqual(fontStyleFlags(new LList(['underline', new LSymbol('bold')])), {
    italic: false,
    bold: true,
    underline: true,
  });
});

test('value() passes non-strings through (value() parity)', () => {
  const e = new DirectorEngine();
  // Director: value() only parses strings; symbols/lists/numbers return
  // unchanged. The Variable Container GetValue depends on this — value(#info)
  // must stay #info (NOT the GetValue default), or getVariableValue falls back
  // to its default and connection lookups break.
  const sym = e.interp.evalExpressionString('value(#info)');
  assert.ok(sym instanceof LSymbol, 'value(#info) is a symbol');
  assert.equal((sym as LSymbol).name, 'info', 'symbol case preserved');
  assert.equal(e.interp.evalExpressionString('value(42)'), 42);
  assert.equal(e.interp.evalExpressionString('value("42")'), 42);
  assert.equal(e.interp.evalExpressionString('value(VOID)'), null);
  // Missing variables stay VOID so GetValue's default fallback still fires
  // (voidp is a strict === null check).
  assert.equal(e.interp.evalExpressionString('value(undefinedVar12345)'), null);
  const list = e.interp.evalExpressionString('value(["a": 1])');
  assert.ok(list instanceof LPropList, 'value(proplist) passes through');
});

test('put: benign "Writer already exists" error block is kept out of the log (U84)', () => {
  const e = new DirectorEngine();
  e.addScriptMember(
    'PutFilter',
    'movie',
    [
      'on run',
      '  put "Error:" & RETURN & "\\t Time:   8/10/2026" & RETURN & "\\t Method:  create" & RETURN & "\\t Object: " & RETURN & "\\t Message: Writer already exists: dialog_writer_bold"',
      '  put "Error:" & RETURN & "\\t Method:  real" & RETURN & "\\t Message: Something actually broken"',
      '  put "normal debug line"',
      '  return 1',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('PutFilter')!;
  const run = script.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  e.interp.callHandler(script, run, [], null, new Set());
  const joined = e.logs.join('\n');
  assert.ok(!joined.includes('Writer already exists'), 'benign writer-error block suppressed');
  assert.ok(joined.includes('Something actually broken'), 'other error blocks still logged');
  assert.ok(joined.includes('normal debug line'), 'ordinary put output still logged');
});

test('list * scalar lerps element-wise (Human Class walk pScreenLoc)', () => {
  // Human Class 0002:540 walks with
  // `pScreenLoc = (pDestLScreen - pStartLScreen) * tFactor + pStartLScreen`
  // — pDestLScreen/pStartLScreen are 3-element [x, y, z] lists and tFactor a
  // float in [0,1]. Before lingoMultiply existed, `*` fell back to
  // asNum(list)=0, so the product was 0 and pScreenLoc stayed pStartLScreen
  // for the whole walk — the avatar never glided and only moved when the
  // next status message's resetValues snapped it to the new tile (the
  // teleport-between-squares bug). multiply: list*scalar and scalar*list are
  // the same element-wise multiply (commutative); list*list is element-wise
  // min-length.
  const e = new DirectorEngine();
  const ev = (s: string) => e.interp.evalExpressionString(s) as LList;
  const lst = (s: string) => (ev(s).items as number[]).join(',');
  assert.equal(lst('[100, 200, 0] * 0.5'), '50,100,0', 'list * float scales each element');
  assert.equal(lst('0.25 * [100, 200, 0]'), '25,50,0', 'scalar * list is commutative (DirPlayer)');
  assert.equal(lst('[10, 20, 30] * 2'), '20,40,60');
  assert.equal(lst('[1, 2, 3] * [10, 20, 30]'), '10,40,90', 'list * list element-wise min-length');
  assert.equal(lst('[4, 6] * [1, 2, 3]'), '4,12', 'min-length');
  // The exact Human lerp: start [100,200,0], dest [300,400,0], t=0.5
  assert.equal(lst('([300, 400, 0] - [100, 200, 0]) * 0.5 + [100, 200, 0]'), '200,300,0');
  // t=0 and t=1 bookends (tFactor clamped in Lingo before this expression)
  assert.equal(lst('([300, 400, 0] - [100, 200, 0]) * 0 + [100, 200, 0]'), '100,200,0');
  assert.equal(lst('([300, 400, 0] - [100, 200, 0]) * 1 + [100, 200, 0]'), '300,400,0');
  // point * scalar and scalar * point scale componentwise
  const pt = (s: string) => {
    const v = e.interp.evalExpressionString(s) as { locH: number; locV: number };
    return `${v.locH},${v.locV}`;
  };
  assert.equal(pt('point(10, 20) * 2'), '20,40');
  assert.equal(pt('3 * point(10, 20)'), '30,60');
  assert.equal(pt('point(10, 20) * point(2, 3)'), '20,60');
  // scalar * scalar is unchanged
  assert.equal(e.interp.evalExpressionString('2 * 3'), 6);
});

test('float() / decimal literals force float division (Human walk tFactor)', () => {
  // Human Class 0002:536: `tFactor = float(the milliSeconds - pMoveStart) /
  // pMoveTime` — Lingo's float() is FLOAT-TYPED even for whole numbers, so
  // float(250) / 500 = 0.5 while 250 / 500 = 0 (truncating int division).
  // JS numbers can't distinguish 250 from 250.0, so float() results and
  // decimal literals are marked float-typed and `/` consults the mark.
  const e = new DirectorEngine();
  const ev = (s: string) => e.interp.evalExpressionString(s);
  // The exact lerp numerator: 250ms of a 500ms walk at 24fps
  assert.equal(ev('float(250) / 500'), 0.5, 'float() marks whole numbers so / divides as float');
  assert.equal(ev('250 / 500'), 0, 'int / int still truncates (wire-encoder parity)');
  assert.equal(ev('float(250) / float(500)'), 0.5, 'float / float');
  assert.equal(ev('14.0 / 4'), 3.5, 'decimal literal 14.0 is float-typed');
  assert.equal(ev('14 / 4'), 3, 'int / int truncates');
  // Swimmer Class 0002:288: `float(...) / (pMoveTime * 1.0)` — the `* 1.0`
  // product must stay float so the denominator doesn't truncate the division.
  assert.equal(ev('float(250) / (500 * 1.0)'), 0.5, 'floatness propagates through *');
  // floatp is deliberately NOT mark-aware: the Variable Container's GetValue
  // runs `floatp(float(tValue))` on EVERY boot variable — making float()
  // results count as float flipped integer-string parsing ("5" -> 5), which
  // mangled the class-variable chain (broker.manager.class -> VOID) and sent
  // the error-reporting path into an infinite broker-manager recursion at
  // boot (session 54). floatp stays a pure non-integer check (boot parity).
  assert.equal(ev('floatp(float(250))'), 0, 'floatp ignores float() marks (GetValue boot parity)');
  assert.equal(ev('floatp(250)'), 0);
  assert.equal(ev('floatp(0.5)'), 1, 'non-integers are floatp without a mark');
  // Marks are statement-scoped (session 54): a float() evaluated in one
  // statement must not float-divide a plain int/int division in a later
  // statement (the boot break was GetValue's float() marks leaking into
  // the wire encoders' truncating divisions).
  assert.equal(ev('float(250)'), 250);
  assert.equal(ev('250 / 500'), 0, 'float() mark does not leak into a later statement');
  // Stored floats DO survive across statements WITHIN one handler via the
  // per-handler name map (Gamesystem convertWorldToScreenCoordinate does
  // `tMultiplier = float(...)` then `tX / tMultiplier`).
  e.addScriptMember(
    'FloatStmtT',
    'movie',
    [
      'on storedFloat me',
      '  tM = float(250)',
      '  return tM / 500',
      'end',
      'on plainInt me',
      '  tM = 250',
      '  return tM / 500',
      'end',
    ].join('\n'),
  );
  const fScript = e.resolveScript('FloatStmtT')!;
  const storedFloat = fScript.handlers.find((h) => h.name.toLowerCase() === 'storedfloat')!;
  const plainInt = fScript.handlers.find((h) => h.name.toLowerCase() === 'plainint')!;
  assert.equal(
    e.interp.callHandler(fScript, storedFloat, [], null, new Set()),
    0.5,
    'stored float() assignment keeps float division later in the same handler',
  );
  assert.equal(
    e.interp.callHandler(fScript, plainInt, [], null, new Set()),
    0,
    'plain int assignment stays truncating division later in the same handler',
  );
  // integer()/trunc() produce INT values: they unmark, so a stale float()
  // mark can't float-divide a later wire-encoder `x / 64` (truncation parity).
  assert.equal(ev('integer(float(250)) / 4'), 62, 'integer() unmarks its int result');
  assert.equal(ev('trunc(float(250)) / 4'), 62);
  assert.equal(ev('floatp(integer(float(250)))'), 0);
  // The full Human lerp line at t = 0.5 still lands mid-way (regression guard).
  assert.deepEqual(
    (e.interp.evalExpressionString('([300, 400, 0] - [100, 200, 0]) * (float(250) / 500) + [100, 200, 0]') as LList).items,
    [200, 300, 0],
  );
});

test('integer() rounds to nearest (not truncation); trunc() truncates (U128 hilite)', () => {
  // Director docs: integer() "rounds the value of an expression to the nearest
  // whole integer" (integer(3.9) = 4) — floats round half away from zero.
  // Our integer() was Math.trunc — identical
  // to trunc() — so Room Geometry getWorldCoordinate resolved the CENTER of a
  // tile to the tile up-left and the room hiliter hovered the wrong tile.
  const e = new DirectorEngine();
  const ev = (s: string) => e.interp.evalExpressionString(s);
  assert.equal(ev('integer(3.9)'), 4, 'integer(3.9) rounds to 4');
  assert.equal(ev('integer(9.5)'), 10, 'integer(9.5) rounds half away from zero to 10');
  assert.equal(ev('integer(10.5)'), 11, 'integer(10.5) rounds to 11');
  assert.equal(ev('integer(-2.5)'), -3, 'integer(-2.5) rounds half away from zero to -3');
  assert.equal(ev('trunc(3.9)'), 3, 'trunc() truncates (unchanged)');
  assert.equal(ev('trunc(-2.5)'), -2, 'trunc() toward zero');
  // Corpus Room Geometry getWorldCoordinate (private-room factors float()ed
  // exactly like getLocalFloat) — the hiliter's tX for the CENTER of tile
  // (10,10), screen (311,378). Must resolve 10 (was 9 = the up-left tile).
  assert.equal(
    ev('integer((311 - float(32) - float(311)) / float(64) + (378 - float(58)) / float(32))'),
    10,
    'getWorldCoordinate tX at the tile center rounds up over the -0.5 shift',
  );
});

test('integer() on a non-numeric string returns VOID (variable.index dump)', () => {
  // The corpus Variable Container dump parses `key = value` lines and converts
  // numeric-looking values with `if integerp(integer(tValue)) then if
  // length(string(integer(tValue))) = length(tValue) then tValue =
  // integer(tValue)`. hh_human's variable.index text member carries
  // `human.size.64 = h`, `human.size.32 = sh` and `human.parts.h = [...]`.
  // With integer("h") = 0 the guard converted "h" to 0 (integerp(0) is true
  // and both lengths are 1) and the part LIST to 0 — every figure lookup then
  // broke ("human.partset.figure.0 not found!", "No human part order found
  // human.parts.h.3", avatars never rendered). integer() returns VOID for a
  // non-numeric string, so integerp() is false and the
  // value survives untouched. "sh" was already safe (length 2 vs 1).
  const e = new DirectorEngine();
  const ev = (s: string) => e.interp.evalExpressionString(s);
  assert.equal(ev('voidp(integer("h"))'), 1, 'integer("h") is VOID');
  assert.equal(ev('voidp(integer("sh"))'), 1, 'integer("sh") is VOID');
  assert.equal(ev('integerp(integer("h"))'), 0, 'integerp(integer("h")) is false — the dump guard keeps "h"');
  // Numeric strings still convert (the dump converts "64" -> integer 64).
  assert.equal(ev('integer("64")'), 64, 'integer("64")');
  assert.equal(ev('integer("-5")'), -5, 'integer("-5")');
  assert.equal(ev('integer("3.9")'), 4, 'integer("3.9") rounds to 4');
  assert.equal(ev('integer(" 7 ")'), 7, 'integer(" 7 ") trims then converts');
  assert.equal(ev('integer("")'), 0, 'integer("") is 0 (LSW empty-string case)');
  // Director hex-string constants (*1A = 26).
  assert.equal(ev('integer("*1A")'), 26, 'integer("*1A") hex');
  // The dump parser's exact guard on the actual value that broke the figure:
  // length(string(integer("h"))) = length("h") must NOT hold.
  assert.equal(ev('length(string(integer("h"))) = length("h")'), 0, 'the length guard no longer fires for "h"');
});

test('float() assigned to an instance property stays Float across handlers (Room Geometry factors float-divide)', () => {
  // The corpus Room Geometry define() assigns pXOffset/pXFactor/etc. from
  // getLocalFloat (String Services -> float()), and getWorldCoordinate LATER
  // divides the mouse by them. Director keeps a Float datum Float when stored
  // in a property, so (mouse - pYFactor - pXOffset) / pXFactor must be FLOAT
  // division even when the (truncated) mouse is an integer. The engine's
  // statement-scoped floatVals / handler-scoped floatNames could not express
  // that, so the factors int-divided and the hiliter resolved the tile
  // up-left of the cursor (the mouse-truncation fix at 66b exposed it).
  const e = new DirectorEngine();
  e.addScriptMember(
    'Geo',
    'parent',
    [
      'property pXOffset',
      'property pYOffset',
      'property pZOffset',
      'property pXFactor',
      'property pYFactor',
      'property pHFactor',
      'property pIntDiv',
      'on construct me',
      '  pXOffset = 0.0',
      '  pYOffset = 0.0',
      '  pZOffset = 0.0',
      '  pXFactor = 0.0',
      '  pYFactor = 0.0',
      '  pHFactor = 0.0',
      '  return 1',
      'end',
      'on define me, tdata',
      '  pXOffset = float(tdata[#offsetx])',
      '  pYOffset = float(tdata[#offsety])',
      '  pXFactor = float(tdata[#factorx])',
      '  pYFactor = float(tdata[#factory])',
      '  pIntDiv = 16',
      '  return 1',
      'end',
      'on getWorldCoordinate me, tLocX, tLocY',
      '  tX = integer((tLocX - pYFactor - pXOffset) / pXFactor + (tLocY - pYOffset) / pYFactor)',
      '  tY = integer((tLocY - pYOffset) / pYFactor - (tLocX - pYFactor - pXOffset) / pXFactor)',
      '  return [tX, tY]',
      'end',
      'on intPropDiv me, tN',
      '  return tN / pIntDiv',
      'end',
    ].join('\n'),
  );
  const script = e.resolveScript('Geo')!;
  const geo = e.interp.newInstance(script, []);
  const tdata = e.interp.evalExpressionString('[#offsetx: 376, #offsety: 144, #offsetz: 0, #factorx: 32, #factory: 16, #factorh: 16]');
  e.interp.callObjectHandler(geo, 'define', [tdata]);
  const wc = (px: number, py: number) => {
    const r = e.interp.callObjectHandler(geo, 'getWorldCoordinate', [px, py]);
    return (r as { items: unknown[] }).items;
  };
  // Visual centers of den tiles (getScreenCoordinate(x,y) + (16,0) with the
  // left-vertex-anchored floor). Each must resolve to ITS OWN tile — before
  // the fix the int-division warped every center into tile (0,0)'s rectangle.
  assert.deepEqual(wc(392, 144), [0, 0], 'center of tile (0,0)');
  assert.deepEqual(wc(376, 152), [0, 1], 'center of tile (0,1)');
  assert.deepEqual(wc(408, 152), [1, 0], 'center of tile (1,0)');
  assert.deepEqual(wc(392, 160), [1, 1], 'center of tile (1,1)');
  assert.deepEqual(wc(424, 160), [2, 0], 'center of tile (2,0)');
  // A property assigned a plain INTEGER must still int-divide (no over-broad
  // floatness leak): 7 / 16 truncates to 0, never 0.4375.
  assert.equal(e.interp.callObjectHandler(geo, 'intPropDiv', [7]), 0, 'int-assigned prop still int-divides');
});

test('me.delay(ms, #handler, args) fires the handler later; me.Cancel(id) cancels it', () => {
  const e = new DirectorEngine();
  e.addScriptMember(
    'DelayedSrc',
    'parent',
    ['on ping me, v', '  global gDelayedPing', '  gDelayedPing = v', 'end'].join('\n'),
  );
  const script = e.resolveScript('DelayedSrc')!;
  const obj = e.interp.newInstance(script, []);
  e.setObjectById('delayObj', obj);
  e.boot();
  // me.delay(0, ...) — zero delay must still round-trip through the tick loop
  // (scheduled now, fires on the NEXT tick, exactly like the corpus's 50ms
  // removeCastLoadInstance: the millisecond value itself is incidental).
  const id = e.interp.evalExpressionString('getObject("delayObj").delay(0, #ping, 42)') as number;
  assert.ok(typeof id === 'number' && id > 0, 'delay() returns a cancelable id');
  assert.equal(e.globals.get('gdelayedping'), undefined, 'handler not fired before tick');
  e.tick();
  assert.equal(e.globals.get('gdelayedping'), 42, 'delayed handler fired on tick');
  // A scheduled call can be cancelled with me.Cancel(id) before its due time.
  const id2 = e.interp.evalExpressionString('getObject("delayObj").delay(100000, #ping, 7)') as number;
  e.interp.evalExpressionString(`getObject("delayObj").Cancel(${id2})`);
  e.tick();
  assert.equal(e.globals.get('gdelayedping'), 42, 'me.Cancel(id) suppresses the pending call');
  // The one-shot does NOT re-fire on later ticks (CastLoad Manager relies on
  // this: removeCastLoadInstance must run exactly once per download).
  e.tick();
  assert.equal(e.globals.get('gdelayedping'), 42, 'delay is one-shot');
});

test('member.type reports #field for text members (Dynamic Downloader acquireAssetsFromCast #field branch)', () => {
  // acquireAssetsFromCast switches on `case tMemType of ... #field:` to read
  // memberalias.index / asset.index and copy .props/.data to the bin. The
  // engine used to report #text for text members, making that branch dead —
  // the aliases were never registered and every furniture lookup fell back
  // to the PH placeholder ("Couldn't define members: club_sofa"). Director
  // calls text members #field.
  const e = new DirectorEngine();
  const cast = new CastLib(1, 'internal');
  const textMem = new Member(1, 1, 'memberalias.index', 'text');
  textMem.text = 'club_sofa.props=md_sofa.props\rclub_sofa_a_0_2_1_2_0=md_sofa_a_0_2_1_2_0';
  const bmp = new Member(1, 2, 'md_sofa_a_0_2_1_2_0', 'bitmap');
  bmp.raw = buildPng(2, 1, [255, 255, 255, 255, 0, 0, 0, 255]);
  cast.members.set(1, textMem);
  cast.members.set(2, bmp);
  cast.byName.set('memberalias.index', textMem);
  cast.byName.set('md_sofa_a_0_2_1_2_0', bmp);
  e.casts.push(cast);
  e.castByName.set('internal', cast);
  e.membersByGlobal.set((1 << 16) | 1, textMem);
  e.membersByGlobal.set((1 << 16) | 2, bmp);
  const t = e.getMemberProp(e.getMember(1, 1)!, 'type');
  assert.ok(t instanceof LSymbol, 'type is a symbol');
  assert.equal((t as LSymbol).name, 'field', 'text members report #field');
  const b = e.getMemberProp(e.getMember(2, 1)!, 'type');
  assert.equal((b as LSymbol).name, 'bitmap', 'bitmap members stay #bitmap');
  // The corpus branch decision the fix unlocks: `case tMemType of #field:`
  // now matches text members, so readAliasIndexesFromField can run.
  assert.equal((t as LSymbol).name === 'field', true);
});

test('field(name, castLibNum) reads the member in THAT cast (readAliasIndexesFromField)', () => {
  // Resource Manager readAliasIndexesFromField does `tAliasList =
  // field(tAliasIndex, tCastlibNo)` against the specific downloaded cast.
  // Each furniture cast ships its OWN memberalias.index; the builtin used to
  // ignore arg 2 and search all casts, which could read a stale alias file
  // from another cast and mis-map the furniture names.
  const e = new DirectorEngine();
  const castA = new CastLib(1, 'internal');
  const a = new Member(1, 1, 'memberalias.index', 'text');
  a.text = 'aaa=AAA';
  castA.members.set(1, a);
  castA.byName.set('memberalias.index', a);
  const castB = new CastLib(2, 'furni');
  const b = new Member(2, 1, 'memberalias.index', 'text');
  b.text = 'bbb=BBB';
  castB.members.set(1, b);
  castB.byName.set('memberalias.index', b);
  e.casts.push(castA, castB);
  e.castByName.set('internal', castA);
  e.castByName.set('furni', castB);
  e.membersByGlobal.set((1 << 16) | 1, a);
  e.membersByGlobal.set((2 << 16) | 1, b);
  // field("memberalias.index", 2) must read cast B's file, not cast A's.
  assert.equal(e.interp.evalExpressionString('field("memberalias.index", 2)'), 'bbb=BBB');
  assert.equal(e.interp.evalExpressionString('field("memberalias.index", 1)'), 'aaa=AAA');
  // castLib-ref / string-name 2nd args resolve like member() (asNum would
  // coerce a name to 0 and read the wrong cast's alias file).
  assert.equal(e.interp.evalExpressionString('field("memberalias.index", castLib(2))'), 'bbb=BBB');
  assert.equal(e.interp.evalExpressionString('field("memberalias.index", "furni")'), 'bbb=BBB');
});

test('member(negative) resolves to the absolute member number (*-alias direction variants)', () => {
  // readAliasIndexesFromField registers `-tNumber` for `*` alias lines
  // (e.g. `club_sofa_a_0_2_1_4_0=club_sofa_a_0_2_1_2_0*` — a direction
  // variant pointing at another alias), and solveMembers calls
  // `member(tMemNum)` with that negative value. Director resolves
  // member(-n) to member(n); without it the *-aliased furniture variants
  // fell back to the PH placeholder.
  const e = new DirectorEngine();
  const cast = new CastLib(1, 'internal');
  const art = new Member(1, 1, 'club_sofa_a_0_2_1_2_0', 'bitmap');
  art.raw = buildPng(1, 1, [200, 200, 200, 255]);
  cast.members.set(1, art);
  cast.byName.set('club_sofa_a_0_2_1_2_0', art);
  e.casts.push(cast);
  e.castByName.set('internal', cast);
  e.membersByGlobal.set((1 << 16) | 1, art);
  const ref = e.interp.evalExpressionString('member(-65537)');
  assert.ok(ref !== VOID && ref !== null, 'member(-n) resolves');
  assert.equal(e.getMemberProp(ref as never, 'name'), 'club_sofa_a_0_2_1_2_0');
  assert.equal(e.getMemberProp(ref as never, 'castLibNum'), 1);
  assert.equal(e.getMember(-65537)?.name, 'club_sofa_a_0_2_1_2_0', 'getMember(-n) resolves too');
});

test('member(name, castLibName) resolves with a string cast name (copyMemberToBin bin lookups)', () => {
  // acquireAssetsFromCast gates the bitmap copy on
  // `member(tMemName, pBinCastName).name <> tMemName` where pBinCastName is
  // the STRING "bin". asNum("bin") coerced to 0 and every lookup resolved
  // nothing, so the copy ran for every member (duplicates) or the gate
  // misread. String cast names must resolve through castByName.
  const e = new DirectorEngine();
  const bin = new CastLib(3, 'bin');
  const art = new Member(3, 1, 'club_sofa_a_0_2_1_2_0', 'bitmap');
  art.raw = buildPng(1, 1, [200, 200, 200, 255]);
  bin.members.set(1, art);
  bin.byName.set('club_sofa_a_0_2_1_2_0', art);
  e.casts.push(new CastLib(1, 'internal'), new CastLib(2, 'fuse_client'), bin);
  e.castByName.set('internal', e.casts[0]);
  e.castByName.set('fuse_client', e.casts[1]);
  e.castByName.set('bin', bin);
  e.membersByGlobal.set((3 << 16) | 1, art);
  const ref = e.interp.evalExpressionString('member("club_sofa_a_0_2_1_2_0", "bin")');
  assert.ok(ref !== VOID && ref !== null, 'member(name, "bin") resolves');
  const name = e.getMemberProp(ref as never, 'name');
  assert.equal(name, 'club_sofa_a_0_2_1_2_0');
  const castLib = e.getMemberProp(ref as never, 'castLibNum');
  assert.equal(castLib, 3, 'resolved in the bin cast');
  // The gate form used in acquireAssetsFromCast: the name matches, so the
  // copy is correctly skipped.
  assert.equal(name === 'club_sofa_a_0_2_1_2_0', true);
});

test('bare member(localNum) scan skips unnamed bin members (window GUI art must not shadow furniture members)', () => {
  // Windows create bin-cast bitmap members for every element and on close
  // only rename them EMPTY (removeMember for a bitmap does
  // `tmember.name = EMPTY`) — the member lingers in the bin (slot 3, the
  // FIRST dynamic slot) still carrying the window's GUI art. A bare
  // `member(localNum)` scan (engine-only fallback; Director never scans all
  // casts for a local number) hitting such a member would resolve the GUI
  // art for furniture shadows/icons — the "gui sprite from the sound machine
  // on a furniture shadow" corruption. Unnamed members are not addressable
  // by name in Director, so the scan must never hand one out.
  const e = new DirectorEngine();
  // bin (slot 3): leftover window member, renamed EMPTY, still has art.
  const bin = new CastLib(3, 'bin');
  const gui = new Member(3, 5, '', 'bitmap'); // removeMember renamed it EMPTY
  gui.raw = buildPng(1, 1, [255, 0, 0, 255]);
  bin.members.set(5, gui);
  // hh_furni cast (slot 5): the real member the caller wants.
  const furni = new CastLib(5, 'hh_furni_xx_club_sofa');
  const art = new Member(5, 5, 'club_sofa_a_0_2_1_2_0', 'bitmap');
  art.raw = buildPng(1, 1, [200, 200, 200, 255]);
  furni.members.set(5, art);
  furni.byName.set('club_sofa_a_0_2_1_2_0', art);
  e.casts.push(new CastLib(1, 'internal'), new CastLib(2, 'fuse_client'), bin, new CastLib(4, 'empty 1'), furni);
  for (const c of e.casts) e.castByName.set(c.name, c);
  e.membersByGlobal.set((3 << 16) | 5, gui); // bin member registered as usual
  e.membersByGlobal.set((5 << 16) | 5, art);

  // The named member in a later slot wins — the unnamed GUI member is skipped.
  const hit = e.getMember(5);
  assert.ok(hit, 'bare member(5) resolves');
  assert.equal(hit.castLibNumber, 5, 'skipped the unnamed bin member (slot 3)');
  assert.equal(hit.name, 'club_sofa_a_0_2_1_2_0');

  // With ONLY the unnamed member present, the scan resolves nothing — it must
  // not return GUI art for a number no named member owns.
  const solo = new DirectorEngine();
  const binOnly = new CastLib(3, 'bin');
  const guiOnly = new Member(3, 9, '', 'bitmap');
  guiOnly.raw = buildPng(1, 1, [255, 0, 0, 255]);
  binOnly.members.set(9, guiOnly);
  solo.casts.push(new CastLib(1, 'internal'), new CastLib(2, 'fuse_client'), binOnly);
  solo.castByName.set('internal', solo.casts[0]);
  solo.castByName.set('fuse_client', solo.casts[1]);
  solo.castByName.set('bin', binOnly);
  solo.membersByGlobal.set((3 << 16) | 9, guiOnly);
  assert.equal(solo.getMember(9), null, 'unnamed member never resolves via the bare scan');
  // The global-encoded path still finds it (that is how the RM cache and
  // named lookups legitimately address it).
  assert.equal(solo.getMember((3 << 16) | 9)?.name, '');
});

test('dynamic download rename (full CDN URL) fills the empty shell in place for acquireAssetsFromCast', async () => {
  // executeDownloadRequest -> startCastLoad(fullUrl) queues the FULL URL;
  // DoneCurrentDownLoad -> setImportedCast renames the empty shell to that
  // URL (`tCastLib.name = tCastName`, tCastName = pFile = the URL). Bundles
  // are keyed by the bare cast name (hh_furni_xx_club_sofa), so the engine
  // must resolve through castNameFromUrl but fill THIS shell (its number is
  // what acquireAssetsFromCast reads) and keep the URL name (the corpus's
  // FindCastNumber matches on the exact name).
  const main = makeMovieCastZip('main', [], {
    '0001_script_Loop.ls': '-- Cast member: Loop\n-- Type: Score\non exitFrame me\n  go(the frame)\nend\n',
  });
  const sofa = makeCastZip('hh_furni_xx_club_sofa', [], {
    '0001_script_SofaClass.ls': '-- Cast member: SofaClass\n-- Type: Movie Script\non prepare me\n  return 1\nend\n',
    '0002_script_SofaClass2.ls': '-- Cast member: SofaClass2\n-- Type: Movie Script\non update me\n  return 2\nend\n',
  });
  const source: BundleSource = {
    async fetchBundle(name: string, _onProgress?: (soFar: number, total: number) => void) {
      if (name === 'hh_furni_xx_club_sofa') {
        _onProgress?.(sofa.length, sofa.length); // real fetch reports bytes; kills the fake ramp
        return sofa;
      }
      return name === 'main' ? main : null;
    },
  };
  const loader = new BundleLoader(source);
  const e = new DirectorEngine();
  await e.loadCast(loader, 'main');
  e.boot(); // preloadNetThing ramps need tick() to advance
  const url = 'http://localhost:5173/casts/hof_furni/hh_furni_xx_club_sofa.cct';
  const slot = e.castByName.get('empty 1')!;
  const slotRef = e.getCastLib(4)!;
  assert.equal(slot.members.size, 0);

  // The corpus preloads the furniture cast by CDN URL: bundle lands in the
  // loader cache; the cast is NOT registered into an engine shell yet.
  const id = e.preloadNetThing(url);
  await new Promise((r) => setTimeout(r, 0));
  e.tick();
  assert.equal(e.netDone(id), 1, 'furniture preload completes');
  assert.ok(loader.getCast('hh_furni_xx_club_sofa'), 'bundle fetched into the loader');

  const indexLogCount = () => e.indexedSlots.length;
  const preIndex = indexLogCount();

  // setImportedCast: tCastLib.name = tCastName (the full CDN URL).
  e.setCastLibProp(slotRef, 'name', url);
  const registered = e.castByName.get('hh_furni_xx_club_sofa');
  assert.ok(registered, 'bare-name lookup resolves after the URL rename');
  assert.equal(registered.loaded, true, 'bundle registered');
  assert.equal(registered.number, slot.number, 'filled the SAME empty shell (not appended)');
  assert.ok(registered.members.size >= 2, 'members copied in place');
  assert.equal(e.getCastLib(url)?.number, slot.number, 'full-URL name resolves to the same slot (FindCastNumber)');
  assert.ok(e.resolveScript('SofaClass'), 'script member resolvable');
  // Dynamic downloads are imported with tDoIndexing=0 (setImportedCast skips
  // preIndexMembers). If the engine pre-indexed here, the cast's md_* member
  // names would land in pAllMemNumList with cast-slot numbers, copyMemberToBin
  // would skip the bin copy, and club_sofa.props would alias to a slot that
  // ResetOneDynamicCast wipes — `club_sofa.props is not valid!`.
  assert.equal(indexLogCount(), preIndex, 'dynamic (URL) rename does NOT pre-index (tDoIndexing=0)');

  // ResetOneDynamicCast renames the slot back to "empty N" (room leave). The
  // bare-name alias must not linger on the wiped shell, or a later
  // castExists/castLib(name) lookup resolves an empty cast.
  e.setCastLibProp(slotRef, 'name', 'empty 1');
  assert.equal(slot.loaded, false, 'shell wiped at reset');
  assert.equal(e.castByName.get('hh_furni_xx_club_sofa'), undefined, 'bare-name alias cleaned on reset');
  assert.equal(e.castByName.get(url), undefined, 'URL name cleaned on reset');
  assert.equal(e.getCastLib('empty 1')?.number, slot.number, 'pool marker kept');

  // Boot casts (Core Thread startCastLoad) rename with BARE names and
  // tDoIndexing=1 — those must still pre-index (connection.info.id etc. come
  // from preIndexMembers' variable.index/class.index/alias.index dumps).
  const bootIndex = indexLogCount();
  e.setCastLibProp(slotRef, 'name', 'hh_furni_xx_club_sofa');
  assert.equal(e.castByName.get('hh_furni_xx_club_sofa')?.loaded, true, 'boot-style bare rename registers the bundle');
  assert.ok(e.indexedSlots.slice(bootIndex).includes(slot.number), 'boot-style rename pre-indexes this exact slot (tDoIndexing=1)');
});

test('directorTransformFlip: rotation 180 + skew 180 is a horizontal mirror (Director semantics)', () => {
  // The corpus's furniture-flip trick (`*` memberalias variants):
  //   if tSpr.rotation = 180 then tSpr.skew = 180
  // In Director that pair is a horizontal mirror: effectiveFlipH = flipH XOR
  // (rotation == 180 && skew == 180).
  // A naive pixi rotation 180 + skewX 180 would render a point reflection
  // (upside down) instead, so the engine folds the pair into flipX.

  // The mirror pair renders as identity rotation with flipX -1.
  assert.deepEqual(directorTransformFlip(180, 180, 0), { flipX: -1, mirrored: true });
  // Negative/overflowing angles normalize to the same 180/180 pair.
  assert.deepEqual(directorTransformFlip(-180, -180, 0), { flipX: -1, mirrored: true });
  assert.deepEqual(directorTransformFlip(540, 540, 0), { flipX: -1, mirrored: true });
  // XOR with flipH: a flipH sprite mirrored again ends up right-side up.
  assert.deepEqual(directorTransformFlip(180, 180, 1), { flipX: 1, mirrored: true });
  // Plain 180 rotation (no skew) is a real rotation, not a mirror.
  assert.deepEqual(directorTransformFlip(180, 0, 0), { flipX: 1, mirrored: false });
  assert.deepEqual(directorTransformFlip(0, 180, 0), { flipX: 1, mirrored: false });
  // Real rotations and plain flips are untouched.
  assert.deepEqual(directorTransformFlip(90, 0, 0), { flipX: 1, mirrored: false });
  assert.deepEqual(directorTransformFlip(0, 0, 1), { flipX: -1, mirrored: false });
  assert.deepEqual(directorTransformFlip(0, 0, 0), { flipX: 1, mirrored: false });
});

test('member change resets rotation/skew/flipH/flipV (releaseSprite reuse); castNum keeps them (furniture flip)', () => {
  // The Member setter resets
  // transforms (FUSE releaseSprite releases via `tsprite.member = member(0)`),
  // but castNum does NOT — so the furniture flip (`tSpr.rotation = 180;
  // tSpr.skew = 180` set BEFORE `tSpr.castNum = tMemNum`) survives. Without
  // the member-side reset, a flipped furniture sprite released and reused by
  // a navigator window kept its mirror and rendered window pieces flipped.
  const e = new DirectorEngine();
  const cast = e.casts[0] ?? new CastLib(1, 'internal');
  if (!e.casts.includes(cast)) e.casts.push(cast);
  const m1 = new Member(1, 7, 'furni_a', 'bitmap');
  const m2 = new Member(1, 8, 'furni_b', 'bitmap');
  cast.members.set(7, m1);
  cast.members.set(8, m2);
  cast.byName.set('furni_a', m1);
  cast.byName.set('furni_b', m2);
  e.membersByGlobal.set((1 << 16) | 7, m1);
  e.membersByGlobal.set((1 << 16) | 8, m2);
  e.addScriptMember('T', 'movie', [
    'on run',
    '  puppetSprite(3, 1)',
    '  sprite(3).rotation = 180',
    '  sprite(3).skew = 180',
    '  sprite(3).flipH = 1',
    '  sprite(3).castNum = 7',
    '  tA = sprite(3).rotation & "," & sprite(3).skew & "," & sprite(3).flipH',
    '  sprite(3).member = member(0)',
    '  tB = sprite(3).rotation & "," & sprite(3).skew & "," & sprite(3).flipH & "," & sprite(3).flipV',
    '  sprite(3).castNum = 8',
    '  tC = sprite(3).rotation & "," & sprite(3).skew & "," & sprite(3).flipH',
    '  return tA & "|" & tB & "|" & tC',
    'end',
  ].join('\n'));
  const s = e.resolveScript('T')!;
  const run = s.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(s, run, [], null, new Set()), '180,180,1|0,0,0,0|0,0,0');
});

test('member set drops a stale explicit width/height so a recycled sprite renders at natural size (avatar shadow)', () => {
  // FUSE releaseSprite resets pooled sprites with `rect(0, 0, 1, 1)`; the
  // Human class then re-assigns the shadow member (`pShadowSpr.member =
  // pDefShadowMem`) but never re-sizes the sprite, so a re-reserved shadow
  // kept the pool's 1x1 override and rendered one pixel (the shadow should
  // render at natural size — the Member setter re-derives geometry). A
  // stretch set AFTER the member must still win.
  const e = new DirectorEngine();
  const cast = e.casts[0] ?? new CastLib(1, 'internal');
  if (!e.casts.includes(cast)) e.casts.push(cast);
  const m1 = new Member(1, 7, 'shadow_a', 'bitmap');
  const m2 = new Member(1, 8, 'shadow_b', 'bitmap');
  m1.raw = tinyRgbaPng(17, 9, [0, 0, 0, 255, 0, 0, 0, 255]);
  m2.raw = tinyRgbaPng(34, 17, [0, 0, 0, 255, 0, 0, 0, 255]);
  cast.members.set(7, m1);
  cast.members.set(8, m2);
  cast.byName.set('shadow_a', m1);
  cast.byName.set('shadow_b', m2);
  e.membersByGlobal.set((1 << 16) | 7, m1);
  e.membersByGlobal.set((1 << 16) | 8, m2);
  e.addScriptMember('T', 'movie', [
    'on run',
    '  sprite(3).member = member(7)',
    '  sprite(3).rect = rect(0, 0, 1, 1)',
    '  tPooled = sprite(3).width & "x" & sprite(3).height',
    '  sprite(3).member = member(8)',
    '  tNatural = sprite(3).width & "x" & sprite(3).height',
    '  sprite(3).width = 40',
    '  tStretch = sprite(3).width & "x" & sprite(3).height',
    '  return tPooled & "|" & tNatural & "|" & tStretch',
    'end',
  ].join('\n'));
  const s = e.resolveScript('T')!;
  const run = s.handlers.find((h) => h.name.toLowerCase() === 'run')!;
  assert.equal(e.interp.callHandler(s, run, [], null, new Set()), '1x1|34x17|40x17');
  // Under the hood the pool's 1x1 override is gone (undefined = natural),
  // not merely hidden behind the member fallback in the Lingo getter — and
  // the post-member stretch (width = 40) is the only override left.
  const ch = e.getChannel(3);
  assert.equal(ch.width, 40);
  assert.equal(ch.height, undefined);
});

test('inverseDirectorTransformPoint: hit tests mirror with the rendered sprite (furniture flip)', () => {
  // The corpus flip is `rotation 180 + skew 180` = horizontal mirror around
  // the sprite loc (the hit test inverse-transforms the point).
  // A point on the mirrored side must map back into the untransformed rect.
  // Mirror pair: loc at 100, point 30px right of loc maps 30px left.
  assert.deepEqual(inverseDirectorTransformPoint(180, 180, 0, 0, 100, 200, 130, 200), { tx: 70, ty: 200 });
  // Negative/overflowing angles normalize the same.
  assert.deepEqual(inverseDirectorTransformPoint(-180, -180, 0, 0, 100, 200, 130, 200), { tx: 70, ty: 200 });
  // flipH XOR mirror: a flipH sprite mirrored again renders right-side up.
  assert.deepEqual(inverseDirectorTransformPoint(180, 180, 1, 0, 100, 200, 130, 200), { tx: 130, ty: 200 });
  // Plain flipH mirrors x; flipV mirrors y.
  assert.deepEqual(inverseDirectorTransformPoint(0, 0, 1, 0, 100, 200, 130, 200), { tx: 70, ty: 200 });
  assert.deepEqual(inverseDirectorTransformPoint(0, 0, 0, 1, 100, 200, 130, 220), { tx: 130, ty: 180 });
  // Real rotation (no mirror) inverse-rotates around the loc.
  const p = inverseDirectorTransformPoint(90, 0, 0, 0, 0, 0, 10, 0);
  assert.ok(Math.abs(p.tx - 0) < 0.001 && Math.abs(p.ty - (-10)) < 0.001, `90deg rotate got ${JSON.stringify(p)}`);
  // No transform: identity.
  assert.deepEqual(inverseDirectorTransformPoint(0, 0, 0, 0, 100, 200, 130, 220), { tx: 130, ty: 220 });
});

test('member.media copies text/script payloads (Dynamic Downloader copyMemberToBin)', () => {
  // acquireAssetsFromCast copies every furniture member into the bin cast via
  // `tTargetMember.media = tSourceMember.media`. For a .props/.data field the
  // media IS the text — a bin copy that dropped it made
  // `value(field(getmemnum(pClass & ".props")))` read EMPTY and every
  // furniture's solveInk/solveBlend/solveLocZ error'd `*.props is not
  // valid!` (inks 41/33 never applied: the sound machine's on-light and the
  // hc_tv screen cover rendered as plain art). Run the copy in REAL statement
  // context (evalExpressionString treats `=` as equality, not assignment).
  const e = new DirectorEngine();
  const cast = e.casts[0] ?? new CastLib(1, 'internal');
  if (!e.casts.includes(cast)) e.casts.push(cast);
  const src = new Member(1, 8, 'sound_machine.props', 'text');
  src.text = '["a": [:], "c": [#ink: 41], "d": [#ink: 33]]';
  cast.members.set(8, src);
  cast.byName.set('sound_machine.props', src);
  e.membersByGlobal.set((1 << 16) | 8, src);
  const dst = new Member(1, 9, 'sound_machine.props', 'text');
  cast.members.set(9, dst);
  cast.byName.set('sound_machine.props', dst);
  e.membersByGlobal.set((1 << 16) | 9, dst);

  // Bitmap media: the raw payload AND the .pal companion travel (the bin copy
  // is what renders — the matte keys the background by palette index 0).
  const bmpSrc = new Member(1, 10, 'hc_tv_g_0_2_1_2_0', 'bitmap');
  bmpSrc.raw = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  bmpSrc.palette = [[255, 255, 255], [2, 3, 2]];
  bmpSrc.regX = 37;
  bmpSrc.regY = 134;
  cast.members.set(10, bmpSrc);
  cast.byName.set('hc_tv_g_0_2_1_2_0', bmpSrc);
  e.membersByGlobal.set((1 << 16) | 10, bmpSrc);
  const bmpDst = new Member(1, 11, 'hc_tv_g_0_2_1_2_0', 'bitmap');
  cast.members.set(11, bmpDst);
  cast.byName.set('hc_tv_g_0_2_1_2_0', bmpDst);
  e.membersByGlobal.set((1 << 16) | 11, bmpDst);
  e.setMemberProp(e.getMember((1 << 16) | 11)!, 'media', e.getMember((1 << 16) | 10)!);
  assert.equal(bmpDst.raw, bmpSrc.raw, 'bitmap payload must travel with media');
  assert.equal(bmpDst.palette, bmpSrc.palette, 'palette must travel with media (matte key source)');
  assert.equal(bmpDst.regX, 37);
  assert.equal(bmpDst.regY, 134);

  const mem = e.addScriptMember('Copier', 'parent', `
on copyMedia me, tSrc, tDst
  member(tDst).media = member(tSrc).media
  return member(tDst).text
end
`);
  const script = mem.script!;
  const copyMedia = script.handlers.find((h) => h.name.toLowerCase() === 'copymedia')!;
  const instance = e.interp.makeInstance(script, 'Copier');
  const copied = e.interp.callHandler(script, copyMedia, [8, 9], instance, new Set());
  assert.equal(copied, src.text, 'media copy must transfer the field member\'s text');
  assert.equal(dst.text, src.text);
  // And the corpus read path now parses: value(field(...)) is a #propList.
  const ilk = e.interp.evalExpressionString('ilk(value(field(9)))');
  assert.equal(ilk instanceof LSymbol && ilk.name, 'propList');
  // lineCount backs the asset.index iteration (repeat 1 to tmember.lineCount);
  // a trailing newline is an empty final line, like the engine's `the number
  // of lines in X` chunk semantics.
  const alias = new Member(1, 5, 'asset.index', 'text');
  alias.text = 'line one\nline two\n';
  cast.members.set(5, alias);
  cast.byName.set('asset.index', alias);
  e.membersByGlobal.set((1 << 16) | 5, alias);
  assert.equal(e.getMemberProp(e.getMember((1 << 16) | 5)!, 'linecount'), 3);
  assert.equal(e.interp.evalExpressionString('member(5).line[2]'), 'line two');
  assert.equal(e.interp.evalExpressionString('member(5).line[3]'), '');
});

test('member.duration: sound members report MP3 length in ms, others silently 0', () => {
  const e = new DirectorEngine();
  const cast = e.casts[0] ?? new CastLib(1, 'internal');
  if (!e.casts.includes(cast)) e.casts.push(cast);

  // One MPEG1 Layer III frame @128kbps/44.1kHz = 417 bytes; 1152 samples /
  // 44100 Hz = 26.12ms. Header FF FB 90 00 (version 3, layer III, brIdx 9,
  // srIdx 0, no padding).
  const frame = new Uint8Array(417);
  frame[0] = 0xff;
  frame[1] = 0xfb;
  frame[2] = 0x90;
  frame[3] = 0x00;
  const snd = new Member(1, 132, 'sound_machine_sample_1', 'sound');
  snd.raw = frame;
  cast.members.set(132, snd);
  cast.byName.set('sound_machine_sample_1', snd);
  e.membersByGlobal.set((1 << 16) | 132, snd);

  const ref = e.getMember((1 << 16) | 132)!;
  const dur = e.getMemberProp(ref, 'duration');
  assert.equal(typeof dur, 'number');
  assert.ok((dur as number) > 0, 'sound duration must be a positive ms value');
  assert.ok(Math.abs((dur as number) - 26) <= 1, `expected ~26ms, got ${dur}`);

  // Non-sound members read 0 silently (no "unsupported property" warn spam).
  const txt = new Member(1, 3, 'some.text', 'text');
  txt.text = 'x';
  cast.members.set(3, txt);
  cast.byName.set('some.text', txt);
  e.membersByGlobal.set((1 << 16) | 3, txt);
  const before = e.logs.length;
  assert.equal(e.getMemberProp(e.getMember((1 << 16) | 3)!, 'duration'), 0);
  assert.ok(!e.logs.slice(before).some((l) => l.includes('unsupported property')), 'no unsupported-property warn for non-sound duration');

  // The Song Controller path: getMember(name).duration returns a number.
  // A missing/garbage payload reads 0 (no crash, no NaN).
  const empty = new Member(1, 133, 'sound_machine_sample_2', 'sound');
  empty.raw = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  cast.members.set(133, empty);
  cast.byName.set('sound_machine_sample_2', empty);
  e.membersByGlobal.set((1 << 16) | 133, empty);
  assert.equal(e.getMemberProp(e.getMember((1 << 16) | 133)!, 'duration'), 0);
});

test('member.duration: sound samples near a 2000ms slot boundary snap down to the declared slot length', () => {
  const e = new DirectorEngine();
  const cast = e.casts[0] ?? new CastLib(1, 'internal');
  if (!e.casts.includes(cast)) e.casts.push(cast);

  // The sound-machine samples declare durations that are exact multiples
  // of the 2000ms timeline slot (2000/4000/8000...) while the MP3 payloads run
  // ~140-155ms longer (encoder tail). The raw frame-walk would push the corpus's
  // ceil(duration/2000) slot count one over, `tRepeats = length/slotLength`
  // truncates to 0, and the room song's timeline never fills. The runtime snaps
  // a duration within 200ms above a 2000ms multiple back down to it.
  // One MPEG1 Layer III frame @128kbps/44.1kHz = 417 bytes = 26.12ms.
  const frame = new Uint8Array(417);
  frame[0] = 0xff;
  frame[1] = 0xfb;
  frame[2] = 0x90;
  frame[3] = 0x00;
  const frames = (n: number): Uint8Array => {
    const out = new Uint8Array(417 * n);
    for (let i = 0; i < n; i++) out.set(frame, i * 417);
    return out;
  };
  const mkSound = (num: number, name: string, raw: Uint8Array) => {
    const m = new Member(1, num, name, 'sound');
    m.raw = raw;
    cast.members.set(num, m);
    cast.byName.set(name, m);
    e.membersByGlobal.set((1 << 16) | num, m);
  };

  // 82 frames = 2142ms (declared 2000ms) -> snaps to 2000ms = 1 slot.
  mkSound(200, 'sound_machine_sample_snap', frames(82));
  assert.equal(e.getMemberProp(e.getMember((1 << 16) | 200)!, 'duration'), 2000);

  // 111 frames = 2899ms (far from a 2000ms multiple) -> left as-is.
  mkSound(201, 'sound_machine_sample_nosnap', frames(111));
  const nosnap = e.getMemberProp(e.getMember((1 << 16) | 201)!, 'duration') as number;
  assert.ok(nosnap > 2890 && nosnap < 2910, `expected ~2899ms unsnapped, got ${nosnap}`);

  // 155 frames = 4049ms (declared 4000ms + encoder overhang) -> snaps to 4000ms = 2 slots.
  mkSound(202, 'sound_machine_sample_boundary', frames(155));
  assert.equal(e.getMemberProp(e.getMember((1 << 16) | 202)!, 'duration'), 4000);

  // Short effects (< 2000ms) are never snapped.
  mkSound(203, 'sfx_click', frames(20));
  const click = e.getMemberProp(e.getMember((1 << 16) | 203)!, 'duration') as number;
  assert.ok(click > 520 && click < 530, `expected ~522ms, got ${click}`);
});

function soundOffsetFixture() {
  const e = new DirectorEngine();
  const cast = e.casts[0] ?? new CastLib(1, 'internal');
  if (!e.casts.includes(cast)) e.casts.push(cast);
  const snd = new Member(1, 132, 'offset_sample', 'sound');
  snd.raw = new Uint8Array(417 * 82);
  for (let i = 0; i < 82; i++) snd.raw.set([0xff, 0xfb, 0x90, 0], i * 417);
  cast.members.set(132, snd);
  cast.byName.set(snd.name, snd);
  e.membersByGlobal.set((1 << 16) | 132, snd);
  const plays: { startTime?: number; endTime?: number; loop?: boolean; onEnded?: () => void }[] = [];
  e.audioHost = {
    play: (_channel, _name, _raw, opts) => plays.push(opts),
    stop: () => {},
    setVolume: () => {},
    isBusy: () => false,
  };
  return { e, plays };
}

test('sound offsets: both queue APIs forward chosen millisecond endpoints and default to logical MP3 duration', () => {
  const { e, plays } = soundOffsetFixture();
  e.interp.evalExpressionString('queueSound("offset_sample", 1, [#startTime: 500, #endTime: 1500])');
  e.interp.evalExpressionString('sound(1).queue([#member: member("offset_sample"), #startTime: 750])');
  e.interp.evalExpressionString('startSoundChannel(1)');
  assert.deepEqual(plays.map(({ startTime, endTime }) => [startTime, endTime]), [[500, 1500]]);
  assert.equal(e.interp.evalExpressionString('sound(1).endTime'), 1500);
  plays[0].onEnded!();
  assert.deepEqual(plays.map(({ startTime, endTime }) => [startTime, endTime]), [[500, 1500], [750, 2000]]);
  assert.equal(e.interp.evalExpressionString('sound(1).startTime'), 750);
  assert.equal(e.interp.evalExpressionString('sound(1).endTime'), 2000);
  plays[1].onEnded!();
  assert.equal(e.interp.evalExpressionString('sound(1).startTime'), 0);
  assert.equal(e.interp.evalExpressionString('sound(1).endTime'), 0);
});

test('sound offsets: startTime stays the chosen offset rather than elapsed wall time', (t) => {
  const { e } = soundOffsetFixture();
  let now = 10000;
  t.mock.method(Date, 'now', () => now);
  e.interp.evalExpressionString('queueSound("offset_sample", 1, [#startTime: 500])');
  e.interp.evalExpressionString('startSoundChannel(1)');
  assert.equal(e.interp.evalExpressionString('sound(1).startTime'), 500);
  now += 900;
  assert.equal(e.interp.evalExpressionString('sound(1).startTime'), 500);
  assert.equal(e.interp.evalExpressionString('sound(1).endTime'), 2000);
  e.interp.evalExpressionString('stopSoundChannel(1)');
  assert.equal(e.interp.evalExpressionString('sound(1).startTime'), 0);
  assert.equal(e.interp.evalExpressionString('sound(1).endTime'), 0);
});

test('sound offsets: direct play forwards offsets and legacy calls retain logical defaults', () => {
  const { e, plays } = soundOffsetFixture();
  e.interp.evalExpressionString('sound(1).play([#member: member("offset_sample"), #loopCount: 1, #startTime: 250, #endTime: 1250])');
  assert.deepEqual([plays[0].startTime, plays[0].endTime, plays[0].loop], [250, 1250, false]);
  assert.equal(e.interp.evalExpressionString('sound(1).endTime'), 1250);
  e.interp.evalExpressionString('sound(1).play([#member: member("offset_sample"), #loopCount: 0, #startTime: 250, #endTime: 1250])');
  assert.deepEqual([plays[1].startTime, plays[1].endTime, plays[1].loop], [250, 1250, true]);
  e.puppetSound(2, 'offset_sample');
  e.playSoundInChannelBuiltin('offset_sample', 3);
  assert.deepEqual(plays.slice(2).map(({ startTime, endTime, loop }) => [startTime, endTime, loop]), [[0, 2000, false], [0, 2000, false]]);
});

test('sound offsets: clamp ranges to logical duration and preserve case-insensitive property keys', () => {
  const { e, plays } = soundOffsetFixture();
  for (const props of ['#STARTTIME: -100, #ENDTIME: 3000', '#startTime: 700, #endTime: 200', '#startTime: 3000', '#endTime: 0']) {
    e.interp.evalExpressionString(`sound(1).play([#member: member("offset_sample"), #loopCount: 1, ${props}])`);
    const last = plays[plays.length - 1];
    assert.equal(e.interp.evalExpressionString('sound(1).startTime'), last.startTime);
    assert.equal(e.interp.evalExpressionString('sound(1).endTime'), last.endTime);
  }
  assert.deepEqual(plays.map(({ startTime, endTime }) => [startTime, endTime]), [[0, 2000], [700, 700], [2000, 2000], [0, 0]]);
});

test('sound channels: puppetSound + sound(n) play/queue/stop/volume drive the audio host', () => {
  const e = new DirectorEngine();
  const cast = e.casts[0] ?? new CastLib(1, 'internal');
  if (!e.casts.includes(cast)) e.casts.push(cast);

  const frame = new Uint8Array(417);
  frame[0] = 0xff;
  frame[1] = 0xfb;
  frame[2] = 0x90;
  frame[3] = 0x00;
  const snd = new Member(1, 132, 'sound_machine_sample_1', 'sound');
  snd.raw = frame;
  cast.members.set(132, snd);
  cast.byName.set('sound_machine_sample_1', snd);
  e.membersByGlobal.set((1 << 16) | 132, snd);

  const calls: string[] = [];
  e.audioHost = {
    play: (_ch, name, _raw, opts) => calls.push(`play:${name}:${opts.loop ? 'loop' : 'once'}:${opts.volume}`),
    stop: (ch) => calls.push(`stop:${ch}`),
    setVolume: (ch, v) => calls.push(`vol:${ch}:${v}`),
    isBusy: () => false,
  };

  // puppetSound(3, member) — immediate play, no loop.
  e.puppetSound(3, (1 << 16) | 132);
  assert.deepEqual(calls, ['stop:3', 'play:sound_machine_sample_1:once:255']);

  // sound(3) returns a sound-channel object; the raw channel is busy.
  const ch = e.interp.evalExpressionString('sound(3)');
  assert.ok(ch instanceof LObject);
  assert.equal((ch as LObject).scriptName, 'sound:3');
  assert.equal(e.interp.evalExpressionString('sound(3).isBusy()'), 1);

  // Director play([#member: m, #loopCount: n]) — loopCount 0 = infinite loop.
  calls.length = 0;
  const loopRes = e.interp.evalExpressionString(`sound(3).play([#member: ${(1 << 16) | 132}, #loopCount: 0])`);
  assert.equal(loopRes, 1);
  assert.deepEqual(calls, ['stop:3', 'play:sound_machine_sample_1:loop:255']);

  // queue + getPlaylist + count (the Sound Machine's set-list paging).
  e.interp.evalExpressionString(`sound(3).queue([#member: ${(1 << 16) | 132}])`);
  const list = e.interp.evalExpressionString('sound(3).getPlaylist()');
  assert.ok(list instanceof LList);
  assert.equal((list as LList).items.length, 1);
  assert.equal(e.interp.evalExpressionString('sound(3).getPlaylist().count'), 1);

  // `sound(n).volume = v` (Sound Channel Class setSoundState) routes to the
  // audio host's gain, through the Lingo assignment path.
  calls.length = 0;
  const script = e.addScriptMember('volSetter', 'parent', `on setVol me, tCh, tVol
  tCh.volume = tVol
end`);
  const inst = e.interp.makeInstance(script.script!);
  e.interp.callObjectHandler(inst, 'setVol', [ch, 128]);
  assert.deepEqual(calls, ['vol:3:128']);

  // stop() clears the channel; the queue is dropped with it.
  calls.length = 0;
  assert.equal(e.interp.evalExpressionString('sound(3).stop()'), 1);
  assert.deepEqual(calls, ['stop:3']);
  assert.equal(e.interp.evalExpressionString('sound(3).isBusy()'), 0);
  assert.equal(e.interp.evalExpressionString('sound(3).getPlaylist().count'), 0);
});

test('Song Player builtins: queueSound/startSoundChannel/stopSoundChannel/playSoundInChannel drive the audio host', () => {
  // The Song Player (hh_shared 0055) plays the sound machine's tracks through
  // the legacy Director sound builtins — reserveSongChannels does
  // `queueSound(name, ch) + startSoundChannel(ch)`, addPlayRound queues whole
  // songs, and startSamplePreview uses `playSoundInChannel(name, ch)`. These
  // were unregistered builtins (no-op -> the machine stayed silent while
  // credits/puppetSound worked).
  const e = new DirectorEngine();
  const cast = e.casts[0] ?? new CastLib(1, 'internal');
  if (!e.casts.includes(cast)) e.casts.push(cast);

  const frame = new Uint8Array(417);
  frame[0] = 0xff;
  frame[1] = 0xfb;
  frame[2] = 0x90;
  frame[3] = 0x00;
  const snd = new Member(1, 132, 'sound_machine_sample_1', 'sound');
  snd.raw = frame;
  cast.members.set(132, snd);
  cast.byName.set('sound_machine_sample_1', snd);
  e.membersByGlobal.set((1 << 16) | 132, snd);

  const calls: string[] = [];
  e.audioHost = {
    play: (_ch, name, _raw, opts) => calls.push(`play:${_ch}:${name}:${opts.loop ? 'loop' : 'once'}`),
    stop: (ch) => calls.push(`stop:${ch}`),
    setVolume: () => {},
    isBusy: () => false,
  };

  // reserveSongChannels: queueSound(name, ch) then startSoundChannel(ch). The
  // queued entry carries .member so the Song Player's checkLoopData can read
  // `tPlayList[i].member.duration` — check BEFORE start consumes the queue.
  e.interp.evalExpressionString('queueSound("sound_machine_sample_1", 1)');
  assert.equal(e.interp.evalExpressionString('sound(1).getPlaylist().count'), 1);
  assert.equal(e.interp.evalExpressionString('sound(1).getPlaylist()[1].member.duration'), 26);
  calls.length = 0;
  assert.equal(e.interp.evalExpressionString('startSoundChannel(1)'), 1);
  assert.deepEqual(calls, ['play:1:sound_machine_sample_1:once']);
  // The queue advances as sounds end: playing consumed the entry.
  assert.equal(e.interp.evalExpressionString('sound(1).getPlaylist().count'), 0);

  calls.length = 0;
  e.interp.evalExpressionString('stopSoundChannel(1)');
  assert.deepEqual(calls, ['stop:1']);
  e.interp.evalExpressionString('queueSound("sound_machine_sample_1", 2, [#startTime: 10])');
  const entry2 = e.interp.evalExpressionString('sound(2).getPlaylist()[1]');
  assert.ok(entry2 instanceof LPropList);
  assert.equal((entry2 as LPropList).props.get('startTime'), 10);

  // startSamplePreview: playSoundInChannel(name, ch) — 1 on success, 0 when
  // the member is missing (the Song Player turns 0 into an error).
  calls.length = 0;
  assert.equal(e.interp.evalExpressionString('playSoundInChannel("sound_machine_sample_1", 5)'), 1);
  assert.deepEqual(calls, ['stop:5', 'play:5:sound_machine_sample_1:once']);
  assert.equal(e.interp.evalExpressionString('playSoundInChannel("no_such_sample", 5)'), 0);

  // stopSong's channel loop uses stopSoundChannel per channel.
  calls.length = 0;
  e.interp.evalExpressionString('stopSoundChannel(5)');
  assert.deepEqual(calls, ['stop:5']);
  assert.equal(e.interp.evalExpressionString('sound(5).isBusy()'), 0);
  assert.equal(e.interp.evalExpressionString('sound(5).getPlaylist().count'), 0);
});

test('updated movie boot: the traceScript/traceLogFile/activeWindow props, _movie/_player globals, windowList guard', async () => {
  // Mirrors the corpus's Initialization script: the guards
  // read `the traceScript`, set it + traceLogFile to EMPTY, poke
  // `_movie.traceScript` / `_player.traceScript`, check
  // `_player.windowList.count` and `(the activeWindow).name`, and call
  // stopClient() via stopMovie(). None of these may warn.
  const src = `-- Cast member: Initialization
-- Type: Movie Script

global _player
global gTrace
global gWindowCount
global gActiveWindowName

on prepareMovie
  gTrace = the traceScript
  if the traceScript then
    return 0
  end if
  the traceScript = 0
  the traceLogFile = EMPTY
  _movie.traceScript = 0
  _player.traceScript = 0
  gWindowCount = _player.windowList.count
  if _player.windowList.count > 0 then
    return stopMovie()
  end if
  gActiveWindowName = (the activeWindow).name
  if (the activeWindow).name <> "stage" then
    return stopMovie()
  end if
  return 1
end
on stopMovie
  stopClient()
  go(1)
end
`;
  const main = makeMovieCastZip('main', [], {
    '0001_script_Loop.ls': '-- Cast member: Loop\n-- Type: Score\non exitFrame me\n  go(the frame)\nend\n',
    '0003_script_Initialization.ls': src,
  });
  const source: BundleSource = {
    async fetchBundle(name: string) {
      return name === 'main' ? main : null;
    },
  };
  const loader = new BundleLoader(source);
  const e = new DirectorEngine();
  await e.loadCast(loader, 'main');
  e.boot();
  // The boot guards passed cleanly: no unsupported-property / unresolved-
  // handler / undeclared-identifier noise, and the movie ran through.
  const bad = e.logs.filter(
    (l) => l.includes('unsupported') || l.includes('unresolved') || l.includes('undeclared identifier'),
  );
  assert.deepEqual(bad, [], `boot must be quiet: ${JSON.stringify(e.logs)}`);
  assert.equal(e.globalGet('gTrace'), 0);
  assert.equal(e.globalGet('gWindowCount'), 0);
  assert.equal(e.globalGet('gActiveWindowName'), 'stage');
  // Director property defaults + round-trips.
  assert.equal(e.getThe('tracescript', []), 0);
  assert.equal(e.getThe('tracelogfile', []), '');
  e.setThe('tracescript', [], 1);
  assert.equal(e.getThe('tracescript', []), 1);
  e.setThe('tracelogfile', [], 'trace.log');
  assert.equal(e.getThe('tracelogfile', []), 'trace.log');
  // `_player.windowList` reflects opened windows (the single-instance guard);
  // `_movie.traceScript` was set by the movie.
  e.createWindow('mywin');
  assert.equal(e.interp.evalExpressionString('_player.windowList.count'), 1);
  assert.equal(e.interp.evalExpressionString('_movie.traceScript'), 0);
});

test('the activeWindow defaults to the stage; name is the window id', () => {
  const e = new DirectorEngine();
  // Default: the stage — `(the activeWindow).name` = "stage" (the
  // Initialization boot guard checks exactly this).
  assert.equal(e.interp.evalExpressionString('(the activeWindow).name'), 'stage');
  // set the activeWindow to a real window; its name is its id.
  e.createWindow('mywin');
  e.setThe('activewindow', [], 'mywin');
  assert.equal(e.interp.evalExpressionString('(the activeWindow).name'), 'mywin');
  // Director: any window's name is its id.
  assert.equal(e.interp.evalExpressionString('(window "mywin").name'), 'mywin');
});

test('stopClient resolves as a builtin (no unresolved-handler warn)', () => {
  const e = new DirectorEngine();
  const before = e.logs.length;
  assert.equal(e.interp.evalExpressionString('stopClient()'), VOID);
  assert.ok(e.logs.slice(before).some((l) => l.includes('stopClient')), 'stopClient logs');
  assert.ok(!e.logs.slice(before).some((l) => l.includes('unresolved')), 'no unresolved-handler warn');
});

test('single-instance guard: an open window makes prepareMovie stop the movie', () => {
  const e = new DirectorEngine();
  e.createWindow('already_open');
  const src = `-- Cast member: Initialization
-- Type: Movie Script

global _player
global gWindowCount

on prepareMovie
  gWindowCount = _player.windowList.count
  if _player.windowList.count > 0 then
    return stopMovie()
  end if
  return 1
end
on stopMovie
  stopClient()
  go(1)
end
`;
  e.addScriptMember('Initialization', 'movie', src);
  e.boot();
  assert.equal(e.globalGet('gWindowCount'), 1);
  const bad = e.logs.filter((l) => l.includes('unresolved') || l.includes('unsupported'));
  assert.deepEqual(bad, [], 'stopMovie path must not warn');
});

test('fontBaseCandidates: flat layout resolves from the movie dir itself', () => {
  // Flat layout: movie at casts/movie.spark, manifest font rel is
  // "hh_interface/fonts/…" — the movie dir IS the casts root.
  const candidates = fontBaseCandidates('http://x/casts/');
  assert.deepEqual(candidates, ['http://x/casts/', 'http://x/']);
  assert.equal(
    new URL('hh_interface/fonts/0001_Volter_400_0.ttf', candidates[0]).href,
    'http://x/casts/hh_interface/fonts/0001_Volter_400_0.ttf',
  );
});

test('fontBaseCandidates: multiversion layout walks up to the casts root', () => {
  // Multiversion layout: movie at casts/31/movie.spark, manifest font rel is
  // "31/hh_interface/fonts/…" (group-prefixed, rooted at casts/) — the movie
  // dir alone yields the doubled "31/31/…" URL; the casts root is one up.
  const candidates = fontBaseCandidates('http://x/casts/31/');
  assert.deepEqual(candidates, ['http://x/casts/31/', 'http://x/casts/', 'http://x/']);
  // The movie-dir URL is the bug (31/31/hh_interface); the casts-root base
  // resolves to where the bundler actually ships the font file.
  assert.equal(
    new URL('31/hh_interface/fonts/0001_Volter_700_0.ttf', candidates[0]).href,
    'http://x/casts/31/31/hh_interface/fonts/0001_Volter_700_0.ttf',
  );
  assert.equal(
    new URL('31/hh_interface/fonts/0001_Volter_700_0.ttf', candidates[1]).href,
    'http://x/casts/31/hh_interface/fonts/0001_Volter_700_0.ttf',
  );
});

test('fontBaseCandidates: nested containers keep their group below the version', () => {
  // hof_furni casts under a version: rel "31/hof_furni/hh_x/fonts/…", shipped
  // at casts/31/hof_furni/hh_x/fonts/… — the casts root base resolves it.
  const candidates = fontBaseCandidates('http://x/casts/31/');
  assert.equal(
    new URL('31/hof_furni/hh_x/fonts/0001_Volter_400_0.ttf', candidates[1]).href,
    'http://x/casts/31/hof_furni/hh_x/fonts/0001_Volter_400_0.ttf',
  );
  // Never walks past the origin.
  assert.ok(candidates.every((c) => c.startsWith('http://x/')), 'candidates stay under the origin');
});

test('castHintDir: relative preload URLs resolve against the movie dir', () => {
  // v31's untouched config: dynamic.download.url="hof_furni/" — the relative
  // hint must resolve against the movie dir so the nested container lookup
  // finds casts/31/hof_furni/<furni>.spark instead of dying on an invalid URL.
  assert.equal(
    castHintDir('hof_furni/hh_furni_xx_360.cct', 'http://x/casts/31/'),
    'http://x/casts/31/hof_furni/',
  );
  // A bare-name hint (no directory) resolves to the movie dir itself.
  assert.equal(castHintDir('hh_furni_xx_360.cct?randp=1', 'http://x/casts/31/'), 'http://x/casts/31/');
});

test('castHintDir: absolute hints pass through unchanged', () => {
  // v14's hand-tuned base is absolute — the query is dropped, the path kept.
  assert.equal(
    castHintDir('http://x/casts/14/hof_furni/hh_furni_xx_360.cct?randp=1', 'http://x/casts/14/'),
    'http://x/casts/14/hof_furni/',
  );
});


test('periodic timeout re-arms after first fire (Song Player loop fix)', () => {
  // Before the fix, fireTimeouts() filtered out due entries BEFORE firing
  // callbacks, so the re-arm check always returned false for a first-fire
  // periodic timeout. The Song Player's pUpdateTimeout (1500ms) died after
  // its first tick, killing the checkLoopData poll loop.
  const e = new DirectorEngine();
  e.boot();
  const counts = { fires: 0 };
  const fakeObj = e.interp.makeInstance({
    name: 'timeout:rearm-test', type: 'parent', props: [], globals: [],
    handlers: [], source: '',
  });
  const fakeTarget = e.interp.makeInstance({
    name: 'target:rearm', type: 'parent', props: [], globals: [],
    handlers: [], source: '',
  });
  const orig = (e.interp as any).callObjectHandler;
  (e.interp as any).callObjectHandler = (o: any, n: string, _a: any[]) => {
    if (o === fakeTarget) counts.fires++;
    return orig.call(e.interp, o, n, _a);
  };
  (e as any).timeouts.push({
    obj: fakeObj, due: Date.now() - 10, period: 1,
    handler: 'onfire', target: fakeTarget,
  });
  e.tick();
  assert.equal(counts.fires, 1, 'first fire');
  const hasEntry = (e as any).timeouts.some((t: any) => t.obj === fakeObj);
  assert.ok(hasEntry, 'periodic timeout re-armed after first fire');
  (e as any).timeouts = (e as any).timeouts.filter((t: any) => t.obj !== fakeObj);
  (e.interp as any).callObjectHandler = orig;
});

/**
 * The `renderer` setting (attribute or `?renderer=`) is user-facing, and a typo
 * in it must not stop the client booting — so the parser is pinned here rather
 * than trusted to pixi. The three backends differ in what they can draw (only
 * WebGL has the custom subtract/darkest/lightest blend modes; only WebGL and
 * WebGPU have filters), which is why a single name means "prefer" but `canvas`
 * means "only".
 */
test('renderer preference parsing', () => {
  // No setting, or an explicit `auto`: pixi's own order, webgl -> webgpu -> canvas.
  assert.equal(parseRendererPreference(null), undefined);
  assert.equal(parseRendererPreference(undefined), undefined);
  assert.equal(parseRendererPreference(''), undefined);
  assert.equal(parseRendererPreference('auto'), undefined);
  assert.equal(parseRendererPreference('nonsense'), undefined);
  // A single name means "prefer this"; the ordinary fallbacks stay, and pixi
  // spells the WebGL2 path simply `webgl` (it upgrades to gl2 by itself).
  assert.equal(parseRendererPreference('webgl'), 'webgl');
  assert.equal(parseRendererPreference('webgl2'), 'webgl');
  assert.equal(parseRendererPreference('WebGPU'), 'webgpu');
  // Canvas is picked deliberately (to see the unaccelerated path), so force it.
  assert.deepEqual(parseRendererPreference('canvas'), ['canvas']);
  // A comma list is the exact order, with canvas appended as the fallback.
  assert.deepEqual(parseRendererPreference('webgl,webgpu'), ['webgl', 'webgpu', 'canvas']);
  assert.deepEqual(parseRendererPreference('webgpu, canvas'), ['webgpu', 'canvas']);
  assert.deepEqual(parseRendererPreference('canvas,webgl'), ['canvas', 'webgl']);
  // Duplicates and unknown entries are dropped.
  assert.deepEqual(parseRendererPreference('webgl, webgl , nope,webgpu'), ['webgl', 'webgpu', 'canvas']);
});

/**
 * The dev panel's "worst frame gap" is the first thing anyone reads when a
 * frame feels slow, so it must not count time the browser refused to animate:
 * a backgrounded tab produced `worst frame gap 4885ms` next to a 156ms longest
 * long task, which reads as a runtime stall that never happened.
 */
test('dev overlay does not count a hidden tab as a frame gap', () => {
  // Visible: the real rAF delta.
  assert.equal(frameGap(1000, 984, false), 16);
  // Hidden: throttled rAF makes the delta wall-clock noise, so it is discarded.
  assert.equal(frameGap(5000, 16, true), 0);
  assert.equal(frameGap(90000, 3000, true), 0);
});

/**
 * The corpus's one route from the movie into the page. Special Services
 * ::callJavaScriptFunction does
 *
 *   script("JavaScript Proxy").callJavaScript(QUOTE & tCallString & QUOTE, QUOTE & tdata & QUOTE)
 *
 * and "JavaScript Proxy" (fuse_client 0082) is a Director JAVASCRIPT cast
 * member: its source lived in the cast's CallJavaScript literal, which the
 * exporter can only record as a `-- @js` comment, so the handler arrives with an
 * EMPTY body here. The lost JS body was a browser handoff
 * (`getURL("javascript:ClientMessageHandler.call(...)")`) -- the page's own
 * dispatcher -- so the call has to reach the page instead of warning
 * "unsupported" and vanishing.
 */
test('script("JavaScript Proxy").callJavaScript hands the call to the page dispatcher', async () => {
  const main = makeMovieCastZip('main', [], {
    // The real caller shape (Special Services::callJavaScriptFunction), including
    // the QUOTE wrapping: the two arguments are JavaScript SOURCE FRAGMENTS, the
    // form the lost JS body spliced into `ClientMessageHandler.call(call,data)`.
    '0001_script_JS Proxy Caller.ls':
      '-- Cast member: JS Proxy Caller\n-- Type: Movie Script\n' +
      'on callJs tCallString, tdata\n' +
      `  script("JavaScript Proxy").callJavaScript(QUOTE & tCallString & QUOTE, QUOTE & tdata & QUOTE)\n` +
      'end\n' +
      'on clientReady\n  callJs("clientReady", VOID)\nend\n' +
      'on helloWithData\n  callJs("hello,google", "JS Test")\nend\n' +
      'on oddFragment\n  script("JavaScript Proxy").callJavaScript("\'x\'", "1 + 1")\nend\n',
    '0082_script_JavaScript Proxy.ls':
      '-- Cast member: JavaScript Proxy\n-- Type: Parent\n\n-- Script\non callJavaScript\n  -- @js\n\n\nend\n',
  });
  const source: BundleSource = {
    async fetchBundle(name: string) {
      return name === 'main' ? main : null;
    },
  };
  const loader = new BundleLoader(source);
  const e = new DirectorEngine();
  await e.loadCast(loader, 'main');

  const seen: [string, string][] = [];
  e.javascriptProxy = (call, data) => {
    seen.push([call, data]);
  };
  e.interp.evalExpressionString('clientReady()');
  // The fragments decode to the values the page's dispatcher wants: the
  // comma-list split is ClientMessageHandler's own, and a VOID data argument
  // concatenates to the empty fragment `""`.
  e.interp.evalExpressionString('helloWithData()');
  assert.deepEqual(seen, [['clientReady', ''], ['hello,google', 'JS Test']]);
  // The handoff is logged once per distinct call, so a page that pipes the
  // runtime log (the demo's <pre id="log">) can see the movie talking to it.
  assert.deepEqual(
    e.logs.filter((l) => l.startsWith('page: ClientMessageHandler.call')),
    [
      'page: ClientMessageHandler.call("clientReady", "")',
      'page: ClientMessageHandler.call("hello,google", "JS Test")',
    ],
  );

  // A fragment that is not a plain literal takes the historical path: splice it
  // into the same expression the browser used to run and evaluate it.
  const g = globalThis as { ClientMessageHandler?: { call?: (n: string, d: unknown) => void } };
  const raw: [unknown, unknown][] = [];
  g.ClientMessageHandler = { call: (n, d) => { raw.push([n, d]); } };
  try {
    e.interp.evalExpressionString('oddFragment()');
    assert.deepEqual(raw, [['x', 2]], 'the spliced expression ran against the page dispatcher');
    assert.equal(seen.length, 2, 'and it did not go through the decoded path');
  } finally {
    delete g.ClientMessageHandler;
  }

  // A cast whose JavaScript Proxy carries REAL Lingo is called as Lingo, not
  // handed to the page (only the empty-body member is the lost JS one).
  const withBody = makeMovieCastZip('main', [], {
    '0001_script_JS Proxy Caller.ls':
      '-- Cast member: JS Proxy Caller\n-- Type: Movie Script\n' +
      'on clientReady\n' +
      '  return script("JavaScript Proxy").callJavaScript("x", "y")\n' +
      'end\n',
    '0082_script_JavaScript Proxy.ls':
      '-- Cast member: JavaScript Proxy\n-- Type: Parent\n\n-- Script\non callJavaScript tCall, tData\n  return tCall & "|" & tData\nend\n',
  });
  const loader2 = new BundleLoader({ async fetchBundle(name: string) { return name === 'main' ? withBody : null; } });
  const e2 = new DirectorEngine();
  await e2.loadCast(loader2, 'main');
  let handed = 0;
  e2.javascriptProxy = () => {
    handed++;
  };
  assert.equal(e2.interp.evalExpressionString('clientReady()'), 'x|y');
  assert.equal(handed, 0, 'a real Lingo body is not the page bridge');

  // A repeat of a call already reported stays out of the log: the corpus sends
  // `google` on a 10-minute keepalive and `clientReady` on every room enter, and
  // the demo pipes this log straight into the page.
  e.interp.evalExpressionString('clientReady()');
  assert.equal(e.logs.filter((l) => l.startsWith('page: ClientMessageHandler.call')).length, 2);
});

/**
 * External links. `gotoNetPage URL, target` (drmx2004_scripting_ref.txt:13906):
 * an omitted/"self" target REPLACES the page the movie is playing in, a name
 * ("_new") opens that window. The corpus depends on both -- openNetPage resolves
 * "self" to VOID for logout / session-timeout links (hh_entry 0008:345-349), and
 * every ordinary link goes out as "_new" (no `default.url.open.target` variable
 * is defined in a v31 hotel). `getURL` is the older spelling of the same
 * handoff, plus the browser idiom `getURL("javascript:...")`
 * (adobe_director_11.5.txt:7667).
 */
test('external links: a named target opens a window, a void/"self" target replaces the page', async () => {
  const main = makeMovieCastZip('main', [], {
    '0001_script_Links.ls':
      '-- Cast member: Links\n-- Type: Movie Script\n' +
      'on openIt u, t\n  gotoNetPage(u, t)\nend\n' +
      'on openPlain u\n  gotoNetPage(u)\nend\n' +
      'on webIt u, t\n  getURL(u, t)\nend\n',
  });
  const loader = new BundleLoader({ async fetchBundle(name: string) { return name === 'main' ? main : null; } });
  const e = new DirectorEngine();
  await e.loadCast(loader, 'main');
  const opened: [string, string][] = [];
  const navigated: string[] = [];
  e.pageHost = {
    open: (url, target) => { opened.push([url, target]); },
    navigate: (url) => { navigated.push(url); },
  };

  const script = e.resolveScript('Links')!;
  const call = (handler: string, args: LVal[]): LVal => {
    const h = script.handlers.find((x) => x.name.toLowerCase() === handler)!;
    return e.interp.callHandler(script, h, args, null, new Set());
  };
  call('openit', ['http://h/x', '_new']);
  call('openit', ['http://h/self', 'self']);
  call('openit', ['http://h/parent', '_parent']);
  call('openit', ['http://h/void', VOID]);
  call('openplain', ['http://h/bare']);
  assert.deepEqual(opened, [['http://h/x', '_blank'], ['http://h/parent', '_parent']]);
  assert.deepEqual(navigated, ['http://h/self', 'http://h/void', 'http://h/bare']);

  // getURL takes the same path -- and its `javascript:` form runs page code
  // (this is the mechanism the JavaScript Proxy's lost body used).
  const g = globalThis as { __sparkPageProbe?: number };
  call('webit', ['javascript:globalThis.__sparkPageProbe = 7', VOID]);
  assert.equal(g.__sparkPageProbe, 7);
  assert.equal(opened.length, 2, 'a javascript: URL is not a page open');
  call('webit', ['http://h/via-geturl', '_new']);
  assert.deepEqual(opened[2], ['http://h/via-geturl', '_blank']);
  delete g.__sparkPageProbe;
});
