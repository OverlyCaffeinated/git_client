/**
 * GIT-105: unit tests for the desktop auto-update state machine and palette
 * integration. Runs in plain Node without a browser or Tauri runtime.
 */
import assert from 'node:assert/strict';

import { buildCommands } from '../src/components/paletteCore';
import type { AppUpdate, UpdateProgressEvent } from '../src/host';
import {
  checkForAppUpdate,
  dismissUpdateBanner,
  disposeUpdater,
  formatUpdateError,
  formatUpdateProgress,
  getUpdateState,
  installAvailableUpdate,
  isUpdateBannerVisible,
  relaunchAfterUpdate,
  setUpdaterHostForTests,
  subscribeUpdate,
  type UpdateState,
} from '../src/updater';

interface MockUpdateOptions {
  version: string;
  currentVersion?: string;
  events?: UpdateProgressEvent[];
  installError?: Error;
}

function makeMockUpdate(options: MockUpdateOptions): {
  update: AppUpdate;
  closedCount: () => number;
  installedCount: () => number;
} {
  let closed = 0;
  let installed = 0;
  const update: AppUpdate = {
    currentVersion: options.currentVersion ?? '0.2.2',
    version: options.version,
    date: '2026-12-31T00:00:00Z',
    body: `Release notes for v${options.version}`,
    async downloadAndInstall(onProgress) {
      installed += 1;
      for (const event of options.events ?? []) {
        onProgress?.(event);
      }
      if (options.installError) throw options.installError;
    },
    async close() {
      closed += 1;
    },
  };
  return {
    update,
    closedCount: () => closed,
    installedCount: () => installed,
  };
}

