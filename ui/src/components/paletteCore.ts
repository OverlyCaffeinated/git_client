/**
 * Pure, DOM-free command palette helpers (GIT-80).
 *
 * Everything in this module is a plain function over plain data so the fuzzy
 * scorer, ranking rules, result bound and command builder can be unit tested
 * in Node without React, a browser or a host adapter. The modal component
 * (`CommandPalette.tsx`) only renders commands and dispatches their `action`.
 */
import { isShortcutEnabled, type ShortcutHostKind } from '../hooks/shortcutPolicy';
import { rootKey } from '../path';
import type { ThemePreference } from '../theme';
import { PULL_CHOICES } from './pullStrategy';
import type {
  BranchInfo,
  HistoryScope,
  PullStrategy,
  RemoteBranchInfo,
  RepoSnapshot,
  WorktreeInfo,
} from '../types';

/** Result cap: even a 5,000-branch repository renders at most this many rows. */
export const MAX_RESULTS = 50;

/** Lower number wins when two commands score identically. */
export const CATEGORY_PRIORITY = {
  action: 0,
  branch: 1,
  worktree: 2,
  tab: 3,
  repo: 4,
} as const;

export type PaletteCategory = keyof typeof CATEGORY_PRIORITY;

/**
 * Discriminated actions. The component never reaches into the store itself:
 * App.tsx switches on `type` and calls the same handlers the visible controls
 * use, so in-flight and unborn-HEAD guards stay in one place.
 */
export type PaletteAction =
  | {
      type:
        | 'refresh'
        | 'fetch'
        | 'fetchPrune'
        | 'manageRemotes'
        | 'pull'
        | 'push'
        | 'newBranch'
        | 'newTab'
        | 'openRepo'
        /** GIT-96: clone/init a repository into a new tab (or the empty tab). */
        | 'cloneRepo'
        | 'initRepo'
        | 'shortcuts'
        | 'showChanges'
        | 'showInspector'
        | 'openFullDiff'
        | 'openReflog'
        | 'toggleLeftSidebar'
        | 'toggleRightSidebar'
        | 'toggleCommandLog'
        | 'fontIncrease'
        | 'fontDecrease'
        | 'fontReset'
        | 'updateSubmodules'
        | 'checkForUpdates';
    }
  | { type: 'setScope'; scope: HistoryScope }
  /** GIT-99: only emitted when the host owns the desktop theme. */
  | { type: 'setTheme'; preference: ThemePreference }
  /** GIT-91: pull with an explicit strategy, bypassing the persisted default. */
  | { type: 'pullWithStrategy'; strategy: PullStrategy }
  | { type: 'interactiveRebase' }
  | { type: 'checkout'; branch: string }
  | { type: 'inspect'; hash: string }
  | { type: 'openWorktree'; path: string }
  | { type: 'switchTab'; id: string }
  | { type: 'openRecent'; path: string }
  /* Optional capabilities: only emitted when the caller opts in. */
  | { type: 'stash' }
  | { type: 'compare' }
  | { type: 'newWorktree' };

export interface PaletteCommand {
  /** Stable identity (also used to build the DOM id of a listbox option). */
  id: string;
  category: PaletteCategory;
  label: string;
  detail?: string;
  /** Right-aligned shortcut hint, e.g. "⌘R". */
  shortcut?: string;
  /** Additional case-insensitive search terms (aliases, full paths, refs). */
  keywords?: string[];
  /** Kept in the list but excluded from search results / execution. */
  disabled?: boolean;
  action: PaletteAction;
}

/* ---------- Fuzzy scoring ---------- */

const MATCH_BASE = 20;
const BOUNDARY_BONUS = 15;
const PREFIX_BONUS = 50;
const CONSECUTIVE_BONUS = 10;
const SUBSTRING_BONUS = 25;
const WORD_SUBSTRING_BONUS = 15;
const LENGTH_PENALTY = 0.01;
const NEGATIVE_INFINITY = -1e9;

