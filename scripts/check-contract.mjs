#!/usr/bin/env node
/**
 * Dual-host command contract parity check (GIT-59).
 *
 * The shared React UI calls commands through `ui/src/api.ts`. The same names
 * and camelCase parameter keys must be understood by both hosts:
 *
 *   - Tauri desktop: `#[tauri::command]` functions in `src-tauri/src/commands.rs`
 *     (Tauri camel-cases Rust argument names on the wire), and the generated
 *     handler list in `src-tauri/src/lib.rs`.
 *   - VS Code: `match method` dispatch arms in `git-rpc/src/main.rs`, whose
 *     `param_*` helpers read the camelCase keys out of the request object.
 *
 * This script extracts those three surfaces (plus the registry documented in
 * `docs/CONTRACT.md` and the nested `opts` models) by source inspection and
 * fails if any name or key is missing or inconsistent. No build or network
 * access is required, so it is safe to run in both CI and `scripts/verify.sh`.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => readFileSync(join(root, relative), 'utf8');

const sources = {
  ui: read('ui/src/api.ts'),
  activity: read('git-core/src/activity.rs'),
  blame: read('git-core/src/blame.rs'),
  commit: read('git-core/src/commit.rs'),
  history: read('git-core/src/history.rs'),
  remotes: read('git-core/src/remotes.rs'),
  tauri: read('src-tauri/src/commands.rs'),
  lib: read('src-tauri/src/lib.rs'),
  rpc: read('git-rpc/src/main.rs'),
  types: read('ui/src/types.ts'),
  remotes: read('git-core/src/remotes.rs'),
  model: read('git-core/src/model.rs'),
  remotes: read('git-core/src/remotes.rs'),
  diff: read('git-core/src/diff.rs'),
  conflicts: read('git-core/src/conflicts.rs'),
  submodules: read('git-core/src/submodules.rs'),
  staging: read('git-core/src/staging.rs'),
  doc: read('docs/CONTRACT.md'),
};

const problems = [];
const fail = (message) => problems.push(message);
const show = (set) => [...set].sort().join(', ') || '(none)';

function sameSet(a, b) {
  return a.size === b.size && [...a].every((item) => b.has(item));
}

function snakeToCamel(name) {
  return name.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
}

/** Parse the keys of a shorthand object literal such as `{ path, deleteRemote }`. */
function parseParamKeys(literal) {
  const keys = new Set();
  for (const entry of literal.split(',')) {
    const key = entry.trim().split(':')[0].trim();
    if (key) keys.add(key);
  }
  return keys;
}

/** `ui/src/api.ts`: JS export -> { method, params }. */
function extractUiCommands(source) {
  const commands = new Map();
  const pattern =
    /export const (\w+)[\s\S]*?=>\s*host\.invoke(?:<[^>]*>)?\(\s*'([\w]+)'\s*,\s*\{([^}]*)\}\s*\)/g;
  for (const match of source.matchAll(pattern)) {
    const [, exportName, method, literal] = match;
    commands.set(method, { exportName, params: parseParamKeys(literal) });
  }
  return commands;
}

/** `src-tauri/src/commands.rs`: Tauri camel-cases Rust argument names. */
function extractTauriCommands(source) {
  const commands = new Map();
  const pattern = /#\[tauri::command(?:\([^)]*\))?\]\s*(?:pub\s+)?(?:async\s+)?fn\s+(\w+)\s*\(([^)]*)\)/g;
  for (const match of source.matchAll(pattern)) {
    const [, method, rawParams] = match;
    const params = new Set();
    for (const raw of rawParams.split(',')) {
      const param = raw.trim().match(/^(?:mut\s+)?(\w+)\s*:\s*(.+)$/);
      if (!param) continue;
      const [, name, type] = param;
      // Managed state is injected by Tauri; it never appears in the JSON params.
      if (/\bState\s*</.test(type)) continue;
      params.add(snakeToCamel(name));
    }
    commands.set(method, params);
  }
  return commands;
}

/** `git-rpc/src/main.rs`: direct arms of the `match method` in `dispatch`. */
function extractRpcCommands(source) {
  const dispatch = source.indexOf('fn dispatch(');
  const match = source.indexOf('match method {', dispatch);
  if (dispatch === -1 || match === -1) return new Map();

  const commands = new Map();
  const lines = source.slice(match + 'match method {'.length).split('\n');
  let depth = 0;
  let current = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (depth === 0) {
      // A top-level arm is one or more quoted method names joined by `|`.
      const header = trimmed.match(/^((?:"[a-z_]+")(?:\s*\|\s*"[a-z_]+")*)\s*=>/);
      if (header) {
        current = new Set();
        for (const name of header[1].matchAll(/"([a-z_]+)"/g)) {
          commands.set(name[1], current);
        }
      }
    }
    if (current && depth >= 1) {
      for (const read of line.matchAll(/param_\w+(?:::<[^>]*>)?\(\s*params\s*,\s*"([^"]+)"/g)) {
        current.add(read[1]);
      }
    }
    for (const character of line) {
      if (character === '{') depth += 1;
      else if (character === '}') depth -= 1;
    }
    if (depth < 0) break; // closed the outer `match method`
  }
  return commands;
}

