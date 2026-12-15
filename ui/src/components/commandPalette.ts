/**
 * Public entry point for the command palette's pure helpers (GIT-80).
 *
 * The implementation lives in `paletteCore.ts` because TypeScript on macOS
 * cannot keep two modules whose names differ only in casing apart in one
 * program (`CommandPalette.tsx` is the other one). Both public files re-export
 * the same API, so callers can use either spelling on any platform.
 */
export * from './paletteCore';
export { CommandPalette, default } from './CommandPaletteModal';
