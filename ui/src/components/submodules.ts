/** Pure helpers for the sidebar's Submodules section (GIT-95). */
import type { SubmoduleInfo, SubmoduleStatus } from '../types';

const LABELS: Record<SubmoduleStatus, string> = {
  clean: 'Clean',
  modified: 'Modified',
  uninitialized: 'Uninitialized',
  conflicted: 'Conflicted',
};

/** Human-readable badge text for one status wire value. */
export function submoduleStatusLabel(status: SubmoduleStatus): string {
  return LABELS[status] ?? 'Unknown';
}

/** CSS modifier that colour-codes the status badge. */
export function submoduleStatusClass(status: SubmoduleStatus): string {
  return status in LABELS ? status : 'clean';
}

/** Git's describe output when available, otherwise the short pinned OID. */
export function submoduleLabel(submodule: SubmoduleInfo): string {
  return submodule.describe || submodule.shortOid;
}

/** Full path plus pinned commit, status and URL for the row tooltip. */
export function submoduleTooltip(submodule: SubmoduleInfo): string {
  const parts = [submodule.path, submodule.oid];
  parts.push(submoduleStatusLabel(submodule.status).toLowerCase());
  if (submodule.describe) parts.push(submodule.describe);
  if (submodule.url) parts.push(submodule.url);
  return parts.join(' — ');
}

/** Only an initialized submodule has a working tree worth opening in a tab. */
export function canOpenSubmodule(submodule: SubmoduleInfo): boolean {
  return submodule.status !== 'uninitialized';
}

/** Case-insensitive match on path, OID, describe, status and URL. */
export function filterSubmodules(
  submodules: SubmoduleInfo[],
  filter: string,
): SubmoduleInfo[] {
  const needle = filter.trim().toLowerCase();
  if (!needle) return submodules;
  return submodules.filter((submodule) =>
    [submodule.path, submodule.oid, submodule.shortOid, submodule.describe, submodule.status, submodule.url]
      .some((value) => !!value && value.toLowerCase().includes(needle)),
  );
}