/** Scratch buffers reused by fuzzyScore across every command and keystroke. */
let dpBuffer = new Float64Array(0);
let nextBuffer = new Float64Array(0);
let bestBuffer = new Float64Array(0);

/**
 * Linear subsequence test. Used as a cheap rejection filter before any O(n*m)
 * dynamic programming: a needle that is not a subsequence cannot score.
 * charCodeAt keeps the hot path free of string/regex allocations.
 */
function isSubsequence(needle: string, haystack: string): boolean {
  let matched = 0;
  for (let i = 0; i < haystack.length && matched < needle.length; i += 1) {
    if (haystack.charCodeAt(i) === needle.charCodeAt(matched)) matched += 1;
  }
  return matched === needle.length;
}

/** ASCII `-_/\\.:,()[]{}|+#` — compared by char code to avoid `includes`. */
function isSeparatorCode(code: number): boolean {
  return (
    code === 45 || code === 95 || code === 47 || code === 92 || code === 46 ||
    code === 58 || code === 44 || code === 40 || code === 41 || code === 91 ||
    code === 93 || code === 123 || code === 125 || code === 124 || code === 43 ||
    code === 35
  );
}

function isBoundary(text: string, index: number): boolean {
  if (index <= 0) return true;
  const previous = text.charCodeAt(index - 1);
  // Separators and ASCII whitespace (9–13, 32).
  if (isSeparatorCode(previous) || previous === 32 || (previous >= 9 && previous <= 13)) {
    return true;
  }
  // ASCII camelCase / PascalCase transition (e.g. "FullDiff" -> the "D").
  const current = text.charCodeAt(index);
  return current >= 65 && current <= 90 && previous >= 97 && previous <= 122;
}

/**
 * Case-insensitive fuzzy score. Higher is better; `null` means "no match".
 *
 * Exact prefixes and word-boundary hits rank above scattered subsequence
 * matches. Contiguous substrings get an extra bonus, gap characters are
 * penalised, and shorter labels win otherwise identical matches. The dynamic
 * program keeps the best match even when an earlier boundary is reached by
 * skipping a non-boundary character first.
 */
export function fuzzyScore(text: string, query: string): number | null {
  const needle = query.trim().toLowerCase();
  if (!needle) return 0;
  const source = String(text ?? '');
  if (!source) return null;
  const haystack = source.toLowerCase();
  const n = source.length;
  const m = needle.length;
  if (m > n) return null;

  // Cheap linear pre-check: the O(n*m) DP below cannot match when the needle
  // is not a subsequence of the haystack. This rejects most fields of most
  // commands without touching the dynamic program.
  if (!isSubsequence(needle, haystack)) return null;

  // Reusable flat scratch buffers avoid allocating 1–2M arrays per keystroke.
  // fuzzyScore is never re-entrant, so a module-level pair is safe to share.
  if (dpBuffer.length < m + 1) {
    const size = Math.max(m + 1, dpBuffer.length * 2, 64);
    dpBuffer = new Float64Array(size);
    nextBuffer = new Float64Array(size);
    bestBuffer = new Float64Array(size);
  }
  let dp = dpBuffer;
  let next = nextBuffer;
  const last = m + 1;
  dp.fill(NEGATIVE_INFINITY, 0, last);
  bestBuffer.fill(NEGATIVE_INFINITY, 0, last);
  dp[0] = 0;
  bestBuffer[0] = 0;
  let result = NEGATIVE_INFINITY;

  for (let i = 1; i <= n; i += 1) {
    const character = haystack[i - 1];
    next.fill(NEGATIVE_INFINITY, 0, last);
    next[0] = 0;
    // isBoundary used to run for every character of every field (~1.5M calls
    // per keystroke). Compute it at most once per row, and only when this
    // character actually matches a needle character.
    let boundary = false;
    let boundaryChecked = false;

    for (let j = Math.min(i, m); j >= 1; j -= 1) {
      if (character !== needle[j - 1]) continue;
      if (!boundaryChecked) {
        boundary = isBoundary(source, i - 1);
        boundaryChecked = true;
      }
      const bonus = MATCH_BASE + (boundary ? BOUNDARY_BONUS : 0);
      // Skipped characters cost one point each; `best[j-1]` already includes
      // the end index of its best previous match.
      let score = bestBuffer[j - 1] - i + bonus;
      if (j > 1 && dp[j - 1] > NEGATIVE_INFINITY / 2) {
        // Adjacent matches avoid the gap cost and earn a continuity bonus.
        score = Math.max(score, dp[j - 1] + bonus + CONSECUTIVE_BONUS);
      }
      if (j === 1 && i === 1) score += PREFIX_BONUS;
      if (j === 1 && haystack.startsWith(needle, i - 1)) {
        score += SUBSTRING_BONUS + (boundary ? WORD_SUBSTRING_BONUS : 0);
      }
      next[j] = score;
      if (j === m) result = Math.max(result, score);
    }

    for (let j = 0; j <= m; j += 1) {
      if (next[j] > NEGATIVE_INFINITY / 2) {
        bestBuffer[j] = Math.max(bestBuffer[j], next[j] + i);
      }
    }
    const swap = dp;
    dp = next;
    next = swap;
  }

  if (result <= NEGATIVE_INFINITY / 2) return null;
  return Math.max(1, result - source.length * LENGTH_PENALTY);
}

