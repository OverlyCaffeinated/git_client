/**
 * GIT-97: pure helpers that turn one untracked path into the three candidate
 * `.gitignore` rules offered by the StagingPanel "Ignore…" menu. No host or
 * React dependency here so these cases are directly unit-testable.
 */

export type GitignoreRuleKind = 'exact' | 'extension' | 'directory';

export interface GitignoreRuleChoice {
  kind: GitignoreRuleKind;
  /** Human-readable menu label. */
  label: string;
  /** Rule appended verbatim to `.gitignore` (forward-slash separated). */
  pattern: string;
}

/** Split a repo-relative path into a directory prefix and basename.
 *
 * A trailing slash marks an untracked directory (`dist/`, `a/b/dist/`). Strip it
 * before looking for the parent separator so the directory itself is the base,
 * not an empty basename under itself: otherwise `dist/` would emit a duplicate
 * `dist/` directory rule and `a/b/dist/` would never offer `a/b/`. */
function splitPath(path: string): { dir: string; base: string } {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  const slash = normalized.lastIndexOf('/');
  return slash === -1
    ? { dir: '', base: normalized }
    : { dir: normalized.slice(0, slash + 1), base: normalized.slice(slash + 1) };
}

/**
 * Extension of a basename, or null when there is none.
 * A leading dot is part of the name (`.env` has no extension), while
 * `.env.local` and `app.log` do.
 */
function extensionOf(base: string): string | null {
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1) : null;
}

/**
 * Rule choices for an untracked path, in menu order:
 *  1. the exact path, always;
 *  2. `*.ext`, only when the file has an extension;
 *  3. the parent `dir/`, only when the file lives inside a subdirectory.
 */
export function gitignoreRuleChoices(path: string): GitignoreRuleChoice[] {
  const normalized = path.replace(/\\/g, '/');
  const { dir, base } = splitPath(normalized);
  const choices: GitignoreRuleChoice[] = [
    { kind: 'exact', label: `Ignore ${normalized}`, pattern: normalized },
  ];

  const extension = extensionOf(base);
  if (extension) {
    choices.push({
      kind: 'extension',
      label: `Ignore all *.${extension} files`,
      pattern: `*.${extension}`,
    });
  }
  if (dir) {
    choices.push({ kind: 'directory', label: `Ignore directory ${dir}`, pattern: dir });
  }
  return choices;
}
