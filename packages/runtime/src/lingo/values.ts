import type { Handler, Script } from './ast.js';
import { matteRegionMask, duotoneRampRgb } from '../stage/matte.js';

export type LVal =
  | number
  | string
  | LSymbol
  | LPoint
  | LRect
  | LList
  | LPropList
  | LObject
  | LMemberRef
  | LSpriteRef
  | LCastLibRef
  | LWindowRef
  | LImage
  | LColor
  | LStageRef
  | LScriptRef
  | LEmptyValue
  | null;

export class LSymbol {
  constructor(public name: string) {}
}

export class LPoint {
  constructor(public locH = 0, public locV = 0) {}
}

export class LRect {
  constructor(public left = 0, public top = 0, public right = 0, public bottom = 0) {}
  get width(): number {
    return this.right - this.left;
  }
  get height(): number {
    return this.bottom - this.top;
  }
}

export class LList {
  constructor(public items: LVal[] = []) {}
}

/** Up to this many keys, looking at each is cheaper than building an index. */
const SHORT_LIST = 16;

export class PropPairs implements Map<string, LVal> {
  private ks: string[] = [];
  private vs: LVal[] = [];
  /** Where each key was when it was indexed. Removing an entry moves the ones
   *  behind it down, so a key now sits at most `shifts` places before that. */
  private index: Map<string, number> | null = null;
  private shifts = 0;
  /** Some key is stored twice (`append` allows it) while the index was in use. */
  private twins = false;
  /** Lookups answered by scanning since the index was last dropped. */
  private scans = 0;
  /**
   * lowercased key -> the first stored key with that fold, plus how many stored
   * keys share it. This is the O(1) accelerator for [`resolvePropKey`], and every
   * mutator below keeps it in step, so it can never go stale. Built lazily, so a
   * small proplist never pays for it.
   *
   * Why it matters: without it a case-insensitive proplist WRITE is a linear scan
   * of the whole key list, and the corpus writes huge proplists — `Resource
   * Manager Class::preIndexMembers` keys `pAllMemNumList` by every member name in
   * every castLib (~10k inserts at boot). Measured in isolation: 10k inserts cost
   * 786ms linear vs 4ms indexed (and 1000 misses on the 10k map 133ms vs 0ms),
   * which is ~800ms of the client's boot.
   */
  private lower: Map<string, { key: string; n: number }> | null = null;

  private addLower(key: string): void {
    if (!this.lower) return;
    const fold = key.toLowerCase();
    const entry = this.lower.get(fold);
    if (entry) entry.n++;
    else this.lower.set(fold, { key, n: 1 });
  }

  /** Called AFTER the key is spliced out, so the successor lookup sees the rest. */
  private removeLower(key: string): void {
    const lower = this.lower;
    if (!lower) return;
    const fold = key.toLowerCase();
    const entry = lower.get(fold);
    if (!entry) return;
    if (--entry.n <= 0) {
      lower.delete(fold);
      return;
    }
    if (entry.key === key) {
      // The fold's representative went away (a proplist with two spellings of one
      // key, e.g. #Foo and #foo); the next stored key with that fold takes over.
      const next = this.ks.find((k) => k.toLowerCase() === fold);
      if (next !== undefined) entry.key = next;
    }
  }

  private ensureLower(): Map<string, { key: string; n: number }> {
    if (this.lower) return this.lower;
    const lower = new Map<string, { key: string; n: number }>();
    for (const k of this.ks) {
      const fold = k.toLowerCase();
      const entry = lower.get(fold);
      if (entry) entry.n++;
      else lower.set(fold, { key: k, n: 1 });
    }
    this.lower = lower;
    return lower;
  }

  /**
   * The first stored key whose lowercase form matches `key` (the caller checks for
   * an exact match first — see `resolvePropKey`). A miss is authoritative: every
   * key added through `set`/`append` and removed through `delete`/`deleteAt` is
   * counted, so no unaccounted key can be holding that fold.
   */
  lowerKey(key: string): string | undefined {
    if (!this.lower && this.ks.length <= SHORT_LIST) {
      const ks = this.ks;
      for (let i = 0; i < ks.length; i++) if (equalsFolded(ks[i], key)) return ks[i];
      return undefined;
    }
    return this.ensureLower().get(key.toLowerCase())?.key;
  }

  constructor(entries?: Iterable<[string, LVal]> | null) {
    if (entries) {
      for (const [k, v] of entries) {
        this.ks.push(k);
        this.vs.push(v);
      }
    }
  }

  get size(): number {
    return this.ks.length;
  }

  private ensureIndex(): void {
    if (this.index) return;
    const idx = new Map<string, number>();
    const ks = this.ks;
    for (let i = 0; i < ks.length; i++) {
      const k = ks[i];
      if (!idx.has(k)) idx.set(k, i);
    }
    this.index = idx;
    this.shifts = 0;
    this.twins = idx.size !== ks.length;
  }

  private firstIndex(key: string): number {
    const ks = this.ks;
    const n = ks.length;
    // Building the index costs far more than one scan, and a list the movie keeps
    // deleting from would rebuild it for nearly every lookup, so a mid-sized
    // list has to be asked a few times before it is worth having.
    if (n < 12 || (!this.index && n < 512 && ++this.scans < 8)) return ks.indexOf(key);
    this.scans = 0;
    this.ensureIndex();
    const last = this.index!.get(key);
    if (last === undefined) return -1;
    let i = Math.max(0, last - this.shifts);
    while (i <= last && ks[i] !== key) i++;
    return i <= last ? i : -1;
  }

  clear(): void {
    this.ks = [];
    this.vs = [];
    this.index = null;
    this.lower = null;
  }

  /** Entry `i` is about to go. The index stays usable for a while: rebuilding it
   *  for every removal cost the member table (13,000 names) a full pass each time
   *  an avatar left. */
  private unindex(i: number, key: string): void {
    if (!this.index) return;
    if (this.twins) {
      this.index = null;
      return;
    }
    this.index.delete(key);
    if (i !== this.ks.length - 1 && ++this.shifts > 64) this.index = null;
  }

  delete(key: string): boolean {
    const i = this.firstIndex(key);
    if (i < 0) return false;
    this.unindex(i, key);
    this.ks.splice(i, 1);
    this.vs.splice(i, 1);
    this.removeLower(key);
    return true;
  }

  forEach(callbackfn: (value: LVal, key: string, map: Map<string, LVal>) => void, thisArg?: unknown): void {
    const ks = this.ks;
    const vs = this.vs;
    for (let i = 0; i < ks.length; i++) callbackfn.call(thisArg, vs[i], ks[i], this);
  }

  get(key: string): LVal | undefined {
    const i = this.firstIndex(key);
    return i >= 0 ? this.vs[i] : undefined;
  }

  has(key: string): boolean {
    return this.firstIndex(key) >= 0;
  }

  set(key: string, value: LVal): this {
    const i = this.firstIndex(key);
    if (i >= 0) this.vs[i] = value;
    else {
      this.ks.push(key);
      this.vs.push(value);
      if (this.index) this.index.set(key, this.vs.length - 1);
      this.addLower(key);
    }
    return this;
  }

  append(key: string, value: LVal): void {
    this.ks.push(key);
    this.vs.push(value);
    if (this.index) {
      if (this.index.has(key)) this.twins = true;
      else this.index.set(key, this.vs.length - 1);
    }
    this.addLower(key);
  }

  getAt(n: number): LVal | undefined {
    return this.vs[n - 1];
  }

  keyAt(n: number): string | undefined {
    return this.ks[n - 1];
  }

  lastValue(): LVal | undefined {
    return this.vs.length > 0 ? this.vs[this.vs.length - 1] : undefined;
  }

  setAt(n: number, value: LVal): void {
    if (n >= 1 && n <= this.vs.length) this.vs[n - 1] = value;
  }

  deleteAt(n: number): void {
    const i = n - 1;
    if (i >= 0 && i < this.vs.length) {
      const key = this.ks[i];
      this.unindex(i, key);
      this.ks.splice(i, 1);
      this.vs.splice(i, 1);
      this.removeLower(key);
    }
  }

  keys(): ArrayIterator<string> {
    return this.ks.values();
  }

  values(): ArrayIterator<LVal> {
    return this.vs.values();
  }

  /** Could a key of this length be stored? A cheap no for the misses. */
  hasKeyLength(n: number): boolean {
    if (this.ks.length > SHORT_LIST) return true;
    const ks = this.ks;
    for (let i = 0; i < ks.length; i++) if (ks[i].length === n) return true;
    return false;
  }

  *entries(): IterableIterator<[string, LVal]> {
    const ks = this.ks;
    const vs = this.vs;
    for (let i = 0; i < ks.length; i++) yield [ks[i], vs[i]] as [string, LVal];
  }

  [Symbol.iterator](): IterableIterator<[string, LVal]> {
    return this.entries();
  }

  get [Symbol.toStringTag](): string {
    return 'Map';
  }
}

export class LPropList {
  props: PropPairs;
  constructor(props: Map<string, LVal> = new PropPairs()) {
    if (props instanceof PropPairs) this.props = props;
    else {
      const converted = new PropPairs();
      for (const [k, v] of props) converted.append(k, v);
      this.props = converted;
    }
  }

  getAt(n: number): LVal | undefined {
    return this.props.getAt(n);
  }

  setAt(n: number, value: LVal): void {
    this.props.setAt(n, value);
  }

  deleteAt(n: number): void {
    this.props.deleteAt(n);
  }
}

export class LObject {
  script: Script | null;
  lenient = false;
  /** Lower-cased names of the props whose stored value is a Lingo float. */
  floatProps: Set<string> | null = null;
  /** A runtime-provided object (`xtra:` / `sound:` / `timeout:`), whose methods
   *  the interpreter routes to the host rather than to script handlers. */
  readonly isHost: boolean;
  constructor(
    public scriptName: string,
    script: Script | null,
    public handlers: Map<string, Handler>,
    public props: Map<string, LVal> = new Map(),
    public id = '',
  ) {
    this.script = script;
    this.isHost = /^(?:xtra|sound|timeout):/.test(scriptName);
  }
}

export class LScriptRef {
  constructor(public script: Script) {}
}

export class LMemberRef {
  constructor(
    public number: number,
    public name: string,
    public kind: string,
    public castLibNumber = 1,
    public host?: MemberHost,
  ) {}
}

export class LSpriteRef {
  constructor(public channel: number, public host?: MemberHost) {}
}