interface ScoredCommand {
  command: PaletteCommand;
  score: number;
}

/** Compare strings without locale-dependent collation: identical everywhere. */
function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function scoreCommand(command: PaletteCommand, tokens: readonly string[]): number | null {
  if (tokens.length === 0) return 0;

  const detail = command.detail ?? '';
  const keywords = command.keywords ?? [];
  // Every field is a substring of this combined text, so a token that is not
  // a subsequence here cannot match any field. Checking all tokens up front
  // avoids scoring token 0 across 5 fields when token 1 cannot possibly match.
  const combined = `${command.label} ${detail} ${keywords.join(' ')}`.toLowerCase();
  for (const token of tokens) {
    if (!isSubsequence(token, combined)) return null;
  }

  const fields: Array<{ text: string; bonus: number }> = [
    { text: command.label, bonus: 0 },
    { text: `${command.label} ${detail} ${keywords.join(' ')}`, bonus: -4 },
    { text: detail, bonus: -12 },
    ...keywords.map((keyword) => ({ text: keyword, bonus: -18 })),
  ];

  let total = 0;
  for (const token of tokens) {
    let tokenScore: number | null = null;
    for (const field of fields) {
      const score = fuzzyScore(field.text, token);
      if (score !== null) tokenScore = Math.max(tokenScore ?? NEGATIVE_INFINITY, score + field.bonus);
    }
    if (tokenScore === null) return null;
    total += tokenScore;
  }
  return total;
}

/** Deterministic ordering: score, category priority, label, then stable id. */
export function compareCommands(a: ScoredCommand, b: ScoredCommand): number {
  return (
    b.score - a.score ||
    CATEGORY_PRIORITY[a.command.category] - CATEGORY_PRIORITY[b.command.category] ||
    compareStrings(a.command.label, b.command.label) ||
    compareStrings(a.command.id, b.command.id)
  );
}

/**
 * Enabled commands matching `query`, ranked deterministically and capped at
 * `limit` (never above {@link MAX_RESULTS}). Disabled commands are dropped
 * before scoring, so a busy sync or unborn HEAD can never execute them.
 */
export function searchCommands(
  commands: readonly PaletteCommand[],
  query: string,
  limit = MAX_RESULTS,
): PaletteCommand[] {
  const cap = Math.min(MAX_RESULTS, Math.max(0, Math.floor(limit)));
  if (cap === 0) return [];
  // Split once, not once per command: a 5,000-branch repo re-scores every
  // command on each keystroke.
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const ranked: ScoredCommand[] = [];
  for (const command of commands) {
    if (command.disabled) continue;
    const score = scoreCommand(command, tokens);
    if (score === null) continue;
    ranked.push({ command, score });
  }
  ranked.sort(compareCommands);
  return ranked.slice(0, cap).map((entry) => entry.command);
}

