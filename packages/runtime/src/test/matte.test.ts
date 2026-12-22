import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyMaskAlpha, bakeEdgeBackground, bakeInputsForImage, bakeModeForInk, bakeSurface, blendFilterMode, blendModeForInk, inkUsesPixelHitTest, setMatteIdentityFill, DARKEST_BLEND_MODE, LIGHTEST_BLEND_MODE, matteRegionMask, PASS_THROUGH_BLEND_MODE, REVERSE_BLEND_MODE, spritePixelHitTest, SUBTRACT_BLEND_MODE, SUBTRACT_WRAP_BLEND_MODE, tintSpriteBackground, tintSpriteDarken, NOT_REVERSE_BLEND_MODE, DUOTONE_RAMP_DARK_SAT, DUOTONE_RAMP_DARK_VALUE, DUOTONE_RAMP_HUE_TRIM, DUOTONE_RAMP_LIGHT_SAT, DUOTONE_RAMP_LIGHT_VALUE, DUOTONE_RAMP_STEEPNESS, duotoneRampEnds, duotoneRampRgb, boostSaturation, hsvToRgbBytes, rgbHueDegrees, rgbSaturation, rgbValue } from '../stage/matte.js';

/** The band art the ink-6 ramp was calibrated against (a flat `#005500`). */
const BAND_ART = 0x005500;

/** Build an RGBA buffer; fill(x, y, r, g, b, a) default opaque white. */
function makeImage(width: number, height: number): { data: Uint8ClampedArray; fill: (x: number, y: number, r: number, g: number, b: number, a?: number) => void } {
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  const fill = (x: number, y: number, r: number, g: number, b: number, a = 255): void => {
    const i = (y * width + x) * 4;
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = a;
  };
  return { data, fill };
}

function alphaAt(data: Uint8ClampedArray, width: number, x: number, y: number): number {
  return data[(y * width + x) * 4 + 3];
}

test('bakeSurface reuses a destination with identical pixels and changed flags', () => {
  const { data, fill } = makeImage(6, 6);
  fill(2, 2, 64, 96, 128);
  fill(3, 3, 0, 0, 0);
  fill(4, 4, 128, 128, 128, 100);
  const original = data.slice();
  const destination = new Uint8ClampedArray(data.length);
  const modes = [null, 'matte', 'matteIdentity', 'backgroundTransparent', 'key', 'notGhost'] as const;
  const palette = [[255, 255, 255], [64, 96, 128]];
  const indices = new Uint8Array(36);
  indices[14] = 1;
  for (const mode of modes) {
    for (const ink of [0, 8, 36, 39, 41]) {
      for (const tint of [null, 0, 0xff8800]) {
        for (const duotone of [null, { fg: 0x003300, bg: 0x88ff88 }]) {
          const args = [data, 6, 6, mode, tint, undefined, ink, 0, palette, null, duotone, indices] as const;
          const expected = bakeSurface(...args);
          destination.fill(123);
          const actual = bakeSurface(...args, destination);
          assert.strictEqual(actual.pixels, destination);
          assert.deepEqual(actual, expected, `${mode}/${ink}/${tint}/${duotone !== null}`);
          assert.deepEqual(data, original);
        }
      }
    }
  }
});

test('bakeSurface reused destinations reset short input tails and preserve source views', () => {
  const destination = new Uint8ClampedArray(16).fill(255);
  for (const src of [new Uint8Array([1, 2, 3, 4]), new Uint8ClampedArray([5, 6, 7, 8]), new Uint8Array(0)]) {
    const expected = bakeSurface(src, 2, 2, null, null);
    const actual = bakeSurface(src, 2, 2, null, null, undefined, 0, 0, undefined, null, null, null, destination);
    assert.strictEqual(actual.pixels, destination);
    assert.deepEqual(actual, expected);
  }
  const oversized = new Uint8Array(24).fill(71);
  assert.deepEqual(
    bakeSurface(oversized, 2, 2, null, null, undefined, 0, 0, undefined, null, null, null, destination),
    bakeSurface(oversized, 2, 2, null, null),
  );
});

test('bakeSurface does not reuse mismatched or source-aliasing destinations', () => {
  const backing = new Uint8ClampedArray(32).fill(255);
  const src = backing.subarray(0, 16);
  for (const destination of [src, backing.subarray(4, 20), new Uint8ClampedArray(8), new Uint8ClampedArray(20)]) {
    const original = backing.slice();
    const expected = bakeSurface(src, 2, 2, 'key', null);
    const actual = bakeSurface(src, 2, 2, 'key', null, undefined, 36, 0, undefined, null, null, null, destination);
    assert.notStrictEqual(actual.pixels, destination);
    assert.deepEqual(actual, expected);
    assert.deepEqual(backing, original);
  }
});

test('ink 36 keys WHITE, not the member palette-0 (hh_entry_jp screen3d)', () => {
  // hh_entry_jp regression: the Entry Image Scroller warps its 2D canvas onto
  // `screen3d` through two parallelogram quads (see the copyPixels quad test in
  // engine.test.ts). The quads cover exactly the pre-baked 3D screen, so the
  // pixels the scroller leaves alone are the member's WHITE backdrop — and that
  // backdrop is what has to disappear.
  //
  // screen3d is an 8-bit member whose palette-0 is BLACK (`pal 93`, 29 entries),
  // so keying palette index 0 deleted the 3D screen the scroller had just
  // painted and left the white rectangle standing around it. Director keys the
  // SPRITE's background colour for ink 36 ("Makes all the pixels in the
  // background color of the selected sprite appear transparent",
  // adobe_director_11.5.txt:3343), white unless the movie set one — and the
  // corpus tests exactly that colour: Room_Interface_Class::validateEvent only
  // lets a click through an ink-36 bitmap sprite when
  // `tSpr.member.image.getPixel(...).hexString()` is not "#FFFFFF"
  // (hh_room/scripts/0003, ~line 801).
  const W = 6, H = 6;
  const palette = [[0, 0, 0], [255, 255, 255]]; // palette-0 black, like screen3d
  const { data, fill } = makeImage(W, H);
  fill(0, 0, 255, 255, 255); // white backdrop, keyed away
  fill(4, 0, 255, 255, 255);
  fill(5, 5, 255, 255, 255);
  for (let y = 2; y <= 4; y++) for (let x = 1; x <= 4; x++) fill(x, y, 0, 0, 0); // the painted screen
  const out = bakeSurface(data, W, H, 'key', null, undefined, 36, 0, palette);
  assert.ok(out.changed);
  assert.equal(alphaAt(out.pixels, W, 0, 0), 0, 'white backdrop keyed away');
  assert.equal(alphaAt(out.pixels, W, 4, 0), 0, 'white backdrop above the screen keyed away');
  assert.equal(alphaAt(out.pixels, W, 5, 5), 0, 'white corner keyed away');
  assert.equal(alphaAt(out.pixels, W, 2, 3), 255, 'palette-0 BLACK screen survives');
  // An explicit sprite background colour (`[#bgColor: ...]`, `sprite.bgColor =
  // rgb(...)`) replaces the white default — the blob-cache key follows it too.
  // It is a COLOUR rule about the sprite and nothing else: art that already has
  // its own background for the ink to key keeps it, so no second key may be
  // invented for it (keying the artwork's white as well is what made black art
  // vanish on the wall items being placed — the inherited bgColor keyed one
  // colour and the invented one keyed another).
  const colored = bakeSurface(data, W, H, 'key', null, 0x0000ff, 36, 0, palette);
  assert.equal(alphaAt(colored.pixels, W, 0, 0), 255, 'white survives when the sprite bgColor is not white');
  assert.equal(alphaAt(colored.pixels, W, 2, 3), 255, 'the portrait art survives');
});

test('image-path bakeSurface keeps the no-palette heuristic for backgroundTransparent', () => {
  // Ink 0 painted images with near-white corners use the backgroundTransparent
  // heuristic (no palette) — forwarding palette-0 there would key the whole
  // image transparent when palette-0 is white and the art is white glyphs.
  const W = 8, H = 8;
  const palette = [[255, 255, 255]]; // palette-0 white
  const { data, fill } = makeImage(W, H);
  for (let y = 2; y <= 4; y++) for (let x = 2; x <= 5; x++) fill(x, y, 0, 0, 0); // dark content block
  const out = bakeSurface(data, W, H, 'backgroundTransparent', null, undefined, 0, 0, palette);
  assert.ok(out.changed);
  assert.equal(alphaAt(out.pixels, W, 0, 0), 0, 'near-white corner removed');
  assert.equal(alphaAt(out.pixels, W, 3, 3), 255, 'dark content survives');
});

test('matte ink (8): white background flood-filled, interior white detail survives', () => {
  // 8x8 white backdrop with a 2x2 blue blob; a white "highlight" pixel sits
  // INSIDE the blob, sealed off by blue on all sides. The magic-wand flood
  // fill must remove the outer white but keep the interior white.
  const { data, fill } = makeImage(8, 8);
  for (let y = 2; y <= 5; y++) {
    for (let x = 2; x <= 5; x++) fill(x, y, 0, 0, 255); // blue blob
  }
  fill(3, 3, 255, 255, 255); // white highlight, surrounded by blue
  const changed = bakeEdgeBackground(data, 8, 8, 'matte');
  assert.ok(changed, 'background must be baked');
  // corners + outer white -> transparent
  assert.equal(alphaAt(data, 8, 0, 0), 0);
  assert.equal(alphaAt(data, 8, 7, 0), 0);
  assert.equal(alphaAt(data, 8, 7, 7), 0);
  assert.equal(alphaAt(data, 8, 4, 0), 0, 'top edge white removed');
  assert.equal(alphaAt(data, 8, 0, 4), 0, 'left edge white removed');
  // blob stays opaque
  assert.equal(alphaAt(data, 8, 2, 2), 255);
  assert.equal(alphaAt(data, 8, 5, 5), 255);
  // the sealed interior white highlight SURVIVES (magic-wand, not key)
  assert.equal(alphaAt(data, 8, 3, 3), 255, 'interior white must not be removed');
});

test('background transparent ink (36): near-white backdrop removed with tolerance 24', () => {
  const { data, fill } = makeImage(8, 8);
  // near-white (245) background with a 3x3 dark content blob (>= 8 content
  // pixels, matching the C++ hasOpaqueNonNearWhiteContent gate)
  for (let i = 0; i < 64; i++) {
    data[i * 4] = 245;
    data[i * 4 + 1] = 245;
    data[i * 4 + 2] = 248;
  }
  for (let y = 3; y <= 5; y++) {
    for (let x = 3; x <= 5; x++) fill(x, y, 20, 60, 120);
  }
  const changed = bakeEdgeBackground(data, 8, 8, 'backgroundTransparent');
  assert.ok(changed);
  assert.equal(alphaAt(data, 8, 0, 0), 0, 'near-white corner removed');
  assert.equal(alphaAt(data, 8, 7, 2), 0, 'near-white edge removed');
  assert.equal(alphaAt(data, 8, 4, 4), 255, 'content pixel survives');
});

test('background transparent (36) with art bleeding to the bottom edge (garden-style)', () => {
  // A garden scene: white sky on top, green/gray art reaches the bottom edge
  // and one corner — the C++ corner/75%-edge gates reject it, leaving a white
  // box. The edge-connected flood fill only removes the connected white sky;
  // interior white detail (cloud puff in the art) must survive.
  const { data, fill } = makeImage(8, 8);
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 8; x++) fill(x, y, 255, 255, 255); // white sky
  }
  for (let y = 4; y < 8; y++) {
    for (let x = 0; x < 8; x++) fill(x, y, 40, 90, 30); // dark garden art
  }
  fill(2, 5, 255, 255, 255); // interior white highlight, surrounded by art
  const changed = bakeEdgeBackground(data, 8, 8, 'backgroundTransparent');
  assert.ok(changed, 'white sky must be baked away');
  assert.equal(alphaAt(data, 8, 0, 0), 0, 'sky corner removed');
  assert.equal(alphaAt(data, 8, 4, 1), 0, 'sky edge removed');
  assert.equal(alphaAt(data, 8, 0, 7), 255, 'art reaching the bottom edge stays');
  assert.equal(alphaAt(data, 8, 2, 5), 255, 'interior white highlight survives (magic wand)');
});

test('background transparent (36) rejected when nothing near-white touches an edge', () => {
  const { data, fill } = makeImage(6, 6);
  for (let y = 0; y < 6; y++) {
    for (let x = 0; x < 6; x++) fill(x, y, 40, 60, 80); // dark all over
  }
  fill(2, 2, 255, 255, 255); // a white patch in the middle, not touching edges
  const before = data.slice();
  const changed = bakeEdgeBackground(data, 6, 6, 'backgroundTransparent');
  assert.equal(changed, false, 'no near-white edge -> no background to remove');
  assert.deepEqual(data, before);
});

