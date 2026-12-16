/**
 * GIT-99 — desktop light / dark / system theme state.
 *
 * Pure TypeScript, no host/RPC dependency. The VS Code build never calls
 * `initTheme()` (its `HostBridge.supportsThemeSwitcher` is `false`), so the
 * webview's `--vscode-*` palette stays in charge there. On the desktop this
 * module is the single source of truth for the preference (persisted in
 * localStorage) and the resolved theme written to `data-theme` on <html>.
 *
 * The module has no import-time side effects: it is safe to import in Node
 * tests and in the VS Code bundle, where `window`/`document` may be absent.
 */

export type ThemePreference = 'system' | 'dark' | 'light';
export type ResolvedTheme = 'dark' | 'light';

export const THEME_STORAGE_KEY = 'git-client:theme';
export const DEFAULT_THEME_PREFERENCE: ThemePreference = 'system';

/** Minimal localStorage seam, injectable in tests. */
export interface ThemeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ThemeState {
  preference: ThemePreference;
  resolved: ResolvedTheme;
}

export const THEME_LABELS: Record<ThemePreference, string> = {
  system: 'System',
  light: 'Light',
  dark: 'Dark',
};

const THEME_CYCLE: readonly ThemePreference[] = ['system', 'light', 'dark'];
const LIGHT_QUERY = '(prefers-color-scheme: light)';

/** Strict validation: only the three documented values are accepted. */
export function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'system' || value === 'dark' || value === 'light';
}

function storageFor(storage?: ThemeStorage | null): ThemeStorage | null {
  if (storage !== undefined) return storage;
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage ?? null;
  } catch {
    // Storage can be unavailable in private-mode webviews.
    return null;
  }
}

/** Read the persisted preference; anything else falls back to `system`. */
export function readThemePreference(storage?: ThemeStorage | null): ThemePreference {
  try {
    const value = storageFor(storage)?.getItem(THEME_STORAGE_KEY) ?? null;
    return isThemePreference(value) ? value : DEFAULT_THEME_PREFERENCE;
  } catch {
    return DEFAULT_THEME_PREFERENCE;
  }
}

/** Persist a preference. Invalid values are never written. */
export function writeThemePreference(
  preference: ThemePreference,
  storage?: ThemeStorage | null,
): void {
  if (!isThemePreference(preference)) return;
  try {
    storageFor(storage)?.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // Persistence is best-effort; the in-memory theme still changes.
  }
}

/**
 * The OS preference. `matchMedia` may be absent (jsdom/older webviews), in
 * which case the documented fallback is `dark`.
 */
export function getSystemTheme(): ResolvedTheme {
  try {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return 'dark';
    return window.matchMedia(LIGHT_QUERY)?.matches ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

/** Resolve a preference against the system theme (default when not provided). */
export function resolveTheme(
  preference: ThemePreference,
  systemTheme: ResolvedTheme = getSystemTheme(),
): ResolvedTheme {
  if (preference === 'light' || preference === 'dark') return preference;
  return systemTheme === 'light' ? 'light' : 'dark';
}

/** Write the resolved theme before the browser paints. */
export function applyTheme(resolved: ResolvedTheme, doc?: Document | null): void {
  const target = doc ?? (typeof document !== 'undefined' ? document : null);
  if (!target?.documentElement) return;
  target.documentElement.dataset.theme = resolved === 'light' ? 'light' : 'dark';
}

let state: ThemeState = { preference: DEFAULT_THEME_PREFERENCE, resolved: 'dark' };
const listeners = new Set<(state: ThemeState) => void>();
let mediaQuery: MediaQueryList | null = null;
let mediaListener: ((event: MediaQueryListEvent) => void) | null = null;

function emit(): void {
  for (const listener of [...listeners]) listener(getThemeState());
}

function unsubscribeSystem(): void {
  if (!mediaQuery || !mediaListener) return;
  try {
    if (typeof mediaQuery.removeEventListener === 'function') {
      mediaQuery.removeEventListener('change', mediaListener);
    } else if (typeof mediaQuery.removeListener === 'function') {
      mediaQuery.removeListener(mediaListener);
    }
  } catch {
    // A stale MediaQueryList must not break a theme change.
  }
  mediaQuery = null;
  mediaListener = null;
}

/** Follow OS changes only while the preference is `system`. */
function subscribeSystem(): void {
  unsubscribeSystem();
  try {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(LIGHT_QUERY);
    if (!query) return;
    mediaQuery = query;
    mediaListener = () => {
      if (state.preference !== 'system') return;
      const resolved: ResolvedTheme = query.matches ? 'light' : 'dark';
      if (resolved === state.resolved) return;
      state = { ...state, resolved };
      applyTheme(resolved);
      emit();
    };
    if (typeof query.addEventListener === 'function') {
      query.addEventListener('change', mediaListener);
    } else if (typeof query.addListener === 'function') {
      query.addListener(mediaListener);
    }
  } catch {
    // No matchMedia: stay on the dark fallback.
    unsubscribeSystem();
  }
}

/** Subscribe to preference/resolved changes; returns an unsubscribe function. */
export function subscribeTheme(listener: (state: ThemeState) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Immutable snapshot for React render/effects and canvas redraws. */
export function getThemeState(): ThemeState {
  return { ...state };
}

/** Change the preference, persist it, rebind the OS listener and repaint. */
export function setThemePreference(preference: ThemePreference): void {
  if (!isThemePreference(preference)) return;
  const resolved = resolveTheme(preference);
  // Re-selecting the same preference/resolution is a no-op. Skip the emit so
  // subscribers (e.g. GraphCanvas re-reading CSS vars) do not redraw for free.
  if (preference === state.preference && resolved === state.resolved) return;
  writeThemePreference(preference);
  state = { preference, resolved };
  applyTheme(resolved);
  // Keep one live subscription, and only for `system`.
  if (preference === 'system') subscribeSystem();
  else unsubscribeSystem();
  emit();
}

/** System -> Light -> Dark -> System, used by the compact TopBar button. */
export function nextThemePreference(preference: ThemePreference = state.preference): ThemePreference {
  const index = THEME_CYCLE.indexOf(preference);
  return THEME_CYCLE[(index + 1) % THEME_CYCLE.length];
}

export function cycleThemePreference(): ThemePreference {
  const next = nextThemePreference();
  setThemePreference(next);
  return next;
}

/**
 * Call synchronously from `main.tsx`, before React mounts, so the correct
 * `data-theme` is present for the first paint (no flash of the dark default).
 */
export function initTheme(): ThemeState {
  const preference = readThemePreference();
  state = { preference, resolved: resolveTheme(preference) };
  applyTheme(state.resolved);
  if (preference === 'system') subscribeSystem();
  else unsubscribeSystem();
  return getThemeState();
}

/** Test-only teardown: detach listeners and reset to the documented defaults. */
export function disposeTheme(): void {
  unsubscribeSystem();
  listeners.clear();
  state = { preference: DEFAULT_THEME_PREFERENCE, resolved: 'dark' };
}