export class LCastLibRef {
  constructor(public number: number, public name: string, public host?: MemberHost) {}
}

export class LWindowRef {
  constructor(public id: string, public host?: MemberHost) {}
}

/**
 * Inverse of the projective map that sends the unit square to the four
 * destination points `quad` = [x0,y0, x1,y1, x2,y2, x3,y3] (top-left,
 * top-right, bottom-right, bottom-left), returned row-major as a 3x3 matrix
 * [m00,m01,m02, m10,m11,m12, m20,m21,m22]. Applying it to a destination pixel
 * `(X, Y, 1)` yields the normalized source coordinate `(u, v)`. Returns `null`
 * when the quad is degenerate (a zero-area or unbounded projective map).
 *
 * This is what Director does for a four-point `destinationRect`:
 * `image.copyPixels(src, [p0, p1, p2, p3], srcRect)` paints the source rect onto
 * the QUADRILATERAL, not into its bounding box — the hh_entry_jp 3D screen
 * scroller folds its 2D canvas through exactly such quads. For a parallelogram
 * the projective map is exactly affine, which is every quad the corpus builds
 * by shearing; a true perspective quad (the four corners not forming a
 * parallelogram) is handled by the same matrix.
 */
export function inverseQuadTransform(quad: readonly number[]): number[] | null {
  const [x0, y0, x1, y1, x2, y2, x3, y3] = quad;
  const dx1 = x1 - x2;
  const dx2 = x3 - x2;
  const dy1 = y1 - y2;
  const dy2 = y3 - y2;
  const den = dx1 * dy2 - dx2 * dy1;
  if (Math.abs(den) < 1e-12) return null;
  const sq = x0 - x1 + x2 - x3;
  const sy = y0 - y1 + y2 - y3;
  const g = (sq * dy2 - dx2 * sy) / den;
  const h = (dx1 * sy - sq * dy1) / den;
  const a = x1 - x0 + g * x1;
  const b = x3 - x0 + h * x3;
  const c = x0;
  const d = y1 - y0 + g * y1;
  const e = y3 - y0 + h * y3;
  const f = y0;
  // Invert [a b c; d e f; g h 1].
  const det = a * (e - f * h) - b * (d - f * g) + c * (d * h - e * g);
  if (Math.abs(det) < 1e-12) return null;
  const inv = 1 / det;
  return [
    (e - f * h) * inv, (c * h - b) * inv, (b * f - c * e) * inv,
    (f * g - d) * inv, (a - c * g) * inv, (c * d - a * f) * inv,
    (d * h - e * g) * inv, (b * g - a * h) * inv, (a * e - b * d) * inv,
  ];
}

const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

/** The RGBA bytes as whole pixels, or null when the buffer cannot be viewed so. */
function pixels32(data: Uint8Array): Uint32Array | null {
  if (!LITTLE_ENDIAN || (data.byteOffset & 3) !== 0) return null;
  return new Uint32Array(data.buffer, data.byteOffset, data.byteLength >> 2);
}

/** Scratch for copyPixels: the source column of each destination column. */
let columns = new Int32Array(0);

function packRgba(r: number, g: number, b: number): number {
  return (0xff000000 | ((b & 0xff) << 16) | ((g & 0xff) << 8) | (r & 0xff)) >>> 0;
}

export class LImage {
  data: Uint8Array | null = null;
  dirty = false;
  palette?: number[][];
  depth = 32;
  indices?: Uint8Array | null = null;
  /**
   * The movie has WRITTEN pixels into this image, so `indices` (the palette
   * indices the member was DECODED with) no longer describe the surface.
   *
   * Index-based rules must stop reading them once this is set, or they operate
   * on the wrong pixel positions entirely: `screen3d` (hh_entry_jp) is a member
   * the Entry Image Scroller paints over every frame, and the ink-36 index key
   * was resolving "border-connected palette-0" against the ORIGINAL screen art —
   * 5834 positions of the freshly painted frame were punched transparent, which
   * is what made the scroller look broken.
   *
   * Set by the engine's `imageMutated` (the hook the interpreter fires after
   * every pixel-writing Lingo call). Camera/photo media keeps its OWN freshly
   * decoded indices, which is why this is a paint flag and not "the member has
   * an image": `set member.media` decodes an index raster and those indices are
   * exactly what the bake wants.
   */
  indicesStale = false;
  paletteRef: LVal = VOID;
  /** Built by `image(w, h, depth, paletteRef)`: a surface of palette slots, not true colours. */
  takesSlots = false;
  useAlpha = false;
  /**
   * Pixels where translucent art was pasted onto the pure white background of
   * this canvas: the mixed colour that was stored, and the art's own opacity.
   * An entry counts only while the pixel still holds that colour, so any later
   * paint retires it. See restoreGlass.
   */
  private glass: { rgb: Uint32Array; alpha: Uint8Array } | null = null;

  constructor(public width = 0, public height = 0) {}

  /** Opacity recorded for pixel `i` of a surface holding `d`, or 0 when it has none. */
  private glassAt(i: number, d: ArrayLike<number>): number {
    const g = this.glass;
    if (!g || i >= g.alpha.length || g.alpha[i] === 0) return 0;
    const o = i * 4;
    return d[o + 3] === 255 && g.rgb[i] === ((d[o] << 16) | (d[o + 1] << 8) | d[o + 2]) ? g.alpha[i] : 0;
  }

  private setGlass(i: number, alpha: number, d: Uint8Array): void {
    const size = Math.max(0, Math.round(this.width)) * Math.max(0, Math.round(this.height));
    if (!this.glass || this.glass.alpha.length !== size) {
      this.glass = { rgb: new Uint32Array(size), alpha: new Uint8Array(size) };
    }
    const o = i * 4;
    this.glass.rgb[i] = (d[o] << 16) | (d[o + 1] << 8) | d[o + 2];
    this.glass.alpha[i] = alpha;
  }

  /** Carry the glass along with an unscaled Copy-ink blit (canvas -> member image). */
  private copyGlass(src: LImage, dx: number, dy: number, sx0: number, sy0: number, w: number, h: number): void {
    const s = src.ensure();
    const d = this.ensure();
    const sw = Math.round(src.width);
    const sh = Math.round(src.height);
    const dw = Math.round(this.width);
    const dh = Math.round(this.height);
    for (let y = Math.max(0, -dy, -sy0); y < h && dy + y < dh && sy0 + y < sh; y++) {
      for (let x = Math.max(0, -dx, -sx0); x < w && dx + x < dw && sx0 + x < sw; x++) {
        const alpha = src.glassAt((sy0 + y) * sw + sx0 + x, s);
        if (alpha !== 0) this.setGlass((dy + y) * dw + dx + x, alpha, d);
      }
    }
  }

  /**
   * Take the white background back out of translucent pixels in `pixels`, a copy
   * of this surface whose white has just been keyed (ink 36). The avatar's car
   * effects paste their window glass at `blend: 60` onto a white canvas
   * (`fx19_3`..`fx22_3`); keying only exact white left every pane an opaque
   * pale blue instead of showing the room behind it.
   */
  restoreGlass(pixels: Uint8ClampedArray): boolean {
    const g = this.glass;
    if (!g) return false;
    let changed = false;
    for (let i = 0; i < g.alpha.length; i++) {
      const alpha = this.glassAt(i, pixels);
      if (alpha === 0) continue;
      const o = i * 4;
      for (let c = 0; c < 3; c++) pixels[o + c] = Math.round((pixels[o + c] * 255 - 255 * (255 - alpha)) / alpha);
      pixels[o + 3] = alpha;
      changed = true;
    }
    return changed;
  }

  ensure(): Uint8Array {
    const w = Math.max(0, Math.round(this.width));
    const h = Math.max(0, Math.round(this.height));
    const need = w * h * 4;
    if (!this.data || this.data.length < need) this.data = new Uint8Array(need);
    return this.data;
  }

  resize(w: number, h: number): void {
    this.width = Math.max(0, Math.round(w));
    this.height = Math.max(0, Math.round(h));
    this.data = null;
    this.dirty = true;
  }

  remapPalette(target: number[][]): void {
    const src = this.palette;
    if (!src || !target || src.length < 2 || target.length < 2) return;
    const data = this.data;
    if (!data) return;
    const lut = new Map<string, number>();
    for (let i = 0; i < src.length; i++) {
      const k = `${src[i][0]},${src[i][1]},${src[i][2]}`;
      if (!lut.has(k)) lut.set(k, i);
    }
    const w = Math.max(0, Math.round(this.width));
    const h = Math.max(0, Math.round(this.height));
    for (let y = 0; y < h; y++) {
      let o = y * w * 4;
      for (let x = 0; x < w; x++) {
        const k = `${data[o]},${data[o + 1]},${data[o + 2]}`;
        const idx = lut.get(k);
        if (idx !== undefined && idx < target.length) {
          data[o] = target[idx][0];
          data[o + 1] = target[idx][1];
          data[o + 2] = target[idx][2];
        }
        o += 4;
      }
    }
    this.palette = target;
    this.dirty = true;
  }

  remapPaletteByIndices(indices: Uint8Array, target: number[][]): void {
    if (!target || target.length < 2) return;
    const data = this.data;
    if (!data) return;
    const w = Math.max(0, Math.round(this.width));
    const h = Math.max(0, Math.round(this.height));
    for (let y = 0; y < h; y++) {
      let o = y * w * 4;
      for (let x = 0; x < w; x++) {
        const idx = indices[y * w + x];
        if (idx < target.length) {
          data[o] = target[idx][0];
          data[o + 1] = target[idx][1];
          data[o + 2] = target[idx][2];
        }
        o += 4;
      }
    }
    this.palette = target;
    this.dirty = true;
  }

  private clamp(l: number, t: number, r: number, b: number) {
    const w = Math.max(0, Math.round(this.width));
    const h = Math.max(0, Math.round(this.height));
    const x1 = Math.max(0, Math.min(w, Math.round(l)));
    const y1 = Math.max(0, Math.min(h, Math.round(t)));
    const x2 = Math.max(0, Math.min(w, Math.round(r)));
    const y2 = Math.max(0, Math.min(h, Math.round(b)));
    if (x1 >= x2 || y1 >= y2) return null;
    return { x1, y1, x2, y2 };
  }