test('transparent ink (1): exact-white key removes white even inside the art', () => {
  const { data, fill } = makeImage(5, 5);
  fill(2, 2, 0, 0, 255); // blue center
  fill(2, 1, 255, 255, 255); // white pixel above it (interior, surrounded by white)
  const changed = bakeEdgeBackground(data, 5, 5, 'key');
  assert.ok(changed);
  assert.equal(alphaAt(data, 5, 0, 0), 0);
  assert.equal(alphaAt(data, 5, 2, 1), 0, 'key mode removes ALL white, even interior');
  assert.equal(alphaAt(data, 5, 2, 2), 255);
});

test('key ink (1/36) still blanket-keys white on a transparent-bordered canvas (avatar regression)', () => {
  // The avatar canvas is a 32-bit image with a TRANSPARENT border (the drawn
  // body never reaches the edges) but the indexed body parts paste OPAQUE
  // white backgrounds onto it, so the interior is white-filled around the
  // colored art. The ink-36 key must remove that white — the reference renderer
  // color-keys against sprite bgColor (white default) EVEN for 32-bit alpha
  // bitmaps ("plain 32-bit-with-alpha members still need the key so ink 36 can
  // actually do its job"). A transparent border is NOT a reason to skip the key
  // — doing so leaves the white box around every avatar in a room.
  const { data, fill } = makeImage(9, 9);
  for (let y = 0; y < 9; y++) {
    for (let x = 0; x < 9; x++) fill(x, y, 255, 255, 255, 0); // transparent border
  }
  // opaque white fill block (the body part's pasted background), interior,
  // with a colored body pixel inside it
  for (let y = 2; y <= 6; y++) {
    for (let x = 2; x <= 6; x++) fill(x, y, 255, 255, 255);
  }
  fill(4, 4, 40, 90, 180); // avatar body pixel
  const changed = bakeEdgeBackground(data, 9, 9, 'key');
  assert.ok(changed, 'white fill must be keyed even with a transparent border');
  assert.equal(alphaAt(data, 9, 3, 3), 0, 'white fill pixel keyed to transparent');
  assert.equal(alphaAt(data, 9, 4, 4), 255, 'colored body pixel survives');
  assert.equal(alphaAt(data, 9, 0, 0), 0, 'transparent border untouched');
});

test('no matte when edges disagree (no 75% dominant color) -> bake is a no-op', () => {
  // 4x4 border: 4 red (top), 4 green (bottom), 2 blue (left), 2 yellow (right)
  // = 12 edge pixels, none reaching 75%; interior all dark. No white anywhere,
  // so the white-edge short-circuit can't fire either.
  const { data, fill } = makeImage(4, 4);
  fill(0, 0, 255, 0, 0);
  fill(1, 0, 255, 0, 0);
  fill(2, 0, 255, 0, 0);
  fill(3, 0, 255, 0, 0); // top red
  fill(0, 3, 0, 255, 0);
  fill(1, 3, 0, 255, 0);
  fill(2, 3, 0, 255, 0);
  fill(3, 3, 0, 255, 0); // bottom green
  fill(0, 1, 0, 0, 255);
  fill(0, 2, 0, 0, 255); // left blue
  fill(3, 1, 255, 255, 0);
  fill(3, 2, 255, 255, 0); // right yellow
  fill(1, 1, 10, 10, 10);
  fill(2, 1, 10, 10, 10);
  fill(1, 2, 10, 10, 10);
  fill(2, 2, 10, 10, 10);
  const before = data.slice();
  const changed = bakeEdgeBackground(data, 4, 4, 'matte');
  assert.equal(changed, false, 'no dominant edge color -> nothing baked');
  assert.deepEqual(data, before, 'pixels untouched');
});

test('matte on a fully-white image removes it (C++ white-edge short-circuit)', () => {
  // resolveRgbFloodFillMatte returns {white, 0} the moment any opaque edge
  // pixel is pure white — no uniform-image guard on that path (the reference
  // implementation's behavior). An all-white sprite under matte ink is fully
  // transparent.
  const { data } = makeImage(3, 3); // all white
  const changed = bakeEdgeBackground(data, 3, 3, 'matte');
  assert.equal(changed, true);
  assert.equal(alphaAt(data, 3, 0, 0), 0);
  assert.equal(alphaAt(data, 3, 1, 1), 0);
});

test('matte keys a white fill sliver on a non-white-cornered composed buffer (U124 navigator corners)', () => {
  // The image() builtin fills fresh 8-bit group buffers with palette index 0
  // (white). The navigator info-area's art covers the top/left but not the
  // bottom-right corner, so the white FILL shows there. p00 is teal (not
  // white) and the corners aren't all white, so neither the top-left nor the
  // whiteEdgeDominates gate fires — only the U124 gate (any exact-white edge
  // pixel + real content) resolves the matte, and the edge-connected flood
  // keys the sliver while teal art and enclosed white survive.
  const W = 8, H = 8;
  const { data, fill } = makeImage(W, H); // opaque white default = the fill
  for (let y = 0; y < 5; y++) for (let x = 0; x < W; x++) fill(x, y, 0, 100, 160); // teal top band
  for (let y = 5; y < H; y++) for (let x = 0; x < 4; x++) fill(x, y, 0, 100, 160); // teal left block
  fill(2, 2, 255, 255, 255); // white pixel sealed inside teal art — must survive
  const changed = bakeEdgeBackground(data, W, H, 'matte');
  assert.ok(changed, 'white fill sliver must be baked away');
  assert.equal(alphaAt(data, W, 7, 7), 0, 'bottom-right white fill removed');
  assert.equal(alphaAt(data, W, 4, 7), 0, 'bottom-edge white fill removed');
  assert.equal(alphaAt(data, W, 7, 5), 0, 'right-edge white fill removed (below the teal top band)');
  assert.equal(alphaAt(data, W, 0, 0), 255, 'teal (0,0) art survives');
  assert.equal(alphaAt(data, W, 4, 4), 255, 'interior teal art survives');
  assert.equal(alphaAt(data, W, 2, 2), 255, 'enclosed white survives (edge-connected flood)');
});

test('matte with white only in the interior leaves the buffer untouched (U124 gate needs a white edge)', () => {
  const W = 8, H = 8;
  const { data, fill } = makeImage(W, H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) fill(x, y, 0, 100, 160); // teal all over
  fill(3, 3, 255, 255, 255);
  fill(4, 4, 255, 255, 255); // white only in the middle, no white on any border
  const before = data.slice();
  const changed = bakeEdgeBackground(data, W, H, 'matte');
  assert.equal(changed, false, 'no white edge pixel -> no matte, no bake');
  assert.deepEqual(data, before, 'pixels untouched');
});

test('ink -> bake mode mapping (Director id::InkMode)', () => {
  assert.equal(bakeModeForInk(1), 'key'); // transparent
  assert.equal(bakeModeForInk(8), 'matte'); // matte (clouds)
  // BACKGROUND_TRANSPARENT (36) is a BLANKET color-key, not a flood fill:
  // the reference renderer's ink-36 shader discards every pixel within
  // tolerance of the background color — enclosed whites included (the tower
  // art's enclosed whites used to survive our edge-connected flood).
  assert.equal(bakeModeForInk(36), 'key');
  assert.equal(bakeModeForInk(0), null); // copy shows the bitmap as-is
  assert.equal(bakeModeForInk(9), null); // mask uses a mask member
  // every composite ink must be baked first or its white background shows
  // through the blend (light1 / light rays are add pin on opaque white art)
  assert.equal(bakeModeForInk(32), 'matte'); // blend
  assert.equal(bakeModeForInk(33), 'matte'); // add pin
  assert.equal(bakeModeForInk(34), 'matte'); // add
  assert.equal(bakeModeForInk(35), 'matte'); // subtract pin
  // DARKEN (41): the visualizer wrapper composites a near-white pattern and
  // the sprite tints it by bgColor (multiply) at upload — the GPU must NOT
  // min against the stage, or the tinted floor blackens behind the dark stage.
  // The sprite-level matte fires too: the catalogue Spaces floor/wall preview
  // elements are ink-41 sprites whose buffers feedImage white-fills before the
  // tinted pattern is pasted — the reference renderer mattes ink-41 sprites, so
  // the edge-connected white fill must go transparent or it
  // covers the previews stacked behind it.
  assert.equal(bakeModeForInk(41), 'matte');
  assert.equal(blendModeForInk(41), 'normal');
  assert.equal(bakeModeForInk(38), 'matte'); // subtract
  assert.equal(bakeModeForInk(37), 'matte'); // lightest
  // DARKEST (39) keys the same rectangle as matte but keeps it WHITE: its blend
  // is GL MIN with RGB factors (ONE, ONE), so a black keyed rectangle would be
  // MIN'd into the room as a black box. White is the identity for MIN.
  assert.equal(bakeModeForInk(39), 'matteIdentity'); // darkest
  assert.equal(bakeModeForInk(40), 'matte'); // lighten
  assert.equal(bakeModeForInk(41), 'matte'); // darken
});

test('ink 7 (Not Ghost) indexed art: matte floods key, then non-key pixels are discarded (terrace exit mask)', () => {
  // dew_exitmaski: a black wedge (index 255) on a white field (index 0), ink 7
  // with no authored bgColor. The key falls back to the art's top-left pixel
  // (white): the matte floods the edge-connected white field, then the shader
  // discards the non-key black wedge — the clickable GOAWAY hotspot renders
  // FULLY transparent. A white pocket sealed inside the wedge survives (and is
  // the only thing Not Ghost ever shows).
  const W = 6, H = 6;
  const palette = [[255, 255, 255], [0, 0, 0]]; // 0 = white, 1 = black
  const { data, fill } = makeImage(W, H);
  const indices = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      // (0,0) is white field; a 3x3 black block sits at bottom-right with one
      // white pocket SEALED inside it (the only thing Not Ghost ever shows).
      const black = x >= 3 && y >= 3 && !(x === 4 && y === 4);
      indices[y * W + x] = black ? 1 : 0;
      fill(x, y, black ? 0 : 255, black ? 0 : 255, black ? 0 : 255);
    }
  }
  const bake = bakeEdgeBackground(data, W, H, 'notGhost', palette, indices, null);
  assert.ok(bake, 'pixels should be keyed');
  assert.equal(alphaAt(data, W, 0, 0), 0, 'white field is transparent');
  assert.equal(alphaAt(data, W, 5, 5), 0, 'black block is discarded by the shader stage');
  assert.equal(alphaAt(data, W, 3, 3), 0, 'black block is discarded by the shader stage');
  assert.equal(alphaAt(data, W, 4, 4), 255, 'enclosed white pocket survives');
});

test('ink 7 (Not Ghost) 1x1 black indexed art vanishes (terrace curtain handle)', () => {
  // dew_blend: a single black pixel at index 1, ink 7, no authored bgColor.
  // Keying the art top-left (black) floods the whole 1x1 -> fully transparent.
  const palette = [[255, 255, 255], [0, 0, 0]];
  const { data, fill } = makeImage(1, 1);
  fill(0, 0, 0, 0, 0);
  const indices = new Uint8Array([1]);
  const bake = bakeEdgeBackground(data, 1, 1, 'notGhost', palette, indices, null);
  assert.ok(bake);
  assert.equal(alphaAt(data, 1, 0, 0), 0, 'handle is invisible');
});

test('ink 7 (Not Ghost) 32-bit art blanket-keeps the authored key color', () => {
  // 32-bit (no indices) Not Ghost with an authored key: only key-colored
  // pixels survive, everything else goes transparent (reference shader).
  const W = 3, H = 1;
  const { data, fill } = makeImage(W, H);
  fill(0, 0, 0, 0, 255); // key blue
  fill(1, 0, 0, 0, 0); // black content => dropped
  fill(2, 0, 255, 0, 0); // red content => dropped
  const bake = bakeEdgeBackground(data, W, H, 'notGhost', undefined, undefined, 0x0000ff);
  assert.ok(bake);
  assert.equal(alphaAt(data, W, 0, 0), 255, 'key-colored pixel stays');
  assert.equal(alphaAt(data, W, 1, 0), 0, 'non-key pixel dropped');
  assert.equal(alphaAt(data, W, 2, 0), 0, 'non-key pixel dropped');
});

test('ink 7 (Not Ghost) 32-bit 1x1 black art with no authored bgColor keys WHITE (pool ClickArea)', () => {
  // The pool room's ClickArea elements are a 1x1 BLACK 32-bit bitmap at ink 7
  // with no authored bgColor. The reference renderer keys 32-bit ink 7 on the
  // sprite's DEFAULT bgColor (white — the Layout Parser defaults #bgColor and
  // skips
  // passing it when white), so the black pixel fails the match and is
  // discarded: an invisible click target. Keying the art's top-left (0,0)=
  // black instead blanket-kept the black pixel and rendered a black box over
  // the pool booths and ladders.
  const W = 1, H = 1;
  const { data, fill } = makeImage(W, H);
  fill(0, 0, 0, 0, 0); // opaque black
  const bake = bakeEdgeBackground(data, W, H, 'notGhost', undefined, undefined, null);
  assert.ok(bake);
  assert.equal(alphaAt(data, W, 0, 0), 0, 'black pixel discarded under the white key');
});

