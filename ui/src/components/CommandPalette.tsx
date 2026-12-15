/**
 * Public entry point for the accessible command palette modal (GIT-80).
 *
 * See `commandPalette.ts` for why the implementation is split into
 * case-distinct modules; this file is the component's public surface.
 */
export * from './paletteCore';
export { CommandPalette, default } from './CommandPaletteModal';
