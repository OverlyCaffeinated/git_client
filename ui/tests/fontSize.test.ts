/**
 * GIT-101: DOM-free unit tests for the single relative UI text scale.
 *
 * Storage and document are injected per case so clamping, steps, reset,
 * persistence and restricted-webview fallbacks are all exercised in Node.
 */
import assert from 'node:assert/strict';

import { host } from '../src/host';
import {
  DEFAULT_FONT_SCALE_PERCENT,
  FONT_SCALE_STEPS,
  FONT_SCALE_STORAGE_KEY,
  MAX_FONT_SCALE_PERCENT,
  MIN_FONT_SCALE_PERCENT,
  applyFontScale,
  decreaseFontScale,
  disposeFontSize,
  fontScaleFor,
  fontScaleLabel,
  getFontSizeState,
  getFontScale,
  increaseFontScale,
  initFontSize,
  isValidFontScalePercent,
  normalizeFontScalePercent,
  readFontScalePercent,
  resetFontScale,
  setFontScalePercent,
  subscribeFontSize,
  writeFontScalePercent,
  type FontSizeStorage,
} from '../src/fontSize';

function fakeStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const storage: FontSizeStorage = {
    getStoredValue: (key: string) => data.get(key) ?? null,
    setStoredValue: (key: string, value: string) => {
      data.set(key, value);
    },
  };
  return { storage, data };
}

function fakeDocument() {
  const properties = new Map<string, string>();
  return {
    documentElement: {
      style: {
        setProperty(name: string, value: string) {
          properties.set(name, value);
        },
        getPropertyValue(name: string) {
          return properties.get(name) ?? '';
        },
      },
    },
    properties,
  };
}

const globals = globalThis as { document?: unknown };
const originalDocument = globals.document;