test('ink 7 (Not Ghost) authored BLACK bgColor is a real key (entry elevator shadow)', () => {
  // The entry room's elevator shadow (tower_elevator_sd) is authored
  // #bgColor: "#000000" at ink 7 with a palette — the reference renderer keys
  // indexed ink 7 on the SPRITE's bgColor (black), not the white default. The
  // two-stage pipeline still applies: the matte floods edge-connected black
  // and the shader keeps only black, so a black blob sealed inside white
  // stays, while the white field and the edge-touching black both vanish.
  // The real shadow bitmap is a blob that touches the edges on all sides,
  // so it ends fully transparent — same result as the reference renderer.
  const W = 5, H = 5;
  const palette = [[255, 255, 255], [0, 0, 0]]; // 0 = white, 1 = black
  const { data, fill } = makeImage(W, H);
  const indices = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      // Black column touching the left edge (flooded away), plus a single
      // black pixel sealed in the middle of the white field (survives).
      const black = x === 0 || (x === 2 && y === 2);
      indices[y * W + x] = black ? 1 : 0;
      fill(x, y, black ? 0 : 255, black ? 0 : 255, black ? 0 : 255);
    }
  }
  const bake = bakeEdgeBackground(data, W, H, 'notGhost', palette, indices, 0x000000);
  assert.ok(bake, 'pixels should be keyed');
  assert.equal(alphaAt(data, W, 0, 2), 0, 'edge-touching black flooded by the matte');
  assert.equal(alphaAt(data, W, 2, 2), 255, 'sealed black pocket survives (only thing Not Ghost shows)');
  assert.equal(alphaAt(data, W, 4, 4), 0, 'white field discarded by the shader');
});

test('ink 7 (Not Ghost) no-key fallback is WHITE, not art (0,0), for 32-bit art', () => {
  // Blanket-keep semantics with the default white key: only white pixels
  // survive a 32-bit Not-Ghost sprite that never received an authored bgColor
  // (the pool ClickArea is all-black, so NOTHING survives).
  const W = 2, H = 2;
  const { data, fill } = makeImage(W, H);
  fill(0, 0, 0, 0, 0); // black art — dropped
  fill(1, 0, 255, 255, 255); // white pixel — kept
  fill(0, 1, 128, 128, 128); // gray — dropped
  fill(1, 1, 255, 255, 255); // white pixel — kept
  const bake = bakeEdgeBackground(data, W, H, 'notGhost');
  assert.ok(bake);
  assert.equal(alphaAt(data, W, 0, 0), 0, 'black dropped');
  assert.equal(alphaAt(data, W, 1, 0), 255, 'exact white kept');
  assert.equal(alphaAt(data, W, 0, 1), 0, 'gray dropped');
  assert.equal(alphaAt(data, W, 1, 1), 255, 'exact white kept');
});

test('key is an EXACT colour match (cloud body 238 survives), palette or not', () => {
  // Real cloud_0_left palette: index 0 = 255,255,255 background, the body is
  // 238,238,238 at a DIFFERENT index. Ink 36 keys white — for this member the
  // palette's index 0 IS white, so the result is the same either way; what the
  // test pins is that the key is exact, so a near-white key never eats the body.
  const palette = [[255, 255, 255], [254, 254, 254], [238, 238, 238]];
  const { data, fill } = makeImage(4, 4);
  fill(0, 0, 255, 255, 255); // bg (index 0)
  fill(3, 3, 255, 255, 255); // bg, ENCLOSED-adjacent corner still keyed
  fill(1, 1, 238, 238, 238); // cloud body (index 2) — must survive
  const changed = bakeEdgeBackground(data, 4, 4, 'key', palette);
  assert.ok(changed);
  assert.equal(alphaAt(data, 4, 0, 0), 0, 'palette-0 white keyed');
  assert.equal(alphaAt(data, 4, 3, 3), 0, 'key is blanket — enclosed whites die');
  assert.equal(alphaAt(data, 4, 1, 1), 255, '238 body (different index) survives');
});

test('key with no palette falls back to exact white (legacy behavior)', () => {
  const { data, fill } = makeImage(3, 3);
  fill(0, 0, 245, 245, 245); // near-white — NOT exact white, must survive
  fill(1, 1, 255, 255, 255); // exact white — keyed
  const changed = bakeEdgeBackground(data, 3, 3, 'key');
  assert.ok(changed);
  assert.equal(alphaAt(data, 3, 0, 0), 255, 'near-white is art without a palette');
  assert.equal(alphaAt(data, 3, 1, 1), 0, 'exact white keyed');
});

test('ink-36 key with real palette removes enclosed whites (reference parity)', () => {
  // The tower art's 172 truly-enclosed white pixels are palette index 0;
  // the edge-connected flood (old behavior) kept them visible. The blanket
  // key removes them, matching the reference renderer's ink-36 shader.
  const palette = [[255, 255, 255], [0, 0, 0], [153, 87, 109]];
  const { data, fill } = makeImage(6, 6);
  for (let y = 0; y < 6; y++) {
    for (let x = 0; x < 6; x++) fill(x, y, 255, 255, 255);
  }
  // A sealed white box inside the art: the flood fill could not reach it.
  for (let y = 1; y <= 4; y++) {
    for (let x = 1; x <= 4; x++) fill(x, y, 0, 0, 0); // art ring
  }
  fill(2, 2, 255, 255, 255); // enclosed white (index 0)
  fill(2, 3, 153, 87, 109); // art color (index 2) survives
  const changed = bakeEdgeBackground(data, 6, 6, 'key', palette);
  assert.ok(changed);
  assert.equal(alphaAt(data, 6, 2, 2), 0, 'enclosed palette-0 white keyed');
  assert.equal(alphaAt(data, 6, 2, 3), 255, 'palette-2 art survives');
  assert.equal(alphaAt(data, 6, 1, 1), 255, 'black art survives');
});

test('ink 36 does not trust palette-0 once the movie has painted over the art', () => {
  // Ink 36 is "Makes all the pixels in the background color of the selected
  // sprite appear transparent": a COLOUR rule about the sprite, with WHITE as
  // the Tools-window default. For indexed art the member's palette entry 0 names
  // that background (see the next test), but it must stop naming it the moment
  // the movie paints over the art — hh_entry_jp's Entry Image Scroller is exactly
  // that: the member it paints the scrolling screen into (`screen3d`) has BLACK
  // at palette index 0, that black IS art (the screen sits in a black field whose
  // left edge is index 0 for the top 48 rows, so a border flood walks straight
  // into it), and the frame the movie draws has nothing to do with those old
  // indices. Keying palette-0 there deleted the 3D screen and left the white
  // rectangle around it standing.
  const W = 6, H = 6;
  const palette = [[0, 0, 0], [255, 255, 255]]; // 0 = black art, 1 = white backdrop
  const { data, fill } = makeImage(W, H);
  for (let x = 0; x < W; x++) fill(x, 0, 0, 0, 0); // black art on the top edge
  // The raster is NOT handed over: the movie painted into this member, and the
  // image path drops the decoded indices the moment it does (see
  // `LImage.indicesStale` and PixiStage's `bakeIndices`), because they describe
  // the ORIGINAL art rather than the frame the movie just painted. Without them
  // palette-0 is not trusted and the ink keys the white its own default names.
  const changed = bakeEdgeBackground(data, W, H, 'key', palette, null);
  assert.ok(changed, 'the white backdrop is keyed');
  assert.equal(alphaAt(data, W, 0, 0), 255, 'border-connected black art survives — ink 36 asks for white');
  assert.equal(alphaAt(data, W, 3, 3), 0, 'the white backdrop is what gets keyed');
});

test('ink 36 keys the member palette-0 background of indexed art, even when it is not white', () => {
  // Indexed art's background IS its palette entry 0, and for the window
  // furniture and the placed-item previews that entry is frequently not white
  // (the window frames' `#dddddd` panel, a poster's own ink). Keying the sprite's
  // WHITE default left those backgrounds standing — the reported "weirdly white
  // unkeyed things" on wall items and the white box behind an item being placed
  // — so when the colour pass matches nothing the border-connected index-0
  // region goes, which is the same removal ink 8 makes on the placed sprite. An
  // explicit sprite `bgColor` (`keyRgb`) still decides the colour pass.
  const W = 4, H = 4;
  const palette = [[221, 221, 221], [0, 0, 0]];
  const { data, fill } = makeImage(W, H);
  const indices = new Uint8Array(W * H);
  const put = (x: number, y: number, idx: number): void => {
    indices[y * W + x] = idx;
    fill(x, y, palette[idx][0], palette[idx][1], palette[idx][2]);
  };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) put(x, y, 0);
  for (let y = 1; y <= 2; y++) for (let x = 1; x <= 2; x++) put(x, y, 1);
  const pristine = data.slice();
  const changed = bakeEdgeBackground(data, W, H, 'key', palette, indices);
  assert.ok(changed, 'the palette-0 background is keyed');
  assert.equal(alphaAt(data, W, 0, 0), 0, 'palette-0 #dddddd background keyed under ink 36');
  assert.equal(alphaAt(data, W, 2, 2), 255, 'the black art survives');

  // The sprite's own background colour, when the movie sets one, still keys.
  const bg = pristine.slice();
  const changedByBg = bakeEdgeBackground(bg, W, H, 'key', palette, indices, 0xdddddd);
  assert.ok(changedByBg, 'an explicit sprite bgColor keys that colour');
  assert.equal(alphaAt(bg, W, 0, 0), 0, 'bgColor-keyed background gone');
  assert.equal(alphaAt(bg, W, 1, 1), 255, 'black art survives');

  // Without a fresh raster (the movie painted over the art, so the indices no
  // longer describe the pixels) palette-0 is NOT trusted: that is hh_entry_jp's
  // `screen3d`, whose palette entry 0 is BLACK while the black is art. The white
  // the ink's own default names is keyed instead, which is the backdrop the
  // entry's scroller leaves around its painted screen.
  const painted = pristine.slice();
  const changedPainted = bakeEdgeBackground(painted, W, H, 'key', palette, null);
  assert.equal(changedPainted, false, 'painted art keys no #dddddd: the sprite default is white');
  assert.equal(alphaAt(painted, W, 0, 0), 255, 'painted art keeps every pixel');
});

test('a COMPOSED surface is keyed by neither palette: a palette only names what it indexes (friend list parts)', () => {
  // The corpus composes a window into per-element buffers with `copyPixels`, and
  // our `LImage.copyPixels` adopts the SOURCE's palette on a full-surface copy
  // into an image that has none — so a 32-bit part buffer (no index raster at
  // all) ends up carrying whichever piece was pasted first. The friend list's
  // search bar (1x15 stretched over the whole 218x15 part) handed its three
  // entry greys to the buffer, the part is ink 8, and the matte then keyed
  // palette entry 0 (#6b6b6b): the bar's top band vanished into the window
  // behind it while its darker greys stayed — reported as "half white half dark
  // grey when it is an even split between two greys". Neither palette travels
  // with a surface that has no index raster.
  const composed = { palette: [[107, 107, 107], [85, 85, 85], [51, 51, 51]], indices: null, indicesStale: false };
  const inputs = bakeInputsForImage(composed, undefined);
  assert.equal(inputs.palette, undefined, 'no palette for a surface with no index raster');
  assert.equal(inputs.indices, null);

  const W = 3, H = 15;
  const { data, fill } = makeImage(W, H);
  const palette = composed.palette;
  for (let y = 0; y < H; y++) {
    const c = y < 7 ? palette[0] : y < 14 ? palette[1] : palette[2];
    for (let x = 0; x < W; x++) fill(x, y, c[0], c[1], c[2]);
  }
  const untouched = bakeSurface(data, W, H, 'matte', null, undefined, 8, 0, inputs.palette, null, null, inputs.indices);
  assert.equal(untouched.changed, false, 'the composed bar keys nothing at all');
  assert.equal(alphaAt(untouched.pixels, W, 0, 0), 255, 'the #6b6b6b top band is ART, not a background');

  // What the palette WOULD have done, for the record: entry 0 becomes the key and
  // the band touching the border is flooded away.
  const old = bakeSurface(data, W, H, 'matte', null, undefined, 8, 0, palette, null, null, null);
  assert.ok(old.changed, 'forwarding the stray palette keys it');
  assert.equal(alphaAt(old.pixels, W, 0, 0), 0, 'and deletes the top band');

  // An image that really carries its raster still forwards both, and the member
  // palette stays the fallback when the image has none of its own.
  const indexed = { palette: [[0, 0, 255], [200, 40, 40]], indices: new Uint8Array(4), indicesStale: false };
  const own = bakeInputsForImage(indexed, undefined);
  assert.equal(own.palette, indexed.palette, 'an indexed image keeps its own palette');
  assert.equal(own.indices, indexed.indices, 'and its indices');
  const member = [[9, 9, 9]];
  assert.equal(bakeInputsForImage({ indices: new Uint8Array(4) }, member).palette, member, "the member's palette is the fallback");
  // A painted surface has no raster left, so the region rules stop too.
  const stale = bakeInputsForImage({ palette: member, indices: new Uint8Array(4), indicesStale: true }, undefined);
  assert.equal(stale.palette, undefined);
  assert.equal(stale.indices, null);
});

