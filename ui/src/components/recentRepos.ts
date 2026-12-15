/**
 * Pure helpers for the Recent Repositories MRU list (GIT-79).
 *
 * The list is stored as JSON through the HostBridge storage seam. Nothing in
 * this module touches React or the host, so ordering, deduplication and
 * corruption handling can be unit-tested in plain Node.
 */
import { rootKey } from '../path';

export interface RecentRepo {
  path: string;
  name: string;
  lastOpenedAt: number;
}

export const RECENT_REPOS_STORAGE_KEY = 'git.recentRepos';
export const MAX_RECENT_REPOS = 12;

/** Human label for legacy/malformed entries that have no explicit name. */
function baseName(path: string): string {
  const trimmed = path.trim().replace(/[\\/]+$/, '');
  return trimmed.split(/[\\/]/).pop()?.trim() || trimmed || path;
}

/** Coerce one parsed JSON value into a usable entry, or drop it. */
function readEntry(value: unknown): RecentRepo | null {
  // Legacy versions stored a bare array of path strings.
  if (typeof value === 'string') {
    const path = value.trim();
    return path ? { path, name: baseName(path), lastOpenedAt: 0 } : null;
  }
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.path !== 'string' || !raw.path.trim()) return null;
  const path = raw.path.trim();
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : baseName(path);
  const lastOpenedAt =
    typeof raw.lastOpenedAt === 'number' && Number.isFinite(raw.lastOpenedAt)
      ? raw.lastOpenedAt
      : 0;
  return { path, name, lastOpenedAt };
}

/** Latest first, at most MAX_RECENT_REPOS, one entry per canonical root. */
function normalize(list: RecentRepo[]): RecentRepo[] {
  const seen = new Set<string>();
  const result: RecentRepo[] = [];
  for (const item of list) {
    const key = rootKey(item.path);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result.slice(0, MAX_RECENT_REPOS);
}

/** Parse stored JSON; corrupt or unexpected shapes degrade to an empty list. */
export function parseRecentRepos(raw: string | null | undefined): RecentRepo[] {
  if (!raw) return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  const entries: RecentRepo[] = [];
  for (const item of value) {
    const entry = readEntry(item);
    if (entry) entries.push(entry);
  }
  return normalize(entries);
}

/** Move an opened repository to the top, deduping by its canonical root. */
export function addRecentRepo(
  list: RecentRepo[],
  path: string,
  name: string,
  now: number = Date.now(),
): RecentRepo[] {
  const trimmed = path.trim();
  const key = rootKey(trimmed);
  if (!key) return normalize(list);
  const entry: RecentRepo = {
    path: trimmed,
    name: name.trim() || baseName(trimmed),
    lastOpenedAt: now,
  };
  // Keeping the new entry first means an older spelling of the same root is
  // the one discarded by normalize().
  return normalize([entry, ...list]);
}

/** Remove one root (matched the same way as dedupe) from the list. */
export function removeRecentRepo(list: RecentRepo[], path: string): RecentRepo[] {
  const key = rootKey(path);
  if (!key) return list;
  return list.filter((item) => rootKey(item.path) !== key);
}

/** Serialize for host storage, enforcing the cap again at the boundary. */
export function serializeRecentRepos(list: RecentRepo[]): string {
  return JSON.stringify(normalize(list));
}
