/**
 * GIT-94 command log console tests. There is no DOM runner in this workspace,
 * so the drawer, its filter controls and the expandable output are asserted
 * from server-rendered markup, while the Clear path is exercised through the
 * same injectable seam App uses (api.clearCommandLog → host.invoke).
 */
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';

import { clearCommandLog, getCommandLog } from '../src/api';
import { host } from '../src/host';
import {
  CommandLogDrawer,
  CommandLogEntryRow,
} from '../src/components/CommandLogDrawer';
import {
  filterCommandLog,
  formatCommand,
  performClearCommandLog,
} from '../src/components/commandLog';
import { buildCommands } from '../src/components/paletteCore';
import { isCommandLogShortcut } from '../src/hooks/shortcutPolicy';
import type { GitCommandLogEntry } from '../src/types';

const baseTime = Date.UTC(2026, 0, 2, 3, 4, 5, 678);

const commit: GitCommandLogEntry = {
  id: 3,
  timestampMs: baseTime,
  repoPath: '/repo',
  args: ['commit', '-m', 'GIT-94'],
  exitCode: 0,
  durationMs: 42,
  stdoutPreview: '[main 1234abc] GIT-94',
  stderrPreview: '',
  isMutation: true,
};
const status: GitCommandLogEntry = {
  id: 2,
  timestampMs: baseTime - 1000,
  repoPath: '/repo',
  args: ['status', '--short'],
  exitCode: 0,
  durationMs: 9,
  stdoutPreview: ' M src/api.ts',
  stderrPreview: '',
  isMutation: false,
};
const failed: GitCommandLogEntry = {
  id: 1,
  timestampMs: baseTime - 2000,
  repoPath: '/other-repo',
  args: ['fetch', 'https://alice:secret@example.com/x'],
  exitCode: 128,
  durationMs: 137,
  stdoutPreview: '',
  stderrPreview: 'fatal: unable to access https://***@example.com/x',
  isMutation: true,
};
const entries = [commit, status, failed];

