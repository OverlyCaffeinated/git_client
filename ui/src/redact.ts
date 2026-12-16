/**
 * Strip `user:pass@` from text before it is shown in an error toast (GIT-90).
 *
 * Git can include an authenticated URL in stderr, and both hosts also send the
 * raw details string to the UI. This mirrors the git-core redactor: SSH keys
 * (`git@host`) and plain email addresses contain no `user:pass` segment and are
 * left untouched.
 *
 * Within a `scheme://authority`, the *last* `@` separates userinfo from the
 * host, so a password may itself contain `@` (e.g.
 * `https://alice:p@ss@example.com/repo`). Redacting at the first `@` would leak
 * the rest of the password (`ss@example.com`).
 */

/** Characters that terminate an authority segment (mirrors git-core). */
const AUTHORITY_TERMINATOR = /[\/\s"'(),]/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export function redactCredentials(input: string): string {
  let out = '';
  let copied = 0;
  const ats = Array.from(input.matchAll(/@/g), (match) => match.index ?? 0);
  for (const at of ats) {
    if (at < copied) continue; // folded into an earlier redaction

    // The authority starts after the last terminator before this '@' ...
    let start = copied;
    for (let i = copied; i < at; i += 1) {
      if (AUTHORITY_TERMINATOR.test(input[i])) start = i + 1;
    }
    // ... and ends at the first terminator after it. Only the last '@' in that
    // span is the userinfo/host separator; earlier ones belong to the password.
    let end = input.length;
    for (let i = at; i < input.length; i += 1) {
      if (AUTHORITY_TERMINATOR.test(input[i])) {
        end = i;
        break;
      }
    }
    let lastAt = -1;
    for (let i = start; i < end; i += 1) {
      if (input[i] === '@') lastAt = i;
    }
    if (at !== lastAt) continue;

    const candidate = input.slice(start, lastAt);
    const colon = candidate.indexOf(':');
    if (colon > 0 && colon < candidate.length - 1 && !CONTROL_CHARS.test(candidate)) {
      out += input.slice(copied, start) + '***@';
      copied = lastAt + 1;
    }
  }
  return out + input.slice(copied);
}

/**
 * Build a user-facing string from a thrown host error (message/friendly plus
 * raw details) and redact any embedded URL credentials before it is displayed.
 */
export function redactError(
  error: unknown,
  fallback = 'The operation could not be completed.',
): string {
  let text = fallback;
  if (typeof error === 'string' && error.trim()) {
    text = error;
  } else if (error && typeof error === 'object') {
    const err = error as { friendly?: unknown; message?: unknown; details?: unknown };
    const primary =
      typeof err.friendly === 'string' && err.friendly.trim()
        ? err.friendly
        : typeof err.message === 'string' && err.message.trim()
          ? err.message
          : '';
    const details = typeof err.details === 'string' ? err.details.trim() : '';
    const combined = details && !primary.includes(details) ? `${primary} ${details}`.trim() : primary;
    if (combined) text = combined;
  }
  return redactCredentials(text);
}