test('bakeSurface forwards the surface\'s own palette and indices (remapped / adopted image members)', () => {
  // `bakeImagePixels` (the image path) used to hand the bake the CHANNEL member's
  // palette and no indices at all, while the frame path handed it the decoded
  // indices. For an image that came from somewhere else — the mover's preview
  // gets an icon image assigned onto a shared member, and a `paletteTarget`
  // remap rewrites the RGB the pixels carry — matching the palette-0 COLOUR stops
  // matching the background. The index rule does not care what colour it is.
  const W = 5, H = 5;
  // Palette-0's colour (#0000ff) is NOT the colour the surface's background
  // pixels hold (#0a0a0a), exactly as after a remap.
  const palette = [[0, 0, 255], [200, 40, 40]];
  const { data, fill } = makeImage(W, H);
  const indices = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) fill(x, y, 10, 10, 10);
  for (let y = 1; y <= 3; y++) for (let x = 1; x <= 3; x++) {
    indices[y * W + x] = 1;
    fill(x, y, 200, 40, 40);
  }

  const noIndices = bakeSurface(data, W, H, 'matte', null, undefined, 8, 0, palette);
  assert.equal(noIndices.changed, false, 'without indices the palette-0 colour matches nothing');

  const withIndices = bakeSurface(data, W, H, 'matte', null, undefined, 8, 0, palette, null, null, indices);
  assert.ok(withIndices.changed, 'with indices the member background is keyed');
  assert.equal(alphaAt(withIndices.pixels, W, 0, 0), 0, 'matte keys the border-connected index-0 background');
  assert.equal(alphaAt(withIndices.pixels, W, 2, 2), 255, 'art survives');

  // The COLOUR pass finds no white here (the surface's background RGB is
  // #0a0a0a, not the sprite's white key), so the INDEX raster is consulted as a
  // fallback and the border-connected index-0 background goes. This is the case
  // the Object Mover's preview hits: the item is drawn through a reserved,
  // shared member, so the RGB its background pixels carry no longer matches the
  // colour the ink keys.
  const keyByIdx = bakeSurface(data, W, H, 'key', null, undefined, 36, 0, palette, null, null, indices);
  assert.ok(keyByIdx.changed, 'ink 36 falls back to the index raster when the colour pass keys nothing');
  assert.equal(alphaAt(keyByIdx.pixels, W, 0, 0), 0, 'ink 36 background keyed by index');
  assert.equal(alphaAt(keyByIdx.pixels, W, 2, 2), 255, 'ink 36 art survives');
});

test('matte with a palette floods from palette index 0 (cloud turn slices)', () => {
  // Cloud art is fully opaque: white bg (index 0) with 238,238,238 puffs
  // (different index) and black outlines. The palette-driven matte must flood
  // ONLY the index-0 white, keeping every puff — the near-white heuristic
  // (>=232) used to eat them.
  const palette = [[255, 255, 255], [238, 238, 238], [0, 0, 0]];
  const { data, fill } = makeImage(8, 8);
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) fill(x, y, 255, 255, 255);
  }
  // A sealed ring of black outline with a 238 puff inside it.
  fill(3, 3, 0, 0, 0); fill(4, 3, 0, 0, 0); fill(3, 4, 0, 0, 0); fill(4, 4, 0, 0, 0);
  fill(3, 2, 0, 0, 0); fill(4, 2, 0, 0, 0); fill(2, 3, 0, 0, 0); fill(5, 3, 0, 0, 0);
  fill(2, 4, 0, 0, 0); fill(5, 4, 0, 0, 0); fill(3, 5, 0, 0, 0); fill(4, 5, 0, 0, 0);
  fill(3, 3, 238, 238, 238); // puff sealed by outline
  const changed = bakeEdgeBackground(data, 8, 8, 'matte', palette);
  assert.ok(changed);
  assert.equal(alphaAt(data, 8, 0, 0), 0, 'outer white flooded');
  assert.equal(alphaAt(data, 8, 3, 3), 255, '238 puff survives');
  assert.equal(alphaAt(data, 8, 4, 4), 255, 'black outline survives');
});

test('matte bake keeps edge-touching art (light1: black diamond on white, ink 33)', () => {
  // The entry light rays are a black diamond with a bright core on an opaque
  // white background. The flood fill must remove the white while the art
  // (even where it touches the image edge) survives to be added.
  const { data, fill } = makeImage(6, 6);
  fill(2, 0, 0, 0, 0); // art touches the top edge
  fill(1, 1, 0, 0, 0);
  fill(3, 1, 0, 0, 0);
  fill(2, 2, 0, 0, 0);
  const changed = bakeEdgeBackground(data, 6, 6, 'matte');
  assert.ok(changed);
  assert.equal(alphaAt(data, 6, 0, 0), 0, 'white corner removed');
  assert.equal(alphaAt(data, 6, 5, 5), 0, 'white corner removed');
  assert.equal(alphaAt(data, 6, 2, 0), 255, 'edge-touching black art survives');
  assert.equal(alphaAt(data, 6, 2, 2), 255);
});

test('ink -> blend mode mapping (add pin 33 is additive, per user report)', () => {
  assert.equal(blendModeForInk(33), 'add'); // light1 light rays
  assert.equal(blendModeForInk(34), 'add'); // add
  // 35 -> a real GL reverse-subtract registered by PixiStage.init. pixi's
  // advanced 'subtract' is a broken back-texture filter (source composites
  // verbatim), which made the v31 room dimmer paint a solid black room.
  assert.equal(blendModeForInk(35), SUBTRACT_BLEND_MODE); // subtract pin CLAMPS
  // 38 (Subtract) keeps its registered wrap-subtract shader, but its only user
  // is the X-Ray Divider, whose ink-6 layer covers it: see the hc_rntgn test.
  assert.equal(blendModeForInk(38), PASS_THROUGH_BLEND_MODE);
  // 37 -> GL MAX but registered with the destination ALPHA preserved.
  // Pixi's own min/max are [ONE, ONE, ONE, ONE, MIN, MIN], so they took the
  // min/max of alpha too and a sprite's transparent pixels drove the room's
  // alpha to 0 over the whole sprite quad. (39, the other MIN ink, is the X-Ray
  // Divider's covered under-layer and passes through — see below.)
  assert.equal(blendModeForInk(37), LIGHTEST_BLEND_MODE); // lightest
  // 40 (Lighten) only reacts to the sprite's colours: "Neither ink has any
  // effect on a sprite until you change the foreground or background color"
  // (adobe_director_11.5.txt, "About Darken and Lighten inks"). Its one user,
  // the Greek trophy's shading layer (props `"b":[#ink: 40, #blend: 35]`), is
  // mostly BLACK art, which a MAX against the room erased completely.
  assert.equal(blendModeForInk(40), 'normal');
  assert.equal(blendModeForInk(39), PASS_THROUGH_BLEND_MODE);
  assert.equal(blendModeForInk(0), 'normal');
  assert.equal(blendModeForInk(8), 'normal'); // matte: baked alpha, normal composite
  assert.equal(blendModeForInk(36), 'normal');
});

test('hc_rntgn ink set: 38/39 pass through so the ink-6 ramp reads the ROOM', () => {
  // Furni props carry per-part inks as SPRITE inks
  // (hh_furni_xx_hc_rntgn/hc_rntgn.props: b/e ink 39, c/f ink 38, g/h ink 6,
  // everything else matte 8; Passive Object Class solveInk -> tSpr.ink), and the
  // three layers are the SAME band art (member aliases) at zshift 1/2/3, so the
  // ink-6 copy covers the other two exactly.
  //
  // 39/38 are PASS THROUGHS, not MIN/wrap-subtract: every arithmetic reading of
  // the stack paints the band magenta or inverts the room's brightness (see
  // stage/blendFilters.ts), and leaving them arithmetic would also leave layer
  // b's `matteIdentity` WHITE rectangle visible — the keyed corners of c/g are
  // transparent, so b's white fill shows through them as white corners around a
  // flat green band.
  assert.equal(blendModeForInk(39), PASS_THROUGH_BLEND_MODE);
  assert.equal(blendModeForInk(38), PASS_THROUGH_BLEND_MODE);
  assert.equal(blendModeForInk(8), 'normal');
  // Ink 6 (Not Reverse) is the X-Ray Divider's destination duotone: a shader pass
  // that maps the ROOM's brightness onto the measured green ramp, which no
  // bitwise RGB operator can produce (the documented `dst XOR ~src` pins R and B
  // to 255 for a #005500 band art) and no fixed-function blend can express.
  assert.equal(blendModeForInk(6), NOT_REVERSE_BLEND_MODE);
  // Ink 2 (Reverse) is the documented `dst XOR src`, still a shader pass.
  assert.equal(blendModeForInk(2), REVERSE_BLEND_MODE);
  // Ink 6 still bakes its matte, which is what keys the band's white corner
  // triangles out (they then show the room). Ink 2 keys BLACK as its identity,
  // so baking it would not be faithful — it stays unbaked.
  assert.equal(bakeModeForInk(6), 'matte');
  assert.equal(bakeModeForInk(2), null);
});

test('the duotone band ramp keeps its measured endpoints and darkens the middle', () => {
  // Calibrated off a real client screenshot: every colour the band paints is
  // on the straight line from #74fa4c (the room's darkest tones) to #225413 (its
  // lightest), and both endpoints are exact colours from that shot. Those two
  // colours are DERIVED from the band art the measurement was taken with (see the
  // next test) — passing it here reproduces the measured pair byte for byte.
  assert.deepEqual(duotoneRampRgb(0, 0, 0, BAND_ART), boostSaturation(116, 250, 76)); // #74fa4c at black
  assert.deepEqual(duotoneRampRgb(255, 255, 255, BAND_ART), boostSaturation(34, 84, 19)); // #225413 at white
  // Between them the transfer is gamma-compressed, so a mid room tone lands
  // CLOSER to the dark green than the straight `1 - lum` line did — that was the
  // "nearly perfect, a little bright" report. Endpoints are untouched by it.
  const midTone = 128 * 3; // a room pixel of byte 128 in every channel
  const got = duotoneRampRgb(midTone, midTone, midTone, BAND_ART);
  const linear = [34 + 82 * 0.5, 84 + 166 * 0.5, 19 + 57 * 0.5].map((v) => Math.round(v));
  assert.ok(got[1] < linear[1], `mid tone must be darker than the linear ramp: ${got} vs ${linear}`);
  assert.ok(got[1] > 19, `but still on the ramp: ${got}`);
  // Monotone brighter room -> darker output, for every byte level.
  for (let lum = 0; lum < 255; lum++) {
    const a = duotoneRampRgb(lum, lum, lum, BAND_ART);
    const b = duotoneRampRgb(lum + 1, lum + 1, lum + 1, BAND_ART);
    assert.ok(b[1] <= a[1], `ramp must not get brighter as the room does: ${lum}`);
  }
  // The ends are chroma-boosted about their own luma, so the band reads as
  // green rather than olive without getting lighter: the dark endpoint loses
  // red and blue, and the lime keeps its green while shedding them too.
  const dark = duotoneRampRgb(255, 255, 255, BAND_ART);
  assert.ok(dark[0] < 34 && dark[2] < 19, `dark endpoint goes greener: ${dark}`);
  assert.ok(dark[1] > 84, `dark endpoint keeps its green up: ${dark}`);
  const lime = duotoneRampRgb(0, 0, 0, BAND_ART);
  assert.ok(lime[0] < 116 && lime[2] < 76, `lime endpoint sheds red/blue: ${lime}`);
  assert.ok(lime[1] >= 250, `lime endpoint stays lime: ${lime}`);
  // Byte-for-byte agreement with the shader twins in stage/blendFilters.ts
  // (inkNotReverseRamp is `clamp(luma + (c - luma) * 1.35)` over
  // `mix(inkRampHsvToRgb(...), inkRampHsvToRgb(...), clamp(1 - pow(lum, 0.75)))`,
  // both ends byte-quantised the way hsvToRgbBytes does).
  const ends = duotoneRampEnds(BAND_ART);
  for (let lum = 0; lum <= 255; lum++) {
    const t = Math.max(0, Math.min(1, 1 - Math.pow(lum / 255, DUOTONE_RAMP_STEEPNESS)));
    const want = boostSaturation(
      ends.light[0] + (ends.dark[0] - ends.light[0]) * t,
      ends.light[1] + (ends.dark[1] - ends.light[1]) * t,
      ends.light[2] + (ends.dark[2] - ends.light[2]) * t,
    );
    assert.deepEqual(duotoneRampRgb(lum, lum, lum, BAND_ART), want);
  }
});