async function runTests(): Promise<void> {
  // 1. Pure formatting helpers.
  assert.equal(formatUpdateProgress(0, null), '');
  assert.equal(formatUpdateProgress(500, 1000), '50%');
  assert.equal(formatUpdateProgress(1200, 1000), '100%');
  assert.equal(formatUpdateProgress(51200, null), '50 KB');
  assert.equal(formatUpdateProgress(2 * 1024 * 1024, null), '2.0 MB');
  assert.match(
    formatUpdateError(new Error('invalid pubkey: empty')),
    /not configured in this build/i,
  );
  assert.equal(formatUpdateError(new Error('Network offline')), 'Network offline');

  // 2. Unsupported host (VS Code): check is a no-op.
  await disposeUpdater();
  setUpdaterHostForTests({ supportsAutoUpdate: false });
  const unsupported = await checkForAppUpdate({ silent: false });
  assert.equal(unsupported.status, 'idle');
  assert.equal(isUpdateBannerVisible(unsupported), false);

  // 3. Silent startup check swallows errors and stays idle when up to date.
  await disposeUpdater();
  setUpdaterHostForTests({
    supportsAutoUpdate: true,
    checkForUpdate: async () => null,
  });
  const silentUpToDate = await checkForAppUpdate({ silent: true });
  assert.equal(silentUpToDate.status, 'idle');

  setUpdaterHostForTests({
    supportsAutoUpdate: true,
    checkForUpdate: async () => {
      throw new Error('offline');
    },
  });
  const silentError = await checkForAppUpdate({ silent: true });
  assert.equal(silentError.status, 'idle');
  assert.equal(silentError.error, null);

  // 4. Manual check reports up-to-date and friendly errors.
  const manualError = await checkForAppUpdate({ silent: false });
  assert.equal(manualError.status, 'error');
  assert.equal(manualError.error, 'offline');

  setUpdaterHostForTests({
    supportsAutoUpdate: true,
    checkForUpdate: async () => null,
  });
  const manualUpToDate = await checkForAppUpdate({ silent: false });
  assert.equal(manualUpToDate.status, 'up-to-date');

  // 5. Available update, banner dismissal, and resource cleanup on re-check.
  await disposeUpdater();
  const first = makeMockUpdate({ version: '0.3.0' });
  const second = makeMockUpdate({ version: '0.3.0' });
  let checkCalls = 0;
  setUpdaterHostForTests({
    supportsAutoUpdate: true,
    checkForUpdate: async () => {
      checkCalls += 1;
      return checkCalls === 1 ? first.update : second.update;
    },
  });

  const found = await checkForAppUpdate({ silent: true });
  assert.equal(found.status, 'available');
  assert.equal(found.version, '0.3.0');
  assert.equal(found.currentVersion, '0.2.2');
  assert.equal(isUpdateBannerVisible(found), true);

  dismissUpdateBanner();
  assert.equal(getUpdateState().status, 'available');
  assert.equal(isUpdateBannerVisible(getUpdateState()), false);

  // Manual re-check releases the previous handle and resurfaces the banner.
  const rechecked = await checkForAppUpdate({ silent: false });
  assert.equal(first.closedCount(), 1);
  assert.equal(rechecked.status, 'available');
  assert.equal(isUpdateBannerVisible(rechecked), true);

  // 6. Download progress, install, and relaunch.
  await disposeUpdater();
  const observed: UpdateState[] = [];
  const unsubscribe = subscribeUpdate((next) => observed.push(next));

  const mock = makeMockUpdate({
    version: '0.4.0',
    events: [
      { event: 'started', contentLength: 1000 },
      { event: 'progress', chunkLength: 400 },
      { event: 'progress', chunkLength: 600 },
      { event: 'finished' },
    ],
  });
  let relaunchCalls = 0;
  setUpdaterHostForTests({
    supportsAutoUpdate: true,
    checkForUpdate: async () => mock.update,
    relaunchApp: async () => {
      relaunchCalls += 1;
    },
  });

  await checkForAppUpdate({ silent: false });
  const installed = await installAvailableUpdate();
  unsubscribe();

  assert.equal(mock.installedCount(), 1);
  assert.equal(relaunchCalls, 1);
  assert.equal(installed.status, 'ready');
  assert.equal(installed.error, null);
  assert.ok(
    observed.some((s) => s.status === 'downloading' && s.downloadedBytes === 400 && s.totalBytes === 1000),
    'expected intermediate download progress update',
  );
  assert.ok(
    observed.some((s) => s.status === 'installing'),
    'expected installing phase after download finishes',
  );

  // 7. Relaunch failure keeps `ready` state so user can retry manually.
  await disposeUpdater();
  const retryMock = makeMockUpdate({ version: '0.4.1' });
  let shouldFailRelaunch = true;
  let retryRelaunchCalls = 0;
  setUpdaterHostForTests({
    supportsAutoUpdate: true,
    checkForUpdate: async () => retryMock.update,
    relaunchApp: async () => {
      retryRelaunchCalls += 1;
      if (shouldFailRelaunch) throw new Error('relaunch denied');
    },
  });
  await checkForAppUpdate({ silent: false });
  const readyAfterFail = await installAvailableUpdate();
  assert.equal(readyAfterFail.status, 'ready');
  assert.equal(readyAfterFail.error, 'relaunch denied');
  assert.equal(isUpdateBannerVisible(readyAfterFail), true);

  shouldFailRelaunch = false;
  await relaunchAfterUpdate();
  assert.equal(retryRelaunchCalls, 2);

  // 8. Command palette only exposes Check for Updates when autoUpdate is enabled.
  const desktopCommands = buildCommands({
    snapshot: null,
    tabs: [],
    activeTabId: 'tab-1',
    hostKind: 'tauri',
    optional: { autoUpdate: true },
  });
  assert.ok(
    desktopCommands.some((cmd) => cmd.id === 'action:checkForUpdates'),
    'desktop palette should include Check for Updates',
  );

  const vscodeCommands = buildCommands({
    snapshot: null,
    tabs: [],
    activeTabId: 'tab-1',
    hostKind: 'vscode',
    optional: { autoUpdate: false },
  });
  assert.ok(
    !vscodeCommands.some((cmd) => cmd.id === 'action:checkForUpdates'),
    'VS Code palette must not include Check for Updates',
  );

  await disposeUpdater();
  console.log('updater tests passed');
}

void runTests();