/** Method names documented in the shared registry table. */
function extractDocCommands(source) {
  const methods = new Set();
  // The second column holds a lower-camel-case JS export; this also skips the
  // table header, whose second column starts with "JS export".
  for (const match of source.matchAll(/^\|\s*`([a-z_]+)`\s*\|\s*`[a-z]/gm)) {
    methods.add(match[1]);
  }
  return methods;
}

function block(source, header) {
  const start = source.indexOf(header);
  if (start === -1) return '';
  const end = source.indexOf('\n}', start);
  return end === -1 ? '' : source.slice(start, end);
}

function hasCamelCaseSerdeDecl(source, declaration) {
  const position = source.indexOf(declaration);
  if (position === -1) return false;
  const before = source.slice(Math.max(0, position - 200), position);
  return /#\[serde\([^\]]*rename_all\s*=\s*"camelCase"[^\]]*\)\]\s*$/m.test(before);
}

function hasCamelCaseSerde(source, structName) {
  return (
    hasCamelCaseSerdeDecl(source, `pub struct ${structName} {`) ||
    hasCamelCaseSerdeDecl(source, `pub enum ${structName} {`)
  );
}
/** Same parity guard as `hasCamelCaseSerde`, for a unit-variant enum. */
function hasCamelCaseSerdeEnum(source, enumName) {
  const position = source.indexOf(`pub enum ${enumName} {`);
  if (position === -1) return false;
  const before = source.slice(Math.max(0, position - 200), position);
  return /#\[serde\([^\]]*rename_all\s*=\s*"camelCase"[^\]]*\)\]\s*$/m.test(before);
}

const ui = extractUiCommands(sources.ui);
const tauri = extractTauriCommands(sources.tauri);
const rpc = extractRpcCommands(sources.rpc);
const documented = extractDocCommands(sources.doc);

if (ui.size === 0) fail('could not extract any host.invoke commands from ui/src/api.ts');
if (tauri.size === 0) fail('could not extract any #[tauri::command] functions from src-tauri/src/commands.rs');
if (rpc.size === 0) fail('could not extract any dispatch arms from git-rpc/src/main.rs');
if (documented.size === 0) fail('could not extract the command registry from docs/CONTRACT.md');

for (const method of new Set([...ui.keys(), ...tauri.keys(), ...rpc.keys(), ...documented])) {
  const surfaces = [
    ui.has(method) && 'ui/src/api.ts',
    tauri.has(method) && 'src-tauri/src/commands.rs',
    rpc.has(method) && 'git-rpc/src/main.rs',
  ].filter(Boolean);
  if (surfaces.length < 3) {
    const missing = [
      !ui.has(method) && 'ui/src/api.ts',
      !tauri.has(method) && 'src-tauri/src/commands.rs',
      !rpc.has(method) && 'git-rpc/src/main.rs',
    ].filter(Boolean);
    fail(`${method}: missing from ${missing.join(', ')} (found only in ${show(new Set(surfaces))})`);
    continue;
  }
  if (!documented.has(method)) fail(`${method}: missing from the docs/CONTRACT.md registry`);

  const uiParams = ui.get(method).params;
  const tauriParams = tauri.get(method);
  const rpcParams = rpc.get(method);
  if (!sameSet(uiParams, tauriParams)) {
    fail(`${method} params: UI has {${show(uiParams)}} but Tauri has {${show(tauriParams)}}`);
  }
  if (!sameSet(uiParams, rpcParams)) {
    fail(`${method} params: UI has {${show(uiParams)}} but git-rpc reads {${show(rpcParams)}}`);
  }
}

// Every registered Tauri command must also be wired into generate_handler!.
for (const method of tauri.keys()) {
  if (!new RegExp(`\\bcommands::${method}\\b`).test(sources.lib)) {
    fail(`${method}: #[tauri::command] exists but is not registered in src-tauri/src/lib.rs`);
  }
}

// Known multi-word camelCase keys deserve explicit guards in case a future
// refactor stops exercising them through the generic set comparison above.
for (const [method, key] of [
  ['delete_branch', 'deleteRemote'],
  ['create_branch', 'opts'],
  ['commit', 'opts'],
  ['open_repository', 'opts'],
  ['get_snapshot', 'opts'],
  ['get_history_page', 'opts'],
  ['get_commit_detail', 'hash'],
  // GIT-93: reflog reading uses flat camelCase params on all three surfaces.
  ['get_reflog', 'path'],
  ['get_reflog', 'maxCount'],
  ['get_branch_delete_info', 'name'],
  // GIT-64: single-file diff lookups must use the same camelCase keys on all
  // three surfaces (`oldPath` is optional but still sent explicitly).
  ['get_commit_files', 'hash'],
  ['get_commit_file_diff', 'filePath'],
  ['get_commit_file_diff', 'oldPath'],
  // GIT-86: per-file history uses flat camelCase params on all three surfaces.
  ['get_file_history', 'filePath'],
  ['get_file_history', 'maxCount'],
  ['get_file_history', 'skip'],
  ['get_file_diff_at_commit', 'oid'],
  ['get_file_diff_at_commit', 'filePath'],
  // GIT-87: blame takes one literal file path and a nullable revision on all
  // three surfaces (`rev: null` means HEAD).
  ['get_file_blame', 'filePath'],
  ['get_file_blame', 'rev'],
  // GIT-75: both comparison revisions, the three-dot flag and the optional
  // old path (for renames) must use identical camelCase keys on all hosts.
  ['get_compare_files', 'base'],
  ['get_compare_files', 'target'],
  ['get_compare_files', 'threeDot'],
  ['get_compare_file_diff', 'base'],
  ['get_compare_file_diff', 'target'],
  ['get_compare_file_diff', 'threeDot'],
  ['get_compare_file_diff', 'filePath'],
  ['get_compare_file_diff', 'oldPath'],
  ['get_compare_diff', 'base'],
  ['get_compare_diff', 'target'],
  ['get_compare_diff', 'threeDot'],
  ['get_working_file_diff', 'filePath'],
  ['get_working_file_diff', 'oldPath'],
  // GIT-69: discard keeps tracked restores and untracked deletions separate.
  ['discard_files', 'trackedPaths'],
  ['discard_files', 'untrackedPaths'],
  // GIT-77: worktree lifecycle paths are flat camelCase params; only the
  // create options are nested.
  ['create_worktree', 'opts'],
  ['remove_worktree', 'worktreePath'],
  ['remove_worktree', 'force'],
  ['lock_worktree', 'worktreePath'],
  ['lock_worktree', 'reason'],
  ['unlock_worktree', 'worktreePath'],
  ['prune_worktrees', 'path'],
  // GIT-95: submodule commands use flat camelCase keys on all three surfaces;
  // submodulePath is nullable (null/omitted means update every submodule).
  ['list_submodules', 'path'],
  ['update_submodules', 'path'],
  ['update_submodules', 'submodulePath'],
  ['update_submodules', 'init'],
  ['update_submodules', 'recursive'],
  // GIT-89: push options and remote-tag refspec inputs use flat camelCase keys
  // on all three surfaces; forceWithLease is the only exposed force mode.
  ['push_remote', 'options'],
  ['push_tag', 'remote'],
  ['push_tag', 'tagName'],
  ['delete_remote_tag', 'remote'],
  ['delete_remote_tag', 'tagName'],
  // GIT-76: merge/rename use multi-word camelCase keys on all three surfaces.
  ['merge_branch', 'noFastForward'],
  ['rebase_branch', 'onto'],
  // GIT-84: flat camelCase params for the interactive rebase planner.
  ['get_rebase_todo', 'ontoOid'],
  ['run_interactive_rebase', 'ontoOid'],
  ['run_interactive_rebase', 'entries'],
  ['rename_branch', 'oldName'],
  ['rename_branch', 'newName'],
  // GIT-83: conflict payloads use a literal filePath; the resolution is an
  // internally tagged object sent verbatim on all three surfaces.
  ['get_conflict_file', 'filePath'],
  ['resolve_conflict_file', 'filePath'],
  ['resolve_conflict_file', 'resolution'],
  // GIT-74: commit actions are flat params; `message` is always sent (null for
  // a lightweight tag) and `mode` is a ResetMode string on every surface.
  ['checkout_commit', 'hash'],
  ['create_tag', 'name'],
  ['create_tag', 'target'],
  ['create_tag', 'message'],
  // GIT-92: local tag management/inspection take a flat camelCase name.
  ['delete_tag', 'name'],
  ['get_tag_details', 'name'],
  ['cherry_pick', 'hash'],
  ['revert_commit', 'hash'],
  ['reset_branch', 'hash'],
  ['reset_branch', 'mode'],
  // GIT-85: quick squash / fixup commits take flat camelCase OID params.
  ['squash_commits', 'oldestOid'],
  ['squash_commits', 'message'],
  ['create_fixup_commit', 'targetOid'],
  // GIT-70: the hunk/line patch and its target/reverse flags are flat keys.
  ['apply_working_patch', 'patch'],
  ['apply_working_patch', 'target'],
  ['apply_working_patch', 'reverse'],
  // GIT-72: stash creation carries an optional message and an explicit flag;
  // the other three commands take a validated `stash@{N}` reference.
  ['stash_push', 'message'],
  ['stash_push', 'includeUntracked'],
  ['stash_apply', 'reference'],
  ['stash_pop', 'reference'],
  ['stash_drop', 'reference'],
  // GIT-90: remote management and fetch --prune use flat camelCase keys on
  // every host (Tauri camel-cases push_url to pushUrl).
  ['fetch_repo', 'path'],
  ['fetch_repo', 'prune'],
  ['list_remotes', 'path'],
  ['add_remote', 'name'],
  ['add_remote', 'url'],
  ['set_remote_url', 'name'],
  ['set_remote_url', 'url'],
  ['set_remote_url', 'pushUrl'],
  ['remove_remote', 'name'],
  ['set_branch_upstream', 'branch'],
  ['set_branch_upstream', 'upstream'],
  // GIT-98: commit authoring config/signature reads and the local identity
  // write use flat camelCase keys on all three surfaces.
  ['get_repo_commit_config', 'path'],
  ['set_repo_identity', 'path'],
  ['set_repo_identity', 'name'],
  ['set_repo_identity', 'email'],
  ['get_commit_signature', 'path'],
  ['get_commit_signature', 'oid'],
  // GIT-97: adding an ignore rule uses flat camelCase path + pattern on all
  // three surfaces.
  ['add_to_gitignore', 'path'],
  ['add_to_gitignore', 'pattern'],
]) {
  if (!ui.get(method)?.params.has(key)) fail(`${method}: UI does not send camelCase key '${key}'`);
  if (!tauri.get(method)?.has(key)) fail(`${method}: Tauri does not accept camelCase key '${key}'`);
  if (!rpc.get(method)?.has(key)) fail(`${method}: git-rpc does not read camelCase key '${key}'`);
}

// GIT-88: the optional diff options object must reach all three surfaces on
// every diff command, and the new full-file command must agree on its keys.
for (const method of [
  'get_commit_diff',
  'get_commit_file_diff',
  'get_compare_file_diff',
  'get_compare_diff',
  'get_working_diff',
  'get_working_file_diff',
]) {
  if (!ui.get(method)?.params.has('options')) fail(`${method}: UI does not send camelCase key 'options' (GIT-88)`);
  if (!tauri.get(method)?.has('options')) fail(`${method}: Tauri does not accept camelCase key 'options' (GIT-88)`);
  if (!rpc.get(method)?.has('options')) fail(`${method}: git-rpc does not read camelCase key 'options' (GIT-88)`);
}
for (const [method, key] of [
  ['get_file_content_at_rev', 'rev'],
  ['get_file_content_at_rev', 'filePath'],
]) {
  if (!ui.get(method)?.params.has(key)) fail(`${method}: UI does not send camelCase key '${key}' (GIT-88)`);
  if (!tauri.get(method)?.has(key)) fail(`${method}: Tauri does not accept camelCase key '${key}' (GIT-88)`);
  if (!rpc.get(method)?.has(key)) fail(`${method}: git-rpc does not read camelCase key '${key}' (GIT-88)`);
}
requireFields(
  sources.types,
  'export interface DiffOptions {',
  ['ignoreWhitespace', 'contextLines'],
  'DiffOptions (ui/src/types.ts)',
);
requireFields(
  sources.diff,
  'pub struct DiffOptions {',
  ['pub ignore_whitespace', 'pub context_lines'],
  'DiffOptions (git-core/src/diff.rs)',
);
if (!hasCamelCaseSerde(sources.diff, 'DiffOptions')) {
  fail('DiffOptions (git-core/src/diff.rs) must use #[serde(rename_all = "camelCase")]');
}
requireFields(
  sources.types,
  'export interface FileBlobContent {',
  ['path', 'rev', 'content', 'isBinary', 'truncated', 'sizeBytes'],
  'FileBlobContent (ui/src/types.ts)',
);
requireFields(
  sources.diff,
  'pub struct FileBlobContent {',
  ['pub path', 'pub rev', 'pub content', 'pub is_binary', 'pub truncated', 'pub size_bytes'],
  'FileBlobContent (git-core/src/diff.rs)',
);
if (!hasCamelCaseSerde(sources.diff, 'FileBlobContent')) {
  fail('FileBlobContent (git-core/src/diff.rs) must use #[serde(rename_all = "camelCase")]');
}
if (!/Diff viewer options and full-file view \(GIT-88\)/.test(sources.doc)) {
  fail('docs/CONTRACT.md must document the GIT-88 diff options and full-file view');
}

// GIT-77: worktree mutations must refresh WatcherState in BOTH hosts. Keep an
// explicit guard so a future refactor cannot silently drop blocking_with_clean
// from one side and let its next external-change poll report a false positive.
for (const method of [
  'create_worktree',
  'remove_worktree',
  'lock_worktree',
  'unlock_worktree',
  'prune_worktrees',
]) {
  const tauriPos = sources.tauri.indexOf(`pub async fn ${method}(`);
  if (
    tauriPos === -1 ||
    !/blocking_with_clean\(/.test(sources.tauri.slice(tauriPos, tauriPos + 900))
  ) {
    fail(`${method}: Tauri command must use blocking_with_clean (GIT-77)`);
  }
  const rpcPos = sources.rpc.indexOf(`"${method}" =>`);
  if (
    rpcPos === -1 ||
    !/blocking_with_clean\(/.test(sources.rpc.slice(rpcPos, rpcPos + 900))
  ) {
    fail(`${method}: git-rpc arm must use blocking_with_clean (GIT-77)`);
  }
}

// GIT-95: updating submodules mutates their working trees, so BOTH hosts must
// refresh WatcherState; listing is read-only and must not touch it.
{
  const tauriPos = sources.tauri.indexOf('pub async fn update_submodules(');
  if (
    tauriPos === -1 ||
    !/blocking_with_clean\(/.test(sources.tauri.slice(tauriPos, tauriPos + 900))
  ) {
    fail('update_submodules: Tauri command must use blocking_with_clean (GIT-95)');
  }
  const rpcPos = sources.rpc.indexOf('"update_submodules" =>');
  if (
    rpcPos === -1 ||
    !/blocking_with_clean\(/.test(sources.rpc.slice(rpcPos, rpcPos + 900))
  ) {
    fail('update_submodules: git-rpc arm must use blocking_with_clean (GIT-95)');
  }
  for (const [surface, source, methodName] of [
    ['Tauri', sources.tauri, 'pub async fn list_submodules('],
    ['git-rpc', sources.rpc, '"list_submodules" =>'],
  ]) {
    const at = source.indexOf(methodName);
    // Keep the window inside this single small arm/function: the immediately
    // following update_submodules arm legitimately uses blocking_with_clean.
    if (at === -1 || /blocking_with_clean/.test(source.slice(at, at + 160))) {
      fail(`${methodName}: ${surface} must not refresh WatcherState (GIT-95)`);
    }
  }
}

// GIT-91: pull strategy is a flat, strictly deserialized enum parameter on all
// three surfaces. A conflicting pull must refresh WatcherState with the
// conflict-safe helper in BOTH hosts so the operation banner appears at once.
{
  const method = 'pull_remote';
  const key = 'strategy';
  if (!ui.get(method)?.params.has(key)) fail(`${method}: UI does not send camelCase key '${key}' (GIT-91)`);
  if (!tauri.get(method)?.has(key)) fail(`${method}: Tauri does not accept camelCase key '${key}' (GIT-91)`);
  if (!rpc.get(method)?.has(key)) fail(`${method}: git-rpc does not read camelCase key '${key}' (GIT-91)`);

  const tauriPos = sources.tauri.indexOf('pub async fn pull_remote(');
  if (
    tauriPos === -1 ||
    !/blocking_with_clean_result\(/.test(sources.tauri.slice(tauriPos, tauriPos + 900)) ||
    !/Option<PullStrategy>/.test(sources.tauri.slice(tauriPos, tauriPos + 300))
  ) {
    fail('pull_remote: Tauri command must take Option<PullStrategy> and use blocking_with_clean_result (GIT-91)');
  }
  const rpcPos = sources.rpc.indexOf('"pull_remote" =>');
  if (
    rpcPos === -1 ||
    !/blocking_with_clean_result\(/.test(sources.rpc.slice(rpcPos, rpcPos + 900)) ||
    !/param_opt_value::<PullStrategy>\(\s*params\s*,\s*"strategy"/.test(
      sources.rpc.slice(rpcPos, rpcPos + 900),
    )
  ) {
    fail('pull_remote: git-rpc arm must strictly read strategy and use blocking_with_clean_result (GIT-91)');
  }

  const pullStrategyTs = sources.types.match(/export type PullStrategy = [^;]+;/)?.[0] ?? '';
  for (const variant of ['default', 'merge', 'rebase', 'ff-only']) {
    if (!pullStrategyTs.includes(`'${variant}'`)) {
      fail(`PullStrategy (ui/src/types.ts) is missing wire value '${variant}' (GIT-91)`);
    }
  }
  const pullStrategyRs = block(sources.remotes, 'pub enum PullStrategy {');
  for (const variant of ['Default', 'Merge', 'Rebase', 'FfOnly']) {
    if (!new RegExp(`^\\s*${variant}\\b`, 'm').test(pullStrategyRs)) {
      fail(`PullStrategy (git-core/src/remotes.rs) is missing variant '${variant}' (GIT-91)`);
    }
  }
  if (!/#\[serde\(rename_all = "kebab-case"\)\]\s*\n\s*pub enum PullStrategy \{/.test(sources.remotes)) {
    fail('PullStrategy (git-core/src/remotes.rs) must use #[serde(rename_all = "kebab-case")] (GIT-91)');
  }
  if (!/GIT-91/.test(sources.doc) || !/gitClient\.defaultPullStrategy/.test(sources.doc)) {
    fail('docs/CONTRACT.md must document the GIT-91 pull strategy selector and VS Code setting');
  }
}

// GIT-92: deleting a local tag mutates refs, so BOTH hosts must refresh the
// watcher through blocking_with_clean. Reading details stays read-only.
{
  const tauriPos = sources.tauri.indexOf('pub async fn delete_tag(');
  if (
    tauriPos === -1 ||
    !/blocking_with_clean\(/.test(sources.tauri.slice(tauriPos, tauriPos + 900))
  ) {
    fail('delete_tag: Tauri command must use blocking_with_clean (GIT-92)');
  }
  const rpcPos = sources.rpc.indexOf('"delete_tag" =>');
  if (
    rpcPos === -1 ||
    !/blocking_with_clean\(/.test(sources.rpc.slice(rpcPos, rpcPos + 900))
  ) {
    fail('delete_tag: git-rpc arm must use blocking_with_clean (GIT-92)');
  }
}

requireFields(
  sources.types,
  'export interface TagDetails {',
  ['name', 'targetOid', 'isAnnotated', 'taggerName', 'taggerEmail', 'taggerDate', 'message'],
  'TagDetails (ui/src/types.ts)',
);
requireFields(
  sources.model,
  'pub struct TagDetails {',
  [
    'pub name',
    'pub target_oid',
    'pub is_annotated',
    'pub tagger_name',
    'pub tagger_email',
    'pub tagger_date',
    'pub message',
  ],
  'TagDetails (git-core/src/model.rs)',
);
if (!hasCamelCaseSerde(sources.model, 'TagDetails')) {
  fail('TagDetails (git-core/src/model.rs) must use #[serde(rename_all = "camelCase")]');
}
if (!/Tag management & annotated tag details \(GIT-92\)/.test(sources.doc)) {
  fail('docs/CONTRACT.md must document the GIT-92 tag details contract');
}

// GIT-94: the activity console crosses all three surfaces with flat camelCase
// keys. These commands are in-memory only, so neither host may refresh the
// watcher for them (unlike the mutation guards above).
for (const [method, key] of [
  ['get_command_log', 'repoPath'],
  ['get_command_log', 'limit'],
]) {
  if (!ui.get(method)?.params.has(key)) fail(`${method}: UI does not send camelCase key '${key}' (GIT-94)`);
  if (!tauri.get(method)?.has(key)) fail(`${method}: Tauri does not accept camelCase key '${key}' (GIT-94)`);
  if (!rpc.get(method)?.has(key)) fail(`${method}: git-rpc does not read camelCase key '${key}' (GIT-94)`);
}
for (const [surface, source, methodName] of [
  ['Tauri', sources.tauri, 'pub async fn get_command_log('],
  ['git-rpc', sources.rpc, '"get_command_log" =>'],
  ['Tauri', sources.tauri, 'pub async fn clear_command_log('],
  ['git-rpc', sources.rpc, '"clear_command_log" =>'],
]) {
  const at = source.indexOf(methodName);
  if (at === -1 || /blocking_with_clean/.test(source.slice(at, at + 700))) {
    fail(`${methodName}: ${surface} must not refresh WatcherState (GIT-94)`);
  }
}
requireFields(
  sources.types,
  'export interface GitCommandLogEntry {',
  [
    'id',
    'timestampMs',
    'repoPath',
    'args',
    'exitCode',
    'durationMs',
    'stdoutPreview',
    'stderrPreview',
    'isMutation',
  ],
  'GitCommandLogEntry (ui/src/types.ts)',
);
requireFields(
  sources.activity,
  'pub struct GitCommandLogEntry {',
  [
    'pub id',
    'pub timestamp_ms',
    'pub repo_path',
    'pub args',
    'pub exit_code',
    'pub duration_ms',
    'pub stdout_preview',
    'pub stderr_preview',
    'pub is_mutation',
  ],
  'GitCommandLogEntry (git-core/src/activity.rs)',
);
if (!hasCamelCaseSerde(sources.activity, 'GitCommandLogEntry')) {
  fail('GitCommandLogEntry (git-core/src/activity.rs) must use #[serde(rename_all = "camelCase")]');
}
if (!/Git command log console \(GIT-94\)/.test(sources.doc)) {
  fail('docs/CONTRACT.md must document the GIT-94 command log console');
}

// GIT-96: clone/init create brand-new repositories. Their flat camelCase keys
// must agree on all three surfaces, and — like the command log — neither host
// may refresh WatcherState because no repository is being watched yet.
for (const [method, key] of [
  ['clone_repository', 'url'],
  ['clone_repository', 'parentDir'],
  ['clone_repository', 'folderName'],
  ['init_repository', 'targetDir'],
  ['init_repository', 'defaultBranch'],
]) {
  if (!ui.get(method)?.params.has(key)) fail(`${method}: UI does not send camelCase key '${key}' (GIT-96)`);
  if (!tauri.get(method)?.has(key)) fail(`${method}: Tauri does not accept camelCase key '${key}' (GIT-96)`);
  if (!rpc.get(method)?.has(key)) fail(`${method}: git-rpc does not read camelCase key '${key}' (GIT-96)`);
}
for (const [surface, source, methodName] of [
  ['Tauri', sources.tauri, 'pub async fn clone_repository('],
  ['Tauri', sources.tauri, 'pub async fn init_repository('],
  ['git-rpc', sources.rpc, '"clone_repository" =>'],
  ['git-rpc', sources.rpc, '"init_repository" =>'],
]) {
  const at = source.indexOf(methodName);
  if (at === -1 || /blocking_with_clean/.test(source.slice(at, at + 700))) {
    fail(`${methodName}: ${surface} must not refresh WatcherState (GIT-96)`);
  }
}
if (!/Clone and initialize repositories \(GIT-96\)/.test(sources.doc)) {
  fail('docs/CONTRACT.md must document the GIT-96 clone/init contract');
}

// GIT-84: applying an interactive rebase can stop at a conflict or `edit`, so
// both hosts must refresh WatcherState with the conflict-safe helper.
{
  const tauriPos = sources.tauri.indexOf('pub async fn run_interactive_rebase(');
  if (
    tauriPos === -1 ||
    !/blocking_with_clean_result\(/.test(sources.tauri.slice(tauriPos, tauriPos + 900))
  ) {
    fail('run_interactive_rebase: Tauri command must use blocking_with_clean_result (GIT-84)');
  }
  const rpcPos = sources.rpc.indexOf('"run_interactive_rebase" =>');
  if (
    rpcPos === -1 ||
    !/blocking_with_clean_result\(/.test(sources.rpc.slice(rpcPos, rpcPos + 900))
  ) {
    fail('run_interactive_rebase: git-rpc arm must use blocking_with_clean_result (GIT-84)');
  }
  for (const hostName of ['src-tauri/src/main.rs', 'git-rpc/src/main.rs']) {
    try {
      const source = read(hostName);
      if (!/maybe_run_editor_helper\(\)/.test(source)) {
        fail(`${hostName}: must enter the GIT-84 editor helper mode before startup`);
      }
    } catch {
      fail(`${hostName}: missing (GIT-84 editor helper entry point)`);
    }
  }
}

// GIT-85: both history-rewriting commands must refresh WatcherState in BOTH
// hosts, or the next external-change poll will flag our own rewrite.
for (const method of ['squash_commits', 'create_fixup_commit']) {
  const tauriPos = sources.tauri.indexOf(`pub async fn ${method}(`);
  if (
    tauriPos === -1 ||
    !/blocking_with_clean\(/.test(sources.tauri.slice(tauriPos, tauriPos + 900))
  ) {
    fail(`${method}: Tauri command must use blocking_with_clean (GIT-85)`);
  }
  const rpcPos = sources.rpc.indexOf(`"${method}" =>`);
  if (
    rpcPos === -1 ||
    !/blocking_with_clean\(/.test(sources.rpc.slice(rpcPos, rpcPos + 900))
  ) {
    fail(`${method}: git-rpc arm must use blocking_with_clean (GIT-85)`);
  }
}

// GIT-83: only the resolving mutation refreshes the watcher. Guard both hosts
// so a refactor cannot silently drop the baseline refresh on one side.
{
  const tauriPos = sources.tauri.indexOf('pub async fn resolve_conflict_file(');
  if (
    tauriPos === -1 ||
    !/blocking_with_clean\(/.test(sources.tauri.slice(tauriPos, tauriPos + 900))
  ) {
    fail('resolve_conflict_file: Tauri command must use blocking_with_clean (GIT-83)');
  }
  const rpcPos = sources.rpc.indexOf('"resolve_conflict_file" =>');
  if (
    rpcPos === -1 ||
    !/blocking_with_clean\(/.test(sources.rpc.slice(rpcPos, rpcPos + 900))
  ) {
    fail('resolve_conflict_file: git-rpc arm must use blocking_with_clean (GIT-83)');
  }
}

// GIT-83: ConflictFileContent and ConflictResolution cross both hosts. The
// Rust models live in conflicts.rs (exported from lib.rs) rather than model.rs.
requireFields(
  sources.types,
  'export interface ConflictFileContent {',
  [
    'path',
    'conflictKind',
    'isBinary',
    'base',
    'ours',
    'theirs',
    'hasBase',
    'hasOurs',
    'hasTheirs',
    'workingTree',
    'oursLabel',
    'theirsLabel',
    'truncated',
  ],
  'ConflictFileContent (ui/src/types.ts)',
);
requireFields(
  sources.conflicts,
  'pub struct ConflictFileContent {',
  [
    'pub path',
    'pub conflict_kind',
    'pub is_binary',
    'pub base',
    'pub ours',
    'pub theirs',
    'pub has_base',
    'pub has_ours',
    'pub has_theirs',
    'pub working_tree',
    'pub ours_label',
    'pub theirs_label',
    'pub truncated',
  ],
  'ConflictFileContent (git-core/src/conflicts.rs)',
);
if (!hasCamelCaseSerdeDecl(sources.conflicts, 'pub struct ConflictFileContent {')) {
  fail('ConflictFileContent (git-core/src/conflicts.rs) must use #[serde(rename_all = "camelCase")]');
}
const conflictKindTs = sources.types.match(/export type ConflictKind = [^;]+;/)?.[0] ?? '';
for (const variant of ['content', 'add_add', 'modify_delete', 'delete_modify', 'binary']) {
  if (!conflictKindTs.includes(`'${variant}'`)) {
    fail(`ConflictKind (ui/src/types.ts) is missing wire value '${variant}'`);
  }
}
const conflictKindRs = block(sources.conflicts, 'pub enum ConflictKind {');
for (const variant of ['Content', 'AddAdd', 'ModifyDelete', 'DeleteModify', 'Binary']) {
  if (!new RegExp(`^\\s*${variant}\\b`, 'm').test(conflictKindRs)) {
    fail(`ConflictKind (git-core/src/conflicts.rs) is missing variant '${variant}'`);
  }
}
if (!/#\[serde\(rename_all = "snake_case"\)\]\s*\n\s*pub enum ConflictKind \{/.test(sources.conflicts)) {
  fail('ConflictKind (git-core/src/conflicts.rs) must use #[serde(rename_all = "snake_case")]');
}
const resolutionTs = sources.types.match(/export type ConflictResolution =[\s\S]*?\| \{ mode: 'delete' \};/)?.[0] ?? '';
for (const variant of ['ours', 'theirs', 'content', 'delete']) {
  if (!resolutionTs.includes(`mode: '${variant}'`)) {
    fail(`ConflictResolution (ui/src/types.ts) is missing mode '${variant}'`);
  }
}
if (!/#\[serde\(tag = "mode", rename_all = "snake_case"\)\]\s*\n\s*pub enum ConflictResolution \{/.test(sources.conflicts)) {
  fail('ConflictResolution (git-core/src/conflicts.rs) must be internally tagged with mode');
}
for (const variant of ['Ours', 'Theirs', 'Content { content: String }', 'Delete']) {
  if (!sources.conflicts.includes(`    ${variant},`)) {
    fail(`ConflictResolution (git-core/src/conflicts.rs) is missing variant '${variant}'`);
  }
}
if (!/Conflicts surface as `GitErrorKind::Conflict`/.test(sources.doc) ||
    !/### Three-way conflict resolver \(GIT-83\)/.test(sources.doc)) {
  fail('docs/CONTRACT.md must document the GIT-83 conflict resolver');
}
// Nested `opts` objects are deserialized by serde with camelCase fields. Both
// the TS mirror and the Rust model must agree (e.g. startPoint / start_point).
const branchTs = block(sources.types, 'export interface BranchOptions {');
for (const key of ['name', 'startPoint', 'checkout']) {
  if (!new RegExp(`^\\s*${key}\\??\\s*:`, 'm').test(branchTs)) {
    fail(`BranchOptions (ui/src/types.ts) is missing camelCase field '${key}'`);
  }
}
if (/\bstart_point\b/.test(branchTs)) {
  fail('BranchOptions (ui/src/types.ts) uses snake_case start_point; the wire key is startPoint');
}
const commitTs = block(sources.types, 'export interface CommitOptions {');
for (const key of ['summary', 'description', 'amend']) {
  if (!new RegExp(`^\\s*${key}\\??\\s*:`, 'm').test(commitTs)) {
    fail(`CommitOptions (ui/src/types.ts) is missing field '${key}'`);
  }
}
for (const structName of ['BranchOptions', 'CommitOptions']) {
  if (!hasCamelCaseSerde(sources.model, structName)) {
    fail(`${structName} (git-core/src/model.rs) must use #[serde(rename_all = "camelCase")]`);
  }
}
const branchRs = block(sources.model, 'pub struct BranchOptions {');
if (!/^\s*pub\s+start_point\s*:/m.test(branchRs)) {
  fail('BranchOptions (git-core/src/model.rs) is missing the start_point field');
}
// GIT-71: amend is optional on the wire, so serde must default it to false for
// older callers that still send only summary/description.
const commitRs = block(sources.model, 'pub struct CommitOptions {');
if (!/^\s*pub\s+amend\s*:\s*bool/m.test(commitRs)) {
  fail('CommitOptions (git-core/src/model.rs) is missing the amend field');
}
if (!/#\[serde\(default\)\]\s*\n\s*pub\s+amend\s*:/.test(commitRs)) {
  fail('CommitOptions.amend (git-core/src/model.rs) must use #[serde(default)]');
}

// GIT-77: create_worktree's nested opts model must agree field-for-field. The
// TS names are camelCase while the Rust struct uses snake_case + serde rename.
requireFields(
  sources.types,
  'export interface CreateWorktreeOptions {',
  ['targetPath', 'startPoint', 'newBranch', 'detach'],
  'CreateWorktreeOptions (ui/src/types.ts)',
);
requireFields(
  sources.model,
  'pub struct CreateWorktreeOptions {',
  ['pub target_path', 'pub start_point', 'pub new_branch', 'pub detach'],
  'CreateWorktreeOptions (git-core/src/model.rs)',
);
if (!hasCamelCaseSerde(sources.model, 'CreateWorktreeOptions')) {
  fail('CreateWorktreeOptions (git-core/src/model.rs) must use #[serde(rename_all = "camelCase")]');
}

// GIT-61: paginated history is another shared surface. Both hosts take the
// same camelCase opts objects, so the TS mirrors and serde models must agree.
function requireFields(source, header, fields, label) {
  const body = block(source, header);
  for (const field of fields) {
    if (!new RegExp(`^\\s*${field}\\??\\s*:`, 'm').test(body)) {
      fail(`${label} is missing field '${field}'`);
    }
  }
}

requireFields(
  sources.types,
  'export interface HistoryOptions {',
  ['limit', 'skip', 'scope', 'anchorHash', 'query', 'author', 'pathFilter'],
  'HistoryOptions (ui/src/types.ts)',
);
requireFields(
  sources.types,
  'export interface SnapshotOptions extends HistoryOptions {',
  ['includeStatus'],
  'SnapshotOptions (ui/src/types.ts)',
);
requireFields(
  sources.model,
  'pub struct HistoryOptions {',
  [
    'pub limit',
    'pub skip',
    'pub scope',
    'pub anchor_hash',
    'pub query',
    'pub author',
    'pub path_filter',
  ],
  'HistoryOptions (git-core/src/model.rs)',
);
requireFields(
  sources.model,
  'pub struct SnapshotOptions {',
  [
    'pub limit',
    'pub skip',
    'pub scope',
    'pub anchor_hash',
    'pub query',
    'pub author',
    'pub path_filter',
    'pub include_status',
  ],
  'SnapshotOptions (git-core/src/model.rs)',
);
for (const structName of ['HistoryOptions', 'SnapshotOptions']) {
  if (!hasCamelCaseSerde(sources.model, structName)) {
    fail(`${structName} (git-core/src/model.rs) must use #[serde(rename_all = "camelCase")]`);
  }
}
if (!/'currentBranch'/.test(sources.types) || !/'allRefs'/.test(sources.types)) {
  fail('HistoryScope (ui/src/types.ts) must offer currentBranch and allRefs');
}
if (!/CurrentBranch/.test(sources.model) || !/AllRefs/.test(sources.model)) {
  fail('HistoryScope (git-core/src/model.rs) must offer CurrentBranch and AllRefs');
}

// GIT-64: the lightweight summary model is consumed by every host, so its
// camelCase fields must agree between the Rust model and the TS mirror.
requireFields(
  sources.types,
  'export interface FileDiffSummary {',
  ['path', 'oldPath', 'status', 'additions', 'deletions', 'isBinary'],
  'FileDiffSummary (ui/src/types.ts)',
);
requireFields(
  sources.model,
  'pub struct FileDiffSummary {',
  ['pub path', 'pub old_path', 'pub status', 'pub additions', 'pub deletions', 'pub is_binary'],
  'FileDiffSummary (git-core/src/model.rs)',
);
if (!hasCamelCaseSerde(sources.model, 'FileDiffSummary')) {
  fail('FileDiffSummary (git-core/src/model.rs) must use #[serde(rename_all = "camelCase")]');
}

// GIT-87: the blame models live in blame.rs (exported from lib.rs) rather than
// model.rs, mirroring the conflict models. Their camelCase fields must agree
// field-for-field with the TypeScript mirrors.
requireFields(
  sources.types,
  'export interface BlameCommitMeta {',
  ['author', 'authorEmail', 'authorTime', 'summary'],
  'BlameCommitMeta (ui/src/types.ts)',
);
requireFields(
  sources.blame,
  'pub struct BlameCommitMeta {',
  ['pub author', 'pub author_email', 'pub author_time', 'pub summary'],
  'BlameCommitMeta (git-core/src/blame.rs)',
);
requireFields(
  sources.types,
  'export interface BlameLine {',
  ['lineNumber', 'oid', 'content'],
  'BlameLine (ui/src/types.ts)',
);
requireFields(
  sources.blame,
  'pub struct BlameLine {',
  ['pub line_number', 'pub oid', 'pub content'],
  'BlameLine (git-core/src/blame.rs)',
);
requireFields(
  sources.types,
  'export interface BlameResult {',
  ['path', 'rev', 'isBinary', 'truncated', 'commits', 'lines'],
  'BlameResult (ui/src/types.ts)',
);
requireFields(
  sources.blame,
  'pub struct BlameResult {',
  ['pub path', 'pub rev', 'pub is_binary', 'pub truncated', 'pub commits', 'pub lines'],
  'BlameResult (git-core/src/blame.rs)',
);
for (const structName of ['BlameCommitMeta', 'BlameLine', 'BlameResult']) {
  if (!hasCamelCaseSerde(sources.blame, structName)) {
    fail(`${structName} (git-core/src/blame.rs) must use #[serde(rename_all = "camelCase")]`);
  }
}
if (!/Git blame \/ annotate viewer \(GIT-87\)/.test(sources.doc) ||
    !/get_file_blame/.test(sources.doc)) {
  fail('docs/CONTRACT.md must document git blame (GIT-87)');
}

// GIT-70: PatchTarget and DiffLine.noNewline cross both hosts verbatim, so the
// Rust model and the TS mirror must agree.
if (!/type PatchTarget\s*=\s*'index'\s*\|\s*'worktree'/.test(sources.types)) {
  fail('PatchTarget (ui/src/types.ts) must be the union index | worktree');
}
if (!/pub enum PatchTarget\s*\{[\s\S]*?Index,[\s\S]*?Worktree,/.test(sources.model)) {
  fail('PatchTarget (git-core/src/model.rs) must offer Index and Worktree');
}
if (!hasCamelCaseSerde(sources.model, 'PatchTarget')) {
  fail('PatchTarget (git-core/src/model.rs) must use #[serde(rename_all = "camelCase")]');
}
requireFields(
  sources.types,
  'export interface DiffLine {',
  ['origin', 'oldNumber', 'newNumber', 'content', 'noNewline'],
  'DiffLine (ui/src/types.ts)',
);
requireFields(
  sources.model,
  'pub struct DiffLine {',
  ['pub origin', 'pub old_number', 'pub new_number', 'pub content', 'pub no_newline'],
  'DiffLine (git-core/src/model.rs)',
);

// GIT-69: the UI pairs the two discard buckets explicitly. They travel as flat
// camelCase params (checked above), never as a nested opts object.
const discardTs = block(sources.types, 'export interface DiscardOptions {');
for (const key of ['trackedPaths', 'untrackedPaths']) {
  if (!new RegExp(`^\\s*${key}\\s*:`, 'm').test(discardTs)) {
    fail(`DiscardOptions (ui/src/types.ts) is missing field '${key}'`);
  }
}

// GIT-74: ResetMode travels as a flat string on all three surfaces. The TS
// union and the serde enum must list the same three camelCase wire values.
const resetModeTs = sources.types.match(/export type ResetMode = [^;]+;/)?.[0] ?? '';
for (const variant of ['soft', 'mixed', 'hard']) {
  if (!resetModeTs.includes(`'${variant}'`)) {
    fail(`ResetMode (ui/src/types.ts) is missing wire value '${variant}'`);
  }
}
const resetModeRs = block(sources.model, 'pub enum ResetMode {');
for (const variant of ['Soft', 'Mixed', 'Hard']) {
  if (!new RegExp(`^\\s*${variant}\\s*,`, 'm').test(resetModeRs)) {
    fail(`ResetMode (git-core/src/model.rs) is missing variant '${variant}'`);
  }
}
if (!hasCamelCaseSerdeEnum(sources.model, 'ResetMode')) {
  fail('ResetMode (git-core/src/model.rs) must use #[serde(rename_all = "camelCase")]');
}
requireFields(
  sources.types,
  'export interface RepoSnapshot {',
  ['hasMoreCommits', 'historyScope', 'historyLimit', 'historyAnchor'],
  'RepoSnapshot (ui/src/types.ts)',
);
requireFields(
  sources.model,
  'pub struct RepoSnapshot {',
  ['pub has_more_commits', 'pub history_scope', 'pub history_limit', 'pub history_anchor'],
  'RepoSnapshot (git-core/src/model.rs)',
);

// GIT-68: worktrees travel on RepoSnapshot, so no RPC command is added. The
// model must still agree field-for-field across the Rust and TypeScript mirrors.
requireFields(
  sources.types,
  'export interface WorktreeInfo {',
  [
    'path',
    'name',
    'branch',
    'headHash',
    'isCurrent',
    'isMain',
    'isDetached',
    'isBare',
    'isLocked',
    'isPrunable',
  ],
  'WorktreeInfo (ui/src/types.ts)',
);
requireFields(
  sources.model,
  'pub struct WorktreeInfo {',
  [
    'pub path',
    'pub name',
    'pub branch',
    'pub head_hash',
    'pub is_current',
    'pub is_main',
    'pub is_detached',
    'pub is_bare',
    'pub is_locked',
    'pub is_prunable',
  ],
  'WorktreeInfo (git-core/src/model.rs)',
);
if (!hasCamelCaseSerde(sources.model, 'WorktreeInfo')) {
  fail('WorktreeInfo (git-core/src/model.rs) must use #[serde(rename_all = "camelCase")]');
}
requireFields(
  sources.types,
  'export interface RepoSnapshot {',
  ['worktrees'],
  'RepoSnapshot (ui/src/types.ts) worktrees',
);
requireFields(
  sources.model,
  'pub struct RepoSnapshot {',
  ['pub worktrees'],
  'RepoSnapshot (git-core/src/model.rs) worktrees',
);
if (!/WorktreeInfo/.test(sources.doc) || !/RepoSnapshot\.worktrees/.test(sources.doc)) {
  fail('docs/CONTRACT.md must document WorktreeInfo and RepoSnapshot.worktrees (GIT-68)');
}

// GIT-76: operation state travels on RepoSnapshot in both languages, and the
// RepoOperation enum must serialize camelCase (cherryPick, not cherry_pick).
requireFields(
  sources.types,
  'export interface RepoSnapshot {',
  ['operation'],
  'RepoSnapshot (ui/src/types.ts) operation',
);
// GIT-72: stashes travel on RepoSnapshot, so no listing RPC command is added.
// The model must still agree field-for-field across the Rust and TypeScript mirrors.
requireFields(
  sources.types,
  'export interface StashEntry {',
  ['index', 'reference', 'hash', 'shortHash', 'message', 'branch', 'timestamp'],
  'StashEntry (ui/src/types.ts)',
);
requireFields(
  sources.model,
  'pub struct StashEntry {',
  [
    'pub index',
    'pub reference',
    'pub hash',
    'pub short_hash',
    'pub message',
    'pub branch',
    'pub timestamp',
  ],
  'StashEntry (git-core/src/model.rs)',
);
if (!hasCamelCaseSerde(sources.model, 'StashEntry')) {
  fail('StashEntry (git-core/src/model.rs) must use #[serde(rename_all = "camelCase")]');
}
requireFields(
  sources.types,
  'export interface RepoSnapshot {',
  ['stashes'],
  'RepoSnapshot (ui/src/types.ts) stashes',
);
requireFields(
  sources.model,
  'pub struct RepoSnapshot {',
  ['pub operation'],
  'RepoSnapshot (git-core/src/model.rs) operation',
);
const operationTs = sources.types.match(/export type RepoOperation\s*=\s*([^;]+);/)?.[1] ?? '';
for (const variant of ['merge', 'rebase', 'cherryPick', 'revert']) {
  if (!new RegExp(`'${variant}'`).test(operationTs)) {
    fail(`RepoOperation (ui/src/types.ts) is missing variant '${variant}'`);
  }
}
if (!hasCamelCaseSerdeDecl(sources.model, 'pub enum RepoOperation {')) {
  fail('RepoOperation (git-core/src/model.rs) must use #[serde(rename_all = "camelCase")]');
}
const operationRs = block(sources.model, 'pub enum RepoOperation {');
for (const variant of ['Merge', 'Rebase', 'CherryPick', 'Revert']) {
  if (!new RegExp(`^\\s*${variant}\\b`, 'm').test(operationRs)) {
    fail(`RepoOperation (git-core/src/model.rs) is missing variant '${variant}'`);
  }
}
if (!/RepoSnapshot\.operation/.test(sources.doc) || !/GIT-76/.test(sources.doc)) {
  fail('docs/CONTRACT.md must document RepoSnapshot.operation (GIT-76)');
}
requireFields(
  sources.model,
  'pub struct RepoSnapshot {',
  ['pub stashes'],
  'RepoSnapshot (git-core/src/model.rs) stashes',
);
if (!/StashEntry/.test(sources.doc) || !/RepoSnapshot\.stashes/.test(sources.doc)) {
  fail('docs/CONTRACT.md must document StashEntry and RepoSnapshot.stashes (GIT-72)');
}

// GIT-84: the rebase todo/plan/outcome models cross both hosts verbatim.
requireFields(
  sources.types,
  'export interface RebaseTodoItem {',
  ['oid', 'shortOid', 'summary', 'author', 'date', 'action'],
  'RebaseTodoItem (ui/src/types.ts)',
);
requireFields(
  sources.model,
  'pub struct RebaseTodoItem {',
  ['pub oid', 'pub short_oid', 'pub summary', 'pub author', 'pub date', 'pub action'],
  'RebaseTodoItem (git-core/src/model.rs)',
);
requireFields(
  sources.types,
  'export interface RebaseTodo {',
  ['items', 'truncated', 'total'],
  'RebaseTodo (ui/src/types.ts)',
);
requireFields(
  sources.model,
  'pub struct RebaseTodo {',
  ['pub items', 'pub truncated', 'pub total'],
  'RebaseTodo (git-core/src/model.rs)',
);
requireFields(
  sources.types,
  'export interface RebasePlanEntry {',
  ['action', 'oid', 'newMessage'],
  'RebasePlanEntry (ui/src/types.ts)',
);
requireFields(
  sources.model,
  'pub struct RebasePlanEntry {',
  ['pub action', 'pub oid', 'pub new_message'],
  'RebasePlanEntry (git-core/src/model.rs)',
);
for (const structName of ['RebaseTodoItem', 'RebaseTodo', 'RebasePlanEntry']) {
  if (!hasCamelCaseSerde(sources.model, structName)) {
    fail(`${structName} (git-core/src/model.rs) must use #[serde(rename_all = "camelCase")]`);
  }
}
const rebaseActionTs = sources.types.match(/export type RebaseAction = [^;]+;/)?.[0] ?? '';
for (const variant of ['pick', 'reword', 'edit', 'squash', 'fixup', 'drop']) {
  if (!rebaseActionTs.includes(`'${variant}'`)) {
    fail(`RebaseAction (ui/src/types.ts) is missing wire value '${variant}'`);
  }
}
const rebaseActionRs = block(sources.model, 'pub enum RebaseAction {');
for (const variant of ['Pick', 'Reword', 'Edit', 'Squash', 'Fixup', 'Drop']) {
  if (!new RegExp(`^\\s*${variant}\\b`, 'm').test(rebaseActionRs)) {
    fail(`RebaseAction (git-core/src/model.rs) is missing variant '${variant}'`);
  }
}
if (!hasCamelCaseSerdeEnum(sources.model, 'RebaseAction')) {
  fail('RebaseAction (git-core/src/model.rs) must use #[serde(rename_all = "camelCase")]');
}
const outcomeTs = sources.types.match(/export type OperationOutcome =[\s\S]*?;\n\n/)?.[0] ?? '';
for (const variant of ['completed', 'stoppedForEdit', 'conflicts']) {
  if (!outcomeTs.includes(`'${variant}'`)) {
    fail(`OperationOutcome (ui/src/types.ts) is missing wire value '${variant}'`);
  }
}
const outcomeRs = block(sources.model, 'pub enum OperationOutcome {');
for (const variant of ['Completed', 'StoppedForEdit', 'Conflicts']) {
  if (!new RegExp(`^\\s*${variant}\\s*\\{`, 'm').test(outcomeRs)) {
    fail(`OperationOutcome (git-core/src/model.rs) is missing variant '${variant}'`);
  }
}
if (!/RepoSnapshot\.operation|GIT-84/.test(sources.doc) || !/Interactive rebase \(GIT-84\)/.test(sources.doc)) {
  fail('docs/CONTRACT.md must document the GIT-84 interactive rebase contract');
}

// GIT-86: the per-file history page/entry models cross both hosts verbatim.
requireFields(
  sources.types,
  'export interface FileHistoryEntry {',
  ['oid', 'shortOid', 'summary', 'authorName', 'authorEmail', 'timestamp', 'status', 'pathAtCommit', 'previousPath'],
  'FileHistoryEntry (ui/src/types.ts)',
);
requireFields(
  sources.model,
  'pub struct FileHistoryEntry {',
  [
    'pub oid',
    'pub short_oid',
    'pub summary',
    'pub author_name',
    'pub author_email',
    'pub timestamp',
    'pub status',
    'pub path_at_commit',
    'pub previous_path',
  ],
  'FileHistoryEntry (git-core/src/model.rs)',
);
requireFields(
  sources.types,
  'export interface FileHistoryPage {',
  ['entries', 'hasMore'],
  'FileHistoryPage (ui/src/types.ts)',
);
requireFields(
  sources.model,
  'pub struct FileHistoryPage {',
  ['pub entries', 'pub has_more'],
  'FileHistoryPage (git-core/src/model.rs)',
);
for (const structName of ['FileHistoryEntry', 'FileHistoryPage']) {
  if (!hasCamelCaseSerde(sources.model, structName)) {
    fail(`${structName} (git-core/src/model.rs) must use #[serde(rename_all = "camelCase")]`);
  }
}
if (!/Per-file history \(GIT-86\)/.test(sources.doc) || !/FileHistoryPage/.test(sources.doc)) {
  fail('docs/CONTRACT.md must document the GIT-86 per-file history contract');
}

// GIT-93: the reflog entry model crosses both hosts verbatim, so its camelCase
// fields must agree between the Rust model and the TypeScript mirror.
requireFields(
  sources.types,
  'export interface ReflogEntry {',
  ['oid', 'shortOid', 'selector', 'action', 'timestamp', 'commitSubject'],
  'ReflogEntry (ui/src/types.ts)',
);
requireFields(
  sources.model,
  'pub struct ReflogEntry {',
  [
    'pub oid',
    'pub short_oid',
    'pub selector',
    'pub action',
    'pub timestamp',
    'pub commit_subject',
  ],
  'ReflogEntry (git-core/src/model.rs)',
);
if (!hasCamelCaseSerde(sources.model, 'ReflogEntry')) {
  fail('ReflogEntry (git-core/src/model.rs) must use #[serde(rename_all = "camelCase")]');
}
if (!/Reflog viewer & commit recovery \(GIT-93\)/.test(sources.doc) ||
    !/get_reflog/.test(sources.doc)) {
  fail('docs/CONTRACT.md must document the GIT-93 reflog recovery contract');
}

// GIT-89: safe force push and remote tag operations cross all three hosts.
requireFields(
  sources.types,
  'export interface PushOptions {',
  ['forceWithLease', 'setUpstream', 'pushTags'],
  'PushOptions (ui/src/types.ts)',
);
requireFields(
  sources.remotes,
  'pub struct PushOptions {',
  ['pub force_with_lease', 'pub set_upstream', 'pub push_tags'],
  'PushOptions (git-core/src/remotes.rs)',
);
if (!hasCamelCaseSerde(sources.remotes, 'PushOptions')) {
  fail('PushOptions (git-core/src/remotes.rs) must use #[serde(rename_all = "camelCase")]');
}
// Look for a quoted argv literal, so prose in doc comments that contrasts the
// two flags does not trip the guard.
const remotesCode = sources.remotes.slice(0, sources.remotes.indexOf('#[cfg(test)]'));
if (/"\s*--force\s*"/.test(remotesCode)) {
  fail('git-core/src/remotes.rs must never invoke raw --force (use --force-with-lease)');
}
if (!/refs\/tags\//.test(sources.remotes) || !/:\{tag_ref\}/.test(sources.remotes)) {
  fail('git-core/src/remotes.rs must use explicit refs/tags/ and :refs/tags/ refspecs');
}
if (!/Force push and remote tag operations \(GIT-89\)/.test(sources.doc)) {
  fail('docs/CONTRACT.md must document the GIT-89 force-push/tag contract');
}
// Every mutating push/tag command must refresh WatcherState in BOTH hosts.
for (const method of ['push_remote', 'push_tag', 'delete_remote_tag']) {
  const tauriPos = sources.tauri.indexOf(`pub async fn ${method}(`);
  if (
    tauriPos === -1 ||
    !/blocking_with_clean\(/.test(sources.tauri.slice(tauriPos, tauriPos + 900))
  ) {
    fail(`${method}: Tauri command must use blocking_with_clean (GIT-89)`);
  }
  // push_tag shares a dispatch arm with delete_remote_tag, so accept either
  // the trailing `"method" =>` form or the leading `"method" |` form.
  let rpcPos = sources.rpc.indexOf(`"${method}" =>`);
  if (rpcPos === -1) rpcPos = sources.rpc.indexOf(`"${method}" |`);
  if (
    rpcPos === -1 ||
    !/blocking_with_clean\(/.test(sources.rpc.slice(rpcPos, rpcPos + 900))
  ) {
    fail(`${method}: git-rpc arm must use blocking_with_clean (GIT-89)`);
  }
}

// GIT-90: every remote mutation must refresh WatcherState in BOTH hosts, so
// neither reports its own change as an external one on the next poll.
for (const method of [
  'fetch_repo',
  'add_remote',
  'set_remote_url',
  'remove_remote',
  'set_branch_upstream',
]) {
  const tauriPos = sources.tauri.indexOf(`pub async fn ${method}(`);
  if (
    tauriPos === -1 ||
    !/blocking_with_clean\(/.test(sources.tauri.slice(tauriPos, tauriPos + 900))
  ) {
    fail(`${method}: Tauri command must use blocking_with_clean (GIT-90)`);
  }
  const rpcPos = sources.rpc.indexOf(`"${method}" =>`);
  if (
    rpcPos === -1 ||
    !/blocking_with_clean\(/.test(sources.rpc.slice(rpcPos, rpcPos + 900))
  ) {
    fail(`${method}: git-rpc arm must use blocking_with_clean (GIT-90)`);
  }
}

// GIT-90: RemoteInfo crosses both hosts verbatim; the Rust struct is defined
// in remotes.rs (exported from lib.rs) and the TS mirror lives in types.ts.
requireFields(sources.types, 'export interface RemoteInfo {', ['name', 'fetchUrl', 'pushUrl'], 'RemoteInfo (ui/src/types.ts)');
requireFields(sources.remotes, 'pub struct RemoteInfo {', ['pub name', 'pub fetch_url', 'pub push_url'], 'RemoteInfo (git-core/src/remotes.rs)');
if (!hasCamelCaseSerde(sources.remotes, 'RemoteInfo')) {
  fail('RemoteInfo (git-core/src/remotes.rs) must use #[serde(rename_all = "camelCase")]');
}
if (!/Remote management & fetch --prune \(GIT-90\)/.test(sources.doc) ||
    !/RemoteInfo/.test(sources.doc)) {
  fail('docs/CONTRACT.md must document remote management and RemoteInfo (GIT-90)');
}
// GIT-95: SubmoduleInfo crosses both hosts verbatim. The Rust struct lives in
// submodules.rs (exported from lib.rs) and the TS mirror lives in types.ts.
requireFields(
  sources.types,
  'export interface SubmoduleInfo {',
  ['path', 'absPath', 'oid', 'shortOid', 'describe', 'status', 'url'],
  'SubmoduleInfo (ui/src/types.ts)',
);
requireFields(
  sources.submodules,
  'pub struct SubmoduleInfo {',
  [
    'pub path',
    'pub abs_path',
    'pub oid',
    'pub short_oid',
    'pub describe',
    'pub status',
    'pub url',
  ],
  'SubmoduleInfo (git-core/src/submodules.rs)',
);
if (!hasCamelCaseSerde(sources.submodules, 'SubmoduleInfo')) {
  fail('SubmoduleInfo (git-core/src/submodules.rs) must use #[serde(rename_all = "camelCase")]');
}
const submoduleStatusTs = sources.types.match(/export type SubmoduleStatus = [^;]+;/)?.[0] ?? '';
for (const variant of ['clean', 'uninitialized', 'modified', 'conflicted']) {
  if (!submoduleStatusTs.includes(`'${variant}'`)) {
    fail(`SubmoduleStatus (ui/src/types.ts) is missing wire value '${variant}' (GIT-95)`);
  }
}
if (!/Submodule status & update actions \(GIT-95\)/.test(sources.doc)) {
  fail('docs/CONTRACT.md must document the GIT-95 submodule status/update contract');
}

// GIT-97: add_to_gitignore mutates the work tree, so both hosts must refresh
// WatcherState through blocking_with_clean or the next poll reports a false
// external change.
{
  const method = 'add_to_gitignore';
  const tauriPos = sources.tauri.indexOf(`pub async fn ${method}(`);
  if (
    tauriPos === -1 ||
    !/blocking_with_clean\(/.test(sources.tauri.slice(tauriPos, tauriPos + 900))
  ) {
    fail(`${method}: Tauri command must use blocking_with_clean (GIT-97)`);
  }
  const rpcPos = sources.rpc.indexOf(`"${method}" =>`);
  if (
    rpcPos === -1 ||
    !/blocking_with_clean\(/.test(sources.rpc.slice(rpcPos, rpcPos + 900))
  ) {
    fail(`${method}: git-rpc arm must use blocking_with_clean (GIT-97)`);
  }
}

// GIT-97: the camelCase AddGitignoreResult model crosses both hosts verbatim.
requireFields(
  sources.types,
  'export interface AddGitignoreResult {',
  ['added', 'alreadyPresent', 'pattern'],
  'AddGitignoreResult (ui/src/types.ts)',
);
requireFields(
  sources.staging,
  'pub struct AddGitignoreResult {',
  ['pub added', 'pub already_present', 'pub pattern'],
  'AddGitignoreResult (git-core/src/staging.rs)',
);
if (!hasCamelCaseSerde(sources.staging, 'AddGitignoreResult')) {
  fail('AddGitignoreResult (git-core/src/staging.rs) must use #[serde(rename_all = "camelCase")]');
}
if (!/Add to \.gitignore \(GIT-97\)/.test(sources.doc) ||
    !/add_to_gitignore/.test(sources.doc)) {
  fail('docs/CONTRACT.md must document the GIT-97 add-to-gitignore contract');
}

// GIT-98: commit signing, identity and message guides. Both read models cross
// every host verbatim, and the identity write refreshes WatcherState in BOTH
// hosts so a poll cannot mistake our own config change for an external one.
{
  const tauriPos = sources.tauri.indexOf('pub async fn set_repo_identity(');
  if (
    tauriPos === -1 ||
    !/blocking_with_clean\(/.test(sources.tauri.slice(tauriPos, tauriPos + 900))
  ) {
    fail('set_repo_identity: Tauri command must use blocking_with_clean (GIT-98)');
  }
  const rpcPos = sources.rpc.indexOf('"set_repo_identity" =>');
  if (
    rpcPos === -1 ||
    !/blocking_with_clean\(/.test(sources.rpc.slice(rpcPos, rpcPos + 900))
  ) {
    fail('set_repo_identity: git-rpc arm must use blocking_with_clean (GIT-98)');
  }
  for (const [surface, source, methodName] of [
    ['Tauri', sources.tauri, 'pub async fn get_repo_commit_config('],
    ['git-rpc', sources.rpc, '"get_repo_commit_config" =>'],
    ['Tauri', sources.tauri, 'pub async fn get_commit_signature('],
    ['git-rpc', sources.rpc, '"get_commit_signature" =>'],
  ]) {
    const at = source.indexOf(methodName);
    if (at === -1 || /blocking_with_clean/.test(source.slice(at, at + 500))) {
      fail(`${methodName}: ${surface} must not refresh WatcherState (GIT-98)`);
    }
  }
}
requireFields(
  sources.types,
  'export interface RepoCommitConfig {',
  ['userName', 'userEmail', 'isLocalIdentity', 'commitTemplate', 'gpgSignEnabled'],
  'RepoCommitConfig (ui/src/types.ts)',
);
requireFields(
  sources.model,
  'pub struct RepoCommitConfig {',
  [
    'pub user_name',
    'pub user_email',
    'pub is_local_identity',
    'pub commit_template',
    'pub gpg_sign_enabled',
  ],
  'RepoCommitConfig (git-core/src/model.rs)',
);
requireFields(
  sources.types,
  'export interface CommitSignature {',
  ['status', 'signer', 'keyId'],
  'CommitSignature (ui/src/types.ts)',
);
requireFields(
  sources.model,
  'pub struct CommitSignature {',
  ['pub status', 'pub signer', 'pub key_id'],
  'CommitSignature (git-core/src/model.rs)',
);
for (const structName of ['RepoCommitConfig', 'CommitSignature']) {
  if (!hasCamelCaseSerde(sources.model, structName)) {
    fail(`${structName} (git-core/src/model.rs) must use #[serde(rename_all = "camelCase")]`);
  }
}
const signatureStatusTs = sources.types.match(/export type CommitSignatureStatus =[^;]+;/)?.[0] ?? '';
const signatureStatusRs = block(sources.history, 'fn signature_status(code: char)');
for (const [wire, code] of [
  ['good', 'G'],
  ['bad', 'B'],
  ['untrusted', 'U'],
  ['expired_key', 'X'],
  ['expired_sig', 'Y'],
  ['revoked', 'R'],
  ['no_key', 'E'],
  ['unsigned', 'N'],
]) {
  if (!signatureStatusTs.includes(`'${wire}'`)) {
    fail(`CommitSignatureStatus (ui/src/types.ts) is missing wire value '${wire}' (GIT-98)`);
  }
  if (!new RegExp(`'${code}'\\s*=>\\s*"${wire}"`).test(signatureStatusRs)) {
    fail(`signature_status (git-core/src/history.rs) is missing code '${code}' -> '${wire}' (GIT-98)`);
  }
}
if (
  !/Commit signing, identity and message guides \(GIT-98\)/.test(sources.doc) ||
  !/get_repo_commit_config/.test(sources.doc)
) {
  fail('docs/CONTRACT.md must document the GIT-98 commit quality contract');
}

if (problems.length > 0) {
  console.error('Contract parity FAILED:');
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

console.log(
  `Contract parity OK: ${ui.size} commands (UI / Tauri / git-rpc / docs) with identical camelCase params.`,
);
console.log(`  Commands: ${show(new Set(ui.keys()))}`);