/* ---------- Command list builder ---------- */

/** The transient state that decides which actions UI controls would disable. */
export interface PaletteState {
  /** A snapshot reload is in flight (TopBar disables its buttons). */
  loading?: boolean;
  /** A fetch/pull/push is in flight for the active tab. */
  syncing?: boolean;
  /** Working tree has changes (the Full diff button is disabled without them). */
  hasChanges?: boolean;
  /** HEAD has no commits yet: pull/push are impossible (see TopBar). */
  unborn?: boolean;
  /** Detached HEAD: pull/push need a branch (see TopBar). */
  detached?: boolean;
  /** A merge/rebase/cherry-pick/revert is already in progress (GIT-84). */
  operation?: boolean;
  /** Current sidebar visibility, used to label the toggle commands (GIT-81). */
  leftVisible?: boolean;
  rightVisible?: boolean;
}

/** Capabilities that exist in some hosts but not in the core command set. */
export interface PaletteOptionalActions {
  stash?: boolean;
  compare?: boolean;
  newWorktree?: boolean;
  /** GIT-95: only offered when the current repo declares submodules. */
  submodules?: boolean;
  /** GIT-99: desktop-only theme commands; VS Code uses its native theme. */
  themeSwitcher?: boolean;
  /** GIT-105: desktop-only auto-updater backed by GitHub Releases. */
  autoUpdate?: boolean;
}

export interface PaletteBuildInput {
  snapshot: RepoSnapshot | null;
  tabs: readonly { id: string; name: string; path: string | null }[];
  activeTabId: string;
  /** Canonical paths from the recent-repository list, newest first. */
  recentRepos?: readonly string[];
  hostKind?: ShortcutHostKind;
  /** Platform modifier label used in shortcut hints ("⌘" or "Ctrl"). */
  mod?: string;
  state?: PaletteState;
  optional?: PaletteOptionalActions;
}

function hint(
  id: Parameters<typeof isShortcutEnabled>[1],
  keys: string[],
  hostKind: ShortcutHostKind,
  mod: string,
): string | undefined {
  return isShortcutEnabled(hostKind, id) ? [mod, ...keys].filter(Boolean).join(' ') : undefined;
}

function displayName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/**
 * Build the complete, unranked command list. Guards are attached as
 * `disabled` so the modal can still explain why an action is unavailable;
 * {@link searchCommands} is the single place that removes them.
 */