test('both ends of the duotone band ramp are DERIVED from the art, not hardcoded', () => {
  // The two ends are the art's own colour (bright room) and the art LIGHTENED
  // (dark room), so the ramp has no colour of its own: on the art it was
  // calibrated with it lands exactly on the measured pair, and on any other art
  // it lands in THAT art's colour family.
  assert.deepEqual(duotoneRampEnds(BAND_ART), { light: [34, 84, 19], dark: [116, 250, 76] });

  // A red art ramps red and a blue art ramps blue, at both ends of the ramp: a
  // second item using this ink does not inherit the calibrated green.
  for (const [art, channel, name] of [
    [0xff0000, 0, 'red'],
    [0x0000ff, 2, 'blue'],
    [0xffff00, 0, 'yellow'],
  ] as const) {
    const { light, dark } = duotoneRampEnds(art);
    for (const [end, px] of [['light', light], ['dark', dark]] as const) {
      const others = [0, 1, 2].filter((c) => c !== channel);
      assert.ok(
        px[channel] > px[others[0]] && px[channel] >= px[others[1]],
        `a ${name} art's ${end} end must be ${name}, not green: ${px}`,
      );
    }
    // ...and the room's brightness still runs the same way (dark room = the
    // lightened end), in every colour family.
    const luma = (c: readonly number[]): number => 0.213 * c[0] + 0.715 * c[1] + 0.072 * c[2];
    assert.ok(luma(duotoneRampRgb(0, 0, 0, art)) > luma(duotoneRampRgb(255, 255, 255, art)), `dark room is the light end for ${name}`);
  }

  // Art with no chroma has no hue to take: its ramp is a plain lighten of its
  // own grey, never a colour borrowed from this calibration.
  for (const grey of [0x000000, 0x808080, 0xffffff, 0x101010]) {
    const { light, dark } = duotoneRampEnds(grey);
    for (const px of [light, dark]) assert.ok(px[0] === px[1] && px[1] === px[2], `a grey art ramps grey: ${px}`);
  }
  assert.deepEqual(duotoneRampEnds(0x000000), { light: [0, 0, 0], dark: [250, 250, 250] });
  const grey = duotoneRampEnds(0x808080);
  // The bright end is the art's OWN brightness (measured value trim 0.988, the
  // one that makes the band art land on 84 rather than 85), so a mid grey comes
  // back a hair under its own byte.
  assert.ok(Math.abs(grey.light[0] - 128) <= 2, `grey art stays its own grey: ${grey.light}`);
  assert.ok(grey.dark[0] > grey.light[0], `and lightens: ${grey.dark}`);

  // The art's brightness is where the light end's value comes from, so a
  // brighter art ramps from a brighter colour.
  assert.ok(duotoneRampEnds(0x00aa00).light[1] > duotoneRampEnds(0x004400).light[1], 'the art value is carried through');

  // The hue maths the derivation rests on, against the shader twins' form.
  assert.equal(rgbHueDegrees(0, 0x55, 0), 120);
  assert.equal(rgbHueDegrees(0xff, 0, 0), 0);
  assert.equal(rgbHueDegrees(0, 0, 0xff), 240);
  assert.equal(rgbHueDegrees(0, 0xff, 0xff), 180);
  assert.equal(rgbHueDegrees(0x80, 0x80, 0x80), 0);
  assert.equal(rgbSaturation(0x80, 0x80, 0x80), 0);
  assert.equal(rgbSaturation(0, 0x55, 0), 1);
  assert.equal(rgbValue(0, 0x55, 0), 0x55 / 255);
  assert.equal(DUOTONE_RAMP_HUE_TRIM, -13.8);
  // hsvToRgbBytes rounds to bytes and is the inverse the shader uses.
  assert.deepEqual(hsvToRgbBytes(120, 0, 0), [0, 0, 0]);
  assert.deepEqual(hsvToRgbBytes(120, 1, 1), [0, 255, 0]);
  assert.deepEqual(hsvToRgbBytes(106.2, 0.774, 84 / 255), [34, 84, 19]);
  assert.deepEqual(hsvToRgbBytes(106.2, 0.696, 0.98), [116, 250, 76]);
  assert.ok(
    DUOTONE_RAMP_LIGHT_SAT > 0 &&
      DUOTONE_RAMP_LIGHT_SAT < 1 &&
      DUOTONE_RAMP_DARK_SAT > 0 &&
      DUOTONE_RAMP_DARK_SAT < 1 &&
      DUOTONE_RAMP_DARK_VALUE > 0 &&
      DUOTONE_RAMP_DARK_VALUE <= 1 &&
      DUOTONE_RAMP_LIGHT_VALUE > 0 &&
      DUOTONE_RAMP_LIGHT_VALUE <= 1,
    'shape constants are trims, not colours',
  );

  // Every end of every art is reachable and in range (no NaN from a zero-chroma
  // or zero-value art, which is what the shader twins must survive too).
  for (let i = 0; i < 0x1000000; i += 0x11111) {
    const { light, dark } = duotoneRampEnds(i);
    for (const px of [light, dark]) {
      for (const v of px) assert.ok(Number.isInteger(v) && v >= 0 && v <= 255, `byte end for #${i.toString(16)}: ${px}`);
    }
  }
});

test('every custom blend mode is a blend FILTER, so the back buffer gets enabled', () => {
  // `PixiStage.syncBackBuffer` decides `renderer.backBuffer.useBackBuffer` from
  // `blendFilterMode()`. Getting this predicate wrong is silent and looks like a
  // rendering bug rather than a blend bug: pixi's `FilterSystem` checks
  // `filter.blendRequired && !useBackBuffer`, warns, DISABLES the filter and
  // draws the sprite as a normal composite. That is exactly what the X-Ray
  // Divider did after ink 6 moved off REVERSE_BLEND_MODE onto NOT_REVERSE_BLEND_MODE
  // while the back-buffer gate still only named the XOR and wrap-subtract passes:
  // the band art was painted verbatim — flat `#005500` plus layer b's white
  // corners, i.e. "just green + white corners".
  assert.equal(blendFilterMode(REVERSE_BLEND_MODE), true);
  assert.equal(blendFilterMode(SUBTRACT_WRAP_BLEND_MODE), true);
  assert.equal(blendFilterMode(NOT_REVERSE_BLEND_MODE), true);
  assert.equal(blendFilterMode(PASS_THROUGH_BLEND_MODE), true);
  // The GL blend-state modes need no back texture, and neither does a plain
  // composite.
  assert.equal(blendFilterMode('normal'), false);
  assert.equal(blendFilterMode('add'), false);
  assert.equal(blendFilterMode(SUBTRACT_BLEND_MODE), false);
  assert.equal(blendFilterMode(DARKEST_BLEND_MODE), false);
  assert.equal(blendFilterMode(LIGHTEST_BLEND_MODE), false);
});

/** 4x1 lantern stem: white | white | green | green — the picker keys white, the
 *  flood removes the two left pixels. Returns the freshly filled source. */
function lanternStemRow(): Uint8ClampedArray {
  const data = new Uint8ClampedArray(4 * 4);
  const put = (x: number, r: number, g: number, b: number): void => {
    data[x * 4] = r;
    data[x * 4 + 1] = g;
    data[x * 4 + 2] = b;
    data[x * 4 + 3] = 255;
  };
  put(0, 255, 255, 255);
  put(1, 255, 255, 255);
  put(2, 0, 85, 0);
  put(3, 0, 85, 0);
  return data;
}

test('Darkest (39) matte keys the rectangle to OPAQUE white (MIN identity)', () => {
  // Ink 39 blends with GL MIN (RGB factors ONE, ONE), so the keyed pixels must
  // reach the GPU as WHITE: min(255, dst) == dst leaves the room untouched,
  // where min(0, dst) == 0 painted a black box over the whole rectangle.
  //
  // They have to stay OPAQUE to do it. pixi uploads surfaces with
  // UNPACK_PREMULTIPLY_ALPHA_WEBGL on, so an alpha-0 white is premultiplied to
  // (0,0,0,0) on the way in and MIN then blends pure black — the hc_rntgn
  // lantern's Darkest layer (props: b/e ink 39) drew a black bounding rectangle
  // instead of letting the room through.
  setMatteIdentityFill(true);
  try {
    const baked = bakeSurface(lanternStemRow(), 4, 1, 'matteIdentity', null, null, 39);
    assert.equal(baked.changed, true);
    const px = baked.pixels;
    assert.deepEqual([px[0], px[1], px[2]], [255, 255, 255], 'keyed pixel stays white (MIN identity)');
    assert.deepEqual([px[4], px[5], px[6]], [255, 255, 255], 'keyed pixel stays white (MIN identity)');
    assert.equal(px[3], 255, 'keyed pixel stays OPAQUE, or the premultiplied upload is black');
    assert.equal(px[7], 255, 'keyed pixel stays OPAQUE, or the premultiplied upload is black');
    assert.deepEqual([px[8], px[9], px[10]], [0, 85, 0], 'art pixel untouched');
    assert.equal(px[11], 255, 'art pixel stays opaque');
  } finally {
    setMatteIdentityFill(false);
  }
});

test('Darkest (39) without a MIN blend keys transparent (canvas fallback)', () => {
  // `setMatteIdentityFill(false)` is the state on every renderer that cannot
  // bind GL MIN (pixi's canvas fallback, WebGL1 without EXT_blend_minmax). There
  // the sprite composites normally, so the key has to stay transparent — an
  // opaque white rectangle would be pasted over the room instead of a matte.
  setMatteIdentityFill(false);
  const baked = bakeSurface(lanternStemRow(), 4, 1, 'matteIdentity', null, null, 39);
  assert.equal(baked.changed, true);
  const px = baked.pixels;
  assert.equal(px[3], 0, 'keyed pixel transparent without a MIN blend');
  assert.equal(px[7], 0, 'keyed pixel transparent without a MIN blend');
  assert.deepEqual([px[0], px[1], px[2]], [0, 0, 0], 'transparent black, like every other matte bake');
  assert.deepEqual([px[8], px[9], px[10]], [0, 85, 0], 'art pixel untouched');
});

test('Darkest (39) identity rectangle is never taken by the bgColor tint', () => {
  // A sprite bgColor reaches the bake as `tint`, whose pass recolours near-grey
  // art toward it (the colourizable-furni filter). The identity rectangle is
  // near-grey WHITE and OPAQUE, so without the keyed mask it would be recoloured
  // and then MIN'd over the room in that colour.
  setMatteIdentityFill(true);
  try {
    const data = new Uint8ClampedArray(4 * 4);
    const put = (x: number, r: number, g: number, b: number): void => {
      data[x * 4] = r;
      data[x * 4 + 1] = g;
      data[x * 4 + 2] = b;
      data[x * 4 + 3] = 255;
    };
    put(0, 255, 255, 255);
    put(1, 255, 255, 255);
    put(2, 128, 128, 128);
    put(3, 128, 128, 128);
    const px = bakeSurface(data, 4, 1, 'matteIdentity', 0xff0000, null, 39).pixels;
    assert.deepEqual([px[0], px[1], px[2]], [255, 255, 255], 'keyed pixel keeps the MIN identity, not the tint');
    assert.deepEqual([px[4], px[5], px[6]], [255, 255, 255], 'keyed pixel keeps the MIN identity, not the tint');
    assert.deepEqual([px[8], px[9], px[10]], [128, 0, 0], 'grey art pixel is still tinted');
  } finally {
    setMatteIdentityFill(false);
  }
});

