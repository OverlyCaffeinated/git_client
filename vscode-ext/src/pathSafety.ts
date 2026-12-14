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
    const inside = relative(root, candidate);
    // `''` is the root itself (not a file); `..` / `..\...` and absolute
    // results mean the candidate escaped via a symlink-like or odd separator.
    if (!inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      return null;
    }
    return candidate;
  } catch {
    return null;
  }
}