  fillRect(l: number, t: number, r: number, b: number, color: LColor | null): void {
    const rc = this.clamp(l, t, r, b);
    if (!rc || !color) return;
    this.dirty = true;
    const data = this.ensure();
    const w = Math.max(0, Math.round(this.width));
    const px = pixels32(data);
    if (px) {
      const word = packRgba(color.red, color.green, color.blue);
      if (rc.x1 === 0 && rc.x2 === w) px.fill(word, rc.y1 * w, rc.y2 * w);
      else for (let y = rc.y1; y < rc.y2; y++) px.fill(word, y * w + rc.x1, y * w + rc.x2);
      return;
    }
    for (let y = rc.y1; y < rc.y2; y++) {
      let o = (y * w + rc.x1) * 4;
      for (let x = rc.x1; x < rc.x2; x++) {
        data[o++] = color.red;
        data[o++] = color.green;
        data[o++] = color.blue;
        data[o++] = 255;
      }
    }
  }

  drawRect(l: number, t: number, r: number, b: number, color: LColor | null, lineSize = 1): void {
    const rc = this.clamp(l, t, r, b);
    if (!rc || !color) return;
    const ls = Math.max(1, Math.round(lineSize) || 1);
    this.fillRect(rc.x1, rc.y1, rc.x2, Math.min(rc.y2, rc.y1 + ls), color);
    this.fillRect(rc.x1, Math.max(rc.y1, rc.y2 - ls), rc.x2, rc.y2, color);
    this.fillRect(rc.x1, rc.y1, Math.min(rc.x2, rc.x1 + ls), rc.y2, color);
    this.fillRect(Math.max(rc.x1, rc.x2 - ls), rc.y1, rc.x2, rc.y2, color);
  }

  /** An unfilled ellipse inscribed in the rect. The part off the surface is cut. */
  drawOval(l: number, t: number, r: number, b: number, color: LColor | null, lineSize = 1): void {
    const rc = this.clamp(l, t, r, b);
    if (!rc || !color) return;
    const cx = (Math.round(l) + Math.round(r)) / 2;
    const cy = (Math.round(t) + Math.round(b)) / 2;
    const rx = Math.max(0.5, Math.abs(Math.round(r) - Math.round(l)) / 2);
    const ry = Math.max(0.5, Math.abs(Math.round(b) - Math.round(t)) / 2);
    const ls = Math.max(1, Math.round(lineSize) || 1);
    const inside = (x: number, y: number): boolean => ((x + 0.5 - cx) / rx) ** 2 + ((y + 0.5 - cy) / ry) ** 2 <= 1;
    this.dirty = true;
    const data = this.ensure();
    const w = Math.max(0, Math.round(this.width));
    for (let y = rc.y1; y < rc.y2; y++) {
      for (let x = rc.x1; x < rc.x2; x++) {
        if (!inside(x, y)) continue;
        // Interior: the ellipse carries on for a full line width on every side.
        if (inside(x - ls, y) && inside(x + ls, y) && inside(x, y - ls) && inside(x, y + ls)) continue;
        const o = (y * w + x) * 4;
        data[o] = color.red;
        data[o + 1] = color.green;
        data[o + 2] = color.blue;
        data[o + 3] = 255;
      }
    }
  }

  drawLine(x1: number, y1: number, x2: number, y2: number, color: LColor | null): void {
    if (!color) return;
    this.dirty = true;
    const data = this.ensure();
    const w = Math.max(0, Math.round(this.width));
    const h = Math.max(0, Math.round(this.height));
    let x = Math.round(x1);
    let y = Math.round(y1);
    const ex = Math.round(x2);
    const ey = Math.round(y2);
    const dx = Math.abs(ex - x);
    const sx = x < ex ? 1 : -1;
    const dy = -Math.abs(ey - y);
    const sy = y < ey ? 1 : -1;
    let err = dx + dy;
    for (;;) {
      if (x >= 0 && x < w && y >= 0 && y < h) {
        const o = (y * w + x) * 4;
        data[o] = color.red;
        data[o + 1] = color.green;
        data[o + 2] = color.blue;
        data[o + 3] = 255;
      }
      if (x === ex && y === ey) break;
      const e2 = 2 * err;
      if (e2 >= dy) {
        err += dy;
        x += sx;
      }
      if (e2 <= dx) {
        err += dx;
        y += sy;
      }
    }
  }

