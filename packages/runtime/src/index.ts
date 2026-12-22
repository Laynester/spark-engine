// Must stay first: repairs a Prototype-era page realm (restores the built-ins such
// a page clobbers) before any later module -- pixi.js above all -- is evaluated.
import './legacy/reclaim.js';

export { reclaimIfLegacyPage, reclaimLegacyGlobals, legacyReclaimReport, looksLikeLegacyPage } from './legacy/reclaim.js';
export type { ReclaimReport } from './legacy/reclaim.js';
export { DirectorEngine } from './engine/engine.js';
export type { StageAdapter, ChannelVisual, MemberHostApi } from './engine/engine.js';
export { Channel } from './engine/sprites.js';
export { Member, CastLib, readPngSize, parsePalette, parsePaletteBytes } from './engine/members.js';
export { BundleLoader, createBundleFromZipBytes } from './bundle/loader.js';
export type { BundleData, BundleSource } from './bundle/loader.js';
export type {
  BundleManifest, CastManifest, MemberEntry, MemberKind, CastFont, LinkedCast,
  MovieConfig, CastListEntry,
} from './bundle/types.js';
export { Interpreter, Env, ReturnSignal, ExitSignal } from './lingo/interpreter.js';
export type { InterpreterHost, GlobalHandlerRef } from './lingo/interpreter.js';
export { parseLingo, parseExpr, Parser, inferScriptType } from './lingo/parser.js';
export { encodeScript, decodeScript } from './lingo/bytecode.js';
export { decodeImage, decodePix8, encodePix8, isPix8, isTruecolorPix8, PIX8_TRUECOLOR } from './engine/pix8.js';
export { decodePng } from './engine/png.js';
export { tokenize, LingoSyntaxError } from './lingo/tokenizer.js';
export type { Token } from './lingo/tokenizer.js';
export type { Script, Handler, Expr, Stmt, TheSegment, ChunkKind } from './lingo/ast.js';
export * from './lingo/values.js';
export { PixiStage } from './stage/pixi.js';
export { SparkElement, defineSpark } from './embed.js';
export { PersistWorker, PERSIST_WORKER_SOURCE } from './worker/persist.js';
export { WebAudioPlayer } from './engine/audio.js';
export type { PersistWorkerLike, PersistWorkerMsg } from './worker/persist.js';
