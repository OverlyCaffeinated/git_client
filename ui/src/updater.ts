/**
 * Desktop auto-update controller (GIT-105).
 *
 * Manages checking GitHub Releases (via Tauri's `tauri-plugin-updater`),
 * downloading/installing updates, and relaunching the app. All Tauri APIs are
 * accessed strictly through `host` so the VS Code webview build never pulls in
 * `@tauri-apps/plugin-updater` or `@tauri-apps/plugin-process`, and so the full
 * state machine can be unit-tested in plain Node.
 */
import { host as defaultHost, type AppUpdate, type HostBridge } from './host';

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'up-to-date'
  | 'downloading'
  | 'installing'
  | 'ready'
  | 'error';

export interface UpdateState {
  status: UpdateStatus;
  currentVersion: string | null;
  version: string | null;
  date: string | null;
  body: string | null;
  downloadedBytes: number;
  totalBytes: number | null;
  error: string | null;
  /** Version for which the user clicked "Later" on the top banner. */
  dismissedVersion: string | null;
}

type UpdateListener = (state: UpdateState) => void;

const INITIAL_STATE: UpdateState = {
  status: 'idle',
  currentVersion: null,
  version: null,
  date: null,
  body: null,
  downloadedBytes: 0,
  totalBytes: null,
  error: null,
  dismissedVersion: null,
};

let activeHost: Pick<HostBridge, 'supportsAutoUpdate' | 'checkForUpdate' | 'relaunchApp'> =
  defaultHost;
let state: UpdateState = { ...INITIAL_STATE };
let pendingUpdate: AppUpdate | null = null;
/** Tracks the in-flight check so a manual check can upgrade a silent one. */
let activeCheck: { silent: boolean } | null = null;
const listeners = new Set<UpdateListener>();

function emit(next: UpdateState): void {
  state = next;
  for (const listener of listeners) {
    listener(state);
  }
}

async function releasePendingUpdate(): Promise<void> {
  const previous = pendingUpdate;
  pendingUpdate = null;
  if (!previous) return;
  try {
    await previous.close();
  } catch {
    // Ignore cleanup errors when replacing or disposing an update handle.
  }
}

/** Human-readable download progress label (percentage when total is known). */
export function formatUpdateProgress(
  downloadedBytes: number,
  totalBytes: number | null,
): string {
  if (totalBytes && totalBytes > 0) {
    const percent = Math.min(100, Math.max(0, Math.round((downloadedBytes / totalBytes) * 100)));
    return `${percent}%`;
  }
  if (downloadedBytes <= 0) return '';
  const megabytes = downloadedBytes / (1024 * 1024);
  return megabytes >= 0.1 ? `${megabytes.toFixed(1)} MB` : `${Math.round(downloadedBytes / 1024)} KB`;
}

/** Convert raw updater errors into concise, user-facing copy. */
export function formatUpdateError(
  error: unknown,
  fallback = 'Unable to check for updates.',
): string {
  const raw =
    error instanceof Error ? error.message : typeof error === 'string' ? error : fallback;
  const normalized = raw.trim();
  if (!normalized) return fallback;
  // With an empty `pubkey`, tauri-plugin-updater decodes "" via minisign_verify
  // and reports "Invalid encoding in minisign data" rather than naming the key.
  if (/pubkey|public key|invalid encoding in minisign data/i.test(normalized)) {
    return 'Auto-updates are not configured in this build (missing signing public key).';
  }
  return normalized;
}

export function getUpdateState(): UpdateState {
  return state;
}