  copyPixels(
    src: LImage,
    destRect: LRect,
    srcRect: LRect,
    ink = 0,
    blend = 255,
    backgroundKeyRgb = 0xffffff,
    mask: LImage | null = null,
    flipH = false,
    flipV = false,
    foreColorRgb = 0x000000,
    fgExplicit = false,
    bgExplicit = false,
    orient?: { a: number; b: number; c: number; d: number; e: number; f: number },
    quad?: readonly number[] | null,
    maskOffset?: LPoint,
  ): void {
    const s = src.ensure();
    const d = this.ensure();
    const sw = Math.max(0, Math.round(src.width));
    const sh = Math.max(0, Math.round(src.height));
    const dw = Math.max(0, Math.round(this.width));
    const dh = Math.max(0, Math.round(this.height));
    const dx = Math.round(destRect.left);
    const dy = Math.round(destRect.top);
    const sx0 = Math.round(srcRect.left);
    const sy0 = Math.round(srcRect.top);
    const srcW = Math.round(srcRect.right - srcRect.left);
    const srcH = Math.round(srcRect.bottom - srcRect.top);
    const destW = Math.round(destRect.right - destRect.left);
    const destH = Math.round(destRect.bottom - destRect.top);
    if (srcW <= 0 || srcH <= 0 || destW <= 0 || destH <= 0) return;
    this.dirty = true;

    const fullSurface =
      dx === 0 && dy === 0 && destW === dw && destH === dh &&
      sx0 === 0 && sy0 === 0 && srcW === sw && srcH === sh;
    if (fullSurface && !this.palette && src.palette) this.palette = src.palette;

    const maskData = mask ? mask.ensure() : null;
    const maskDx = maskOffset ? Math.round(maskOffset.locH) : 0;
    const maskDy = maskOffset ? Math.round(maskOffset.locV) : 0;
    const maskW = mask ? Math.max(0, Math.round(mask.width)) : 0;
    const maskH = mask ? Math.max(0, Math.round(mask.height)) : 0;
    // Coverage through an 8-bit mask. `Text Wrapper Class::createImgFromTxt`
    // runs `text.render.compatibility.mode=2` (the real v31 external_vars.txt
    // sets it, `Sites/v31/stuff/gamedata/external_vars.txt:59`): it builds an
    // 8-bit availability mask with `tFakeAlpha.copyPixels(pTextMem.image, …,
    // [#ink: 8])` — an ink-8 matte of the anti-aliased text raster over the
    // image's white fill, so a half-covered edge pixel lands as MID GREY — and
    // then pastes a single flat colour through it
    // (`copyPixels(tFakeSrc, …, [#maskImage: tFakeAlpha])`). Reading that mask
    // as a clip (paste everything whose grey is below "white") threw the
    // coverage away and made every real-font glyph bold: Verdana 10 in the
    // disconnected/error popup and Arial 9 in the terrace and park UIs.
    //
    // Director does not read that image as grey COVERAGE: a plain image handed
    // to `#maskImage` is a mask object, i.e. 1-bit ("Mask objects aren't image
    // objects; they're useful only with copyPixels", drmx2004:10769 — and the
    // engine's own createMask() is `luma < 128`). So the text mask stays a
    // CLIP, but at the half-grey outline instead of `any grey below white`:
    // that is what keeps a real glyph crisp at its true weight — the raster is
    // anti-aliased now, so the 50% outline is the glyph's real shape, while
    // clipping at 250 made every edge pixel opaque (bold) and pasting the grey
    // through as alpha made the whole string soft (blurry).
    //
    // The other 8-bit `#maskImage` user is the room/landscape mask
    // (`Landscape_Manager` / `Wall_Mask_Manager::renderMask`: fill the mask
    // WHITE, ink-36 copy a `%class%_mask` member in) and that one keeps its
    // own clip rule — its art's interior is dark grey (68/119 grey in
    // `0023_bitmap_wall_mask01`) but its edges are anti-aliased, so cutting
    // them at 128 would thin the wall coverage by a pixel. It is told apart by
    // what is pasted through it: the text path passes a single flat opaque
    // colour (`tFakeSrc`, a `fill(#shape: #rect)`), every mask-art path passes
    // real bitmap art.
    const textMask = !!(mask && maskData && mask.depth > 1 && mask.depth <= 8 && isFlatOpaqueColour(s, sw, sh));
    // The mask's grey IS the glyph's coverage (see above), but Chrome's
    // grayscale anti-aliasing spreads a wide, very light skirt around every
    // glyph — measured on this corpus's own faces, a THIRD of the covered
    // pixels of a 10px Verdana sit below 64/255 alpha (`node
    // scripts/cdp-font-aa.mjs`: bands 101/66/66/81 with an ink area of 150.9
    // for 314 covered pixels). Pasting that straight through is the soft, blurry
    // look; clipping it to 1-bit is the hard, pixelated one. Dropping the light
    // skirt and stretching what is left back to full range restores the glyph's
    // real weight (145 against the 150.9 the coverage describes) with a thin
    // anti-aliased edge, which is what the hinted screen-font rasterizer the
    // corpus was built against produced.
    const TEXT_MASK_FLOOR = 32;

    const srcPalette = src.palette;
    const hasPalette = srcPalette && srcPalette.length > 0;
    const srcIndicesFresh = src.indicesStale ? null : src.indices;
    const matteMask = (ink === 8 || ink === 7) ? matteRegionMask(s, sw, sh, sx0, sy0, srcW, srcH, srcPalette, srcIndicesFresh, ink === 8) : null;
    // Ink 36 (Background transparent) keys the SPRITE's background colour — WHITE
    // unless the movie set one (`#bgColor`, handled by applyInkPixel below). For
    // indexed art whose palette entry 0 is NOT exactly white the INDEX is used as
    // well, but only while those indices still describe the pixels (see
    // `indicesStale`): the rule exists for the landscape's `%dir% %class%_mask`
    // art, and it must never run against a surface the movie has painted over.
    //
    // BY INDEX only when the palette CALLS entry 0 white. Every `%class%_mask`
    // member in the corpus has `#ffffff` there (and white-dominant pixels — the
    // mask art is a white mask), so the index test is just a more robust way to
    // remove a white background, catching the off-white and dithered whites the
    // exact colour test misses. Without that gate it removed whatever happened to
    // sit at index 0, which for plenty of art is the ARTWORK: the friend list's
    // frame pieces are drawn with `#ink: 36` and `friend_list_bottom_right`'s
    // palette entry 0 is its amber rim (`#ffcb00`, 65% of the piece), so the
    // window's bottom-right corner deleted itself while being composed into the
    // window buffer ("bottom_right is rendering transparent").
    //
    // The gate here used to be `palette && src.depth <= 8`, which is dead: the
    // engine's member rasters carry `palette` + `indices` but never set `depth`
    // (default 32 — see Engine.memberImage), so ink 36 keyed NOTHING in the CPU
    // composite path. `Wall_Mask_Manager::renderMask` is what needs it: it fills
    // the mask image WHITE and copies each window's `%dir% %class%_mask` member
    // into it with `[#ink: 36]`, and the landscape is then blitted through that
    // mask (`copyPixels(tBgImg, …, [#maskImage: tMask])` skips every white mask
    // pixel). With nothing keyed, the mask member's white background landed in
    // the mask too, the outside view was never copied inside the window, and the
    // window showed the mask's white fill — "the inside of the window is white".
    const srcP0 = ink === 36 && hasPalette ? srcPalette[0] : null;
    const srcP0IsWhite = !!srcP0 && srcP0[0] >= 232 && srcP0[1] >= 232 && srcP0[2] >= 232;
    const srcIndices = ink === 36 && srcP0IsWhite && srcIndicesFresh && srcIndicesFresh.length >= sw * sh ? srcIndicesFresh : null;
    const srcBgRgb = ink === 36 && !srcIndices && hasPalette && (src.depth ?? 32) <= 8 ? srcPalette[0] : null;
    const srcKeysWhite = ink === 36 && !srcIndices && !srcBgRgb;

    const orientDet = orient ? orient.a * orient.e - orient.b * orient.d : 0;
    const orientInv = orientDet !== 0 ? 1 / orientDet : 0;
    // A four-point destination maps the source onto the quad: sample through
    // the inverse projective map and skip every destination pixel whose (u, v)
    // falls outside the unit square (the quad's bounding-box corners are NOT
    // part of a sheared quad).
    const quadInv = quad ? inverseQuadTransform(quad) : null;
    // With these inks at full blend an OPAQUE source pixel is stored as is, so
    // it needs neither applyInkPixel nor the 4-tuple that returns.
    const storesOpaque =
      blend >= 255 && ((ink === 0 && !fgExplicit && !bgExplicit) || (ink === 8 && !fgExplicit) || ink === 36);
    const keyRgb = backgroundKeyRgb & 0x00ffffff;
    // Plain Copy ink onto a rectangle (backdrops, buffer-to-buffer blits,
    // stretched fills): clip once, then move whole pixels in the same order as
    // below. `cols` maps destination to source columns when they differ.
    if (ink === 0 && storesOpaque && !mask && !quadInv && !orient) {
      const s32 = pixels32(s);
      const d32 = pixels32(d);
      if (s32 && d32) {
        const forceOpaque = this.depth <= 8;
        let xFrom = Math.max(0, -dx);
        let xTo = Math.min(destW, dw - dx);
        let cols: Int32Array | null = null;
        if (flipH || srcW !== destW) {
          cols = new Int32Array(Math.max(0, xTo));
          for (let x = xFrom; x < xTo; x++) {
            const sx = sx0 + Math.trunc(((flipH ? destW - 1 - x : x) * srcW) / destW);
            cols[x] = sx >= 0 && sx < sw ? sx : -1;
          }
        } else {
          xFrom = Math.max(xFrom, -sx0);
          xTo = Math.min(xTo, sw - sx0);
        }
        for (let y = Math.max(0, -dy); y < destH && dy + y < dh; y++) {
          const sy = sy0 + Math.trunc(((flipV ? destH - 1 - y : y) * srcH) / destH);
          if (sy < 0 || sy >= sh) continue;
          const row = sy * sw;
          let dp = (dy + y) * dw + dx + xFrom;
          for (let x = xFrom; x < xTo; x++, dp++) {
            const sx = cols ? cols[x] : sx0 + x;
            if (sx < 0) continue;
            const word = s32[row + sx];
            const a = word >>> 24;
            if (a === 255) d32[dp] = word;
            else if (a !== 0) {
              const di = dp * 4;
              const out = alphaBlendPixel(
                word & 0xff, (word >> 8) & 0xff, (word >> 16) & 0xff, a, d[di], d[di + 1], d[di + 2], d[di + 3],
              );
              d[di] = out[0];
              d[di + 1] = out[1];
              d[di + 2] = out[2];
              d[di + 3] = forceOpaque ? 255 : out[3];
            } else if (forceOpaque) d[dp * 4 + 3] = 255;
          }
        }
        if (src.glass && src !== this && !cols && !flipV && srcH === destH) {
          this.copyGlass(src, dx, dy, sx0, sy0, destW, destH);
        }
        return;
      }
    }
    // Source column of every destination column; the quad and rotated paths map per pixel.
    const straight = !quadInv && !(orient && orientInv !== 0);
    if (straight) {
      if (columns.length < destW) columns = new Int32Array(destW);
      for (let x = 0; x < destW; x++) columns[x] = sx0 + Math.trunc(((flipH ? destW - 1 - x : x) * srcW) / destW);
    }
    const srcColumns = columns;
    // Ink 41 at full blend multiplies an opaque source by the background colour
    // and stores it: every body part of every avatar is drawn this way.
    const tints = ink === 41 && blend >= 255;
    const tintR = (backgroundKeyRgb >> 16) & 0xff;
    const tintG = (backgroundKeyRgb >> 8) & 0xff;
    const tintB = backgroundKeyRgb & 0xff;
    const mayBeGlass = blend > 0 && blend < 255 && this.depth > 8 && (ink === 0 || ink === 8 || ink === 36);
    for (let y = 0; y < destH; y++) {
      const py = dy + y;
      if (py < 0 || py >= dh) continue;
      const fy = flipV ? destH - 1 - y : y;
      const syRow = sy0 + Math.trunc((fy * srcH) / destH);
      const orientV = orient && orientInv !== 0 ? (py - dy) / destH : 0;
      if (!quadInv && !orient && (syRow < 0 || syRow >= sh)) continue;
      for (let x = 0; x < destW; x++) {
        const px = dx + x;
        if (px < 0 || px >= dw) continue;
        let sx: number;
        let sy: number;
        if (straight) {
          sx = srcColumns[x];
          sy = syRow;
        } else if (quadInv) {
          const qx = px + 0.5;
          const qy = py + 0.5;
          const w = quadInv[6] * qx + quadInv[7] * qy + quadInv[8];
          if (w === 0) continue;
          const u = (quadInv[0] * qx + quadInv[1] * qy + quadInv[2]) / w;
          const v = (quadInv[3] * qx + quadInv[4] * qy + quadInv[5]) / w;
          if (u < 0 || u >= 1 || v < 0 || v >= 1) continue;
          sx = sx0 + Math.trunc(u * srcW);
          sy = sy0 + Math.trunc(v * srcH);
        } else {
          const o = orient!;
          const u = (px - dx) / destW;
          sx = sx0 + Math.trunc((o.e * (u - o.c) - o.b * (orientV - o.f)) * orientInv * srcW);
          sy = sy0 + Math.trunc((-o.d * (u - o.c) + o.a * (orientV - o.f)) * orientInv * srcH);
          if (sx >= sx0 + srcW) sx = sx0 + srcW - 1;
          if (sy >= sy0 + srcH) sy = sy0 + srcH - 1;
        }
        if (sx < 0 || sx >= sw || sy < 0 || sy >= sh) continue;
        if (matteMask && matteMask[(sy - sy0) * srcW + (sx - sx0)] === 1) continue;
        const si = (sy * sw + sx) * 4;
        if (ink === 8 && s[si + 3] === 0) continue;
        if (ink === 1 && s[si + 3] === 0) continue;
        let maskAlpha = 255;
        const mx = sx - maskDx;
        const my = sy - maskDy;
        if (mask && maskData && mx >= 0 && mx < maskW && my >= 0 && my < maskH) {
          const mi = (my * maskW + mx) * 4;
          if (mask.depth <= 8) {
            const luma = ((77 * maskData[mi] + 150 * maskData[mi + 1] + 29 * maskData[mi + 2] + 128) >> 8) & 0xff;
            if (textMask) {
              const sharp = Math.round(((255 - luma - TEXT_MASK_FLOOR) * 255) / (255 - TEXT_MASK_FLOOR));
              if (sharp <= 0) continue;
              maskAlpha = Math.min(255, sharp);
            } else if (luma >= 250) {
              continue;
            }
          } else if (maskData[mi + 3] === 0) {
            continue;
          }
        }
        if (srcIndices) {
          if (srcIndices[sy * sw + sx] === 0) continue;
        } else if (srcBgRgb && s[si + 3] >= 128 && s[si] === srcBgRgb[0] && s[si + 1] === srcBgRgb[1] && s[si + 2] === srcBgRgb[2]) {
          continue;
        } else if (srcKeysWhite && s[si + 3] >= 128 && s[si] === 255 && s[si + 1] === 255 && s[si + 2] === 255) {
          continue;
        }
        const di = (py * dw + px) * 4;
        if (storesOpaque && maskAlpha === 255 && s[si + 3] === 255) {
          if (ink !== 36 || ((s[si] << 16) | (s[si + 1] << 8) | s[si + 2]) !== keyRgb) {
            d[di] = s[si];
            d[di + 1] = s[si + 1];
            d[di + 2] = s[si + 2];
            d[di + 3] = 255;
          } else if (this.depth <= 8) {
            d[di + 3] = 255;
          }
          continue;
        }
        if (tints && maskAlpha === 255 && s[si + 3] === 255) {
          d[di] = (s[si] * tintR) / 255;
          d[di + 1] = (s[si + 1] * tintG) / 255;
          d[di + 2] = (s[si + 2] * tintB) / 255;
          d[di + 3] = 255;
          continue;
        }
        // Opacity of what is already there: 0 on bare white, else 255 or its glass.
        let under = 255;
        if (mayBeGlass && maskAlpha === 255 && d[di + 3] === 255) {
          under = d[di] === 255 && d[di + 1] === 255 && d[di + 2] === 255 ? 0 : this.glassAt(di >> 2, d) || 255;
        }
        const out = applyInkPixel(s, si, d, di, ink, blend, backgroundKeyRgb, foreColorRgb, fgExplicit, bgExplicit);
        if (maskAlpha < 255 && out[3] > 0) {
          // Partial mask coverage: composite at the scaled alpha (a straight
          // copy would punch a translucent hole in an opaque destination).
          const covA = Math.trunc((out[3] * maskAlpha) / 255);
          alphaBlendPixel(out[0], out[1], out[2], covA, d[di], d[di + 1], d[di + 2], d[di + 3]);
        }
        d[di] = out[0];
        d[di + 1] = out[1];
        d[di + 2] = out[2];
        d[di + 3] = out[3];
        if (this.depth <= 8) d[di + 3] = 255;
        if (under < 255 && s[si + 3] === 255) {
          this.setGlass(di >> 2, Math.round(blend + (under * (255 - blend)) / 255), d);
        }
      }
    }
  }

