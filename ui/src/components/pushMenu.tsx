import { useEffect, useRef, useState } from 'react';
import type { PushOptions, RepoSnapshot } from '../types';

/** The remote offered first (and used when the user does not pick one). */
export const DEFAULT_REMOTE = 'origin';

/** Remote names derived from the snapshot. `origin` is preferred when present;
 * otherwise the sole configured remote is offered, so a repo that never had an
 * origin is still usable. With no remotes at all, origin is the fallback. */
export function remoteChoices(snapshot: RepoSnapshot | null): string[] {
  const names = new Set<string>();
  for (const branch of snapshot?.remoteBranches ?? []) {
    if (branch.remote) names.add(branch.remote);
  }
  const sorted = [...names].sort();
  if (names.has(DEFAULT_REMOTE)) {
    return [DEFAULT_REMOTE, ...sorted.filter((name) => name !== DEFAULT_REMOTE)];
  }
  return sorted.length > 0 ? sorted : [DEFAULT_REMOTE];
}

export type PushMode = 'normal' | 'force' | 'tags';

/** Wire options for the three TopBar push actions. Force never means raw
 * `--force`: it always maps to `forceWithLease` on the backend. */
export function pushOptionsFor(mode: PushMode): PushOptions {
  if (mode === 'force') return { forceWithLease: true, setUpstream: true, pushTags: false };
  if (mode === 'tags') return { forceWithLease: false, setUpstream: false, pushTags: true };
  return {};
}

/** Text shown in the force-push confirmation. Names both the branch and its
 * upstream and explains why the lease is safe. Kept as a pure string builder so
 * tests can assert the warning before any mutation is possible. */
export function forcePushWarning(branch: string, upstream: string | null): {
  title: string;
  message: string;
} {
  return {
    title: 'Force push with lease?',
    message:
      `Remote history on "${branch}" will be rewritten. ` +
      `Upstream: ${upstream ?? 'not configured (this will be the first push)'}. ` +
      '--force-with-lease refuses to overwrite unseen remote commits: ' +
      'if a teammate pushed since the last fetch, the push is rejected instead ' +
      'of silently discarding their work.',
  };
}

/** True when git rejected a push because the remote branch moved (GIT-89
 * bonus UX: offer a confirmed force-with-lease retry from the error toast). */
export function isNonFastForward(text: string): boolean {
  const lower = text.toLowerCase();
  return lower.includes('non-fast-forward') || lower.includes('non-fast forward');
}

export interface PushSplitButtonProps {
  onPush(): void;
  onForcePush(): void;
  onPushTags(): void;
  disabled?: boolean;
  busy?: boolean;
  ahead?: number;
  /** Explains why the group is disabled (detached/unborn HEAD); used as the
   * tooltip instead of the normal action hints while disabled. */
  blockedTitle?: string;
  /** Test hook: render the dropdown already open in a static render. */
  defaultMenuOpen?: boolean;
}

/** Primary Push button plus a compact caret offering Force Push (with lease)
 * and Push All Tags. Every alternative action goes through App's confirmation
 * dialog before it reaches the API. */
export function PushSplitButton({
  onPush,
  onForcePush,
  onPushTags,
  disabled = false,
  busy = false,
  ahead = 0,
  blockedTitle,
  defaultMenuOpen = false,
}: PushSplitButtonProps) {
  const [open, setOpen] = useState(defaultMenuOpen);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  // If the button becomes disabled (e.g. HEAD goes detached or a sync starts)
  // while the menu is open, collapse it so no action can be chosen stale.
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const choose = (action: () => void) => () => {
    setOpen(false);
    action();
  };

  return (
    <div className="push-split" ref={wrapRef}>
      <button
        className="btn btn--ghost push-split-main"
        type="button"
        onClick={onPush}
        disabled={disabled}
        aria-busy={busy}
        title={disabled && blockedTitle ? blockedTitle : 'Push local changes to remote'}
      >
        <span aria-hidden="true">↑</span> {busy ? 'Pushing…' : 'Push'}
        {ahead > 0 && (
          <span className="sync-badge sync-badge--ahead" title={`${ahead} commit(s) ahead of upstream`}>
            {ahead}
          </span>
        )}
      </button>
      <button
        className="btn btn--ghost btn--icon push-split-caret"
        type="button"
        onClick={() => setOpen((value) => !value)}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open && !disabled}
        aria-label="More push options"
        title={
          disabled && blockedTitle
            ? blockedTitle
            : 'More push options: force push with lease, push all tags'
        }
      >
        ▾
      </button>
      {open && !disabled && (
        <div className="push-split-menu" role="menu" aria-label="Push options">
          <button type="button" role="menuitem" onClick={choose(onPush)}>
            Push
          </button>
          <button
            type="button"
            role="menuitem"
            title="Rewrite remote history safely with --force-with-lease"
            onClick={choose(onForcePush)}
          >
            Force Push (with lease)
          </button>
          <button type="button" role="menuitem" onClick={choose(onPushTags)}>
            Push All Tags
          </button>
        </div>
      )}
    </div>
  );
}

export default PushSplitButton;