export function subscribeUpdate(listener: UpdateListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Whether the top-level update banner should be visible for `current`. */
export function isUpdateBannerVisible(current: UpdateState): boolean {
  if (
    current.status === 'downloading' ||
    current.status === 'installing' ||
    current.status === 'ready'
  ) {
    return true;
  }
  if (current.status === 'available' && current.version) {
    return current.dismissedVersion !== current.version;
  }
  return false;
}

export interface CheckUpdateOptions {
  /** Silent startup checks swallow errors and stay idle when already up to date. */
  silent?: boolean;
}

/**
 * Check GitHub Releases for a newer desktop version.
 *
 * Concurrent checks or checks while a download/install is active are ignored,
 * as is a check when an update is already installed and waiting for restart.
 * A manual check during the silent startup check upgrades that in-flight check
 * so its result is reported to the user.
 */
export async function checkForAppUpdate(
  options: CheckUpdateOptions = {},
): Promise<UpdateState> {
  const silent = options.silent ?? false;
  if (!activeHost.supportsAutoUpdate || !activeHost.checkForUpdate) {
    return state;
  }
  if (state.status === 'checking' && activeCheck) {
    if (activeCheck.silent && !silent) {
      activeCheck.silent = false;
      emit({
        ...state,
        status: 'checking',
        error: null,
        dismissedVersion: null,
      });
    }
    return state;
  }
  if (
    state.status === 'downloading' ||
    state.status === 'installing' ||
    state.status === 'ready'
  ) {
    return state;
  }

  const check: { silent: boolean } = { silent };
  activeCheck = check;
  const previousDismissed = silent ? state.dismissedVersion : null;
  if (!silent) {
    emit({
      ...state,
      status: 'checking',
      error: null,
      dismissedVersion: null,
    });
  } else {
    state = { ...state, status: 'checking', error: null };
  }

  try {
    const update = await activeHost.checkForUpdate();
    await releasePendingUpdate();

    if (!update) {
      emit({
        ...INITIAL_STATE,
        status: check.silent ? 'idle' : 'up-to-date',
      });
      return state;
    }

    pendingUpdate = update;
    emit({
      status: 'available',
      currentVersion: update.currentVersion,
      version: update.version,
      date: update.date ?? null,
      body: update.body ?? null,
      downloadedBytes: 0,
      totalBytes: null,
      error: null,
      dismissedVersion:
        !check.silent || previousDismissed !== update.version ? null : previousDismissed,
    });
    return state;
  } catch (error) {
    await releasePendingUpdate();
    emit(
      check.silent
        ? { ...INITIAL_STATE, status: 'idle' }
        : {
            ...INITIAL_STATE,
            status: 'error',
            error: formatUpdateError(error, 'Unable to check for updates.'),
          },
    );
    return state;
  } finally {
    activeCheck = null;
  }
}

/** Download and install the pending update, then relaunch the desktop app. */
export async function installAvailableUpdate(): Promise<UpdateState> {
  if (!pendingUpdate) return state;
  if (state.status === 'downloading' || state.status === 'installing') {
    return state;
  }

  const target = pendingUpdate;
  let downloaded = 0;
  let total: number | null = null;

  emit({
    ...state,
    status: 'downloading',
    downloadedBytes: 0,
    totalBytes: null,
    error: null,
    dismissedVersion: null,
  });

  try {
    await target.downloadAndInstall((event) => {
      if (event.event === 'started') {
        total =
          typeof event.contentLength === 'number' && event.contentLength > 0
            ? event.contentLength
            : null;
        emit({
          ...state,
          status: 'downloading',
          downloadedBytes: 0,
          totalBytes: total,
        });
      } else if (event.event === 'progress') {
        downloaded += event.chunkLength ?? 0;
        emit({
          ...state,
          status: 'downloading',
          downloadedBytes: downloaded,
          totalBytes: total,
        });
      } else if (event.event === 'finished') {
        emit({
          ...state,
          status: 'installing',
          downloadedBytes: total ?? downloaded,
          totalBytes: total,
        });
      }
    });

    // Close the Rust `Update` handle once installation completes: `relaunch()`
    // may fail or exit the process, so don't leave the resource open.
    await releasePendingUpdate();
    emit({
      ...state,
      status: 'ready',
      error: null,
    });

    if (activeHost.relaunchApp) {
      try {
        await activeHost.relaunchApp();
      } catch (error) {
        // The update is already installed; keep `ready` so the user can
        // click "Restart Now" or restart manually.
        emit({
          ...state,
          status: 'ready',
          error: formatUpdateError(error, 'Unable to restart the application.'),
        });
      }
    }
    return state;
  } catch (error) {
    await releasePendingUpdate();
    emit({
      ...state,
      status: 'error',
      error: formatUpdateError(error, 'Unable to install the update.'),
    });
    return state;
  }
}

/** Relaunch after an update has finished installing. */
export async function relaunchAfterUpdate(): Promise<UpdateState> {
  if (!activeHost.relaunchApp) return state;
  try {
    await activeHost.relaunchApp();
    if (state.error) emit({ ...state, error: null });
  } catch (error) {
    emit({
      ...state,
      status: 'ready',
      error: formatUpdateError(error, 'Unable to restart the application.'),
    });
  }
  return state;
}

/** Hide the banner for the currently announced version (remains in Settings). */
export function dismissUpdateBanner(): void {
  if (!state.version) return;
  emit({
    ...state,
    dismissedVersion: state.version,
  });
}

/** Test-only helper: swap the host adapter without touching module globals. */
export function setUpdaterHostForTests(
  override: Pick<HostBridge, 'supportsAutoUpdate' | 'checkForUpdate' | 'relaunchApp'> | null,
): void {
  activeHost = override ?? defaultHost;
}

/** Test-only helper: reset state, release any mock update, and clear listeners. */
export async function disposeUpdater(): Promise<void> {
  await releasePendingUpdate();
  activeHost = defaultHost;
  activeCheck = null;
  state = { ...INITIAL_STATE };
  listeners.clear();
}
