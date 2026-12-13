/**
 * Thin async wrapper around Tauri v2 `invoke`.
 *
 * One export per command in `src-tauri/src/commands.rs`. Argument objects use
 * camelCase keys; Tauri maps them onto the Rust snake_case parameter names.
 */
import { invoke } from '@tauri-apps/api/core';
import type {
  BranchOptions,
  CommitOptions,
  FileDiff,
  RepoSnapshot,
  RepoValidation,
} from './types';

export const openRepository = (path: string): Promise<RepoSnapshot> =>
  invoke('open_repository', { path });

export const validatePath = (path: string): Promise<RepoValidation> =>
  invoke('validate_path', { path });

export const getSnapshot = (path: string): Promise<RepoSnapshot> =>
  invoke('get_snapshot', { path });

export const checkExternalChanges = (path: string): Promise<boolean> =>
  invoke('check_external_changes', { path });

export const getCommitDiff = (path: string, hash: string): Promise<FileDiff[]> =>
  invoke('get_commit_diff', { path, hash });

export const getWorkingDiff = (path: string, staged: boolean): Promise<FileDiff[]> =>
  invoke('get_working_diff', { path, staged });

export const checkoutBranch = (path: string, name: string): Promise<RepoSnapshot> =>
  invoke('checkout_branch', { path, name });

export const createBranch = (path: string, opts: BranchOptions): Promise<RepoSnapshot> =>
  invoke('create_branch', { path, opts });

export const deleteBranch = (
  path: string,
  name: string,
  force: boolean,
  deleteRemote: boolean,
): Promise<RepoSnapshot> =>
  invoke('delete_branch', { path, name, force, deleteRemote });

/* Remote sync (GIT-51 / GIT-49). Each command returns the refreshed snapshot. */
export const fetchRemote = (path: string): Promise<RepoSnapshot> =>
  invoke('fetch_remote', { path });

export const pullRemote = (path: string): Promise<RepoSnapshot> =>
  invoke('pull_remote', { path });

export const pushRemote = (path: string): Promise<RepoSnapshot> =>
  invoke('push_remote', { path });

export const stageFiles = (path: string, paths: string[]): Promise<RepoSnapshot> =>
  invoke('stage_files', { path, paths });

export const unstageFiles = (path: string, paths: string[]): Promise<RepoSnapshot> =>
  invoke('unstage_files', { path, paths });

export const stageAll = (path: string): Promise<RepoSnapshot> =>
  invoke('stage_all', { path });

export const unstageAll = (path: string): Promise<RepoSnapshot> =>
  invoke('unstage_all', { path });

/** The Rust command is called `commit`; the JS export avoids shadowing it. */
export const commitChanges = (path: string, opts: CommitOptions): Promise<RepoSnapshot> =>
  invoke('commit', { path, opts });

export const headLabel = (path: string): Promise<string> =>
  invoke('head_label', { path });
