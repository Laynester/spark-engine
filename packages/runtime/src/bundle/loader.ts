import { inflateSync, unzipSync } from 'fflate';
import type { BundleManifest, CastManifest } from './types.js';

const textDecoder = new TextDecoder();

function isSparkBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x53 && bytes[1] === 0x50 && bytes[2] === 0x4b && bytes[3] === 0x31;
}

function inflateSpark(bytes: Uint8Array): { index: Record<string, [number, number]>; body: Uint8Array } {
  const payload = inflateSync(bytes.subarray(4));
  const nl = payload.indexOf(0x0a);
  if (nl < 0) throw new Error('bundle has no bundle-manifest.json entry');
  const index = JSON.parse(textDecoder.decode(payload.subarray(0, nl))) as Record<string, [number, number]>;
  return { index, body: payload.subarray(nl + 1) };
}

export interface BundleData {
  files: Record<string, Uint8Array>;
  manifest: BundleManifest;
}

export interface BundleSource {
  fetchBundle(name: string, onProgress?: (soFar: number, total: number) => void, urlHint?: string): Promise<Uint8Array | null>;
}

export function castHintDir(urlHint: string, movieDir: string): string {
  const q = urlHint.indexOf('?');
  let clean = q >= 0 ? urlHint.slice(0, q) : urlHint;
  try {
    clean = new URL(clean, movieDir).href;
  } catch {
  }
  return clean.slice(0, clean.lastIndexOf('/') + 1);
}

export function createBundleFromZipBytes(bytes: Uint8Array): BundleData {
  const unzipped = unzipSync(bytes);
  const manifestEntry = unzipped['bundle-manifest.json'];
  if (!manifestEntry) throw new Error('bundle has no bundle-manifest.json entry');
  const manifest = JSON.parse(textDecoder.decode(manifestEntry)) as BundleManifest;
  return { files: unzipped, manifest };
}

function bundleFromInflated(index: Record<string, [number, number]>, body: Uint8Array): BundleData {
  const files: Record<string, Uint8Array> = {};
  for (const [path, [off, len]] of Object.entries(index)) {
    files[path] = body.subarray(off, off + len);
  }
  const manifestEntry = files['bundle-manifest.json'];
  if (!manifestEntry) throw new Error('bundle has no bundle-manifest.json entry');
  const manifest = JSON.parse(textDecoder.decode(manifestEntry)) as BundleManifest;
  return { files, manifest };
}

export function createBundleFromSparkBytes(bytes: Uint8Array): BundleData {
  const { index, body } = inflateSpark(bytes);
  return bundleFromInflated(index, body);
}

export function createBundleFromBytes(bytes: Uint8Array): BundleData {
  if (isSparkBytes(bytes)) return createBundleFromSparkBytes(bytes);
  return createBundleFromZipBytes(bytes);
}

async function inflateSparkNative(bytes: Uint8Array): Promise<{ index: Record<string, [number, number]>; body: Uint8Array }> {
  const copy = new Uint8Array(bytes.length - 4);
  copy.set(bytes.subarray(4));
  const ds = new DecompressionStream('deflate-raw');
  const stream = new Blob([copy]).stream().pipeThrough(ds);
  const buf = await new Response(stream).arrayBuffer();
  const payload = new Uint8Array(buf);
  const nl = payload.indexOf(0x0a);
  if (nl < 0) throw new Error('bundle has no bundle-manifest.json entry');
  const index = JSON.parse(textDecoder.decode(payload.subarray(0, nl))) as Record<string, [number, number]>;
  return { index, body: payload.subarray(nl + 1) };
}

export async function createBundleFromBytesAsync(bytes: Uint8Array): Promise<BundleData> {
  if (isSparkBytes(bytes) && typeof DecompressionStream !== 'undefined') {
    try {
      const { index, body } = await inflateSparkNative(bytes);
      return bundleFromInflated(index, body);
    } catch {
      return createBundleFromSparkBytes(bytes);
    }
  }
  return createBundleFromBytes(bytes);
}

type ProgressListener = (soFar: number, total: number) => void;

interface Flight {
  bytes: Promise<Uint8Array | null>;
  listeners: Set<ProgressListener>;
}

export class BundleLoader {
  private bundles = new Map<string, BundleData>();
  private files = new Map<string, Uint8Array>();

  /** Bundles fetched before the movie asked for them, by `aheadKey`. */
  private ahead = new Map<string, Flight>();
  /** Casts being loaded right now, by `aheadKey`. */
  private loading = new Map<string, Promise<CastManifest | null>>();
  /** Bundles worth having once the movie has everything it asked for. */
  private idleQueue: { name: string; urlHint: string }[] = [];
  /** Goes up whenever bytes of any bundle arrive. */
  activity = 0;
  private aheadQueue: { name: string; urlHint: string }[] = [];
  private aheadActive = 0;
  /** One below the six connections an HTTP/1.1 browser opens per host, so the
   *  movie's own requests never wait behind the read-ahead. */
  private static readonly AHEAD_PARALLEL = 5;