void (async () => {
  // ---- 1. Pure formatting / filtering -------------------------------------

  assert.equal(formatCommand(commit), 'git commit -m GIT-94');
  // "Copy Command" must be pasteable: quote whitespace/quotes/metacharacters.
  assert.equal(
    formatCommand({ ...commit, args: ['commit', '-m', 'fix bug'] }),
    "git commit -m 'fix bug'",
  );
  assert.equal(
    formatCommand({ ...commit, args: ['commit', '-m', "it's done"] }),
    `git commit -m 'it'\\''s done'`,
  );
  assert.equal(
    formatCommand({ ...commit, args: ['commit', '-m', 'a$b && rm x'] }),
    `git commit -m 'a$b && rm x'`,
  );
  assert.deepEqual(
    filterCommandLog(entries, {
      mutationsOnly: true,
      currentRepoOnly: false,
    }).map((entry) => entry.id),
    [3, 1],
  );
  assert.deepEqual(
    filterCommandLog(entries, {
      mutationsOnly: false,
      currentRepoOnly: true,
      currentRepoPath: '/repo/',
    }).map((entry) => entry.id),
    [3, 2],
  );
  assert.equal(
    filterCommandLog(entries, { mutationsOnly: false, currentRepoOnly: false }).length,
    3,
  );

  // ---- 2. The drawer is closed by default and renders visible entries -----

  const noop = () => {};
  const drawerProps = {
    entries,
    onClose: noop,
    onRefresh: noop,
    onClear: noop,
    currentRepoPath: '/repo',
  };
  assert.equal(
    renderToStaticMarkup(<CommandLogDrawer open={false} {...drawerProps} />),
    '',
  );

  const mutations = renderToStaticMarkup(
    <CommandLogDrawer open {...drawerProps} mutationsOnly={false} currentRepoOnly={false} />,
  );
  assert.match(mutations, /role="region"/);
  assert.match(mutations, /aria-label="Git command log"/);
  assert.match(mutations, /data-command-id="3"/);
  assert.match(mutations, /data-command-id="2"/);
  assert.match(mutations, /data-command-id="1"/);
  assert.match(mutations, /git commit -m GIT-94/);
  assert.match(mutations, /git status --short/);
  assert.match(mutations, /command-log-dot--ok/);
  assert.match(mutations, /command-log-dot--fail/);
  assert.match(mutations, /42 ms/);
  assert.match(mutations, /aria-pressed="true"/, 'default filters are pressed');
  assert.match(mutations, /aria-label="Clear git command log"/);
  assert.match(mutations, /aria-label="Close git command log"/);
  assert.match(mutations, /Mutations only/);
  assert.match(mutations, /All commands/);
  assert.match(mutations, /Current repo only/);
  assert.match(mutations, /All tabs/);

  // Mutating poll is hidden by the default "mutations only" filter.
  const onlyMutations = renderToStaticMarkup(
    <CommandLogDrawer open {...drawerProps} mutationsOnly currentRepoOnly={false} />,
  );
  assert.doesNotMatch(onlyMutations, /data-command-id="2"/);
  assert.match(onlyMutations, /data-command-id="3"/);

  // ---- 3. stderr preview only appears when a row is expanded --------------

  const collapsed = renderToStaticMarkup(<CommandLogEntryRow entry={failed} />);
  assert.match(collapsed, /aria-expanded="false"/);
  assert.doesNotMatch(collapsed, /stderr preview/);
  assert.doesNotMatch(collapsed, /fatal: unable to access/);

  const expanded = renderToStaticMarkup(<CommandLogEntryRow entry={failed} expanded />);
  assert.match(expanded, /aria-expanded="true"/);
  assert.match(expanded, /aria-label="stderr preview"/);
  assert.match(expanded, /aria-label="stdout preview"/);
  assert.match(expanded, /fatal: unable to access https:\/\/\*\*\*@example\.com\/x/);
  assert.match(expanded, /exit code <strong>128<\/strong>/);
  assert.match(expanded, /aria-label="Copy command: git fetch/);

  // ---- 4. Palette, shortcut and the Clear host command --------------------

  const palette = buildCommands({ snapshot: null, tabs: [], activeTabId: '' });
  const toggle = palette.find((command) => command.id === 'action:toggleCommandLog');
  assert.ok(toggle, 'command palette offers Toggle Git Command Log');
  assert.equal(toggle?.label, 'Toggle Git Command Log');
  assert.deepEqual(toggle?.action, { type: 'toggleCommandLog' });

  assert.equal(
    isCommandLogShortcut({ key: 'L', ctrlKey: true, shiftKey: true, code: 'KeyL' }, 'tauri', false),
    true,
  );
  assert.equal(
    isCommandLogShortcut(
      { key: 'L', metaKey: true, shiftKey: true, code: 'KeyL' },
      'tauri',
      true,
    ),
    true,
  );
  assert.equal(
    isCommandLogShortcut({ key: 'L', ctrlKey: true, shiftKey: true }, 'tauri', false),
    true,
  );
  assert.equal(
    isCommandLogShortcut({ key: 'L', ctrlKey: true }, 'tauri', false),
    false,
    'Shift is required',
  );
  assert.equal(
    isCommandLogShortcut(
      { key: 'L', ctrlKey: true, shiftKey: true, code: 'KeyL' },
      'vscode',
      false,
    ),
    false,
    'VS Code owns Ctrl+Shift+L',
  );

  const calls: { command: string; args: Record<string, unknown> }[] = [];
  const originalInvoke = host.invoke;
  host.invoke = (async (command: string, args?: Record<string, unknown>) => {
    calls.push({ command, args: args ?? {} });
    return undefined;
  }) as typeof host.invoke;
  try {
    await performClearCommandLog(clearCommandLog);
    await getCommandLog('/repo', 200);
  } finally {
    host.invoke = originalInvoke;
  }
  assert.deepEqual(calls, [
    { command: 'clear_command_log', args: {} },
    { command: 'get_command_log', args: { repoPath: '/repo', limit: 200 } },
  ]);

  console.log('GIT-94 command log UI tests passed');
})();