test('spritePixelHitTest: keyed/alpha art uses its displayed pixels, other inks keep the rectangle', () => {
  // Director: "the active area is the portion of the image that is displayed"
  // (drmx2004_scripting_ref.txt:6979, 7027; the `cursor` doc agrees at 28823) —
  // but only for the inks whose active area really IS the displayed art. The
  // test is ink-aware so BOTH behaviours coexist: keyed/alpha art uses the
  // displayed pixels, every other ink keeps the full rectangle. The room leans
  // on the keyed case: furniture sprites are ink 8
  // by default (`solveInk` returns 8 when `*.props` names no ink — real chair
  // props carry only `#zshift`), and their `#zshift`ed parts interleave WITH a
  // sitter, so the part drawn in front of the avatar has a bigger locZ than
  // `pMatteSpr.locZ = pSprite.locZ + 1`. Its rectangle is far bigger than the
  // chair art, so a bounding-box test eats the click aimed at the sitter — the
  // reported "clicking a sitting avatar selects the chair".
  const { data, fill } = makeImage(4, 4);
  fill(0, 0, 0, 0, 0, 0); // zero-filled (unpainted) pixel at (0,0) — note 6 args: x,y,r,g,b,a
  fill(1, 1, 255, 0, 0, 255); // single opaque pixel at (1,1)
  fill(2, 2, 0, 0, 0, 0); // explicit transparent pixel at (2,2)
  assert.equal(spritePixelHitTest(8, data, 4, 4, 1, 1), true, 'ink 8: opaque pixel hits');
  assert.equal(spritePixelHitTest(8, data, 4, 4, 2, 2), false, 'ink 8: transparent pixel falls through');
  assert.equal(spritePixelHitTest(8, data, 4, 4, 0, 0), false, 'ink 8: unpainted (zero-filled) pixel falls through');
  fill(3, 3, 0, 0, 0, 0); // a second explicit hole, away from the edges
  assert.equal(spritePixelHitTest(8, data, 4, 4, 3, 3), false, 'ink 8: every transparent pixel falls through, not only a corner');
  // Inks 4 (not-copy) and 7 (not-ghost) key pixels too, so they use the
  // displayed-pixel rule as well.
  assert.equal(spritePixelHitTest(4, data, 4, 4, 2, 2), false, 'ink 4: transparent pixel falls through');
  assert.equal(spritePixelHitTest(7, data, 4, 4, 2, 2), false, 'ink 7: transparent pixel falls through');
  // Ink 36 (Background Transparent) is NOT one of them, even when the buffer is
  // 32-bit: Director names matte as the only ink whose active area is the
  // displayed image, and the corpus relies on the rectangle for its invisible
  // `shadow.pixel` hotspots — the minigame `game_area`s above all, where a blank
  // element has to swallow the shot (see the minigame hotspot test below).
  assert.equal(spritePixelHitTest(36, data, 4, 4, 2, 2), true, 'ink 36: rectangle rule, transparent pixel still ours');
  assert.equal(spritePixelHitTest(36, data, 4, 4, 2, 2, true), true, 'ink 36 + alpha art: still the rectangle');
  // Every OTHER ink keeps Director's rectangle rule: the sprite owns the whole
  // rectangle even where the buffer is transparent, so a composited window
  // panel / flat fill cannot open a click hole in the chrome (the navigator's
  // room-list panel used to swallow the back-tab click this way).
  assert.equal(spritePixelHitTest(0, data, 4, 4, 2, 2), true, 'ink 0: rectangle rule, transparent pixel still ours');
  assert.equal(spritePixelHitTest(1, data, 4, 4, 2, 2), true, 'ink 1: rectangle rule');
  assert.equal(spritePixelHitTest(39, data, 4, 4, 2, 2), true, 'ink 39: rectangle rule');
  // ...unless the artwork carries a real alpha channel of its own, which is
  // honoured for ANY ink.
  assert.equal(spritePixelHitTest(0, data, 4, 4, 2, 2, true), false, 'ink 0 + alpha art: transparent pixel falls through');
  assert.equal(spritePixelHitTest(0, data, 4, 4, 1, 1, true), true, 'ink 0 + alpha art: opaque pixel hits');
  assert.equal(inkUsesPixelHitTest(8), true, 'ink 8 uses the pixel rule');
  assert.equal(inkUsesPixelHitTest(36), false, 'ink 36 uses the rectangle rule (Director names matte only)');
  assert.equal(inkUsesPixelHitTest(36, true), false, 'ink 36 stays a rectangle case even for 32-bit art');
  assert.equal(inkUsesPixelHitTest(0), false, 'ink 0 uses the rectangle rule');
  assert.equal(inkUsesPixelHitTest(0, true), true, 'alpha art uses the pixel rule whatever the ink');
  // Missing surface / out-of-bounds must stay a HIT: the rectangle is the
  // fallback, so a drifted mapping can never make a sprite unclickable.
  assert.equal(spritePixelHitTest(8, undefined, 4, 4, 2, 2), true, 'no surface -> rect hit');
  assert.equal(spritePixelHitTest(8, null, 4, 4, 2, 2), true, 'null surface -> rect hit');
  assert.equal(spritePixelHitTest(8, data, 0, 0, 2, 2), true, 'empty surface -> rect hit');
  assert.equal(spritePixelHitTest(8, data, 4, 4, 9, 9), true, 'out-of-bounds -> rect hit');
  assert.equal(spritePixelHitTest(8, data, 4, 4, -1, 2), true, 'negative coord -> rect hit');
});

test('spritePixelHitTest: an ink-36 element owns its rectangle (navigator back links)', () => {
  // `nav_roomlistBackLinks` is the navigator's breadcrumb strip: an ink-36
  // element whose buffer is a runtime `image(w,h,32)` the movie feeds the
  // rendered history text into. Ink 36 keys that feed's background colour away,
  // so BETWEEN the glyphs the rendered buffer is empty — but the element is still
  // the sprite Director gives the click to, because matte is the only ink with
  // an image-shaped active area. The movie then decides for itself:
  // `Room_Interface_Class::validateEvent` (hh_room/0003:798) samples
  // `tSpr.member.image.getPixel(...)` on the ink-36 sprite the rollover
  // returned, hides it and re-dispatches the event BELOW when that pixel is
  // `#FFFFFF`. That branch is unreachable if the engine has already done the
  // pixel test for it.
  const { data: rendered, fill: fillRendered } = makeImage(6, 3);
  // Ink 36 keys the feed's background off, so the rendered buffer keeps only the
  // glyph pixels (columns 1 and 4) and is empty everywhere else.
  for (let y = 0; y < 3; y++) for (let x = 0; x < 6; x++) fillRendered(x, y, 0, 0, 0, 0);
  for (const x of [1, 4]) for (let y = 0; y < 2; y++) fillRendered(x, y, 51, 102, 102);
  assert.equal(alphaAt(rendered, 6, 0, 0), 0, 'sanity: the keyed background renders nothing');
  assert.equal(alphaAt(rendered, 6, 1, 0), 255, 'sanity: a glyph pixel is drawn');
  assert.equal(spritePixelHitTest(36, rendered, 6, 3, 1, 0, false), true, 'a glyph pixel hits');
  assert.equal(spritePixelHitTest(36, rendered, 6, 3, 0, 0, false), true, 'a keyed background pixel is still the element`s (rectangle rule)');
  assert.equal(spritePixelHitTest(36, rendered, 6, 3, 3, 2, false), true, 'a hole between glyphs is ours too');
  // 32-bit artwork with a MATTE ink still opts into the pixel rule (an alpha
  // channel IS the displayed area there), and an out-of-frame sample still falls
  // back to the rectangle so a drifted mapping cannot make a sprite unclickable.
  assert.equal(spritePixelHitTest(0, rendered, 6, 3, 0, 0, true), false, '32-bit art + matte ink: the alpha is the active area');
  assert.equal(spritePixelHitTest(36, rendered, 6, 3, 99, 99, false), true, 'out-of-frame -> rect hit');
});

test('spritePixelHitTest: the minigame click overlays own their blank rectangle (battleships / chess / tic tac toe)', () => {
  // Every minigame declares its board as a stretched 1x1 `shadow.pixel` image
  // element, `#ink: 36` for battleships + chess and `#ink: 8` for tic tac toe,
  // and the board art is drawn INTO that element's buffer.
  //
  // Battleships clears it on each of the player's turns (`battleShipMyTurn`
  // calls `clearBuffer()` + `clearImage()`, which fill with the Layout Parser's
  // default `#bgColor: rgb(255,255,255)`) and then expects the player to click a
  // block to fire: the element displays NOTHING and the click has to reach it
  // anyway. Measured live, the ink-36 pixel rule sent every one of those clicks
  // to `BS_game_bg` and no shot could be fired at all.
  const { data: blank, fill } = makeImage(9, 9);
  for (let y = 0; y < 9; y++) for (let x = 0; x < 9; x++) fill(x, y, 0, 0, 0, 0);
  assert.equal(alphaAt(blank, 9, 4, 4), 0, 'sanity: the cleared overlay renders nothing');
  assert.equal(spritePixelHitTest(36, blank, 9, 9, 4, 4, true), true, 'battleships/chess blank game_area: the click is ours (ink 36 = rectangle)');
  assert.equal(spritePixelHitTest(36, blank, 9, 9, 0, 0, true), true, '...at every block, corner included');
  // Tic tac toe is matte, so it only owns the pixels it actually draws. Its
  // board is fed in immediately on open, which is why it works there — and the
  // blank state must stay click-through, or the window beneath loses its clicks.
  assert.equal(spritePixelHitTest(8, blank, 9, 9, 4, 4, true), false, 'tic tac toe before the board is drawn: matte pixel rule, falls through');
  const { data: board } = makeImage(9, 9);
  assert.equal(spritePixelHitTest(8, board, 9, 9, 4, 4, true), true, 'tic tac toe with the board drawn: the element owns it');
});

test('matte keys the opaque white block on a transparent-bordered avatar canvas (respect flash / x-ray)', () => {
  // The respect flash (`Respect Flash Effect Class::defineWithSprite` sets
  // tsprite.ink = 41 on the human sprite) and the X-ray effect
  // (`human_sprite_props/[ink: 8, ...]`) both switch the avatar from ink 36 to a
  // matte-family ink. The avatar canvas is `image(w,h,32)` — TRANSPARENT to start
  // with — and `render` copies only `pUpdateRect` out of the WHITE-FILLED
  // pBuffer, so the body sits in an opaque white block surrounded by transparent
  // canvas. The 'key' path (ink 36) keys that block anywhere in the image, but
  // `resolveChannelMatte` bailed out on the transparent border, so the moment the
  // ink changed the white block came back — the white rectangle around every
  // avatar during a respect flash. White must be keyed whenever there is opaque
  // art for it to bound.
  const W = 16, H = 24;
  const { data, fill } = makeImage(W, H);
  for (let i = 0; i < W * H; i++) data[i * 4 + 3] = 0; // canvas starts transparent
  for (let y = 3; y < H - 3; y++) {
    for (let x = 3; x < W - 3; x++) fill(x, y, 255, 255, 255); // the pUpdateRect white block
  }
  for (let y = 8; y < H - 8; y++) {
    for (let x = 6; x < W - 6; x++) fill(x, y, 40, 90, 180); // the drawn avatar art
  }
  const changed = bakeEdgeBackground(data, W, H, 'matte');
  assert.ok(changed, 'the white block must be baked away');
  assert.equal(alphaAt(data, W, 3, 3), 0, 'white block corner keyed');
  assert.equal(alphaAt(data, W, W - 4, H - 4), 0, 'white block corner keyed');
  assert.equal(alphaAt(data, W, 7, 7), 0, 'white between block edge and art keyed');
  assert.equal(alphaAt(data, W, 8, 10), 255, 'avatar art survives');
  assert.equal(alphaAt(data, W, 0, 0), 0, 'transparent canvas untouched');
});

test('matte still skips a transparent-bordered canvas whose only opaque pixels are white (glyphs)', () => {
  // Same geometry, but the white IS the artwork: nothing but white is opaque, so
  // there is no art for a white key to bound and keying would erase the glyphs.
  const W = 16, H = 24;
  const { data, fill } = makeImage(W, H);
  for (let i = 0; i < W * H; i++) data[i * 4 + 3] = 0;
  for (let y = 8; y < 14; y++) {
    for (let x = 4; x < 12; x++) fill(x, y, 255, 255, 255);
  }
  assert.equal(bakeEdgeBackground(data, W, H, 'matte'), false, 'no colour matte for white-only art');
  assert.equal(alphaAt(data, W, 5, 10), 255, 'white art survives');
});

test('bakeSurface duotone remaps through fg->bg (x-ray green, respect flash)', () => {
  // The avatar colour effects ship no art — `fx.11` is only
  // `human_sprite_props/[ink: 8, bgcolor: "#007700", forecolor: "#00FF00"]` —
  // so the fg/bg ramp IS the effect: black -> foreColor, white -> backColor.
  // Same maths for ink 41's `sprite.color` flash.
  const W = 3, H = 1;
  const { data, fill } = makeImage(W, H);
  fill(0, 0, 0, 0, 0); // outline
  fill(1, 0, 200, 200, 200); // body highlight
  fill(2, 0, 255, 255, 255); // keyed background (must stay transparent)
  data[2 * 4 + 3] = 0;
  const out = bakeSurface(data, W, H, 'matte', null, undefined, 8, 0, undefined, null, { fg: 0x00ff00, bg: 0x007700 });
  const at = (x: number): [number, number] => [out.pixels[x * 4 + 1], out.pixels[x * 4 + 3]];
  assert.deepEqual(at(0), [255, 255], 'black outline -> bright green fg');
  assert.deepEqual(at(1), [148, 255], 'mid grey -> the dark green bg end of the ramp');
  assert.equal(out.pixels[2 * 4 + 3], 0, 'keyed background untouched by the ramp');
  assert.ok(out.changed, 'duotone reports a change');
});

test('ink 4 (Not copy) bakes the white canvas rectangle out like matte (Ice FX)', () => {
  // `hh_human/texts/0042_text_fx.12.txt` is only
  //   human_sprite_props/[ink: 4, bgcolor: "#CCFFFF", forecolor: "#66CCFF"]
  // — the blue twin of the x-ray (fx.11, ink 8). Ink 4 REPLACES the avatar body
  // sprite's default ink 36 (`Human_Class_EX::resetSpriteColors`), and 36 is what
  // keys the opaque white block the Human composes its canvas over
  // (`pAlphaColor = rgb(255,255,255)` + `copyPixels(pBuffer, pUpdateRect, ...)`).
  // Unmapped, ink 4 left that block opaque, so a frozen avatar rendered as a
  // WHITE BOX around the art.
  assert.equal(bakeModeForInk(4), 'matte', 'ink 4 removes the white bounding rectangle');
  // The neighbouring "not" inks stay deliberately unmapped (no corpus user).
  assert.equal(bakeModeForInk(3), null);
  assert.equal(bakeModeForInk(5), null);
  assert.equal(bakeModeForInk(6), 'matte');
  assert.equal(bakeModeForInk(7), 'notGhost');
});

