/**
 * GIT-101 — accessible, single relative UI text scale.
 *
 * Pure TypeScript, DOM-safe and with no React dependency (mirrors `theme.ts`).
 * The active percentage is stored in host storage under
 * `git-client:fontScale` and applied synchronously as `--font-scale` on
 * `<html>` before React mounts, so the first paint has no layout jump.
 *
 * Both hosts use the same `HostBridge.getStoredValue` / `setStoredValue` seam:
 * the Tauri desktop persists in localStorage, the VS Code webview in its
 * `setState` store. When storage is unavailable (restricted webview / private
 * mode) the scale still changes in-session.
 *
 * The module has no import-time side effects: it is safe to import in Node
 * tests and in the VS Code bundle, where `window`/`document` may be absent.
 */

import { host } from './host';

export const FONT_SCALE_STORAGE_KEY = 'git-client:fontScale';
export const DEFAULT_FONT_SCALE_PERCENT = 100;
export const MIN_FONT_SCALE_PERCENT = 85;
export const MAX_FONT_SCALE_PERCENT = 150;
export const FONT_SCALE_STEP_PERCENT = 5;

/** Every selectable percentage (85%..150% in 5% increments). */
export const FONT_SCALE_STEPS: readonly number[] = Array.from(
  { length: (MAX_FONT_SCALE_PERCENT - MIN_FONT_SCALE_PERCENT) / FONT_SCALE_STEP_PERCENT + 1 },
  (_unused, index) => MIN_FONT_SCALE_PERCENT + index * FONT_SCALE_STEP_PERCENT,
);

/** Minimal host storage seam, injectable in tests. */
export interface FontSizeStorage {
  getStoredValue(key: string): string | null;
  setStoredValue(key: string, value: string): void;
}

export interface FontSizeState {
  percent: number;
  scale: number;
}

/** Strict validation: only the documented 5% steps within bounds are valid. */
export function isValidFontScalePercent(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_FONT_SCALE_PERCENT &&
    value <= MAX_FONT_SCALE_PERCENT &&
    value % FONT_SCALE_STEP_PERCENT === 0
  );
}

/**
 * Normalize any stored or incoming value to a safe percentage.
 *
 * Finite numbers (and plain numeric strings) are clamped to 85..150 and
 * rounded to the nearest 5% step. Decimal strings in 0.5..2 are also accepted
 * as scale factors (`"1.25"` -> 125%). Anything unparseable falls back to 100%.
 */
export function normalizeFontScalePercent(value: unknown): number {
  let numeric: number;
  if (typeof value === 'number') {
    numeric = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+(?:\.\d+)?%?$/.test(trimmed)) return DEFAULT_FONT_SCALE_PERCENT;
    numeric = Number(trimmed.endsWith('%') ? trimmed.slice(0, -1) : trimmed);
    if (trimmed.includes('.') && numeric >= 0.5 && numeric <= 2) numeric *= 100;
  } else {
    return DEFAULT_FONT_SCALE_PERCENT;
  }
  if (!Number.isFinite(numeric) || numeric <= 0) return DEFAULT_FONT_SCALE_PERCENT;
  const clamped = Math.min(MAX_FONT_SCALE_PERCENT, Math.max(MIN_FONT_SCALE_PERCENT, numeric));
  return Math.round(clamped / FONT_SCALE_STEP_PERCENT) * FONT_SCALE_STEP_PERCENT;
}

function storageFor(storage?: FontSizeStorage | null): FontSizeStorage | null {
  if (storage !== undefined) return storage;
  try {
    return host;
  } catch {
    return null;
  }
}

/** Read the persisted scale; invalid or unavailable values fall back to 100%. */
export function readFontScalePercent(storage?: FontSizeStorage | null): number {
  try {
    const raw = storageFor(storage)?.getStoredValue(FONT_SCALE_STORAGE_KEY) ?? null;
    return normalizeFontScalePercent(raw);
  } catch {
    return DEFAULT_FONT_SCALE_PERCENT;
  }
}