  /**
   * Take over the palette slots of `src`, just copied whole and unscaled onto
   * this image. Several slots can hold the same colour (`floor_fuzzy1` has 33
   * whites: slot 0 is the background, the rest are floor), so once only the
   * colours are left `createMatte` cuts pieces of the floor out as background.
   */
  adoptSlots(src: LImage, flipH: boolean, flipV: boolean): void {
    const w = Math.max(0, Math.round(this.width));
    const h = Math.max(0, Math.round(this.height));
    const from = src.indicesStale ? null : src.indices;
    if (!this.takesSlots || src === this || !from || from.length < w * h) return;
    const slots = new Uint8Array(w * h);
    const d = this.ensure();
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const slot = from[(flipV ? h - 1 - y : y) * w + (flipH ? w - 1 - x : x)];
        const i = y * w + x;
        // Another colour table here: the numbers would mean other colours.
        const c = this.depth <= 8 ? this.palette?.[slot] : undefined;
        if (c && (c[0] !== d[i * 4] || c[1] !== d[i * 4 + 1] || c[2] !== d[i * 4 + 2])) return;
        slots[i] = slot;
      }
    }
    this.indices = slots;
    this.indicesStale = false;
  }

  crop(l: number, t: number, r: number, b: number): LImage {
    const rc = this.clamp(l, t, r, b);
    if (!rc || !this.data) return new LImage(0, 0);
    const out = new LImage(rc.x2 - rc.x1, rc.y2 - rc.y1);
    const srcW = Math.max(0, Math.round(this.width));
    const dst = out.ensure();
    const row = out.width * 4;
    for (let y = rc.y1; y < rc.y2; y++) {
      const so = (y * srcW + rc.x1) * 4;
      dst.set(this.data.subarray(so, so + row), (y - rc.y1) * row);
    }
    out.palette = this.palette;
    const srcH = Math.max(0, Math.round(this.height));
    if (this.indices && this.indices.length >= srcW * srcH) {
      const oi = new Uint8Array(out.width * out.height);
      for (let y = rc.y1; y < rc.y2; y++) {
        oi.set(this.indices.subarray(y * srcW + rc.x1, y * srcW + rc.x2), (y - rc.y1) * out.width);
      }
      out.indices = oi;
    }
    return out;
  }
}

export class LColor {
  paletteIndex?: number;
  /** The number a `paletteIndex(n)` colour was made with: painted into an
   *  indexed image it is that image's own entry n, not the movie palette's. */
  slot?: number;
  constructor(public red = 0, public green = 0, public blue = 0) {}
}

function combineAlpha(srcAlpha: number, blendAlpha: number): number {
  if (srcAlpha <= 0 || blendAlpha <= 0) return 0;
  if (srcAlpha >= 255) return blendAlpha;
  if (blendAlpha >= 255) return srcAlpha;
  return Math.trunc((srcAlpha * blendAlpha) / 255);
}

function alphaBlendPixel(sr: number, sg: number, sb: number, sa: number, dr: number, dg: number, db: number, da: number): Int32Array {
  if (sa <= 0) return pixel(dr, dg, db, da);
  if (sa >= 255) return pixel(sr, sg, sb, 255);
  // Straight-alpha "over": a_out = sa + da * (1 - sa).
  //
  // The old formula divided the SOURCE term by sa a second time
  // (`(sa * sa + da * inv) / 255`) and clamped with max(., sa), which silently
  // DROPPED the destination alpha on every blended draw: an ink-36 element at
  // blend 50 over a solid panel left the panel at alpha 191, so the room showed
  // through it. That is the catalogue purse/credits row (blends 20/30) and the
  // kiosk roommatic input veils (`whitepixel`, blends 70 and 20); measuring the
  // element buffers showed exactly the broken outputs,
  // alpha 201/214 where a 21%-transparent hole sat over the panel.
  //
  // The destination weight also has to carry da, not 255, or the colour is
  // darkened when drawing onto a still-transparent buffer. For an opaque
  // destination (da = 255, the common case) both terms collapse to the previous
  // colour maths, so only the alpha — and the transparent-destination colour —
  // change.
  const dw = (da * (255 - sa)) / 255;
  const a = sa + dw;
  if (a <= 0) return pixel(dr, dg, db, da);
  const r = Math.round((sr * sa + dr * dw) / a);
  const g = Math.round((sg * sa + dg * dw) / a);
  const b = Math.round((sb * sa + db * dw) / a);
  return pixel(r, g, b, Math.round(a));
}

function maskAlphaFromPixel(s: Uint8Array, si: number): number {
  return s[si + 3];
}

/**
 * Is this surface ONE flat, fully opaque colour? The corpus's text path builds
 * exactly that and pastes it through an 8-bit mask (`Text Wrapper Class`:
 * `tFakeSrc = image(w, h, 32)` then `fill(tFakeSrc.rect, [#color: ..., #shape:
 * #rect])`), which is how copyPixels tells that paste apart from the mask-art
 * pastes that go through a `%class%_mask`/landscape mask (see the coverage
 * note in copyPixels).
 */
function isFlatOpaqueColour(s: Uint8Array, w: number, h: number): boolean {
  const n = w * h;
  if (n <= 0 || s.length < n * 4) return false;
  const r = s[0];
  const g = s[1];
  const b = s[2];
  if (s[3] !== 255) return false;
  // Stride so the check stays cheap on a full-screen surface but still samples
  // every region (a gradient would show up long before the stride wraps).
  const step = Math.max(1, Math.floor(n / 4096));
  for (let i = step; i < n; i += step) {
    const o = i * 4;
    if (s[o] !== r || s[o + 1] !== g || s[o + 2] !== b || s[o + 3] !== 255) return false;
  }
  return true;
}


/** Where applyInkPixel and alphaBlendPixel leave their answer (r, g, b, a). One
 *  buffer for all, since they run per pixel: read it before the next call. */
const PIXEL = new Int32Array(4);

function pixel(r: number, g: number, b: number, a: number): Int32Array {
  PIXEL[0] = r;
  PIXEL[1] = g;
  PIXEL[2] = b;
  PIXEL[3] = a;
  return PIXEL;
}

