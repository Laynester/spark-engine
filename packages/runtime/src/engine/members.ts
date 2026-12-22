import type { Script } from '../lingo/ast.js';
import type { CastFont, MemberKind } from '../bundle/types.js';
import type { LImage, LRect, LVal } from '../lingo/values.js';

export interface ShapeDef {
  shapeType: string;
  width: number;
  height: number;
  color: number;
  backColor: number;
  fillType: number;
  lineThickness: number;
  lineDirection: number;
  filled: boolean;
  outlineInvisible: boolean;
}

export function parseShapeText(content: string): ShapeDef {
  const d: ShapeDef = {
    shapeType: 'rect', width: 0, height: 0, color: 0xffffff, backColor: 0,
    fillType: 1, lineThickness: 0, lineDirection: 5, filled: true, outlineInvisible: false,
  };
  for (const line of content.split(/\r?\n/)) {
    const m = /^\s*([\w ]+?)\s*:\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase().replace(/\s+/g, '');
    const raw = m[2].trim();
    switch (key) {
      case 'shapetype': d.shapeType = raw.toLowerCase(); break;
      case 'width': d.width = parseInt(raw, 10) || 0; break;
      case 'height': d.height = parseInt(raw, 10) || 0; break;
      case 'color': d.color = parseInt(raw, 16); break;
      case 'backcolor': d.backColor = parseInt(raw, 16); break;
      case 'filltype': d.fillType = parseInt(raw, 10) || 0; break;
      case 'linethickness': d.lineThickness = parseInt(raw, 10) || 0; break;
      case 'linedirection': d.lineDirection = parseInt(raw, 10) || 0; break;
      case 'filled': d.filled = raw.toLowerCase() === 'yes' || raw === '1' || raw.toLowerCase() === 'true'; break;
      case 'outlineinvisible': d.outlineInvisible = raw.toLowerCase() === 'yes' || raw === '1' || raw.toLowerCase() === 'true'; break;
    }
  }
  return d;
}

export class Member {
  regX = 0;
  regY = 0;
  text?: string;
  raw?: Uint8Array;
  private _palette?: number[][];
  private _paletteSource?: () => number[][] | undefined;
  paletteTarget?: number[][];
  script?: Script;
  fileName?: string;
  /**
   * The name Director itself had for this member, when the bundle slug cannot be
   * trusted to carry it. The exporter replaces every space in a name with an
   * underscore for filesystem safety, which leaves the slug ambiguous —
   * `cloud_0_left` really is underscored, while the wall art really is
   * `leftwall dimmer_buttn_a_0`. The cast's `memberalias.index` field spells the
   * names the way Director did, so that arbitrates; only `member.name` as Lingo
   * sees it is affected, and the engine's own lookups keep using `name`
   * (normalizing _ <-> space, so both spellings resolve).
   */
  directorName?: string;
  image?: LImage;
  imagePainted = false;
  /** Film-loop members: ordered frame members, resolved from the manifest's
   *  `frames` numbers at cast load (filmRefs). The member's raw/palette/
   *  regpoint track the CURRENT frame — advanceFilmLoops live-copies them so
   *  the ordinary bitmap render path just works. */
  film?: Member[];
  /** Manifest frame numbers, resolved into `film` once the whole cast loads. */
  filmRefs?: number[];
  /** Film-loop members: per-frame sprite composition (member numbers + mini-
   *  stage placement), resolved from the manifest's `sprites`. When present
   *  the runtime composes each frame from these instead of showing a single
   *  member per frame. */
  filmSprites?: { member: Member; x: number; y: number; w: number; h: number; ink: number; blend: number }[][];
  /** Manifest sprite composition, resolved into `filmSprites` at cast load. */
  filmSpriteRefs?: { member: number; x: number; y: number; w: number; h: number; ink: number; blend: number }[][];
  /** Composed current frame of a sprite-composed film loop (RGBA, loop-sized). */
  filmImage?: LImage;
  /** Authored loop rect (the CASt initialRect): the mini-stage viewport the
   *  loop composes into. Canvas size lives in filmW/filmH; the origin anchors
   *  sprite placements. */
  filmX = 0;
  filmY = 0;
  /** Composed loop canvas size (the authored loop rect, else the bounding box
   *  of the sprite placements). */
  filmW = 0;
  filmH = 0;
  filmIndex = 0;
  color?: LVal;
  rect?: LRect;
  font?: LVal;
  fontSize?: LVal;
  alignment?: LVal;
  wordWrap?: LVal;
  fixedLineSpace?: LVal;
  fontStyle?: LVal;
  paletteRef?: LVal;
  textProps?: Map<string, LVal>;
  chunkStyles?: { from: number; to: number; font?: LVal; fontStyle?: LVal; color?: LVal }[];
  shape?: ShapeDef;