test('ink-8 matte skips transparent-bordered text images (entry_bar white glyphs survive)', () => {
  // The corpus Text Wrapper pastes the field member image ink-8 over its own
  // pimage.fill() background. The member `.image` is TRANSPARENT + white
  // glyphs (reference text bitmaps are 0,0,0,0-filled). The old matte resolved
  // "white" from the glyph pixels touching the image edge, and the transparent
  // border seeded the flood to roam through every transparent pixel and eat
  // the matching white glyphs — entry_bar labels (txtColor #FFFFFF) vanished.
  // A predominantly-transparent border means the alpha channel IS the mask.
  const W = 40, H = 12;
  const { data } = makeImage(W, H);
  // transparent background (drop the opaque-white default)
  for (let i = 0; i < W * H; i++) data[i * 4 + 3] = 0;
  // white glyph block touching the LEFT edge (left-aligned entry_bar text)
  for (let y = 1; y < 10; y++) for (let x = 0; x < 6; x++) data[(y * W + x) * 4 + 3] = 255;

  const mask = matteRegionMask(data, W, H, 0, 0, W, H, undefined);
  assert.equal(mask, null, 'no color matte on a transparent-bordered text image');

  const baked = new Uint8ClampedArray(data);
  const changed = bakeEdgeBackground(baked, W, H, 'matte');
  assert.equal(changed, false, 'bake must not key the white glyphs either');
  let kept = 0;
  for (let i = 0; i < W * H; i++) if (baked[i * 4 + 3] !== 0) kept++;
  assert.equal(kept, 9 * 6, 'every white glyph pixel survives');
});

test('furniture colour: matte bake FIRST then tint (background keyed, enclosed white recolored)', () => {
  // Coloured furniture (class "pura_mdl1*1"): the Active Object sets
  // `tSpr.bgColor = rgb(pPartColors[j])` on every part sprite. The part art
  // is white-on-white — palette index 0 = background, and the colourable
  // regions are white too but ENCLOSED by dark outlines (so the edge flood
  // keys the backdrop while the art survives). The stage must bake the matte
  // FIRST (key the edge-connected background) and THEN tint the surviving
  // near-grayscale pixels toward the bg colour. Tinting first recolours the
  // background pixels too, so the bake finds no white edges to flood from and
  // the whole part renders as a solid colour rectangle (the reported bug).
  const palette = [[255, 255, 255], [0, 0, 0]];
  const W = 6, H = 6;
  const { data, fill } = makeImage(W, H); // opaque white default = background
  // black outline ring enclosing a white colourable region at (2,2)
  for (let x = 1; x <= 4; x++) { fill(x, 1, 0, 0, 0); fill(x, 4, 0, 0, 0); }
  for (let y = 1; y <= 4; y++) { fill(1, y, 0, 0, 0); fill(4, y, 0, 0, 0); }

  // Correct order: bake then tint.
  const baked = new Uint8ClampedArray(data);
  const changed = bakeEdgeBackground(baked, W, H, 'matte', palette);
  assert.ok(changed, 'background keyed');
  tintSpriteBackground(baked, W, H, 0xff8800);
  assert.equal(alphaAt(baked, W, 0, 0), 0, 'corner background keyed to transparent');
  const o = (2 + 2 * W) * 4;
  assert.equal(baked[o + 3], 255, 'enclosed white survived the flood');
  assert.equal(baked[o], 0xff, 'enclosed white tinted to the bg colour');
  assert.equal(baked[o + 1], 0x88);
  assert.equal(baked[o + 2], 0x00);
  const outline = (1 + 1 * W) * 4;
  assert.equal(baked[outline], 0, 'black outline untouched by the tint');

  // Wrong order (tint first) is exactly the reported regression: the white
  // background becomes orange before the bake, so nothing is keyed.
  const wrong = new Uint8ClampedArray(data);
  tintSpriteBackground(wrong, W, H, 0xff8800);
  const changedWrong = bakeEdgeBackground(wrong, W, H, 'matte', palette);
  assert.equal(alphaAt(wrong, W, 0, 0), 255, 'tint-first leaves the background opaque (regression)');
  assert.ok(!changedWrong, 'no white edge left to flood from');
});

test('opaque white-backdrop art still gets the ink-8 matte (cloud regression)', () => {
  const W = 20, H = 20;
  const { data, fill } = makeImage(W, H); // opaque white default
  for (let y = 5; y < 15; y++) for (let x = 5; x < 15; x++) fill(x, y, 238, 238, 238); // puff
  const mask = matteRegionMask(data, W, H, 0, 0, W, H, undefined);
  assert.ok(mask, 'opaque white backdrop still resolves a matte');
  assert.equal(mask[0], 1, 'border pixel marked background');
  assert.equal(mask[5 * W + 5], 0, 'enclosed puff pixel is content');
});

test('matteRegionMask prefers white when the (0,0) pixel is content (composed room buffers)', () => {
  // Live dump (scripts/avatar-key-diag-snippet.js on a live client): composed
  // `obj.disp.*` / element buffers have white borders but a CONTENT top-left
  // pixel — `RoomInfoWindow_room_info_room_name` is pixel00 #eeeeee with 329 of
  // 350 edge pixels pure white. matteRegionMask had no white rule at all, so it
  // keyed the (0,0) colour and the white rectangle was pasted in instead of
  // keyed. Matte paints white, so with the matte-ink flag the documented white
  // key wins when the border is overwhelmingly white — and ink 7 (notGhost,
  // which keys a colour) keeps the old (0,0) pick.
  const W = 20, H = 6;
  const { data, fill } = makeImage(W, H); // opaque white border
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) fill(x, y, 0xee, 0xee, 0xee);
  fill(0, 0, 0x44, 0x44, 0x44); // content in the top-left corner

  const matte = matteRegionMask(data, W, H, 0, 0, W, H, undefined, null, true);
  assert.ok(matte, 'matte ink still resolves a mask');
  assert.equal(matte[1], 1, 'pure-white border pixel is keyed with matte ink');
  assert.equal(matte[0], 0, 'the #444444 content pixel at (0,0) survives');

  const notGhost = matteRegionMask(data, W, H, 0, 0, W, H, undefined, null, false);
  assert.ok(notGhost, 'notGhost resolves its own matte');
  assert.equal(notGhost[0], 1, 'notGhost keeps keying the (0,0) colour (unchanged)');
});

test('ink-8 matte keys an all-near-white member instead of bailing out (room name buffer)', () => {
  // Same live dump: `RoomInfoWindow_room_info_room_name` is 166x11, pixel00
  // #eeeeee, 329/350 edge px pure white and ZERO opaque non-near-white content,
  // because the room name had not been painted into the buffer yet. Rule 6
  // requires dark content, and whiteEdgeDominates requires every opaque CORNER to
  // be white, so both missed and resolveChannelMatte returned null — nothing was
  // keyed and the element rendered as a solid light rectangle over the room.
  // A >75%-white border is the bounding rectangle matte is documented to remove.
  const W = 20, H = 11;
  const { data, fill } = makeImage(W, H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) fill(x, y, 0xee, 0xee, 0xee);
  for (let x = 0; x < W; x++) { fill(x, 0, 255, 255, 255); fill(x, H - 1, 255, 255, 255); }
  for (let y = 1; y < H - 1; y++) { fill(0, y, 255, 255, 255); fill(W - 1, y, 255, 255, 255); }
  fill(0, 0, 0xee, 0xee, 0xee); // the single non-white corner that defeated rule 4

  const baked = new Uint8ClampedArray(data);
  const changed = bakeEdgeBackground(baked, W, H, 'matte');
  assert.ok(changed, 'the white border is keyed even with no dark content');
  assert.equal(alphaAt(baked, W, 1, 0), 0, 'white border pixel keyed to transparent');
  assert.equal(alphaAt(baked, W, 10, 5), 255, 'the #eeeeee interior survives');
});

test('copyPixels ink-8 matte keys the (0,0) pixel color on a 32-bit source (purse shadow)', () => {
  // The reference renderer's copyPixels: for a 32-bit source WITHOUT alpha the
  // ink-8 matte background is EXACTLY the source's top-left pixel (0,0)
  // (edge_matte_color) — no edge-voting. The purse_sd drop-shadows are
  // white-backdrop art (grey shadow bleeding into the edges): pixel (0,0) is
  // white, so the white is keyed and the grey shadow survives. The old
  // >=75%-white-edges+corners gate rejected this art (white = 41-57% of the
  // edge) and the flipped right-side shadow (flipH: 1, palette dropped by
  // image(w,h,depth)) pasted as a white box at blend 30.
  const W = 49, H = 216;
  const { data, fill } = makeImage(W, H); // opaque white default
  // grey shadow blob touching the bottom/right edges (white = ~57% of edge)
  for (let y = H - 60; y < H; y++) for (let x = 20; x < W; x++) fill(x, y, 153, 153, 153);
  const mask = matteRegionMask(data, W, H, 0, 0, W, H, undefined);
  assert.ok(mask, 'no-palette source still mattes from pixel (0,0)');
  assert.equal(mask[0], 1, 'white (0,0) marked background');
  assert.equal(mask[H * W - 1], 0, 'grey shadow at bottom-right is content');
  assert.equal(mask[(H - 30) * W + 40], 0, 'interior grey shadow survives');
});

test('copyPixels ink-8 matte on a 32-bit source with black (0,0) keys black (U69 glyphs)', () => {
  // U69 regression, reference parity: entry_bar field-member images are black
  // (0,0) with white glyphs touching the left edge. The matte background is
  // pixel (0,0) = black — the flood keys the black and the white glyphs
  // survive. (A white-glyph edge pixel must NOT hijack the matte to white.)
  const W = 10, H = 6;
  const { data, fill } = makeImage(W, H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) fill(x, y, 0, 0, 0);
  for (let y = 1; y < 4; y++) for (let x = 0; x < 4; x++) fill(x, y, 255, 255, 255);
  const mask = matteRegionMask(data, W, H, 0, 0, W, H, undefined);
  assert.ok(mask, 'black (0,0) resolves a matte');
  assert.equal(mask[0], 1, 'black (0,0) is background');
  assert.equal(mask[1 * W + 0], 0, 'white glyph on the left edge survives');
  assert.equal(mask[2 * W + 3], 0, 'interior white glyph survives');
});

test('nav 9-slice pieces with the shared palette table attached key white / paste as-is (U87)', () => {
  // The navigator chrome ships as 32-bit PNGs with NO per-member .pal — the
  // pieces rely on the shared nav_ui_palette (index 0 = white), attached by
  // Unique Element via `pimage.paletteRef = <member>`. With the table on the
  // image, the ink-8 matte keys palette[0] = white exactly like the reference
  // renderer's 8-bit indexed path: the corner's white backdrop is keyed (black
  // outline +
  // gray fill kept), and strips with no white at all (nav_tb_px solid gray,
  // nav_tb_ed black/gray) get a NULL mask and paste as-is. Without the
  // palette, the pixel-(0,0) fallback keys black/gray and eats the outline /
  // the whole gray panel ("uncoloured" navigator edges).
  // nav_tb_px: 1x1 solid 239-gray panel, (0,0)=gray.
  const px = makeImage(1, 1);
  px.fill(0, 0, 239, 239, 239);
  assert.equal(matteRegionMask(px.data, 1, 1, 0, 0, 1, 1, [[255, 255, 255]]), null, 'gray panel + white palette -> NULL (paste as-is)');
  assert.ok(matteRegionMask(px.data, 1, 1, 0, 0, 1, 1, undefined), 'without palette the panel keys itself (old bug)');
  // nav_tb_ed: 5x1 black outline / gray fill, (0,0)=black.
  const ed = makeImage(5, 1);
  ed.fill(0, 0, 0, 0, 0);
  for (let x = 1; x < 5; x++) ed.fill(x, 0, 239, 239, 239);
  assert.equal(matteRegionMask(ed.data, 5, 1, 0, 0, 5, 1, [[255, 255, 255]]), null, 'black/gray strip + white palette -> NULL (paste as-is)');
  assert.equal(matteRegionMask(ed.data, 5, 1, 0, 0, 5, 1, undefined)![0], 1, 'without palette the black outline is keyed (old bug)');
  // nav_tb_cr: 4x4 white backdrop, black outline, gray fill, (0,0)=white.
  const cr = makeImage(4, 4);
  for (let x = 1; x < 4; x++) cr.fill(x, 0, 0, 0, 0);
  for (let y = 1; y < 4; y++) cr.fill(0, y, 0, 0, 0);
  for (let y = 1; y < 4; y++) for (let x = 1; x < 4; x++) cr.fill(x, y, 239, 239, 239);
  const m = matteRegionMask(cr.data, 4, 4, 0, 0, 4, 4, [[255, 255, 255]]);
  assert.ok(m, 'corner with white palette resolves a matte');
  assert.equal(m[0], 1, 'white (0,0) backdrop keyed');
  assert.equal(m[1], 0, 'black outline kept');
  assert.equal(m[4 * 3 + 3], 0, 'gray fill kept');
});

