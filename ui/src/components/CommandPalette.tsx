/**
 * Public entry point for the accessible command palette modal (GIT-80).
 *
 * `paletteCore.ts` holds the pure helpers; this file is the component's
 * case-distinct public surface.
 */
export * from './paletteCore';
export { CommandPalette, default } from './CommandPaletteModal';