function applyInkPixel(
  s: Uint8Array,
  si: number,
  d: Uint8Array,
  di: number,
  ink: number,
  blend: number,
  backgroundKeyRgb: number,
  foreColorRgb = 0x000000,
  fgExplicit = false,
  bgExplicit = false,
): Int32Array {
  const sa = s[si + 3];
  let sr = s[si];
  let sg = s[si + 1];
  let sb = s[si + 2];
  const dr = d[di];
  const dg = d[di + 1];
  const db = d[di + 2];
  const da = d[di + 3];

  const srcRgb = (sr << 16) | (sg << 8) | sb;
  if ((ink === 0 && (fgExplicit || bgExplicit)) || (ink === 8 && fgExplicit)) {
    const maxC = Math.max(sr, sg, sb);
    const minC = Math.min(sr, sg, sb);
    if (maxC - minC <= 16) {
      const effFgR = fgExplicit ? (foreColorRgb >> 16) & 0xff : 0;
      const effFgG = fgExplicit ? (foreColorRgb >> 8) & 0xff : 0;
      const effFgB = fgExplicit ? foreColorRgb & 0xff : 0;
      const effBgR = bgExplicit ? (backgroundKeyRgb >> 16) & 0xff : 255;
      const effBgG = bgExplicit ? (backgroundKeyRgb >> 8) & 0xff : 255;
      const effBgB = bgExplicit ? backgroundKeyRgb & 0xff : 255;
      if (effFgR !== 0 || effFgG !== 0 || effFgB !== 0 || effBgR !== 255 || effBgG !== 255 || effBgB !== 255) {
        const gray = (sr + sg + sb) / 3;
        const fgGray = (effFgR + effFgG + effFgB) / 3;
        if (Math.abs(gray - fgGray) > 24) {
          const t = gray / 255;
          sr = Math.round((1 - t) * effFgR + t * effBgR);
          sg = Math.round((1 - t) * effFgG + t * effBgG);
          sb = Math.round((1 - t) * effFgB + t * effBgB);
        }
      }
    }
  }

  if (ink === 1) {
    if (sa === 0) return pixel(dr, dg, db, da);
    return srcRgb === 0xffffff ? pixel(dr, dg, db, da) : pixel(sr, sg, sb, 255);
  }
  if (ink === 2) {
    return pixel(dr ^ sr, dg ^ sg, db ^ sb, 255);
  }
  if (ink === 3) {
    return pixel(Math.trunc((sr + dr) / 2), Math.trunc((sg + dg) / 2), Math.trunc((sb + db) / 2), 255);
  }
  if (ink === 4) {
    return pixel(255 - sr, 255 - sg, 255 - sb, 255);
  }
  if (ink === 5) {
    return srcRgb === 0 ? pixel(dr, dg, db, da) : pixel(255 - sr, 255 - sg, 255 - sb, 255);
  }
  if (ink === 6) {
    // Not Reverse is NOT a bitwise op here: the corpus's only ink-6 item has a
    // band art whose R and B are 0, and the
    // documented `dst ^ ~src` pins that band to magenta in every room while the
    // live client paints the DESTINATION's brightness as a duotone line. Full
    // derivation + the screenshot calibration in stage/blendFilters.ts and
    // stage/matte.ts (`duotoneRampRgb` is the shared CPU/GPU twin). Both ends of
    // that line are DERIVED from the colour of the sprite's own art (`srcRgb`),
    // so a second item using this ink ramps in its own colour.
    if (sa === 0) return pixel(dr, dg, db, da);
    const [xr, xg, xb] = duotoneRampRgb(dr, dg, db, srcRgb);
    return sa === 255 ? pixel(xr, xg, xb, 255) : alphaBlendPixel(xr, xg, xb, sa, dr, dg, db, da);
  }
  if (ink === 7) {
    return pixel(
      Math.trunc(((255 - sr) + dr) / 2),
      Math.trunc(((255 - sg) + dg) / 2),
      Math.trunc(((255 - sb) + db) / 2),
      255);
  }
  if (ink === 8) {
    if (sa === 0) return pixel(dr, dg, db, da);
    if (blend < 255) {
      const matteAlpha = Math.trunc((sa * blend) / 255);
      return matteAlpha === 0 ? pixel(dr, dg, db, da) : alphaBlendPixel(sr, sg, sb, matteAlpha, dr, dg, db, da);
    }
    return alphaBlendPixel(sr, sg, sb, sa, dr, dg, db, da);
  }
  if (ink === 9) {
    const alpha = combineAlpha(sa, maskAlphaFromPixel(s, si));
    return alpha === 0 ? pixel(dr, dg, db, da) : alphaBlendPixel(sr, sg, sb, alpha, dr, dg, db, da);
  }
  if (ink === 36) {
    if (sa === 0 || srcRgb === (backgroundKeyRgb & 0x00ffffff)) return pixel(dr, dg, db, da);
    if (blend < 255 || sa < 255) {
      return alphaBlendPixel(sr, sg, sb, combineAlpha(sa, blend), dr, dg, db, da);
    }
    return pixel(sr, sg, sb, 255);
  }
  if (ink === 32) {
    return alphaBlendPixel(sr, sg, sb, combineAlpha(sa, blend), dr, dg, db, da);
  }
  if (ink === 33) {
    return pixel(Math.min(255, sr + dr), Math.min(255, sg + dg), Math.min(255, sb + db), 255);
  }
  if (ink === 34) {
    return pixel(sr + dr, sg + dg, sb + db, 255);
  }
  if (ink === 35) {
    return pixel(Math.max(0, dr - sr), Math.max(0, dg - sg), Math.max(0, db - sb), 255);
  }
  if (ink === 37) {
    if (sa === 0) return pixel(dr, dg, db, da);
    return pixel(Math.max(sr, dr), Math.max(sg, dg), Math.max(sb, db), 255);
  }
  if (ink === 38) {
    // Subtract WRAPS: "If the color value of the new color is less than 0,
    // Director adds 256" (adobe_director_11.5.txt:3377). The raw difference is
    // returned here and masked on store into the byte buffer; ink 35 above is
    // the clamping Subtract Pin.
    return pixel(dr - sr, dg - sg, db - sb, 255);
  }
  if (ink === 39) {
    if (sa === 0) return pixel(dr, dg, db, da);
    return pixel(Math.min(sr, dr), Math.min(sg, dg), Math.min(sb, db), 255);
  }
  if (ink === 41) {
    if (sa === 0) return pixel(dr, dg, db, da);
    const br = (backgroundKeyRgb >> 16) & 0xff;
    const bg = (backgroundKeyRgb >> 8) & 0xff;
    const bb = backgroundKeyRgb & 0xff;
    const tr = Math.trunc((sr * br) / 255);
    const tg = Math.trunc((sg * bg) / 255);
    const tb = Math.trunc((sb * bb) / 255);
    return alphaBlendPixel(tr, tg, tb, combineAlpha(sa, blend), dr, dg, db, da);
  }
  if (ink === 42 || ink === 43) {
    return alphaBlendPixel(sr, sg, sb, combineAlpha(sa, blend), dr, dg, db, da);
  }

  if (blend < 255) {
    return alphaBlendPixel(sr, sg, sb, combineAlpha(sa, blend), dr, dg, db, da);
  }
  if (sa === 0) return pixel(dr, dg, db, da);
  if (sa < 255) return alphaBlendPixel(sr, sg, sb, sa, dr, dg, db, da);
  return pixel(sr, sg, sb, 255);
}

export function colorFrom(v: LVal): LColor | null {
  if (v instanceof LColor) return v;
  if (typeof v === 'number') return intColor(v);
  if (typeof v === 'string') return hexColor(v);
  if (v instanceof LList && v.items.length >= 3) {
    return new LColor(Math.round(asNum(v.items[0])), Math.round(asNum(v.items[1])), Math.round(asNum(v.items[2])));
  }
  if (v instanceof LPropList && v.props.has('color')) return colorFrom(v.props.get('color')!);
  return null;
}

export function intColor(n: number): LColor {
  const i = Math.round(n);
  return new LColor((i >> 16) & 0xff, (i >> 8) & 0xff, i & 0xff);
}

export function hexColor(s: string): LColor | null {
  let h = s.trim().replace(/^#/, '');
  // Director reads the colour from the LEADING hex digits and ignores whatever
  // follows them, so `rgb("FFFF33 Hello")` is the same yellow as `rgb("FFFF33")`.
  // The corpus depends on that: the stickie note window takes its paper colour
  // from `rgb(ttype)` where `ttype` is the first word of the item-data string the
  // server sends (its item-data field carries the colour, a SPACE, then the note
  // text in one string). A strict six-character test made every note with text
  // black while an empty one (colour alone) rendered fine.
  const leading = /^[0-9a-fA-F]{6}/.exec(h);
  if (leading) return intColor(parseInt(leading[0], 16));
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  if (h.length !== 6 || !/^[0-9a-fA-F]{6}$/.test(h)) return null;
  return intColor(parseInt(h, 16));
}

export class LStageRef {
  constructor(public width = 720, public height = 540) {}
}

export class LEmptyValue {}

export const LEMPTY = new LEmptyValue();
export const VOID: LVal = null;

export interface MemberHost {
  getMemberProp(m: LMemberRef, prop: string): LVal;
  setMemberProp(m: LMemberRef, prop: string, value: LVal): void;
  getSpriteProp(s: LSpriteRef, prop: string): LVal;
  setSpriteProp(s: LSpriteRef, prop: string, value: LVal): void;
  getCastLibProp(c: LCastLibRef, prop: string): LVal;
  setCastLibProp(c: LCastLibRef, prop: string, value: LVal): void;
  getWindowProp(w: LWindowRef, prop: string): LVal;
  setWindowProp(w: LWindowRef, prop: string, value: LVal): void;
  setMemberChunkProp(m: LMemberRef, chunk: string, from: number | undefined, to: number | undefined, prop: string, value: LVal): void;
  memberScript(m: LMemberRef): Script | null;
}

export function isTruthy(v: LVal): boolean {
  if (typeof v === 'number') return v !== 0;
  if (v === null) return false;
  if (v instanceof LEmptyValue) return false;
  if (typeof v === 'string') return v.length > 0;
  return true;
}

export function lingoListCompare(x: LVal, y: LVal): number {
  if (typeof x === 'number' && typeof y === 'number') return x - y;
  const sx = toLingoString(x).toLowerCase();
  const sy = toLingoString(y).toLowerCase();
  return sx < sy ? -1 : sx > sy ? 1 : 0;
}

/** Case-insensitive string equality, rejecting on the first letter when both are
 *  ASCII (most list searches compare strings that differ right there) before
 *  paying for two lower-cased copies. */
function equalsFolded(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length === 0 || b.length === 0) return false;
  let ca = a.charCodeAt(0);
  let cb = b.charCodeAt(0);
  if (ca < 128 && cb < 128) {
    if (ca >= 65 && ca <= 90) ca += 32;
    if (cb >= 65 && cb <= 90) cb += 32;
    if (ca !== cb) return false;
  }
  return a.toLowerCase() === b.toLowerCase();
}

export function lingoEquals(a: LVal, b: LVal): boolean {
  if (typeof a === 'number' && typeof b === 'number') return a === b;
  if (typeof a === 'string' && typeof b === 'string') return equalsFolded(a, b);
  if (a === null || b === null) {
    if (a === null && typeof b === 'number') return 0 === b;
    if (b === null && typeof a === 'number') return a === 0;
    return a === b;
  }
  if (a instanceof LEmptyValue || b instanceof LEmptyValue) {
    if (a instanceof LEmptyValue && b instanceof LEmptyValue) return true;
    if (a instanceof LEmptyValue && typeof b === 'string') return b.length === 0;
    if (b instanceof LEmptyValue && typeof a === 'string') return a.length === 0;
    return false;
  }
  // Lingo symbols fold case (#Info and #info are the SAME symbol) — and `=` is
  // the comparison proplist lookups use, so this is what makes symbol keys and
  // FUSE id lists case-insensitive (getOne/getPos/deleteOne/case-of).
  if (a instanceof LSymbol && b instanceof LSymbol) return equalsFolded(a.name, b.name);
  if (a instanceof LSymbol && typeof b === 'string') return equalsFolded(a.name, b);
  if (typeof a === 'string' && b instanceof LSymbol) return equalsFolded(a, b.name);
  if (typeof a === 'number' && typeof b === 'string') {
    const nb = Number(b);
    return !Number.isNaN(nb) && a === nb;
  }
  if (typeof a === 'string' && typeof b === 'number') {
    const na = Number(a);
    return !Number.isNaN(na) && na === b;
  }
  if (a instanceof LPoint && b instanceof LPoint) return a.locH === b.locH && a.locV === b.locV;
  if (a instanceof LRect && b instanceof LRect) return a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom;
  if (a instanceof LSpriteRef && b instanceof LSpriteRef) return a.channel === b.channel;
  if (a instanceof LMemberRef && b instanceof LMemberRef) return a.number === b.number && a.castLibNumber === b.castLibNumber;
  if (a instanceof LColor && b instanceof LColor) {
    return a.red === b.red && a.green === b.green && a.blue === b.blue;
  }
  if (a instanceof LObject && b instanceof LObject) return a === b;
  if (a instanceof LList && b instanceof LList) {
    if (a === b) return true;
    if (a.items.length !== b.items.length) return false;
    for (let i = 0; i < a.items.length; i++) {
      if (!lingoEquals(a.items[i], b.items[i])) return false;
    }
    return true;
  }
  if (a instanceof LPropList && b instanceof LPropList) {
    if (a === b) return true;
    if (a.props.size !== b.props.size) return false;
    const bKeys = [...b.props.keys()];
    for (const [k, v] of a.props) {
      const bi = bKeys.findIndex((bk) => bk === k && b.props.get(bk) !== undefined && lingoEquals(b.props.get(bk) as LVal, v));
      if (bi < 0) return false;
      bKeys.splice(bi, 1);
    }
    return true;
  }
  return false;
}