test('matteRegionMask with raw indices keys ONLY index 0 (fuzzy floor dither)', () => {
  // The fuzzy floor tile: palette index 0 = white background, but indices 17/18
  // (the dither interior) also resolve to 203-gray / white through the pattern
  // palette. The reference renderer floods by palette INDEX, so the white 18s are art and
  // survive; an RGB-keyed flood eats them (they are edge-connected through the
  // index-0 background), and the black V outlines of tiles behind show through
  // as a grid.
  const W = 6, H = 5;
  const palette = [
    [255, 255, 255], // 0 bg
    [0, 0, 0], // 1
    [0, 0, 0], // 2
    [0, 0, 0], // 3
    [0, 0, 0], // 4
    [0, 0, 0], // 5
    [0, 0, 0], // 6
    [0, 0, 0], // 7
    [0, 0, 0], // 8
    [0, 0, 0], // 9
    [0, 0, 0], // 10
    [0, 0, 0], // 11
    [0, 0, 0], // 12
    [0, 0, 0], // 13
    [0, 0, 0], // 14
    [0, 0, 0], // 15
    [0, 0, 0], // 16
    [203, 203, 204], // 17 dark dither square
    [255, 255, 255], // 18 white dither square — same RGB as index 0
  ];
  const idx = new Uint8Array(W * H).fill(0);
  idx[1 * W + 1] = 18; // white dither square, edge-connected to the 0 background
  idx[1 * W + 4] = 18;
  idx[2 * W + 2] = 17;
  const { data, fill } = makeImage(W, H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const [r, g, b] = palette[idx[y * W + x]];
      fill(x, y, r, g, b);
    }
  }

  // With indices: only index 0 is keyed, the white 18s survive.
  const withIdx = matteRegionMask(data, W, H, 0, 0, W, H, palette, idx);
  assert.ok(withIdx, 'index-keyed matte resolves');
  assert.equal(withIdx[0], 1, 'index-0 background keyed');
  assert.equal(withIdx[1 * W + 1], 0, 'white index-18 dither survives (index key, not RGB key)');
  assert.equal(withIdx[1 * W + 4], 0, 'white index-18 dither survives');

  // Without indices (old behavior): the RGB flood eats the same-colored 18s.
  const noIdx = matteRegionMask(data, W, H, 0, 0, W, H, palette);
  assert.ok(noIdx);
  assert.equal(noIdx[1 * W + 1], 1, 'RGB-keyed flood eats the white 18 (the bug)');
});

test('bakeEdgeBackground matte with raw indices keeps same-colored dither (fuzzy floor)', () => {
  // Same scenario through the sprite bake: index-0 white keyed, white index-18
  // dither (edge-connected) survives with indices, is eaten without.
  const W = 6, H = 5;
  const idx = new Uint8Array(W * H).fill(0);
  idx[1 * W + 1] = 18;
  idx[1 * W + 4] = 18;
  idx[2 * W + 2] = 17;
  const { data, fill } = makeImage(W, H);
  const colorOf = (i: number): [number, number, number] =>
    i === 18 ? [255, 255, 255] : i === 17 ? [203, 203, 204] : i === 0 ? [255, 255, 255] : [0, 0, 0];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const [r, g, b] = colorOf(idx[y * W + x]);
      fill(x, y, r, g, b);
    }
  }

  const rgba = Uint8ClampedArray.from(data);
  bakeEdgeBackground(rgba, W, H, 'matte', undefined, idx);
  assert.equal(alphaAt(rgba, W, 0, 0), 0, 'index-0 background baked away');
  assert.equal(alphaAt(rgba, W, 1, 1), 255, 'white index-18 dither survives the index-keyed flood');

  const rgba2 = Uint8ClampedArray.from(data);
  bakeEdgeBackground(rgba2, W, H, 'matte');
  assert.equal(alphaAt(rgba2, W, 1, 1), 0, 'without indices the RGB flood eats the white 18');
});

test('ink 9 (Mask): applyMaskAlpha cuts the source to the mask black regions', () => {
  // The pool water: vesi1 is a fully OPAQUE blue rectangle, vesimask1 is its
  // black/white cutout (black = swim area, white = shoreline/edges). Ink 9
  // bakes the NEXT member's bitmap as a grayscale alpha mask onto the source:
  // black(0) -> opaque, white(255) -> transparent, grays -> partial, and pixels
  // outside the mask coverage are transparent (reference parity).
  const W = 6, H = 6;
  const { data, fill } = makeImage(W, H); // opaque blue water
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) fill(x, y, 0, 128, 255);

  // Mask: 6x6, black square in the middle (swim area), white rim (shoreline).
  const mask = new Uint8ClampedArray(W * H * 4);
  const mfill = (x: number, y: number, v: number) => {
    const o = (y * W + x) * 4;
    mask[o] = mask[o + 1] = mask[o + 2] = v;
    mask[o + 3] = 255;
  };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) mfill(x, y, 255); // white rim
  for (let y = 2; y < 4; y++) for (let x = 2; x < 4; x++) mfill(x, y, 0); // black pool

  const out = new Uint8ClampedArray(data);
  const changed = applyMaskAlpha(out, W, H, mask, W, H, 0, 0);
  assert.ok(changed, 'mask bake changed pixels');
  assert.equal(alphaAt(out, W, 0, 0), 0, 'white mask region -> transparent');
  assert.equal(alphaAt(out, W, 3, 3), 255, 'black mask region -> opaque water');
  // Original source pixel colour survives where the mask lets it through.
  const o = (3 + 3 * W) * 4;
  assert.equal(out[o], 0);
  assert.equal(out[o + 1], 128);
  assert.equal(out[o + 2], 255);

  // Gray mask: partial alpha (128 gray -> ~50% alpha).
  mfill(5, 5, 128);
  const out2 = new Uint8ClampedArray(data);
  applyMaskAlpha(out2, W, H, mask, W, H, 0, 0);
  assert.equal(alphaAt(out2, W, 5, 5), 127, 'gray mask -> partial alpha (255 - 128 = 127)');

  // Mask smaller than the source / offset: uncovered pixels are transparent.
  const small = new Uint8ClampedArray(2 * 2 * 4);
  for (let i = 0; i < 4; i += 4) { small[i] = small[i + 1] = small[i + 2] = 0; small[i + 3] = 255; }
  const out3 = new Uint8ClampedArray(data);
  applyMaskAlpha(out3, W, H, small, 2, 2, 0, 0);
  assert.equal(alphaAt(out3, W, 0, 0), 255, 'covered pixel uses the mask');
  assert.equal(alphaAt(out3, W, 3, 3), 0, 'outside mask coverage -> transparent');

  // Registration-point offset: mask at +1,+1 aligns (source (0,0) samples mask
  // (1,1)). Source pixel under mask black stays, under mask white goes clear.
  const out4 = new Uint8ClampedArray(data);
  applyMaskAlpha(out4, W, H, mask, W, H, 1, 1);
  assert.equal(alphaAt(out4, W, 0, 0), 0, 'source (0,0) samples mask (1,1) = white rim');
  assert.equal(alphaAt(out4, W, 1, 1), 255, 'source (1,1) samples mask (2,2) = black pool -> opaque');
});

test('ink 41 (Darken) tints through the authored fg+bg duotone (sepia camera photo)', () => {
  // The camera photo display element sets #color: "#681F10" (dark brown) +
  // #bgColor: "#FFCC66" (light gold) with ink 41. The reference ink-41 shader
  // remaps EVERY pixel as mix(fg, bg, src) = fg + (bg-fg)*src per channel:
  // black -> the dark fg, white -> the light bg, midtones -> the warm ramp.
  // The old multiply-only (bg*src, fg assumed black) dropped the fg term and
  // desaturated the photo (the reported "wrong saturation").
  const W = 3, H = 1;
  const { data, fill } = makeImage(W, H);
  fill(0, 0, 0, 0, 0); // black
  fill(1, 0, 255, 255, 255); // white
  fill(2, 0, 128, 128, 128); // mid gray
  const changed = tintSpriteDarken(data, W, H, 0xffcc66, 0x681f10);
  assert.ok(changed, 'duotone changed pixels');
  const at = (x: number): [number, number, number] => [data[(x * 4)], data[x * 4 + 1], data[x * 4 + 2]];
  assert.deepEqual(at(0), [0x68, 0x1f, 0x10], 'black source becomes the dark fg (sepia shadow)');
  assert.deepEqual(at(1), [0xff, 0xcc, 0x66], 'white source becomes the light bg (sepia highlight)');
  assert.deepEqual(at(2), [180, 118, 59], 'mid gray maps onto the warm sepia ramp (fg + (bg-fg)*src)');
});

test('ink 41 Darken with authored black bgColor still shows the fg (trophy plate divider)', () => {
  // The trophy window's divider lines (trophy_hr1/hr2) are ink-41 sprites
  // whose buffer is a black-filled runtime image with #color gold/brown and
  // #bgColor "#000000". A black bgColor must NOT be treated as "no tint":
  // the duotone output is fg + (bg-fg)*src, so a black source pixel becomes
  // exactly the authored foreground (the plate's dark-brown shadow line and
  // gold highlight), not the raw black fill.
  const W = 2, H = 1;
  const { data, fill } = makeImage(W, H);
  fill(0, 0, 0, 0, 0); // black-filled buffer
  fill(1, 0, 0, 0, 0); // black-filled buffer
  const changed = tintSpriteDarken(data, W, H, 0x000000, 0x7f552b);
  assert.ok(changed, 'black buffer was remapped');
  const at = (x: number): [number, number, number] => [data[x * 4], data[x * 4 + 1], data[x * 4 + 2]];
  assert.deepEqual(at(0), [0x7f, 0x55, 0x2b], 'black source becomes the authored fg (brown divider)');
  assert.deepEqual(at(1), [0x7f, 0x55, 0x2b], 'every black pixel remaps to the fg');
});

test('ink 41 Darken with default fg stays multiply-only (trophy/avatar tint preserved)', () => {
  // Furniture colour parts (gold trophy cup) and avatar grayscale masks use
  // ink 41 with ONLY a bgColor — the sprite foreColor is unset (black). With
  // fg = black the duotone reduces to bg*src, which is exactly what the
  // earlier fix shipped (white -> bg color, black stays black).
  const W = 2, H = 1;
  const { data, fill } = makeImage(W, H);
  fill(0, 0, 0, 0, 0); // black outline
  fill(1, 0, 224, 213, 204); // trophy cup warm gray
  tintSpriteDarken(data, W, H, 0xffdd3f);
  const at = (x: number): [number, number, number] => [data[(x * 4)], data[x * 4 + 1], data[x * 4 + 2]];
  assert.deepEqual(at(0), [0, 0, 0], 'black stays black');
  assert.deepEqual(at(1), [
    Math.round((0xff * 224) / 255),
    Math.round((0xdd * 213) / 255),
    Math.round((0x3f * 204) / 255),
  ], 'warm gray scaled by the bg color (multiply-only when fg is black)');
});

test('ink-41 sprite matte keys the feedImage white fill but keeps the tinted pattern (catalogue spaces floor/wall preview)', () => {
  // The ctlg_spaces preview elements are #type: "image" (Image Wrapper) with
  // #ink: 41 in the layout. Image Wrapper's feedImage does
  // `pBuffer.image.fill(tTargetRect, pProps[#bgColor])` where the Layout
  // Parser defaults #bgColor to WHITE, then pastes the already-tinted pattern
  // (copyPixels with [#maskImage: createMatte(), #ink: 41, #bgColor: tColor])
  // on top. The reference renderer mattes ink-41 sprites, so the edge-connected
  // white fill is keyed at the sprite and the pattern shows through
  // — the wall preview must not render as an opaque white slab that hides the
  // floor preview stacked behind it.
  const W = 10, H = 10;
  const { data, fill } = makeImage(W, H); // opaque white = the feedImage fill
  // The tinted floor/wall pattern (a diagonal wedge, no white pixels).
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W - y - 1; x++) fill(x, y, 247, 222, 156);
  }
  const changed = bakeEdgeBackground(data, W, H, 'matte');
  assert.ok(changed, 'white fill must be baked away');
  // The wedge fills x < W-y-1, so (0,0) is pattern-colored and must survive;
  // the white fill occupies the other corners.
  assert.equal(alphaAt(data, W, 0, 0), 255, 'pattern pixel at (0,0) survives');
  assert.equal(alphaAt(data, W, 9, 0), 0, 'white top-right keyed');
  assert.equal(alphaAt(data, W, 0, 9), 0, 'white bottom-left keyed');
  assert.equal(alphaAt(data, W, 9, 9), 0, 'white bottom-right keyed');
  assert.equal(alphaAt(data, W, 5, 3), 255, 'tinted pattern pixel survives');
  assert.equal(alphaAt(data, W, 3, 5), 255, 'tinted pattern pixel survives');
});
