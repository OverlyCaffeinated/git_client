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
  assert.match(
    formatUpdateError(new Error('Invalid encoding in minisign data')),
    /not configured in this build/i,
  );
  assert.equal(formatUpdateError(new Error('Network offline')), 'Network offline');
  assert.equal(formatUpdateError(undefined, 'Unable to install the update.'), 'Unable to install the update.');
  assert.equal(formatUpdateError(new Error(''), 'Unable to restart the application.'), 'Unable to restart the application.');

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
  const retriedRelaunch = await relaunchAfterUpdate();
  assert.equal(retryRelaunchCalls, 2);
  assert.equal(retriedRelaunch.status, 'ready');
  assert.equal(retriedRelaunch.error, null);

  // 8. Download/install rejection surfaces an error state and closes the handle.
  await disposeUpdater();
  const failedInstall = makeMockUpdate({
    version: '0.4.2',
    installError: new Error('Invalid encoding in minisign data'),
  });
  setUpdaterHostForTests({
    supportsAutoUpdate: true,
    checkForUpdate: async () => failedInstall.update,
  });
  await checkForAppUpdate({ silent: false });
  const installFailed = await installAvailableUpdate();
  assert.equal(installFailed.status, 'error');
  assert.match(installFailed.error ?? '', /not configured in this build/i);
  assert.equal(failedInstall.closedCount(), 1);
  assert.equal(isUpdateBannerVisible(installFailed), false);

  // 9. A check while downloading/ready is ignored; `ready` is preserved.
  await disposeUpdater();
  let releaseDownload!: () => void;
  let downloadChecks = 0;
  const slowDownload = makeMockUpdate({
    version: '0.4.2',
    events: [{ event: 'started', contentLength: 100 }],
  });
  const originalDownload = slowDownload.update.downloadAndInstall;
  slowDownload.update.downloadAndInstall = async (onProgress) => {
    await new Promise<void>((resolve) => {
      releaseDownload = resolve;
    });
    await originalDownload(onProgress);
  };
  setUpdaterHostForTests({
    supportsAutoUpdate: true,
    checkForUpdate: async () => {
      downloadChecks += 1;
      return slowDownload.update;
    },
  });
  await checkForAppUpdate({ silent: false });
  const downloadPromise = installAvailableUpdate();
  const ignoredDuringDownload = await checkForAppUpdate({ silent: false });
  assert.equal(ignoredDuringDownload.status, 'downloading');
  assert.equal(downloadChecks, 1);
  releaseDownload();
  await downloadPromise;

  await disposeUpdater();
  const readyMock = makeMockUpdate({ version: '0.4.3' });
  setUpdaterHostForTests({
    supportsAutoUpdate: true,
    checkForUpdate: async () => readyMock.update,
    relaunchApp: async () => {
      throw new Error('relaunch denied');
    },
  });
  await checkForAppUpdate({ silent: false });
  const readyAfterInstall = await installAvailableUpdate();
  assert.equal(readyAfterInstall.status, 'ready');
  assert.equal(readyMock.closedCount(), 1, 'Rust Update handle should close after install');
  const stillReady = await checkForAppUpdate({ silent: false });
  assert.equal(stillReady.status, 'ready');
  assert.equal(stillReady.version, '0.4.3');
  assert.equal(stillReady.error, 'relaunch denied');

  // 10. Concurrent checks: manual check upgrades an in-flight silent check;
  // duplicate manual checks are ignored.
  await disposeUpdater();
  let releaseCheck!: () => void;
  let checkCount = 0;
  setUpdaterHostForTests({
    supportsAutoUpdate: true,
    checkForUpdate: () =>
      new Promise((resolve) => {
        checkCount += 1;
        releaseCheck = () => resolve(null);
      }),
  });
  const silentPromise = checkForAppUpdate({ silent: true });
  const observedStatuses: string[] = [];
  const unsubscribeUpgrade = subscribeUpdate((next) => observedStatuses.push(next.status));
  const manualPromise = checkForAppUpdate({ silent: false });
  const duplicatePromise = checkForAppUpdate({ silent: false });
  assert.equal(checkCount, 1, 'manual check should upgrade rather than start a second request');
  assert.ok(observedStatuses.includes('checking'), 'upgrade should notify UI of checking status');
  releaseCheck();
  const upgraded = await manualPromise;
  assert.equal(upgraded.status, 'checking');
  assert.equal((await duplicatePromise).status, 'checking');
  assert.equal((await silentPromise).status, 'up-to-date');
  assert.ok(observedStatuses.includes('up-to-date'), 'upgraded check should report final result');
  unsubscribeUpgrade();

  // 11. A failed re-check releases any previously pending Rust Update handle.
  await disposeUpdater();
  const stale = makeMockUpdate({ version: '0.5.0' });
  let nextCheckFails = false;
  setUpdaterHostForTests({
    supportsAutoUpdate: true,
    checkForUpdate: async () => {
      if (nextCheckFails) throw new Error('network down');
      return stale.update;
    },
  });
  await checkForAppUpdate({ silent: false });
  nextCheckFails = true;
  const failedRecheck = await checkForAppUpdate({ silent: false });
  assert.equal(failedRecheck.status, 'error');
  assert.equal(failedRecheck.error, 'network down');
  assert.equal(stale.closedCount(), 1);

  // 12. Command palette only exposes Check for Updates when autoUpdate is enabled.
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
