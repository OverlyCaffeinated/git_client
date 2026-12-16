/**
 * Strip `user:pass@` from text before it is shown in an error toast (GIT-90).
 *
 * Git can include an authenticated URL in stderr, and both hosts also send the
 * raw details string to the UI. This mirrors the git-core redactor: SSH keys
 * (`git@host`) and plain email addresses contain no `user:pass` segment and are
 * left untouched.
 */
export function redactCredentials(input: string): string {
  let out = '';
  let copied = 0;
  for (const match of input.matchAll(/@/g)) {
    const at = match.index ?? 0;
    const prefix = input.slice(copied, at);
    const slash = Math.max(
      prefix.lastIndexOf('/'),
      prefix.lastIndexOf(' '),
      prefix.lastIndexOf('\n'),
      prefix.lastIndexOf('\t'),
      prefix.lastIndexOf('"'),
      prefix.lastIndexOf("'"),
      prefix.lastIndexOf('('),
      prefix.lastIndexOf(','),
    );
    const start = copied + slash + 1;
    const candidate = input.slice(start, at);
    const colon = candidate.indexOf(':');
    if (colon > 0 && colon < candidate.length - 1 && !/[\u0000-\u001f\u007f]/.test(candidate)) {
      out += input.slice(copied, start) + '***@';
      copied = at + 1;
    }
  }
  return out + input.slice(copied);
}
