/**
 * GIT-99: DOM-free unit tests for the desktop theme store. The fake window /
 * document are installed per case; `matchMedia` and `localStorage` are
 * deliberately optional so the documented fallbacks are exercised too.
 */
import assert from 'node:assert/strict';

import {
  DEFAULT_THEME_PREFERENCE,
  THEME_STORAGE_KEY,
  disposeTheme,
  getThemeState,
  initTheme,
  isThemePreference,
  nextThemePreference,
  readThemePreference,
  resolveTheme,
  setThemePreference,
  subscribeTheme,
  writeThemePreference,
  type ThemeStorage,
} from '../src/theme';

type MediaListener = (event: { matches: boolean }) => void;

function fakeStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const storage: ThemeStorage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  };
  return { storage, data };
}

function fakeMatchMedia(initialMatches: boolean) {
  const listeners = new Set<MediaListener>();
  const query = {
    matches: initialMatches,
    addEventListener(_type: string, listener: MediaListener) {
      listeners.add(listener);
    },
    removeEventListener(_type: string, listener: MediaListener) {
      listeners.delete(listener);
    },
    emit(matches: boolean) {
      query.matches = matches;
      for (const listener of [...listeners]) listener({ matches });
    },
    listenerCount: () => listeners.size,
  };
  return query;
}

const globals = globalThis as {
  window?: unknown;
  document?: unknown;
};
const originalWindow = globals.window;
const originalDocument = globals.document;

/**
 * Install the fake DOM. `matchMedia` is only defined when passed, so a missing
 * API is a real code path in these tests.
 */
function installEnv(storage: ThemeStorage | null, media?: ReturnType<typeof fakeMatchMedia>) {
  const documentElement = { dataset: {} as Record<string, string> };
  globals.window = {
    localStorage: storage,
    ...(media ? { matchMedia: () => media } : {}),
  };
  globals.document = { documentElement };
  return documentElement.dataset;
}

function main(): void {
  /* 1. Pure resolution of the three preferences. */
  assert.equal(resolveTheme('light', 'dark'), 'light');
  assert.equal(resolveTheme('dark', 'light'), 'dark');
  assert.equal(resolveTheme('system', 'light'), 'light');
  assert.equal(resolveTheme('system', 'dark'), 'dark');
  assert.equal(isThemePreference('system'), true);
  assert.equal(isThemePreference('Light'), false);
  assert.equal(isThemePreference(null), false);
  assert.deepEqual(
    ['system', 'light', 'dark'].map((value) => nextThemePreference(value as 'system')),
    ['light', 'dark', 'system'],
  );

  /* 2. Strict localStorage validation and persistence under the dedicated key. */
  {
    disposeTheme();
    const { storage, data } = fakeStorage();
    assert.equal(readThemePreference(storage), DEFAULT_THEME_PREFERENCE);
    for (const invalid of ['', 'Light', 'auto', 'null', '{"theme":"dark"}', ' dark']) {
      data.set(THEME_STORAGE_KEY, invalid);
      assert.equal(readThemePreference(storage), 'system', `invalid value ${invalid}`);
    }
    for (const valid of ['system', 'light', 'dark'] as const) {
      data.set(THEME_STORAGE_KEY, valid);
      assert.equal(readThemePreference(storage), valid);
    }
    data.clear();
    writeThemePreference('light', storage);
    assert.equal(data.get(THEME_STORAGE_KEY), 'light');
    writeThemePreference('invalid' as 'light', storage);
    assert.equal(data.get(THEME_STORAGE_KEY), 'light', 'invalid values are never persisted');
  }

  /* 3. initTheme applies the resolved theme before React mounts. */
  {
    disposeTheme();
    const { storage } = fakeStorage({ [THEME_STORAGE_KEY]: 'light' });
    const media = fakeMatchMedia(false);
    const dataset = installEnv(storage, media);
    assert.deepEqual(initTheme(), { preference: 'light', resolved: 'light' });
    assert.equal(dataset.theme, 'light');
    assert.equal(media.listenerCount(), 0, 'no OS subscription for a fixed preference');
    disposeTheme();
  }

  /* 4. A fixed preference persists and updates <html data-theme> immediately. */
  {
    disposeTheme();
    const { storage, data } = fakeStorage();
    const dataset = installEnv(storage);
    initTheme();
    assert.equal(dataset.theme, 'dark', 'default is system -> dark fallback');
    setThemePreference('light');
    assert.equal(data.get(THEME_STORAGE_KEY), 'light');
    assert.equal(dataset.theme, 'light');
    assert.deepEqual(getThemeState(), { preference: 'light', resolved: 'light' });
    setThemePreference('dark');
    assert.equal(dataset.theme, 'dark');
    setThemePreference('bogus' as 'dark');
    assert.equal(dataset.theme, 'dark', 'invalid input is ignored');
    disposeTheme();
  }

  /* 5. System preference follows OS changes only while it is selected. */
  {
    disposeTheme();
    const { storage } = fakeStorage({ [THEME_STORAGE_KEY]: 'system' });
    const media = fakeMatchMedia(true);
    const dataset = installEnv(storage, media);
    initTheme();
    assert.equal(dataset.theme, 'light', 'system + prefers-light resolves to light');
    assert.equal(media.listenerCount(), 1);

    media.emit(false);
    assert.equal(dataset.theme, 'dark', 'OS change re-resolves and repaints');
    media.emit(true);
    assert.equal(dataset.theme, 'light');

    setThemePreference('dark');
    assert.equal(media.listenerCount(), 0, 'subscription is released');
    media.emit(true);
    assert.equal(dataset.theme, 'dark', 'OS changes no longer apply');

    setThemePreference('system');
    assert.equal(media.listenerCount(), 1, 'subscription is re-established');
    assert.equal(dataset.theme, 'light');
    disposeTheme();
  }

  /* 6. Missing matchMedia falls back to dark without throwing. */
  {
    disposeTheme();
    const { storage } = fakeStorage({ [THEME_STORAGE_KEY]: 'system' });
    const dataset = installEnv(storage); // no matchMedia
    assert.deepEqual(initTheme(), { preference: 'system', resolved: 'dark' });
    assert.equal(dataset.theme, 'dark');
    setThemePreference('system');
    assert.equal(dataset.theme, 'dark');
    disposeTheme();
  }

  /* 7. Subscribers are notified on each real change. */
  {
    disposeTheme();
    const { storage } = fakeStorage();
    installEnv(storage);
    const seen: string[] = [];
    const unsubscribe = subscribeTheme((state) => seen.push(`${state.preference}:${state.resolved}`));
    initTheme();
    setThemePreference('light');
    setThemePreference('light'); // no state change, but an explicit set still emits
    setThemePreference('dark');
    unsubscribe();
    setThemePreference('system');
    assert.deepEqual(seen, ['light:light', 'light:light', 'dark:dark']);
    disposeTheme();
  }

  globals.window = originalWindow;
  globals.document = originalDocument;
  console.log('Theme tests passed');
}

main();
