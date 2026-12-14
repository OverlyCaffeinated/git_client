/**
 * Thin async wrapper around the host's command transport.
 *
 * One export per command in `src-tauri/src/commands.rs` (also registered in
 * the VS Code `git-rpc` dispatcher). Argument objects use camelCase keys, as
 * required by both hosts' contracts. Transport details live in `host.ts`.
 */
import { host } from './host';
import type {
  BranchOptions,
  CommitOptions,
  FileDiff,
  RepoSnapshot,
  RepoValidation,
} from './types';

export const openRepository = (path: string): Promise<RepoSnapshot> =>
  host.invoke<RepoSnapshot>('open_repository', { path });

export const validatePath = (path: string): Promise<RepoValidation> =>
  host.invoke<RepoValidation>('validate_path', { path });

export const getSnapshot = (path: string): Promise<RepoSnapshot> =>
  host.invoke<RepoSnapshot>('get_snapshot', { path });

export const checkExternalChanges = (path: string): Promise<boolean> =>
  host.invoke<boolean>('check_external_changes', { path });

export const getCommitDiff = (path: string, hash: string): Promise<FileDiff[]> =>
  host.invoke<FileDiff[]>('get_commit_diff', { path, hash });

export const getWorkingDiff = (path: string, staged: boolean): Promise<FileDiff[]> =>
  host.invoke<FileDiff[]>('get_working_diff', { path, staged });

export const checkoutBranch = (path: string, name: string): Promise<RepoSnapshot> =>
  host.invoke<RepoSnapshot>('checkout_branch', { path, name });

export const createBranch = (path: string, opts: BranchOptions): Promise<RepoSnapshot> =>
  host.invoke<RepoSnapshot>('create_branch', { path, opts });

export const deleteBranch = (
  path: string,
  name: string,
  force: boolean,
  deleteRemote: boolean,
): Promise<RepoSnapshot> =>
  host.invoke<RepoSnapshot>('delete_branch', { path, name, force, deleteRemote });

/** Remote sync (GIT-49/50/51): each command returns a fresh snapshot. */
export const fetchRemote = (path: string): Promise<RepoSnapshot> =>
  host.invoke<RepoSnapshot>('fetch_remote', { path });

export const pullRemote = (path: string): Promise<RepoSnapshot> =>
  host.invoke<RepoSnapshot>('pull_remote', { path });

export const pushRemote = (path: string): Promise<RepoSnapshot> =>
  host.invoke<RepoSnapshot>('push_remote', { path });

export const stageFiles = (path: string, paths: string[]): Promise<RepoSnapshot> =>
  host.invoke<RepoSnapshot>('stage_files', { path, paths });

export const unstageFiles = (path: string, paths: string[]): Promise<RepoSnapshot> =>
  host.invoke<RepoSnapshot>('unstage_files', { path, paths });

export const stageAll = (path: string): Promise<RepoSnapshot> =>
  host.invoke<RepoSnapshot>('stage_all', { path });

export const unstageAll = (path: string): Promise<RepoSnapshot> =>
  host.invoke<RepoSnapshot>('unstage_all', { path });

/** The Rust command is called `commit`; the JS export avoids shadowing it. */
export const commitChanges = (path: string, opts: CommitOptions): Promise<RepoSnapshot> =>
  host.invoke<RepoSnapshot>('commit', { path, opts });

export const headLabel = (path: string): Promise<string> =>
  host.invoke<string>('head_label', { path });