/** Persist a normalized percentage. A failing storage never throws. */
export function writeFontScalePercent(
  percent: number,
  storage?: FontSizeStorage | null,
): number {
  const normalized = normalizeFontScalePercent(percent);
  try {
    storageFor(storage)?.setStoredValue(FONT_SCALE_STORAGE_KEY, String(normalized));
  } catch {
    // Persistence is best-effort; in-session scaling still works.
  }
  return normalized;
}

/** CSS multiplier for `--font-scale` and virtualized row geometry. */
export function fontScaleFor(percent: number): number {
  return normalizeFontScalePercent(percent) / 100;
}

export function fontScaleLabel(percent: number): string {
  return `${normalizeFontScalePercent(percent)}%`;
}

/** Write `--font-scale` on <html> so every `rem` / row calculation follows. */
export function applyFontScale(percent: number, doc?: Document | null): void {
  const target = doc ?? (typeof document !== 'undefined' ? document : null);
  const root = target?.documentElement;
  if (!root) return;
  const value = String(fontScaleFor(percent));
  try {
    if (root.style && typeof root.style.setProperty === 'function') {
      root.style.setProperty('--font-scale', value);
    } else if (typeof root.setAttribute === 'function') {
      root.setAttribute('style', `--font-scale: ${value}`);
    }
  } catch {
    // A restricted DOM must not prevent in-session scaling (state still updates).
  }
}

let state: FontSizeState = {
  percent: DEFAULT_FONT_SCALE_PERCENT,
  scale: DEFAULT_FONT_SCALE_PERCENT / 100,
};
const listeners = new Set<(state: FontSizeState) => void>();

function emit(): void {
  for (const listener of [...listeners]) listener(getFontSizeState());
}

/** Immutable snapshot for React render/effects and canvas redraws. */
export function getFontSizeState(): FontSizeState {
  return { ...state };
}

/** Active CSS multiplier (1 by default). */
export function getFontScale(): number {
  return state.scale;
}

/** Subscribe to scale changes; returns an unsubscribe function. */
export function subscribeFontSize(listener: (state: FontSizeState) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Change the active scale, persist it and apply `--font-scale` immediately.
 * Re-selecting the current percentage is a no-op (no redundant write/emit).
 */
export function setFontScalePercent(
  percent: number,
  storage?: FontSizeStorage | null,
): FontSizeState {
  const normalized = normalizeFontScalePercent(percent);
  if (normalized === state.percent) return getFontSizeState();
  writeFontScalePercent(normalized, storage);
  state = { percent: normalized, scale: normalized / 100 };
  applyFontScale(normalized);
  emit();
  return getFontSizeState();
}

/** One 5% step up, clamped to 150%. */
export function increaseFontScale(): FontSizeState {
  return setFontScalePercent(Math.min(MAX_FONT_SCALE_PERCENT, state.percent + FONT_SCALE_STEP_PERCENT));
}

/** One 5% step down, clamped to 85%. */
export function decreaseFontScale(): FontSizeState {
  return setFontScalePercent(Math.max(MIN_FONT_SCALE_PERCENT, state.percent - FONT_SCALE_STEP_PERCENT));
}

/** One-click return to the documented 100% default. */
export function resetFontScale(): FontSizeState {
  return setFontScalePercent(DEFAULT_FONT_SCALE_PERCENT);
}

/**
 * Call synchronously from `main.tsx`, before React mounts, so the persisted
 * scale is painted on the very first frame (no layout jump).
 */
export function initFontSize(storage?: FontSizeStorage | null): FontSizeState {
  const percent = readFontScalePercent(storage);
  state = { percent, scale: percent / 100 };
  applyFontScale(percent);
  return getFontSizeState();
}

/** Test-only teardown: detach listeners and reset to the documented default. */
export function disposeFontSize(): void {
  listeners.clear();
  state = {
    percent: DEFAULT_FONT_SCALE_PERCENT,
    scale: DEFAULT_FONT_SCALE_PERCENT / 100,
  };
}