const INTEGER_KEY_RE = /^\d+$/;
const IDENT_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function propKeyToString(k: string): string {
  const raw = rawKeyOf(k);
  if (raw !== k) return toLingoString(raw);
  if (INTEGER_KEY_RE.test(k)) return k;
  if (IDENT_KEY_RE.test(k)) return '#' + k;
  return JSON.stringify(k);
}

export function toLingoString(v: LVal): string {
  if (v === null) return 'VOID';
  if (v instanceof LEmptyValue) return '';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'string') return v;
  if (v instanceof LSymbol) return '#' + v.name;
  if (v instanceof LPoint) return `point(${v.locH}, ${v.locV})`;
  if (v instanceof LRect) return `rect(${v.left}, ${v.top}, ${v.right}, ${v.bottom})`;
  if (v instanceof LList) {
    const n = v.items.length;
    if (n === 0) return '[]';
    let s = '[';
    for (let i = 0; i < n; i++) {
      if (i > 0) s += ', ';
      s += toLingoString(v.items[i]);
    }
    return s + ']';
  }
  if (v instanceof LPropList) {
    const parts: string[] = [];
    for (const [k, val] of v.props) {
      parts.push(`${propKeyToString(k)}: ${toLingoString(val)}`);
    }
    return '[' + parts.join(', ') + ']';
  }
  if (v instanceof LObject) return v.scriptName;
  if (v instanceof LScriptRef) return `script(${v.script.name || 'unnamed'})`;
  if (v instanceof LMemberRef) return `member(${v.number} of castLib ${v.castLibNumber})`;
  if (v instanceof LSpriteRef) return `sprite(${v.channel})`;
  if (v instanceof LCastLibRef) return `castLib(${v.number})`;
  if (v instanceof LWindowRef) return `window(${v.id})`;
  if (v instanceof LImage) return `image(${v.width}, ${v.height})`;
  // Director stringifies a colour as `rgb(r, g, b)` (or `paletteIndex(n)`), not
  // `color(...)`. The corpus slices that text apart: the pool's swimsuit window
  // builds what it sends to the server from `string(pSwimSuitColor)` by cutting
  // `char[5..length]` off the first item and `char[1..length-1]` off the third
  // (`Pellehyppy Interface Class` / `Mountain Interface Class`), i.e. it assumes
  // the "rgb(" prefix and the trailing ")". With `color(` the red channel came
  // out as `value("r(255")` = 0, so every swimsuit colour was sent to the room
  // as "0,G,B".
  if (v instanceof LColor) {
    if (v.paletteIndex !== undefined) return `paletteIndex(${v.paletteIndex})`;
    return `rgb(${v.red}, ${v.green}, ${v.blue})`;
  }
  if (v instanceof LStageRef) return `stage(${v.width}, ${v.height})`;
  return String(v);
}

/** The subset of PropPairs/Map used to resolve a stored key. */
export interface PropKeyLookup {
  keys(): IterableIterator<string>;
  has(k: string): boolean;
  /** Optional O(1) case-fold accelerator (PropPairs provides it — see lowerKey). */
  lowerKey?(k: string): string | undefined;
}

/**
 * Resolve a proplist/object key the way Lingo compares it. SYMBOL lookups
 * fold case (Director: "In property lists, symbols aren't case-sensitive, but
 * strings are case-sensitive" — drmx2004 scripting ref); STRING lookups match
 * the stored spelling exactly. Keys are STORED as written (getPropAt/
 * toLingoString keep the author's casing); a folded symbol hit returns the
 * stored key so writes reuse it — a mixed-case read/write pair can never grow
 * a case twin. Pass `symbol` from the access form: bracket/getaProp keys keep
 * symbolness when the source was `#name`; dot/identifier keys always fold.
 *
 * Corpus reason: `hh_room_utils/0071 Respect Manager Class` asks for `#Info`
 * on a table created under `#info`, and the dropmenu margin keys mix
 * `#marginh`/`#marginH`. The friend_list_drag regression (U169) came from
 * ALSO folding the STRING `"Friend List_drag"` onto the art key
 * `"friend_list_drag"`: `Resource_Manager::createMember`'s
 * `not voidp(pAllMemNumList[tMemName])` guard then found the art member's
 * number and returned it instead of allocating a buffer, so
 * `Window_Instance::buildVisual` painted the 220x29 window buffer over the
 * drag-strip art (invisible in-game, fine in the standalone probe).
 */
export function resolvePropKey(props: PropKeyLookup, key: string, symbol = true): string | undefined {
  if (props.has(key)) return key;
  if (!symbol) return undefined;
  // PropPairs carries a maintained fold index, so the fallback scan is only for a
  // plain Map (object instance props) and never runs for corpus proplists.
  if (props.lowerKey) return props.lowerKey(key);
  const lower = key.toLowerCase();
  for (const k of props.keys()) {
    if (k.toLowerCase() === lower) return k;
  }
  return undefined;
}

export function keyOf(v: LVal): string | undefined {
  if (v instanceof LSymbol) return v.name;
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  if (v instanceof LPoint) return `\u0000point:${v.locH},${v.locV}`;
  if (v instanceof LRect) return `\u0000rect:${v.left},${v.top},${v.right},${v.bottom}`;
  return undefined;
}

export function rawKeyOf(key: string): LVal {
  if (key.startsWith('\u0000point:')) {
    const parts = key.slice(7).split(',');
    if (parts.length === 2) return new LPoint(Number(parts[0]), Number(parts[1]));
  }
  if (key.startsWith('\u0000rect:')) {
    const parts = key.slice(6).split(',');
    if (parts.length === 4) {
      return new LRect(Number(parts[0]), Number(parts[1]), Number(parts[2]), Number(parts[3]));
    }
  }
  return key;
}

export function fontStyleFlags(fontStyle: LVal | undefined): { italic: boolean; bold: boolean; underline: boolean } {
  const flags = { italic: false, bold: false, underline: false };
  if (fontStyle === undefined || fontStyle === null) return flags;
  const items: LVal[] =
    fontStyle instanceof LList ? fontStyle.items :
    fontStyle instanceof LPropList ? [...fontStyle.props.values()] :
    [fontStyle];
  for (const it of items) {
    const n = it instanceof LSymbol ? it.name : typeof it === 'string' ? it : '';
    const lower = n.toLowerCase();
    if (lower === 'italic') flags.italic = true;
    else if (lower === 'bold') flags.bold = true;
    else if (lower === 'underline') flags.underline = true;
  }
  return flags;
}

export function ilkOf(v: LVal): LSymbol {
  if (v === null) return new LSymbol('void');
  if (v instanceof LEmptyValue) return new LSymbol('empty');
  if (typeof v === 'number') return new LSymbol(Number.isInteger(v) ? 'integer' : 'float');
  if (typeof v === 'string') return new LSymbol('string');
  if (v instanceof LSymbol) return new LSymbol('symbol');
  if (v instanceof LPoint) return new LSymbol('point');
  if (v instanceof LRect) return new LSymbol('rect');
  if (v instanceof LList) return new LSymbol('list');
  if (v instanceof LPropList) return new LSymbol('propList');
  if (v instanceof LObject) return new LSymbol('instance');
  if (v instanceof LScriptRef) return new LSymbol('script');
  if (v instanceof LMemberRef) return new LSymbol('member');
  if (v instanceof LSpriteRef) return new LSymbol('sprite');
  if (v instanceof LCastLibRef) return new LSymbol('castLib');
  if (v instanceof LWindowRef) return new LSymbol('window');
  if (v instanceof LImage) return new LSymbol('image');
  if (v instanceof LColor) return new LSymbol('color');
  return new LSymbol('datatype');
}

export function duplicateValue(v: LVal): LVal {
  if (v instanceof LList) return new LList(v.items.map(duplicateValue));
  if (v instanceof LPropList) {
    const props = new PropPairs();
    v.props.forEach((val, k) => props.append(k, duplicateValue(val)));
    return new LPropList(props);
  }
  if (v instanceof LPoint) return new LPoint(v.locH, v.locV);
  if (v instanceof LRect) return new LRect(v.left, v.top, v.right, v.bottom);
  if (v instanceof LColor) return new LColor(v.red, v.green, v.blue);
  if (v instanceof LImage) {
    const d = new LImage(v.width, v.height);
    if (v.data) d.data = v.data.slice();
    d.palette = v.palette;
    d.paletteRef = v.paletteRef;
    d.depth = v.depth;
    if (v.indices) d.indices = v.indices.slice();
    return d;
  }
  return v;
}

function listPlusList(a: LList, b: LList): LList {
  const n = Math.min(a.items.length, b.items.length);
  const out: LVal[] = [];
  for (let i = 0; i < n; i++) out.push(asNum(a.items[i]) + asNum(b.items[i]));
  return new LList(out);
}

function listPlusScalar(a: LList, s: LVal): LList {
  const n = asNum(s);
  return new LList(a.items.map((it) => asNum(it) + n));
}

function listMinusList(a: LList, b: LList): LList {
  const n = Math.min(a.items.length, b.items.length);
  const out: LVal[] = [];
  for (let i = 0; i < n; i++) out.push(asNum(a.items[i]) - asNum(b.items[i]));
  return new LList(out);
}

function listMinusScalar(a: LList, s: LVal): LList {
  const n = asNum(s);
  return new LList(a.items.map((it) => asNum(it) - n));
}

function scalarMinusList(s: LVal, a: LList): LList {
  const n = asNum(s);
  return new LList(a.items.map((it) => n - asNum(it)));
}

function listMulList(a: LList, b: LList): LList {
  const n = Math.min(a.items.length, b.items.length);
  const out: LVal[] = [];
  for (let i = 0; i < n; i++) out.push(asNum(a.items[i]) * asNum(b.items[i]));
  return new LList(out);
}

function listMulScalar(a: LList, s: LVal): LList {
  const n = asNum(s);
  return new LList(a.items.map((it) => asNum(it) * n));
}