export function buildCommands(input: PaletteBuildInput): PaletteCommand[] {
  const {
    snapshot,
    tabs,
    activeTabId,
    recentRepos = [],
    hostKind = 'tauri',
    mod = 'Ctrl',
    state = {},
    optional = {},
  } = input;
  const commands: PaletteCommand[] = [];
  const hasRepo = !!snapshot?.path;
  const busy = !!state.loading || !!state.syncing;
  const branchBlocked = !!state.unborn || !!state.detached;
  const leftVisible = state.leftVisible !== false;
  const rightVisible = state.rightVisible !== false;

  const push = (command: PaletteCommand) => commands.push(command);

  /* ---------- Actions ---------- */
  push({
    id: 'action:refresh',
    category: 'action',
    label: 'Refresh',
    detail: 'Reload repository state',
    shortcut: hint('refresh', ['R'], hostKind, mod),
    keywords: ['reload', 'snapshot'],
    disabled: !hasRepo || !!state.loading,
    action: { type: 'refresh' },
  });
  push({
    id: 'action:fetch',
    category: 'action',
    label: 'Fetch',
    detail: 'Fetch from remote',
    keywords: ['remote', 'sync'],
    disabled: !hasRepo || busy,
    action: { type: 'fetch' },
  });
  push({
    id: 'action:fetchPrune',
    category: 'action',
    label: 'Fetch & Prune',
    detail: 'Fetch and remove stale remote-tracking branches',
    keywords: ['remote', 'sync', 'prune', 'cleanup'],
    disabled: !hasRepo || busy,
    action: { type: 'fetchPrune' },
  });
  push({
    id: 'action:manageRemotes',
    category: 'action',
    label: 'Manage Remotes…',
    detail: 'List, add, edit and remove remotes',
    keywords: ['remote', 'add', 'remove', 'url', 'upstream'],
    disabled: !hasRepo,
    action: { type: 'manageRemotes' },
  });
  push({
    id: 'action:pull',
    category: 'action',
    label: 'Pull',
    detail: 'Pull latest changes from remote',
    keywords: ['remote', 'sync'],
    disabled: !hasRepo || busy || branchBlocked,
    action: { type: 'pull' },
  });
  // GIT-91: explicit-strategy pulls sit beside the plain Pull command so they
  // are reachable from Cmd/Ctrl+K without opening the TopBar caret menu.
  for (const choice of PULL_CHOICES) {
    if (choice.strategy === 'default') continue;
    push({
      id: `action:pull:${choice.strategy}`,
      category: 'action',
      label: choice.label,
      detail: choice.detail,
      keywords: ['pull', 'remote', 'sync', choice.name.toLowerCase(), choice.flag ?? ''],
      disabled: !hasRepo || busy || branchBlocked,
      action: { type: 'pullWithStrategy', strategy: choice.strategy },
    });
  }
  push({
    id: 'action:push',
    category: 'action',
    label: 'Push',
    detail: 'Push local changes to remote',
    keywords: ['remote', 'sync'],
    disabled: !hasRepo || busy || branchBlocked,
    action: { type: 'push' },
  });
  push({
    id: 'action:newBranch',
    category: 'action',
    label: 'New branch…',
    detail: 'Create a branch from HEAD or the selected commit',
    shortcut: hint('newBranch', ['B'], hostKind, mod),
    keywords: ['create', 'branch'],
    disabled: !hasRepo,
    action: { type: 'newBranch' },
  });
  for (const scope of ['currentBranch', 'allRefs'] as const) {
    const label = scope === 'currentBranch' ? 'Current branch' : 'All branches';
    push({
      id: `action:scope:${scope}`,
      category: 'action',
      label: `Toggle history scope: ${label}`,
      detail: scope === 'currentBranch' ? 'Commits reachable from HEAD' : 'Commits from any ref',
      keywords: ['history', 'scope', 'toggle', label.toLowerCase()],
      disabled: !hasRepo || busy,
      action: { type: 'setScope', scope },
    });
  }
  push({
    id: 'action:interactiveRebase',
    category: 'action',
    label: 'Interactive Rebase…',
    detail: 'Reorder, reword, squash or drop recent commits',
    keywords: ['rebase', 'interactive', 'reorder', 'squash', 'fixup', 'drop'],
    disabled:
      !hasRepo ||
      busy ||
      branchBlocked ||
      !!state.hasChanges ||
      !!state.operation,
    action: { type: 'interactiveRebase' },
  });
  push({
    id: 'action:showChanges',
    category: 'action',
    label: 'Open Changes tab',
    detail: 'Stage files and write a commit',
    keywords: ['view', 'staging', 'commit'],
    disabled: !hasRepo,
    action: { type: 'showChanges' },
  });
  push({
    id: 'action:showInspector',
    category: 'action',
    label: 'Open Inspector tab',
    detail: 'Inspect the selected commit',
    keywords: ['view', 'commit'],
    disabled: !hasRepo,
    action: { type: 'showInspector' },
  });
  push({
    id: 'action:toggleLeftSidebar',
    category: 'action',
    label: `${leftVisible ? 'Hide' : 'Show'} left sidebar`,
    detail: 'Branches, tags, stashes and worktrees pane',
    shortcut: isShortcutEnabled(hostKind, 'toggleLeftSidebar') ? `${mod}[` : undefined,
    keywords: ['panel', 'pane', 'sidebar', 'branches', 'inspector', 'changes', 'layout'],
    disabled: !hasRepo,
    action: { type: 'toggleLeftSidebar' },
  });
  push({
    id: 'action:toggleRightSidebar',
    category: 'action',
    label: `${rightVisible ? 'Hide' : 'Show'} right sidebar`,
    detail: 'Inspector and Changes pane',
    shortcut: isShortcutEnabled(hostKind, 'toggleRightSidebar') ? `${mod}]` : undefined,
    keywords: ['panel', 'pane', 'sidebar', 'branches', 'inspector', 'changes', 'layout'],
    disabled: !hasRepo,
    action: { type: 'toggleRightSidebar' },
  });
  push({
    id: 'action:toggleCommandLog',
    category: 'action',
    label: 'Toggle Git Command Log',
    detail: 'Show the in-memory git activity console',
    shortcut: hint('toggleCommandLog', ['Shift', 'L'], hostKind, mod),
    keywords: ['activity', 'console', 'command', 'log', 'history', 'debug', 'commands'],
    action: { type: 'toggleCommandLog' },
  });
  push({
    id: 'action:openFullDiff',
    category: 'action',
    label: 'Open Full Diff',
    detail: 'Full-size working tree diff',
    keywords: ['view', 'changes', 'working tree'],
    disabled: !hasRepo || !state.hasChanges,
    action: { type: 'openFullDiff' },
  });
  push({
    id: 'action:openReflog',
    category: 'action',
    label: 'Open Reflog (Recover Commits)',
    detail: 'Browse HEAD movements and recover lost commits',
    keywords: ['history', 'recover', 'reset', 'rebase', 'amend', 'lost', 'reflog'],
    disabled: !hasRepo,
    action: { type: 'openReflog' },
  });
  push({
    id: 'action:openRepo',
    category: 'action',
    label: 'Open repository…',
    detail: 'Choose a repository folder',
    shortcut: hint('open', ['O'], hostKind, mod),
    keywords: ['folder', 'project'],
    disabled: !!state.loading,
    action: { type: 'openRepo' },
  });
  // GIT-96: these stay available with an empty tab — in fact that is the main
  // way to create the repository that fills it.
  push({
    id: 'action:cloneRepo',
    category: 'action',
    label: 'Clone Repository...',
    detail: 'Clone a remote repository into a folder',
    keywords: ['git', 'remote', 'download', 'project'],
    disabled: !!state.loading,
    action: { type: 'cloneRepo' },
  });
  push({
    id: 'action:initRepo',
    category: 'action',
    label: 'Initialize New Repository...',
    detail: 'Create an empty Git repository in a folder',
    keywords: ['git', 'init', 'new', 'project', 'create'],
    disabled: !!state.loading,
    action: { type: 'initRepo' },
  });
  push({
    id: 'action:newTab',
    category: 'action',
    label: 'New tab',
    detail: 'Open another repository in a new tab',
    shortcut: hint('newTab', ['T'], hostKind, mod),
    keywords: ['repository'],
    action: { type: 'newTab' },
  });
  // GIT-101: single relative text-scale steps, available in both hosts. The
  // keyboard hints are desktop-only so VS Code's zoom chords are not advertised.
  push({
    id: 'action:fontIncrease',
    category: 'action',
    label: 'Font Size: Increase',
    detail: 'Increase interface text by 5% (up to 150%)',
    shortcut: hint('fontIncrease', ['='], hostKind, mod),
    keywords: ['font', 'text', 'size', 'scale', 'zoom', 'larger', 'accessibility'],
    action: { type: 'fontIncrease' },
  });
  push({
    id: 'action:fontDecrease',
    category: 'action',
    label: 'Font Size: Decrease',
    detail: 'Decrease interface text by 5% (down to 85%)',
    shortcut: hint('fontDecrease', ['-'], hostKind, mod),
    keywords: ['font', 'text', 'size', 'scale', 'zoom', 'smaller', 'accessibility'],
    action: { type: 'fontDecrease' },
  });
  push({
    id: 'action:fontReset',
    category: 'action',
    label: 'Font Size: Reset',
    detail: 'Restore the default 100% interface text size',
    shortcut: hint('fontReset', ['0'], hostKind, mod),
    keywords: ['font', 'text', 'size', 'scale', 'zoom', 'default', 'accessibility'],
    action: { type: 'fontReset' },
  });
  push({
    id: 'action:shortcuts',
    category: 'action',
    label: 'Keyboard shortcuts',
    detail: 'Show the shortcut cheat sheet',
    shortcut: hint('toggleShortcuts', ['?'], hostKind, ''),
    keywords: ['help', 'cheat sheet', 'keys'],
    action: { type: 'shortcuts' },
  });

  /* ---------- Desktop theme (GIT-99) ---------- */
  if (optional.themeSwitcher) {
    for (const [preference, label, detail] of [
      ['light', 'Theme: Light', 'Use the high-contrast light desktop theme'],
      ['dark', 'Theme: Dark', 'Use the dark desktop theme'],
      ['system', 'Theme: Follow System', 'Follow the OS light/dark preference'],
    ] as const) {
      push({
        id: `action:theme:${preference}`,
        category: 'action',
        label,
        detail,
        keywords: ['theme', 'appearance', 'color', 'scheme', preference],
        action: { type: 'setTheme', preference },
      });
    }
  }

  /* ---------- Desktop auto-update (GIT-105) ---------- */
  if (optional.autoUpdate) {
    push({
      id: 'action:checkForUpdates',
      category: 'action',
      label: 'Check for Updates',
      detail: 'Check GitHub Releases for a newer desktop version',
      keywords: ['update', 'upgrade', 'release', 'version', 'check'],
      action: { type: 'checkForUpdates' },
    });
  }

  if (optional.stash) {
    push({
      id: 'action:stash',
      category: 'action',
      label: 'Stash changes…',
      detail: 'Stash the working tree',
      keywords: ['shelve'],
      disabled: !hasRepo || !state.hasChanges,
      action: { type: 'stash' },
    });
  }
  if (optional.compare) {
    push({
      id: 'action:compare',
      category: 'action',
      label: 'Compare with branch…',
      detail: 'Compare the current branch against another ref',
      keywords: ['diff', 'refs'],
      disabled: !hasRepo,
      action: { type: 'compare' },
    });
  }
  if (optional.newWorktree) {
    push({
      id: 'action:newWorktree',
      category: 'action',
      label: 'New worktree…',
      detail: 'Create a linked worktree',
      keywords: ['worktree', 'add'],
      disabled: !hasRepo,
      action: { type: 'newWorktree' },
    });
  }
  // GIT-95: available only for repositories that actually have submodules.
  if (optional.submodules) {
    push({
      id: 'action:updateSubmodules',
      category: 'action',
      label: 'Update Submodules (Init & Recursive)',
      detail: 'Initialize and update every submodule',
      keywords: ['submodule', 'update', 'init', 'recursive', 'gitlink'],
      disabled: !hasRepo || busy,
      action: { type: 'updateSubmodules' },
    });
  }

  /* ---------- Branches ---------- */
  const activeBranch = snapshot?.head?.branch ?? null;
  for (const branch of (snapshot?.branches ?? []) as BranchInfo[]) {
    const isCurrent = branch.isActive || branch.name === activeBranch;
    push(
      isCurrent
        ? {
            id: `branch:local:${branch.name}`,
            category: 'branch',
            label: `Inspect ${branch.name}`,
            detail: `Current branch${branch.tipHash ? ` · ${branch.tipHash.slice(0, 8)}` : ''}`,
            keywords: [branch.name, 'branch', 'current', 'head'],
            disabled: !branch.tipHash,
            action: { type: 'inspect', hash: branch.tipHash ?? '' },
          }
        : {
            id: `branch:local:${branch.name}`,
            category: 'branch',
            label: `Checkout ${branch.name}`,
            detail: branch.upstream ? `Local branch · ${branch.upstream}` : 'Local branch',
            keywords: [branch.name, 'branch', 'switch'],
            disabled: busy,
            action: { type: 'checkout', branch: branch.name },
          },
    );
  }
  for (const remote of (snapshot?.remoteBranches ?? []) as RemoteBranchInfo[]) {
    push({
      id: `branch:remote:${remote.fullName}`,
      category: 'branch',
      label: `Inspect ${remote.fullName}`,
      detail: `Remote branch · ${remote.remote}`,
      keywords: [remote.fullName, remote.name, remote.remote, 'branch', 'remote'],
      disabled: !remote.tipHash,
      action: { type: 'inspect', hash: remote.tipHash },
    });
  }

  /* ---------- Worktrees ---------- */
  const openTabPaths = tabs
    .filter((tab) => tab.id !== activeTabId)
    .map((tab) => tab.path)
    .filter((path): path is string => !!path)
    .map((path) => rootKey(path))
    .filter(Boolean);

  for (const worktree of (snapshot?.worktrees ?? []) as WorktreeInfo[]) {
    if (worktree.isBare || worktree.isPrunable) continue;
    const key = rootKey(worktree.path);
    const isOpenElsewhere = !!key && openTabPaths.includes(key);
    const detail = worktree.branch
      ? `${worktree.path} · ${worktree.branch}`
      : worktree.path;
    const keywords = [worktree.path, worktree.name, worktree.branch ?? '', 'worktree'];

    if (worktree.isCurrent) {
      if (!worktree.headHash) continue;
      push({
        id: `worktree:${worktree.path}`,
        category: 'worktree',
        label: `Inspect worktree: ${worktree.name}`,
        detail,
        keywords,
        action: { type: 'inspect', hash: worktree.headHash },
      });
    } else if (isOpenElsewhere) {
      const tab = tabs.find(
        (candidate) =>
          candidate.id !== activeTabId &&
          !!candidate.path &&
          rootKey(candidate.path) === key,
      );
      push({
        id: `worktree:${worktree.path}`,
        category: 'worktree',
        label: `Switch to worktree tab: ${worktree.name}`,
        detail,
        keywords,
        disabled: !tab,
        action: { type: 'switchTab', id: tab?.id ?? '' },
      });
    } else {
      push({
        id: `worktree:${worktree.path}`,
        category: 'worktree',
        label: `Open worktree: ${worktree.name}`,
        detail,
        keywords,
        action: { type: 'openWorktree', path: worktree.path },
      });
    }
  }

  /* ---------- Open tabs ---------- */
  const openPaths = new Set(
    tabs
      .map((tab) => rootKey(tab.path))
      .filter(Boolean),
  );
  for (const tab of tabs) {
    if (tab.id === activeTabId || !tab.path) continue;
    push({
      id: `tab:${tab.id}`,
      category: 'tab',
      label: `Tab: ${tab.name}`,
      detail: tab.path,
      keywords: ['tab', 'switch', tab.path],
      action: { type: 'switchTab', id: tab.id },
    });
  }

  /* ---------- Recent repositories ---------- */
  const seenRecent = new Set<string>();
  for (const path of recentRepos) {
    const key = rootKey(path);
    // Dedupe spellings of the same root so the modal never gets two rows with
    // the same `recent:${key}` React id.
    if (!key || openPaths.has(key) || seenRecent.has(key)) continue;
    seenRecent.add(key);
    push({
      id: `recent:${key}`,
      category: 'repo',
      label: `Recent repo: ${displayName(path)}`,
      detail: path,
      keywords: ['recent', 'open', 'repository', path],
      action: { type: 'openRecent', path },
    });
  }

  return commands;
}
