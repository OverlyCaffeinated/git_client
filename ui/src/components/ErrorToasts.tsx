import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { Toast } from '../store';

export interface ErrorToastsProps {
  toasts: Toast[];
  onDismiss(id: string): void;
}

const AUTO_DISMISS_MS = 8000;

const styles: Record<string, CSSProperties> = {
  stack: {
    position: 'fixed',
    right: 18,
    bottom: 18,
    zIndex: 1000,
    display: 'flex',
    flexDirection: 'column',
    gap: 10,
    width: 360,
    maxWidth: 'calc(100vw - 36px)',
    pointerEvents: 'none',
  },
  toast: {
    pointerEvents: 'auto',
    border: '1px solid var(--border, #e5e7eb)',
    borderLeftWidth: 4,
    borderRadius: 10,
    padding: '10px 12px',
    background: 'var(--toast-bg, #ffffff)',
    color: 'var(--toast-fg, #1f2937)',
    boxShadow: '0 12px 32px rgba(0,0,0,0.18)',
    fontSize: '1rem',
  },
  topRow: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: 9,
  },
  icon: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 20,
    height: 20,
    borderRadius: '50%',
    color: '#fff',
    fontWeight: 700,
    fontSize: '0.9231rem',
    flex: '0 0 auto',
  },
  body: {
    flex: 1,
    minWidth: 0,
  },
  message: {
    lineHeight: 1.45,
    overflowWrap: 'anywhere',
  },
  hint: {
    marginTop: 4,
    fontSize: '0.8846rem',
    color: 'var(--muted, #6b7280)',
    lineHeight: 1.45,
  },
  dismiss: {
    border: 0,
    background: 'transparent',
    color: 'var(--muted, #6b7280)',
    fontSize: '1.3846rem',
    lineHeight: 1,
    padding: '0 2px',
    cursor: 'pointer',
    flex: '0 0 auto',
  },
  detailToggle: {
    marginTop: 8,
    border: 0,
    background: 'transparent',
    color: 'var(--accent, #2563eb)',
    fontSize: '0.8846rem',
    padding: 0,
    cursor: 'pointer',
  },
  action: {
    marginTop: 8,
    border: '1px solid var(--border, #e5e7eb)',
    borderRadius: 6,
    background: 'var(--button-bg, transparent)',
    color: 'var(--accent, #2563eb)',
    fontSize: '0.9231rem',
    padding: '5px 9px',
    cursor: 'pointer',
  },
  details: {
    margin: '8px 0 0',
    padding: 8,
    borderRadius: 6,
    background: 'rgba(127,127,127,0.10)',
    color: 'var(--muted, #4b5563)',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize: '0.8462rem',
    lineHeight: 1.45,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    maxHeight: 180,
    overflow: 'auto',
  },
};

interface KindStyle {
  color: string;
  icon: string;
  label: string;
}

function styleForKind(kind: string): KindStyle {
  switch ((kind ?? '').toLowerCase()) {
    case 'error':
    case 'fatal':
    case 'critical':
      return { color: '#dc2626', icon: '!', label: 'Error' };
    case 'warning':
    case 'warn':
      return { color: '#d97706', icon: '!', label: 'Warning' };
    case 'success':
      return { color: '#16a34a', icon: '✓', label: 'Success' };
    default:
      return { color: '#2563eb', icon: 'i', label: 'Info' };
  }
}

function isCritical(kind: string): boolean {
  const normalized = (kind ?? '').toLowerCase();
  return (
    normalized === 'error' ||
    normalized === 'fatal' ||
    normalized === 'critical' ||
    normalized.includes('error')
  );
}

export function ErrorToasts({ toasts, onDismiss }: ErrorToastsProps) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const timers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;

  useEffect(() => {
    const present = new Map(toasts.map((toast) => [toast.id, toast]));

    // Cancel timers for toasts that disappeared or became critical.
    timers.current.forEach((timer, id) => {
      const toast = present.get(id);
      if (!toast || isCritical(toast.kind)) {
        clearTimeout(timer);
        timers.current.delete(id);
      }
    });

    // Schedule auto-dismiss for non-critical toasts that are not yet scheduled.
    for (const toast of toasts) {
      if (isCritical(toast.kind) || timers.current.has(toast.id)) continue;
      const timer = setTimeout(() => {
        timers.current.delete(toast.id);
        dismissRef.current(toast.id);
      }, AUTO_DISMISS_MS);
      timers.current.set(toast.id, timer);
    }
  }, [toasts]);

  useEffect(
    () => () => {
      timers.current.forEach((timer) => clearTimeout(timer));
      timers.current.clear();
    },
    [],
  );

  const toggleDetails = (id: string) => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  if (toasts.length === 0) return null;

  return (
    <div style={styles.stack} role="region" aria-label="Notifications">
      {toasts.map((toast) => {
        const kindStyle = styleForKind(toast.kind);
        const showDetails = expanded.has(toast.id) && Boolean(toast.details);
        // `friendly` (from Rust) already contains message + hint, so render at
        // most one secondary line and never repeat the message itself.
        const secondary =
          toast.hint && toast.hint.trim() && toast.hint !== toast.message
            ? toast.hint
            : toast.friendly && toast.friendly.trim() && toast.friendly !== toast.message
              ? toast.friendly
              : undefined;
        return (
          <div
            key={toast.id}
            style={{ ...styles.toast, borderLeftColor: kindStyle.color }}
            role={isCritical(toast.kind) ? 'alert' : 'status'}
          >
            <div style={styles.topRow}>
              <span style={{ ...styles.icon, background: kindStyle.color }} aria-hidden="true">
                {kindStyle.icon}
              </span>
              <div style={styles.body}>
                <div style={styles.message}>{toast.message}</div>
                {secondary && <div style={styles.hint}>{secondary}</div>}
              </div>
              <button
                type="button"
                style={styles.dismiss}
                onClick={() => onDismiss(toast.id)}
                aria-label="Dismiss notification"
                title="Dismiss"
              >
                ×
              </button>
            </div>
            {toast.action && (
              <button
                type="button"
                style={styles.action}
                onClick={() => {
                  onDismiss(toast.id);
                  toast.action?.onClick();
                }}
              >
                {toast.action.label}
              </button>
            )}
            {toast.details && (
              <>
                <button type="button" style={styles.detailToggle} onClick={() => toggleDetails(toast.id)} aria-expanded={showDetails}>
                  {showDetails ? 'Hide details' : 'Show details'}
                </button>
                {showDetails && <pre style={styles.details}>{toast.details}</pre>}
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}

export default ErrorToasts;
