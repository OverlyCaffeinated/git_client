/**
 * Pure, DOM-free helpers for the GIT-91 pull strategy selector.
 *
 * Keeping the four validated values, the menu labels and the "which strategy
 * does this click forward?" decision in one module lets both the TopBar and the
 * command palette share the exact same semantics, and lets the browser-less UI
 * test suite assert dropdown forwarding and persisted-default validation.
 */
import type { PullStrategy } from '../types';

/** The only four values accepted on the wire and in persisted settings. */
export const PULL_STRATEGIES = ['default', 'merge', 'rebase', 'ff-only'] as const;

export function isPullStrategy(value: unknown): value is PullStrategy {
  return typeof value === 'string' && (PULL_STRATEGIES as readonly string[]).includes(value);
}

/** Coerce an untrusted stored/host value into a valid strategy. */
export function parsePullStrategy(
  value: unknown,
  fallback: PullStrategy = 'default',
): PullStrategy {
  return isPullStrategy(value) ? value : fallback;
}

export interface PullChoice {
  strategy: PullStrategy;
  /** Short name used inside `Pull (…)` labels and tooltips. */
  name: string;
  label: string;
  detail: string;
  /** The literal git flag, or null for Git's configured default. */
  flag: string | null;
}

/** Menu order matches the ticket: explicit strategies first, default last. */
export const PULL_CHOICES: readonly PullChoice[] = [
  {
    strategy: 'merge',
    name: 'Merge',
    label: 'Pull (Merge)',
    detail: 'Create a merge commit (--no-rebase)',
    flag: '--no-rebase',
  },
  {
    strategy: 'rebase',
    name: 'Rebase',
    label: 'Pull (Rebase)',
    detail: 'Replay local commits on top of upstream (--rebase)',
    flag: '--rebase',
  },
  {
    strategy: 'ff-only',
    name: 'Fast-Forward Only',
    label: 'Pull (Fast-Forward Only)',
    detail: 'Fast-forward only; refuse to merge or rebase (--ff-only)',
    flag: '--ff-only',
  },
  {
    strategy: 'default',
    name: 'Git Config Default',
    label: 'Pull (Git Config Default)',
    detail: "Respect the repository's pull.rebase / pull.ff config",
    flag: null,
  },
];

export function choiceFor(strategy: PullStrategy): PullChoice {
  return PULL_CHOICES.find((choice) => choice.strategy === strategy) ?? PULL_CHOICES[3];
}

/** Tooltip on the primary split-button, e.g. "Pull (Rebase) — …". */
export function pullTooltip(strategy: PullStrategy): string {
  const choice = choiceFor(strategy);
  return `${choice.label} — ${choice.detail}`;
}

/**
 * The strategy a dropdown interaction will act on. Focusing/hovering a menu
 * item highlights it for "Set as Default"; clicking always forwards the item's
 * own strategy, never the previously persisted one.
 */
export function highlightStrategy(
  persisted: PullStrategy,
  hovered: PullStrategy | null,
): PullStrategy {
  return hovered ?? persisted;
}
