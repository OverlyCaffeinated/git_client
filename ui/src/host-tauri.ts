/**
 * Tauri desktop adapter for `HostBridge`.
 *
 * This is the only module allowed to import `@tauri-apps/*`. The VS Code build
 * aliases `./host` away from `host.ts`, so none of this code is bundled there.
 */
import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { relaunch as tauriRelaunch } from '@tauri-apps/plugin-process';
import { check as checkTauriUpdate } from '@tauri-apps/plugin-updater';
import type { AppUpdate, HostBridge, UpdateProgressEvent } from './host';

export const host: HostBridge = {
  kind: 'tauri',
  supportsThemeSwitcher: true,
  supportsAutoUpdate: true,

  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    return tauriInvoke<T>(command, args);
  },

  async openDirectoryDialog(title = 'Open Git repository'): Promise<string | null> {
    const selection = await openDialog({
      directory: true,
      multiple: false,
      title,
    });
    return typeof selection === 'string' ? selection : null;
  },

  pickRepoDirectory(title = 'Choose repository folder'): Promise<string | null> {
    return host.openDirectoryDialog(title);
  },

  getStoredValue(key: string): string | null {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  },

  setStoredValue(key: string, value: string): void {
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // Storage may be unavailable (private mode); resizing still works.
    }
  },

  async checkForUpdate(): Promise<AppUpdate | null> {
    const update = await checkTauriUpdate();
    if (!update) return null;
    return {
      currentVersion: update.currentVersion,
      version: update.version,
      date: update.date,
      body: update.body,
      downloadAndInstall(onProgress?: (event: UpdateProgressEvent) => void): Promise<void> {
        return update.downloadAndInstall((raw) => {
          if (!onProgress) return;
          if (raw.event === 'Started') {
            onProgress({ event: 'started', contentLength: raw.data.contentLength });
          } else if (raw.event === 'Progress') {
            onProgress({ event: 'progress', chunkLength: raw.data.chunkLength });
          } else {
            onProgress({ event: 'finished' });
          }
        });
      },
      close(): Promise<void> {
        return update.close();
      },
    };
  },

  relaunchApp(): Promise<void> {
    return tauriRelaunch();
  },
};

export default host;