  constructor(
    public castLibNumber: number,
    public number: number,
    public name: string,
    public kind: MemberKind,
  ) {}

  /** The member's own colour table. Most members of a loaded cast are never
   *  drawn, so a table that comes from a file is read when first asked for. */
  get palette(): number[][] | undefined {
    if (this._paletteSource) {
      const read = this._paletteSource;
      this._paletteSource = undefined;
      this._palette = read();
    }
    return this._palette;
  }

  set palette(table: number[][] | undefined) {
    this._paletteSource = undefined;
    this._palette = table;
  }

  setPaletteSource(read: () => number[][] | undefined): void {
    this._paletteSource = read;
  }

  get width(): number {
    if (this.kind === 'text' && this.rect) return this.rect.width;
    if ((this.kind === 'bitmap' || this.kind === 'filmloop') && this.raw) {
      const size = readPngSize(this.raw);
      return size ? size.w : 0;
    }
    if (this.kind === 'shape' && this.shape) return this.shape.width;
    if (this.image) return this.image.width;
    return 0;
  }

  get height(): number {
    if (this.kind === 'text') {
      if (this.rect && this.rect.height > 0) return this.rect.height;
      const size = Math.round(Number(this.fontSize)) || 12;
      return size + 2;
    }
    if ((this.kind === 'bitmap' || this.kind === 'filmloop') && this.raw) {
      const size = readPngSize(this.raw);
      return size ? size.h : 0;
    }
    if (this.kind === 'shape' && this.shape) return this.shape.height;
    if (this.image) return this.image.height;
    return 0;
  }
}

export class CastLib {
  members = new Map<number, Member>();
  byName = new Map<string, Member>();
  fonts: CastFont[] = [];
  fontFiles: string[] = [];
  fileName?: string;
  preloadMode = 0;
  loaded = false;

  constructor(public number: number, public name: string) {}
}

export function readPngSize(bytes: Uint8Array): { w: number; h: number } | null {
  // PIX8 raw-indexed frames carry the size in the header (the bundler converts
  // indexed PNGs; everything else stays a PNG and parses below).
  if (bytes.length >= 8 && bytes[0] === 0x50 && bytes[1] === 0x49 && bytes[2] === 0x58 && bytes[3] === 0x38) {
    return { w: bytes[4] | (bytes[5] << 8), h: bytes[6] | (bytes[7] << 8) };
  }
  if (bytes.length < 24) return null;
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { w: dv.getUint32(16), h: dv.getUint32(20) };
}

export function normalizeTextLines(content: string): string {
  return content.replace(/\r\n/g, '\n').replace(/\n/g, '\r');
}

const colourEntries = new Map<number, number[]>();

/** One [r, g, b] per colour for all tables (nothing edits a table in place): a
 *  room's art brings some 400 tables, 100,000 entries, of mostly the same colours. */
function colourEntry(r: number, g: number, b: number): number[] {
  const key = (r * 1000 + g) * 1000 + b;
  let entry = colourEntries.get(key);
  if (entry === undefined) colourEntries.set(key, (entry = [r, g, b]));
  return entry;
}

export function parsePalette(content: string): number[][] {
  const lines = content.split(/\r?\n/);
  const colors: number[][] = [];
  for (const line of lines) {
    const m = /^\s*(\d{1,3})\s+(\d{1,3})\s+(\d{1,3})\s*$/.exec(line);
    if (m) colors.push(colourEntry(parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)));
  }
  return colors;
}

export function parsePaletteBytes(bytes: Uint8Array): number[][] {
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x50 && bytes[1] === 0x41 && bytes[2] === 0x4c && bytes[3] === 0x42
  ) {
    const count = bytes[4] | (bytes[5] << 8);
    const colors: number[][] = [];
    for (let i = 0; i < count; i++) {
      const o = 6 + i * 3;
      if (o + 2 >= bytes.length) break;
      colors.push(colourEntry(bytes[o], bytes[o + 1], bytes[o + 2]));
    }
    return colors;
  }
  return parsePalette(new TextDecoder().decode(bytes));
}
