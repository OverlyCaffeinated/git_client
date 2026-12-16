/**
 * Tauri desktop adapter for `HostBridge`.
 *
 * This is the only module allowed to import `@tauri-apps/*`. The VS Code build
 * aliases `./host` away from `host.ts`, so none of this code is bundled there.
 */
import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import type { HostBridge } from './host';

export const host: HostBridge = {
  kind: 'tauri',
  supportsThemeSwitcher: true,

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
};

export default host;