export function lingoAdd(a: LVal, b: LVal): LVal {
  if (typeof a === 'number' && typeof b === 'number') return a + b;
  if (a instanceof LPoint && b instanceof LPoint) return new LPoint(a.locH + b.locH, a.locV + b.locV);
  if (a instanceof LPoint && b instanceof LList && b.items.length >= 2) {
    return new LPoint(a.locH + asNum(b.items[0]), a.locV + asNum(b.items[1]));
  }
  if (a instanceof LPoint && typeof b === 'number') return new LPoint(a.locH + b, a.locV + b);
  if (a instanceof LList && a.items.length >= 2 && b instanceof LPoint) {
    return new LPoint(asNum(a.items[0]) + b.locH, asNum(a.items[1]) + b.locV);
  }
  if (typeof a === 'number' && b instanceof LPoint) return new LPoint(a + b.locH, a + b.locV);
  if (a instanceof LRect && b instanceof LRect) return new LRect(a.left + b.left, a.top + b.top, a.right + b.right, a.bottom + b.bottom);
  if (a instanceof LRect && b instanceof LPoint) return new LRect(a.left + b.locH, a.top + b.locV, a.right + b.locH, a.bottom + b.locV);
  if (a instanceof LPoint && b instanceof LRect) return new LRect(b.left + a.locH, b.top + a.locV, b.right + a.locH, b.bottom + a.locV);
  if (a instanceof LRect && b instanceof LList && b.items.length >= 4) {
    return new LRect(a.left + asNum(b.items[0]), a.top + asNum(b.items[1]), a.right + asNum(b.items[2]), a.bottom + asNum(b.items[3]));
  }
  if (a instanceof LRect && typeof b === 'number') return new LRect(a.left + b, a.top + b, a.right + b, a.bottom + b);
  if (typeof a === 'number' && b instanceof LRect) return new LRect(a + b.left, a + b.top, a + b.right, a + b.bottom);
  if (a instanceof LList && b instanceof LList) return listPlusList(a, b);
  if (a instanceof LList && !(b instanceof LList)) return listPlusScalar(a, b);
  if (b instanceof LList && !(a instanceof LList)) return listPlusScalar(b, a);
  if (a instanceof LColor && b instanceof LColor) {
    return new LColor(Math.min(255, a.red + b.red), Math.min(255, a.green + b.green), Math.min(255, a.blue + b.blue));
  }
  if (typeof a === 'string' || typeof b === 'string') return toLingoString(a) + toLingoString(b);
  return null;
}

export function lingoSubtract(a: LVal, b: LVal): LVal {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (a instanceof LPoint && b instanceof LPoint) return new LPoint(a.locH - b.locH, a.locV - b.locV);
  if (a instanceof LPoint && b instanceof LList && b.items.length >= 2) {
    return new LPoint(a.locH - asNum(b.items[0]), a.locV - asNum(b.items[1]));
  }
  if (a instanceof LPoint && typeof b === 'number') return new LPoint(a.locH - b, a.locV - b);
  if (a instanceof LList && a.items.length >= 2 && b instanceof LPoint) {
    return new LPoint(asNum(a.items[0]) - b.locH, asNum(a.items[1]) - b.locV);
  }
  if (typeof a === 'number' && b instanceof LPoint) return new LPoint(a - b.locH, a - b.locV);
  if (a instanceof LRect && b instanceof LRect) return new LRect(a.left - b.left, a.top - b.top, a.right - b.right, a.bottom - b.bottom);
  if (a instanceof LRect && b instanceof LPoint) return new LRect(a.left - b.locH, a.top - b.locV, a.right - b.locH, a.bottom - b.locV);
  if (a instanceof LRect && b instanceof LList && b.items.length >= 4) {
    return new LRect(a.left - asNum(b.items[0]), a.top - asNum(b.items[1]), a.right - asNum(b.items[2]), a.bottom - asNum(b.items[3]));
  }
  if (a instanceof LRect && typeof b === 'number') return new LRect(a.left - b, a.top - b, a.right - b, a.bottom - b);
  if (typeof a === 'number' && b instanceof LRect) return new LRect(a - b.left, a - b.top, a - b.right, a - b.bottom);
  if (a instanceof LList && b instanceof LList) return listMinusList(a, b);
  if (a instanceof LList && !(b instanceof LList)) return listMinusScalar(a, b);
  if (b instanceof LList && !(a instanceof LList)) return scalarMinusList(a, b);
  if (a instanceof LColor && b instanceof LColor) {
    return new LColor(Math.max(0, a.red - b.red), Math.max(0, a.green - b.green), Math.max(0, a.blue - b.blue));
  }
  return null;
}

function parseDirFloat(s: string): number | null {
  if (s === '') return null;
  const t = s.trim();
  if (t === '' || t === '-') return 0;
  const n = Number(t);
  return Number.isNaN(n) ? null : n;
}

export function lingoMultiply(a: LVal, b: LVal): LVal {
  if (typeof a === 'number' && typeof b === 'number') return a * b;
  if (typeof a === 'string' && typeof b === 'number') {
    if (b === 0) return 0;
    const n = parseDirFloat(a);
    return n === null ? 123456789 : n * b;
  }
  if (typeof a === 'number' && typeof b === 'string') {
    return (parseDirFloat(b) ?? 0) * a;
  }
  if (typeof a === 'string' && typeof b === 'string') {
    return (parseDirFloat(a) ?? 0) * (parseDirFloat(b) ?? 0);
  }
  if (a instanceof LPoint && b instanceof LPoint) return new LPoint(a.locH * b.locH, a.locV * b.locV);
  if (a instanceof LPoint && b instanceof LList && b.items.length >= 2) {
    return new LPoint(a.locH * asNum(b.items[0]), a.locV * asNum(b.items[1]));
  }
  if (a instanceof LPoint && typeof b === 'number') return new LPoint(a.locH * b, a.locV * b);
  if (a instanceof LList && a.items.length >= 2 && b instanceof LPoint) {
    return new LPoint(asNum(a.items[0]) * b.locH, asNum(a.items[1]) * b.locV);
  }
  if (typeof a === 'number' && b instanceof LPoint) return new LPoint(a * b.locH, a * b.locV);
  if (a instanceof LRect && b instanceof LRect) return new LRect(a.left * b.left, a.top * b.top, a.right * b.right, a.bottom * b.bottom);
  if (a instanceof LRect && b instanceof LList && b.items.length >= 4) {
    return new LRect(a.left * asNum(b.items[0]), a.top * asNum(b.items[1]), a.right * asNum(b.items[2]), a.bottom * asNum(b.items[3]));
  }
  if (a instanceof LRect && typeof b === 'number') return new LRect(a.left * b, a.top * b, a.right * b, a.bottom * b);
  if (typeof a === 'number' && b instanceof LRect) return new LRect(a * b.left, a * b.top, a * b.right, a * b.bottom);
  if (a instanceof LList && b instanceof LList) return listMulList(a, b);
  if (a instanceof LList && !(b instanceof LList)) return listMulScalar(a, b);
  if (b instanceof LList && !(a instanceof LList)) return listMulScalar(b, a);
  return null;
}

/** One element of a division: whole numbers give a whole number, decimals do not. */
function divide(x: number, d: number, float: boolean): number {
  if (d === 0) return 0;
  return float || !Number.isInteger(x) || !Number.isInteger(d) ? x / d : Math.trunc(x / d);
}

/** A list holding any decimal is a list of decimals, its whole-valued ones too. */
function hasDecimals(l: LList): boolean {
  return l.items.some((v) => typeof v === 'number' && !Number.isInteger(v));
}

/**
 * Element-wise list division, the `/` counterpart of lingoAdd/lingoSubtract/
 * lingoMultiply. Director applies an arithmetic operator to every element when
 * one side is a list (`[255, 128, 0] / 255.0` -> `[1.0, 0.50196, 0]`), but `/`
 * had no list branch and fell through to `asNum(list)` = 0, so the whole
 * expression became 0 (or truncated toward zero for integer lists).
 *
 * hh_roomdimmer's Color Converter Class opens both converters with a list
 * divide (`RGBtoHSL`: `tRGB = tRGB / 255.0`, `HSLtoRGB`: `tHSL = tHSL / 255.0`),
 * so without this the room dimmer's entire colour pipeline evaluates to 0 and
 * the dimmer never applies a preset. Returns null when neither side is a list
 * so the interpreter keeps its float-aware scalar path.
 */
export function lingoDivide(a: LVal, b: LVal, float = false): LVal {
  if (a instanceof LList) {
    const f = float || hasDecimals(a) || (b instanceof LList && hasDecimals(b));
    return new LList(a.items.map((it, i) => divide(asNum(it), asNum(b instanceof LList ? b.items[i] ?? 0 : b), f)));
  }
  if (b instanceof LList) {
    const f = float || hasDecimals(b);
    return new LList(b.items.map((it) => divide(asNum(a), asNum(it), f)));
  }
  if (a instanceof LPoint || a instanceof LRect) {
    const by = (i: number): number =>
      b instanceof LPoint ? (i % 2 ? b.locV : b.locH) : b instanceof LRect ? [b.left, b.top, b.right, b.bottom][i] : asNum(b);
    if (a instanceof LPoint) return new LPoint(divide(a.locH, by(0), float), divide(a.locV, by(1), float));
    return new LRect(divide(a.left, by(0), float), divide(a.top, by(1), float), divide(a.right, by(2), float), divide(a.bottom, by(3), float));
  }
  return null;
}

export function lingoMod(a: LVal, b: LVal): LVal | null {
  if (a instanceof LList) {
    const d = asNum(b);
    const safe = (x: number): number => (d === 0 ? 0 : Math.trunc(x % d));
    return new LList(a.items.map((it) => (typeof it === 'number' ? safe(it) : safe(asNum(it)))));
  }
  return null;
}

export function lingoNegate(v: LVal): LVal | null {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'number') return -v;
  if (v instanceof LPoint) return new LPoint(-v.locH, -v.locV);
  if (v instanceof LRect) return new LRect(-v.left, -v.top, -v.right, -v.bottom);
  if (v instanceof LList) {
    return new LList(v.items.map((it) => -asNum(it)));
  }
  return null;
}

export function asNum(v: LVal): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'string') {
    const n = Number(v);
    return Number.isNaN(n) ? 0 : n;
  }
  if (v instanceof LSpriteRef) return v.channel;
  if (v instanceof LMemberRef) return v.number;
  return 0;
}

export function lingoConcat(v: LVal): string {
  if (v === null) return '';
  if (v instanceof LEmptyValue) return '';
  if (v instanceof LSymbol) return v.name;
  return toLingoString(v);
}
