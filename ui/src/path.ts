/**
 * Stable identity for a repository root across the tab strip and the sidebar.
 *
 * The backend canonicalizes roots before sending them, but paths can still
 * differ by trailing separators or Windows drive-letter casing. Symlink
 * differences (macOS `/var` vs `/private/var`) are resolved by the backend's
 * canonicalization, so no filesystem access is needed here.
 */
export function rootKey(value: string | null | undefined): string {
  const trimmed = (value ?? '').trim().replace(/[\\/]+$/, '');
  if (!trimmed) return '';
  const windows = /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\');
  return windows ? trimmed.toLowerCase() : trimmed;
}