function main(): void {
  disposeFontSize();

  /* 1. Bounds, steps and strict validation. */
  assert.equal(MIN_FONT_SCALE_PERCENT, 85);
  assert.equal(MAX_FONT_SCALE_PERCENT, 150);
  assert.equal(DEFAULT_FONT_SCALE_PERCENT, 100);
  assert.equal(FONT_SCALE_STEPS.length, 14);
  assert.deepEqual(FONT_SCALE_STEPS[0], 85);
  assert.deepEqual(FONT_SCALE_STEPS.at(-1), 150);
  assert.equal(isValidFontScalePercent(100), true);
  assert.equal(isValidFontScalePercent(85), true);
  assert.equal(isValidFontScalePercent(150), true);
  assert.equal(isValidFontScalePercent(97), false);
  assert.equal(isValidFontScalePercent(155), false);
  assert.equal(isValidFontScalePercent('100'), false);
  assert.equal(isValidFontScalePercent(null), false);
  assert.equal(fontScaleFor(125), 1.25);
  assert.equal(fontScaleLabel(125), '125%');

  /* 2. Clamping and invalid-value fallback. */
  assert.equal(normalizeFontScalePercent(200), 150, 'out-of-range high clamps');
  assert.equal(normalizeFontScalePercent(10), 85, 'out-of-range low clamps');
  assert.equal(normalizeFontScalePercent(97), 95, 'rounds to nearest 5% step');
  assert.equal(normalizeFontScalePercent(122.4), 120);
  assert.equal(normalizeFontScalePercent(122.6), 125);
  assert.equal(normalizeFontScalePercent('125'), 125);
  assert.equal(normalizeFontScalePercent(' 125% '), 125);
  assert.equal(normalizeFontScalePercent('1.25'), 125, 'scale-form strings are understood');
  for (const invalid of ['', 'auto', 'null', '1e5', '-10', 'NaN', '12px', null, undefined, {}, true, NaN, Infinity]) {
    assert.equal(
      normalizeFontScalePercent(invalid),
      DEFAULT_FONT_SCALE_PERCENT,
      `invalid value ${String(invalid)} falls back to 100%`,
    );
  }

  /* 3. Read/write persistence under the dedicated key, with validation. */
  {
    const { storage, data } = fakeStorage();
    assert.equal(readFontScalePercent(storage), 100);
    for (const invalid of ['', 'bogus', '0', '{"scale":1.2}', 'NaN']) {
      data.set(FONT_SCALE_STORAGE_KEY, invalid);
      assert.equal(readFontScalePercent(storage), 100, `stored ${invalid} falls back`);
    }
    data.set(FONT_SCALE_STORAGE_KEY, '9999');
    assert.equal(readFontScalePercent(storage), 150, 'huge stored value clamps');
    data.set(FONT_SCALE_STORAGE_KEY, '175');
    assert.equal(readFontScalePercent(storage), 150, 'stored out-of-range clamps');
    data.set(FONT_SCALE_STORAGE_KEY, '40');
    assert.equal(readFontScalePercent(storage), 85);
    data.set(FONT_SCALE_STORAGE_KEY, '125');
    assert.equal(readFontScalePercent(storage), 125);

    assert.equal(writeFontScalePercent(140, storage), 140);
    assert.equal(data.get(FONT_SCALE_STORAGE_KEY), '140');
    writeFontScalePercent(NaN, storage);
    assert.equal(data.get(FONT_SCALE_STORAGE_KEY), '100', 'invalid writes normalize to default');
  }

  /* 4. Host storage seam by default. */
  {
    const originalGet = host.getStoredValue;
    const originalSet = host.setStoredValue;
    const backing = new Map<string, string>();
    host.getStoredValue = (key: string) => backing.get(key) ?? null;
    host.setStoredValue = (key: string, value: string) => {
      backing.set(key, value);
    };
    try {
      disposeFontSize();
      backing.set(FONT_SCALE_STORAGE_KEY, '115');
      const doc = fakeDocument();
      globals.document = doc;
      const initial = initFontSize();
      assert.deepEqual(initial, { percent: 115, scale: 1.15 });
      assert.equal(doc.properties.get('--font-scale'), '1.15');
      setFontScalePercent(130);
      assert.equal(backing.get(FONT_SCALE_STORAGE_KEY), '130');
      assert.equal(doc.properties.get('--font-scale'), '1.3');
    } finally {
      globals.document = originalDocument;
      host.getStoredValue = originalGet;
      host.setStoredValue = originalSet;
      disposeFontSize();
    }
  }

  /* 5. initFontSize applies the scale synchronously before React mounts. */
  {
    disposeFontSize();
    const { storage } = fakeStorage({ [FONT_SCALE_STORAGE_KEY]: '150' });
    const doc = fakeDocument();
    globals.document = doc;
    assert.deepEqual(initFontSize(storage), { percent: 150, scale: 1.5 });
    assert.equal(doc.properties.get('--font-scale'), '1.5');
    assert.equal(getFontSizeState().percent, 150);
    assert.equal(getFontScale(), 1.5);

    // A missing document must not throw, while state still updates.
    globals.document = undefined;
    assert.deepEqual(initFontSize(fakeStorage().storage), { percent: 100, scale: 1 });
    globals.document = originalDocument;
    disposeFontSize();
  }

  /* 6. Step increment / decrement / reset with bounds. */
  {
    disposeFontSize();
    const originalGet = host.getStoredValue;
    const originalSet = host.setStoredValue;
    const backing = new Map<string, string>();
    host.getStoredValue = (key: string) => backing.get(key) ?? null;
    host.setStoredValue = (key: string, value: string) => {
      backing.set(key, value);
    };
    const doc = fakeDocument();
    globals.document = doc;
    try {
      initFontSize();
      assert.equal(getFontSizeState().percent, 100);

      assert.equal(increaseFontScale().percent, 105);
      assert.equal(increaseFontScale().percent, 110);
      assert.equal(decreaseFontScale().percent, 105);
      assert.equal(resetFontScale().percent, 100);
      assert.equal(backing.get(FONT_SCALE_STORAGE_KEY), '100');
      assert.equal(doc.properties.get('--font-scale'), '1');

      for (let i = 0; i < 20; i += 1) increaseFontScale();
      assert.equal(getFontSizeState().percent, 150, 'clamped at 150%');
      assert.equal(increaseFontScale().percent, 150);
      for (let i = 0; i < 20; i += 1) decreaseFontScale();
      assert.equal(getFontSizeState().percent, 85, 'clamped at 85%');
      assert.equal(decreaseFontScale().percent, 85);
      assert.equal(doc.properties.get('--font-scale'), '0.85');
      assert.equal(resetFontScale().percent, 100);
    } finally {
      globals.document = originalDocument;
      host.getStoredValue = originalGet;
      host.setStoredValue = originalSet;
      disposeFontSize();
    }
  }

  /* 7. Unavailable / throwing storage must not prevent in-session scaling. */
  {
    disposeFontSize();
    const broken: FontSizeStorage = {
      getStoredValue: () => {
        throw new Error('storage blocked');
      },
      setStoredValue: () => {
        throw new Error('storage blocked');
      },
    };
    const doc = fakeDocument();
    globals.document = doc;
    assert.deepEqual(initFontSize(broken), { percent: 100, scale: 1 });
    assert.equal(setFontScalePercent(125, broken).percent, 125);
    assert.equal(getFontScale(), 1.25);
    assert.equal(doc.properties.get('--font-scale'), '1.25');
    assert.equal(applyFontScale(90, doc as unknown as Document), undefined);
    assert.equal(doc.properties.get('--font-scale'), '0.9');
    globals.document = originalDocument;
    disposeFontSize();
  }

  /* 8. Subscribers are notified only on real changes. */
  {
    disposeFontSize();
    const { storage } = fakeStorage();
    globals.document = fakeDocument();
    initFontSize(storage);
    const seen: number[] = [];
    const unsubscribe = subscribeFontSize((state) => seen.push(state.percent));
    setFontScalePercent(100); // no-op
    setFontScalePercent(125);
    setFontScalePercent(125); // no-op
    resetFontScale();
    unsubscribe();
    increaseFontScale();
    assert.deepEqual(seen, [125, 100]);
    globals.document = originalDocument;
    disposeFontSize();
  }

  console.log('fontSize tests passed');
}

main();
