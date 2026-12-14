/**
 * Path containment for the `openFileInEditor` webview message.
 *
 * The webview is untrusted input from the extension host's perspective: a
 * malicious or buggy message must never make us open a file outside the
 * repository the user chose. This helper is deliberately free of VS Code and
 * filesystem access so the rules can be unit-tested in plain Node.
 */
import { isAbsolute, relative, resolve, sep } from 'node:path';

/** Reject NUL bytes, empty segments and Windows/UNC roots before resolution. */
function hasUnsafeSyntax(value: string): boolean {
  if (value.includes('\0')) return true;
  if (isAbsolute(value)) return true;
  // A drive letter or UNC prefix is absolute on Windows even when the extension
  // host happens to be running on POSIX (paths can cross that boundary).
  if (/^[a-zA-Z]:[\\/]/.test(value)) return true;
  if (/^[\\/]{2}/.test(value)) return true;
  return value.split(/[\\/]+/).some((segment) => segment === '..');
}

/**
 * Resolve `relativePath` inside `repoPath`, or return null when the path would
 * escape the repository root. The returned path is absolute and normalized.
 */
export function resolveRepoFile(repoPath: string, relativePath: string): string | null {
  if (typeof repoPath !== 'string' || typeof relativePath !== 'string') return null;
  const rootPath = repoPath.trim();
  const filePath = relativePath.trim();
  if (!rootPath || !filePath || hasUnsafeSyntax(filePath)) return null;

  try {
    const root = resolve(rootPath);
    const candidate = resolve(root, filePath);
    if (!isInsideRoot(root, candidate)) return null;
    return candidate;
  } catch {
    return null;
  }
}

/** Lexical containment shared by `resolveRepoFile` and the real-path check. */
function isInsideRoot(root: string, target: string): boolean {
  const inside = relative(root, target);
  // `''` is the root itself (not a file); `..` / `..\...` and absolute
  // results mean the candidate escaped via a symlink-like or odd separator.
  return !!inside && inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
}

/**
 * Containment check for paths already resolved through symlinks with
 * `fs.realpathSync`. This helper is still pure (no filesystem access): the
 * caller resolves both paths and passes them here. A symlink inside the repo
 * that points outside it must be rejected even though `resolveRepoFile` would
 * accept the lexical path.
 */
export function isInsideRealRoot(realRoot: string, realTarget: string): boolean {
  if (typeof realRoot !== 'string' || typeof realTarget !== 'string') return false;
  try {
    return isInsideRoot(resolve(realRoot), resolve(realTarget));
  } catch {
    return false;
  }
}