  constructor(private source?: BundleSource) {}

  /** Same bundle name AND same directory: only then is it the same file. */
  private static aheadKey(name: string, urlHint = ''): string {
    const path = urlHint.split('?')[0];
    return path.slice(0, path.lastIndexOf('/') + 1) + '\n' + name;
  }

  /**
   * Fetch bundles the movie has announced it is going to request, in order.
   * Only the bytes are fetched: a bundle stays unknown to `getCast` until
   * `loadCast` asks for it, so the movie sees the same sequence, only sooner.
   */
  readAhead(bundles: { name: string; urlHint: string }[]): void {
    this.aheadQueue.push(...bundles);
    this.pumpAhead();
  }

  /** Like readAhead, but only once nothing else is being fetched. */
  readWhenIdle(bundles: { name: string; urlHint: string }[]): void {
    this.idleQueue.push(...bundles);
    this.pumpIdle();
  }

  private pumpIdle(): void {
    if (this.idleQueue.length === 0 || this.loading.size > 0 || this.aheadActive > 0 || this.aheadQueue.length > 0) return;
    this.readAhead(this.idleQueue.splice(0));
  }

  private fetch(name: string, urlHint: string | undefined): Flight {
    const listeners = new Set<ProgressListener>();
    const bytes = this.source!.fetchBundle(name, (soFar, total) => {
      this.activity++;
      for (const listener of listeners) listener(soFar, total);
    }, urlHint);
    return { bytes, listeners };
  }

  private pumpAhead(): void {
    while (this.source && this.aheadActive < BundleLoader.AHEAD_PARALLEL && this.aheadQueue.length > 0) {
      const { name, urlHint } = this.aheadQueue.shift()!;
      const key = BundleLoader.aheadKey(name, urlHint);
      if (this.bundles.has(name) || this.ahead.has(key)) continue;
      this.aheadActive++;
      const flight = this.fetch(name, urlHint);
      const bytes = flight.bytes.catch(() => null);
      this.ahead.set(key, { ...flight, bytes });
      void bytes.then(() => {
        this.activity++;
        this.aheadActive--;
        this.pumpAhead();
        this.pumpIdle();
      });
    }
  }

  private indexFiles(data: BundleData): void {
    for (const [path, bytes] of Object.entries(data.files)) {
      if (!this.files.has(path)) this.files.set(path, bytes);
    }
  }

  register(bytes: Uint8Array): CastManifest | null {
    const data = createBundleFromBytes(bytes);
    const cast = data.manifest.casts[0];
    if (cast) {
      this.bundles.set(cast.name, data);
      this.indexFiles(data);
    }
    return cast ?? null;
  }

  async loadCast(name: string, onProgress?: ProgressListener, urlHint?: string): Promise<CastManifest | null> {
    const existing = this.getCast(name);
    if (existing) return existing;
    if (!this.source) return null;
    const key = BundleLoader.aheadKey(name, urlHint);
    let load = this.loading.get(key);
    if (!load) {
      load = this.fetchCast(name, key, onProgress, urlHint).finally(() => {
        this.activity++;
        this.loading.delete(key);
        this.pumpIdle();
      });
      this.loading.set(key, load);
    }
    return load;
  }

  private async fetchCast(name: string, key: string, onProgress?: ProgressListener, urlHint?: string): Promise<CastManifest | null> {
    const ahead = this.ahead.get(key);
    this.ahead.delete(key);
    this.aheadQueue = this.aheadQueue.filter((q) => BundleLoader.aheadKey(q.name, q.urlHint) !== key);
    if (onProgress) ahead?.listeners.add(onProgress);
    let bytes = (await ahead?.bytes) ?? null;
    if (!bytes) {
      // A read-ahead that failed is not an answer: ask again, as if never tried.
      const flight = this.fetch(name, urlHint);
      if (onProgress) flight.listeners.add(onProgress);
      bytes = await flight.bytes;
    }
    if (!bytes) return null;
    const data = await createBundleFromBytesAsync(bytes);
    this.bundles.set(name, data);
    this.indexFiles(data);
    return this.getCast(name);
  }

  listCasts(): string[] {
    return [...this.bundles.keys()];
  }

  getCast(name: string): CastManifest | null {
    const data = this.bundles.get(name);
    if (!data) return null;
    return data.manifest.casts.find((c) => c.name === name) ?? null;
  }

  hasFile(path: string): boolean {
    return this.readBytes(path) !== undefined;
  }

  readBytes(path: string): Uint8Array | undefined {
    return this.files.get(path);
  }

  readText(path: string): string | undefined {
    const bytes = this.readBytes(path);
    if (!bytes) return undefined;
    return textDecoder.decode(bytes);

  }

  memberText(member: { file: string; inlineText?: string }): string | undefined {
    if (member.inlineText !== undefined) return member.inlineText;
    return this.readText(member.file);
  }
}
