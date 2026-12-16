# GIT v1 — Implementation Contract

This is the shared interface all parallel workers must implement against. The
workspace root is `/Users/joshp/dev/overlycaffeinated/git`.

**Stack:** Tauri v2 desktop shell (`src-tauri`) → Rust library crate `git-core`
→ React + TypeScript UI (`ui`). The Git backend is the installed `git` CLI
(no cmake/pkg-config available, so `git2` vendored is not buildable here).

**Rule:** Only edit files you own. Never edit `git-core/src/lib.rs`, `model.rs`,
`error.rs`, `util.rs`, `repository.rs`, `src-tauri/*`, or another worker's files.
If you need a change in those files, report it instead of editing.

## Shared types (already written — read them)

- `git-core/src/model.rs` — all view models, serde camelCase.
- `git-core/src/error.rs` — `GitError`, `GitErrorKind`, `Result<T>`.
- `git-core/src/util.rs` — `run_git`, `run_git_text`, `run_git_checked`,
  `is_git_repo`, `repo_root`, `lines`, `parse_git_timestamp`, `short_hash`.

`GitRepo { pub path: PathBuf }` is defined in `git-core/src/lib.rs`. Every
operation is an `impl GitRepo` method in the owning module file. Use
`self.root()` to get `&Path`.

## git-core modules and exact signatures

### `history.rs` — GIT-10 (owner: Worker A)
```rust
impl GitRepo {
    /// Commits across ALL refs in topological + time order, child before parents.
    /// Must return Ok(vec![]) for an unborn HEAD (never an error).
    pub fn walk_history(&self) -> Result<Vec<CommitSummary>>;

    /// Map commit hash -> typed decorations (Head/LocalBranch/RemoteBranch/Tag).
    pub fn build_ref_index(&self) -> Result<HashMap<String, Vec<Decoration>>>;

    /// Full commit metadata (used by the inspector). Returns None if not found.
    pub fn commit_detail(&self, hash: &str) -> Result<Option<CommitSummary>>;
}
```
Use `git log --all --topo-order --date-order --format=...` with a NUL/unit
separator, or a robust record format (`%H%x1f%P%x1f%an%x1f%ae%x1f%aI...`).
Parse body (`%B`) preserving multi-line text; `subject` = first line, `has_body`
true when more than one non-empty line. Author/committer time via
`parse_git_timestamp` on `%at`/`%ct` (raw epoch seconds). Include both annotated
and lightweight tags. Never panic on malformed records — skip and continue.

### `graph.rs` — GIT-11 (owner: Worker A)
```rust
/// Deterministic lane/column layout from an ordered commit list.
/// `commits` must be in child-before-parent order. `decorations` is the ref index.
pub fn layout_graph(
    commits: &[CommitSummary],
    decorations: &HashMap<String, Vec<Decoration>>,
) -> GraphLayout;

/// Verify every child appears before all of its parents (used by tests).
pub fn is_topological(commits: &[CommitSummary]) -> bool;
```
This is a pure function (no git calls). Assign lanes greedily: first-parent
continuation keeps its lane; fork/merge parents get the lowest free lane. Stable,
deterministic, no lane reuse collisions. `color_index = lane % 8`.
`GraphRow.connections` describes edges to parents (`to_hash`, `to_lane`,
`kind` = Merge for 2nd+ parent, Direct otherwise). `max_lane` = highest lane + 1.

### `diff.rs` — GIT-14 (owner: Worker B)
```rust
impl GitRepo {
    /// Unified diffs for every changed file of a commit. Root commits diff
    /// against the empty tree; merge commits diff against the first parent.
    /// Reuse `diff_between` so the same parser serves working-tree diffs.
    pub fn commit_diff(&self, hash: &str) -> Result<Vec<FileDiff>>;

    /// Diff between two tree-ish expressions (e.g. "HEAD" vs "INDEX"/"WORKTREE",
    /// or "<parent>" vs "<commit>").
    pub fn diff_between(&self, from: &str, to: &str) -> Result<Vec<FileDiff>>;

    /// GIT-75: lazy comparison of any two commits/branches. Both revisions are
    /// resolved through `resolve_commit` (full OIDs, never raw user strings).
    /// `three_dot = true` diffs `merge-base(base, target)..target` and falls
    /// back to `base` when histories are unrelated; `false` diffs the trees
    /// directly. The three methods mirror the GIT-64 commit-diff pattern:
    pub fn get_compare_files(
        &self, base: &str, target: &str, three_dot: bool
    ) -> Result<Vec<FileDiffSummary>>;
    pub fn get_compare_file_diff(
        &self, base: &str, target: &str, three_dot: bool,
        file_path: &str, old_path: Option<&str>
    ) -> Result<Option<FileDiff>>;
    pub fn get_compare_diff(
        &self, base: &str, target: &str, three_dot: bool
    ) -> Result<Vec<FileDiff>>;
}
```
Run `git diff --no-color --find-renames --full-index <from> <to>` with
`--numstat`/`--raw` metadata; parse standard unified hunks (`@@ -a,b +c,d @@`)
into `DiffHunk { header, old_start, old_lines, new_start, new_lines, lines }`.
`DiffLine` carries old/new line numbers and origin. Handle:
- binary (`GIT binary patch` / "Binary files ... differ") → `is_binary=true`,
  sizes via `git cat-file -s`, notice "Binary file changed (N → M bytes)".
- rename-only → `notice = "File renamed with <pct>% similarity"`.
- mode-only → `notice = "File mode changed"`.
- large diffs >5000 lines → `truncated=true`, keep first 5000, set `total_lines`.
Use `--` before paths. Never let garbled bytes into the UI.

### `status.rs` — GIT-19 (owner: Worker B)
```rust
impl GitRepo {
    pub fn worktree_status(&self) -> Result<WorkingTreeStatus>;
}
```
Parse `git status --porcelain=v1 -z --untracked-files=normal`. Map XY codes
into `staged`, `unstaged`, `untracked`. A wholly untracked directory arrives as
a single `dir/` entry (no recursive walk). Renames carry `old_path`. Set
`has_conflicts` when any code contains `U`/`AA`/`DD`. Stable sort by path.
`get_status(path)` exposes this parser as a standalone command.

### `staging.rs` — GIT-21 (owner: Worker B)
```rust
impl GitRepo {
    pub fn stage_files(&self, paths: &[String]) -> Result<()>;
    pub fn unstage_files(&self, paths: &[String]) -> Result<()>;
    pub fn stage_all(&self) -> Result<()>;
    pub fn unstage_all(&self) -> Result<()>;
    /// Working-tree diff for staged (HEAD->index) or unstaged (index->worktree).
    pub fn working_diff(&self, staged: bool) -> Result<Vec<FileDiff>>;
}
```
Use `git add -- <paths>`, `git restore --staged -- <paths>`, `git add -A`,
`git restore --staged .`, `git diff --cached` / `git diff`. For untracked file
previews, show a synthetic "Untracked file — content preview" hunk from disk;
a collapsed `dir/` entry gets a notice instead (never `fs::File::open` on a
directory). `stage_files` uses `--literal-pathspecs add --` so `dir/` stages
the whole directory.

### `commit.rs` — GIT-22 (owner: Worker B)
```rust
impl GitRepo {
    pub fn commit(&self, opts: &CommitOptions) -> Result<CommitSummary>;
}
```
Validate: summary non-blank, identity configured (`self.author_identity()`),
no merge conflicts. Build `-m summary` plus `-m description` when non-empty.
Support initial root commit (unborn HEAD) naturally via `git commit`. Run
`git commit --no-verify`? NO — respect hooks: run plain `git commit -m ...`.
Return the newly created commit via `commit_detail(HEAD)`.

`CommitOptions` is `{ summary, description, amend? }`; `amend` defaults to
`false` for older callers. With `amend: true` (GIT-71) the backend runs
`git commit --amend` with the same message flags. It rejects an unborn HEAD
with `GitErrorKind::Other` and the message "Cannot amend when there are no
commits yet.", but allows **zero staged files** so the commit message alone can
be rewritten. Identity and conflict guards apply to amends too; hooks still
run.

### `branches.rs` — GIT-15/16/17/18 (owner: Worker C)
```rust
impl GitRepo {
    pub fn list_branches(&self) -> Result<Vec<BranchInfo>>;
    pub fn list_remote_branches(&self) -> Result<Vec<RemoteBranchInfo>>;
    pub fn list_tags(&self) -> Result<Vec<TagInfo>>;
    pub fn ahead_behind(&self) -> Result<(usize, usize)>;
    pub fn checkout_branch(&self, name: &str) -> Result<()>;
    pub fn create_branch(&self, opts: &BranchOptions) -> Result<()>;
    /// force=false behaves like `git branch -d`; force=true like `-D`.
    /// `delete_remote` runs `git push <remote> --delete <branch>`.
    pub fn delete_branch(&self, name: &str, force: bool, delete_remote: bool) -> Result<()>;
}
```
Block deleting the active branch (GitErrorKind::ActiveBranch). For merged check
use `git merge-base --is-ancestor <tip> HEAD`; if unmerged and !force →
GitErrorKind::Unmerged with unmerged_count in details. Remote-delete must be
opt-in and surface network/auth errors via the translated error.

### `watcher.rs` — GIT-9 (owner: Worker C)
```rust
/// Poll-based external-change detector. No native filewatch dependency needed.
pub struct RepoWatcher {
    pub path: PathBuf,
    last_fingerprint: Option<String>,
}
impl RepoWatcher {
    pub fn new(path: impl Into<PathBuf>) -> Self;
    /// Compute a cheap fingerprint from `.git/HEAD`, `.git/index` and refs.
    pub fn fingerprint(&self) -> Result<String>;
    /// True when external tools changed the repo since the last poll.
    pub fn changed(&mut self) -> Result<bool>;
    /// Record the current state as the baseline.
    pub fn mark_clean(&mut self) -> Result<()>;
}
```

## Tauri command layer (`src-tauri/src/commands.rs`, owner: Me)

Commands mirror the methods above and return a fresh `RepoSnapshot` where
useful. As of GIT-63 `RepoSnapshot.status` is `WorkingTreeStatus | null`: the UI
asks for `includeStatus: false` on open/refresh and fills it in through the
standalone `get_status(path)` command after paint. `get_status` returns
`WorkingTreeStatus`; staging commands return only `WorkingTreeStatus`;
history/ref/sync mutations return `void` and the UI performs a single scoped
`get_snapshot` refresh afterwards:
`open_repository(path, opts?)`, `validate_path(path)`,
`get_snapshot(path, opts?)`, `get_status(path)`, `get_history_page(path, opts)`,
`get_commit_detail(path, hash)`, `get_branch_delete_info(path, name)`,
`get_commit_diff(path, hash)`, `get_commit_files(path, hash)`,
`get_commit_file_diff(path, hash, filePath, oldPath)`,
`get_compare_files(path, base, target, threeDot)`,
`get_compare_file_diff(path, base, target, threeDot, filePath, oldPath)`,
`get_compare_diff(path, base, target, threeDot)`,
`get_working_diff(path, staged)`,
`get_working_file_diff(path, staged, filePath, oldPath)`,
`checkout_branch(path, name)`, `create_branch(path, opts)`,
`delete_branch(path, name, force, delete_remote)`, `merge_branch(path, name,
noFastForward)`, `rebase_branch(path, onto)`,
`get_rebase_todo(path, ontoOid)`, `run_interactive_rebase(path, ontoOid, entries)`,
`rename_branch(path, oldName, newName)`, `continue_operation(path)`,
`abort_operation(path)`, `get_conflict_file(path, filePath)`,
`resolve_conflict_file(path, filePath, resolution)`, `stage_files(path, paths)`,
`unstage_files(path, paths)`, `discard_files(path, trackedPaths, untrackedPaths)`,
`apply_working_patch(path, patch, target, reverse)`,
`stage_all(path)`, `unstage_all(path)`, `commit(path, opts)`,
`stash_push(path, message, includeUntracked)`, `stash_apply(path, reference)`,
`stash_pop(path, reference)`, `stash_drop(path, reference)`, `head_label(path)`.

`discard_files` (GIT-69) restores tracked work-tree changes with
`git --literal-pathspecs restore --worktree -- <trackedPaths>` and deletes the
`untrackedPaths` from disk. The two lists are explicit: before touching the
filesystem every untracked candidate is re-verified as `??` via
`git --literal-pathspecs status --porcelain=v1 -z --untracked-files=normal -- <path>`.
Absolute paths, `..`, `.git` components and symlinked parent directories are
rejected; the untracked symlink itself is unlinked with `fs::remove_file`
(never followed), while a collapsed untracked `dir/` is removed with
`remove_dir_all` only after `symlink_metadata` confirms a real directory inside
the repo root. Like staging, it returns `WorkingTreeStatus` and refreshes
`WatcherState` via `blocking_with_clean`.

### Branch integration and operation state (GIT-76)

`merge_branch(path, name, noFastForward)` validates that `name` is a local
(`refs/heads/<name>`) or remote-tracking (`refs/remotes/<name>`) branch and runs
`git merge [--no-ff] --no-edit -- <full-ref>`; `--no-edit` keeps git from opening
an editor for the merge commit. `rebase_branch(path, onto)` validates `onto`
the same way and runs `git rebase -- <full-ref>`. `rename_branch(path, oldName,
newName)` requires an existing local `oldName`, validates `newName` with `git
check-ref-format refs/heads/<newName>` (rejecting leading dashes), then runs
`git branch -m -- <oldName> <newName>`.

`continue_operation(path)` and `abort_operation(path)` inspect the operation in
progress and run `git <merge|rebase|cherry-pick|revert> --continue` / `--abort`.
`--continue` is always issued with `GIT_EDITOR=true` (plus
`GIT_SEQUENCE_EDITOR=true`) so a commit-message prompt can never hang the app;
`GIT_TERMINAL_PROMPT=0` continues to come from the shared command builder. All
five commands return `void`, run through `blocking_with_clean_result` (the
conflict-safe variant of `blocking_with_clean`), and refresh `WatcherState`
**even when the operation stops at a conflict** — the operation result is
captured inside the closure instead of being propagated with `?`.
Conflicts surface as `GitErrorKind::Conflict`; the UI also refreshes on that
error so the banner and conflicted files appear immediately.

### Interactive rebase (GIT-84)

`get_rebase_todo(path, ontoOid)` resolves `ontoOid` with
`git rev-parse --verify --end-of-options <oid>^{commit}` (leading dashes are
rejected), rejects ranges containing merge commits, and returns
`git log --reverse --no-merges <onto>..HEAD` as `RebaseTodo { items, total,
truncated }`. Each `RebaseTodoItem` is camelCase (`oid`, `shortOid`, `summary`,
`author`, `date`, `action: 'pick'`) and the list is capped at 200 commits;
`truncated`/`total` let the UI explain that only the oldest 200 were returned.

`run_interactive_rebase(path, ontoOid, entries)` takes flat camelCase
`RebasePlanEntry { action, oid, newMessage }` objects (`action` is `pick`,
`reword`, `edit`, `squash`, `fixup` or `drop`). It refuses a dirty worktree, an
operation already in progress, unknown OIDs, duplicate commits, empty reword
messages and a first non-dropped entry of `squash`/`fixup`, then runs
`git rebase -i <onto>` with:

- `GIT_SEQUENCE_EDITOR` pointing at a helper that overwrites git's todo file
  with the generated plan;
- `GIT_EDITOR` pointing at the same helper with a static `--message` flag; it
  consumes a length-prefixed message queue (one record per `reword`/`squash`
  with a supplied message, in apply order) and leaves git's template untouched
  when no message is queued;
- `GIT_TERMINAL_PROMPT=0`, null stdin and the shared C locale on every git call.

The helper is **the host executable itself**: both `src-tauri/src/main.rs` and
`git-rpc/src/main.rs` call `git_core::maybe_run_editor_helper()` before any GUI
or daemon startup, and the private `GIT84_EDITOR_MODE` flag is set only on the
`git rebase` child. No `sh -c`, script file, TTY or user-controlled text appears
in an editor command; commit messages never pass through a shell. The generated
todo, queue and counter live in one `tempfile::TempDir` removed on drop (RAII).
Integration tests point `GIT84_EDITOR_BIN` at the `git84-editor-helper` binary
Cargo builds for `git-core` because libtest owns the test binary's `main`.

The result is `OperationOutcome` tagged `completed`, `stoppedForEdit` or
`conflicts`. The latter two are *normal* outcomes: `rebase-merge` state is left
in place for the existing Continue/Abort banner. Like GIT-76, both hosts wrap
the mutation in `blocking_with_clean_result` so the watcher baseline is
refreshed even when rebase stops.

### Three-way conflict resolver (GIT-83)

`get_conflict_file(path, filePath)` validates `filePath` as a safe repo-relative
path (no `..`, NUL, leading `-`, `.git` component or symlinked parent; the
deepest existing part must canonicalize inside the repo root), then reads the
unmerged index through `git ls-files --unmerged -z -- <path>` and the three
sides through `git cat-file -p :1:<path>` / `:2:` / `:3:` plus the bounded
working-tree bytes (2 MiB limit); stage blobs are sized with `git cat-file -s`
first, and an oversized stage is omitted from the payload with `truncated: true`
while `hasOurs` / `hasTheirs` still mark the side as present. The `ls-files`
records are additionally filtered to the exact requested path, so a directory
path cannot resolve the whole directory. All git calls use argv arrays and the
shared `GIT_TERMINAL_PROMPT=0` guardrail; no shell is involved.

`resolve_conflict_file(path, filePath, resolution)` accepts the internally
tagged `ConflictResolution` (`{"mode":"ours" | "theirs" | "delete"}` or
`{"mode":"content","content":"..."}`), writes `Content` atomically via a
sibling temp file plus rename — preserving the file's existing CRLF/LF style —
and stages with `git add -- <path>` / `git rm -f -- <path>` / `git checkout
--ours|--theirs -- <path>`. Only paths with unmerged index entries are
accepted. The resolution mutation runs through `blocking_with_clean` in **both**
hosts; the UI then does one scoped snapshot refresh and auto-advances.

```ts
interface ConflictFileContent {
  path: string;
  conflictKind: 'content' | 'add_add' | 'modify_delete' | 'delete_modify' | 'binary';
  isBinary: boolean;
  base: string | null;       // :1:
  ours: string | null;       // :2:
  theirs: string | null;     // :3:
  hasBase: boolean;          // stage presence, even when the text is null
  hasOurs: boolean;
  hasTheirs: boolean;
  workingTree: string | null;
  oursLabel: string;
  theirsLabel: string;
  truncated: boolean;
}
type ConflictResolution =
  | { mode: 'ours' }
  | { mode: 'theirs' }
  | { mode: 'content'; content: string }
  | { mode: 'delete' };
```

`RepoSnapshot.operation` is `null` or one of `merge`, `rebase`, `cherryPick`,
`revert`. It is detected cheaply from the worktree's **private** `git_dir`
returned by `git rev-parse --git-dir` (not `--git-common-dir`), by checking for
`MERGE_HEAD`, `rebase-merge/`, `rebase-apply/`, `CHERRY_PICK_HEAD` and
`REVERT_HEAD`. Linked worktrees therefore report their own operation state,
independent of the main worktree.
### Working-tree patch application (GIT-70)

`apply_working_patch` (GIT-70) streams a unified patch to `git apply -` via a
piped stdin — no shell, no temporary file, and no path guessing. `target` is
`'index'` (`--cached`) or `'worktree'`; `reverse` adds `--reverse`. The three
UI operations map to:

| UI action | target | reverse |
| --- | --- | --- |
| Stage hunk / selected lines | `index` | `false` |
| Unstage hunk / selected lines | `index` | `true` |
| Discard hunk / selected lines | `worktree` | `true` |

`--whitespace=nowarn` keeps trailing whitespace from blocking an otherwise
valid hunk. A failed apply returns a structured `GitError` carrying git's
stderr in `details` (e.g. when the file changed since the diff was captured).
Like staging, it returns only `WorkingTreeStatus` and refreshes `WatcherState`
via `blocking_with_clean`; the UI merges it with `applyStatus` and refetches
only the selected file's patch. `PatchTarget` is serialized camelCase
(`Index`/`Worktree` → `'index'`/`'worktree'`). `DiffLine.noNewline` mirrors
Git's `\ No newline at end of file` marker so a rebuilt patch stays applicable.

`opts` on `open_repository`/`get_snapshot` is an optional `SnapshotOptions`
object; an omitted or JSON `null` value keeps the old defaults
(`{ limit: 1000, scope: 'currentBranch' }`). `get_history_page` takes a
required `HistoryOptions` object. Both use camelCase wire fields:

```ts
type HistoryScope = 'currentBranch' | 'allRefs';
interface HistoryOptions {
  limit?: number | null;      // default 1000, clamped to 1..=5000
  skip?: number | null;       // default 0
  scope?: HistoryScope | null;// default 'currentBranch'
  anchorHash?: string | null; // pin the tip for drift-free 'currentBranch' paging
  query?: string | null;      // case-insensitive literal message match, or an exact/abbreviated SHA
  author?: string | null;     // case-insensitive literal author match
  pathFilter?: string | null; // literal file/directory path (no glob magic)
}
interface SnapshotOptions extends HistoryOptions {
  includeStatus?: boolean | null; // default true; UI passes false, then calls getStatus
}
interface HistoryPage {
  commits: CommitSummary[];
  decorations: Record<string, Decoration[]>; // only hashes in this page (plus HEAD)
  hasMore: boolean;
  scope: HistoryScope;
  anchor: string | null;
}
interface BranchDeleteInfo {
  name: string;
  isMerged: boolean;
  unmergedCount: number;  // computed on demand, not in branch listings
  hasRemote: boolean;
}
```

`RepoSnapshot` additionally carries `hasMoreCommits`, `historyScope`,
`historyLimit`, and `historyAnchor`. Branch listings keep `isMerged` /
`unmergedCount` but no longer spawn a `rev-list` per branch: `unmergedCount`
is `0` there, and the exact count is served by `get_branch_delete_info`.

Commit search (GIT-73) reuses these options on both `get_snapshot` (first page)
and `get_history_page` (`Load more`). `query` and `author` are passed to git as
`--fixed-strings --regexp-ignore-case --grep=<value>` /
`--author=<value>`, so regex metacharacters (e.g. `[GIT-60]`) match literally and
a value beginning with `-` cannot become another option. When `query` is a
7–40 digit hex string that resolves to a commit it is an exact SHA lookup
instead of a message grep; on `currentBranch` that commit must be reachable from
the pinned anchor. `pathFilter` is passed as global `--literal-pathspecs` plus
`-- <value>`, keeping dashes and glob characters literal. Filters compose with
`scope`, `limit`, `skip` and `hasMore` unchanged; omitting all three filters
restores the plain history window.

### Worktrees on `RepoSnapshot` (GIT-68)

`git-core/src/worktrees.rs` parses `git worktree list --porcelain` (a
metadata-only read) into `Vec<WorktreeInfo>`. Every snapshot — including
`includeStatus: false` — carries it, so the list is available to both hosts on
open and refresh with **no new RPC command and no extra round trip**. The main
worktree is first; linked worktrees keep Git's deterministic order. Bare and
prunable entries are reported but the UI never offers to open them.

```rust
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInfo {
    pub path: String,
    pub name: String,
    pub branch: Option<String>,
    pub head_hash: Option<String>,
    pub is_current: bool,
    pub is_main: bool,
    pub is_detached: bool,
    pub is_bare: bool,
    pub is_locked: bool,
    pub is_prunable: bool,
}
```

`ui/src/types.ts` mirrors it as `WorktreeInfo` with camelCase fields
(`headHash`, `isCurrent`, `isMain`, `isDetached`, `isBare`, `isLocked`,
`isPrunable`) and `RepoSnapshot.worktrees: WorktreeInfo[]`.
`scripts/check-contract.mjs` checks this parity in both languages.

### Worktree lifecycle commands (GIT-77)

Five commands extend the registry below. All five are mutations routed through
`blocking_with_clean` in **both** hosts (blocking pool in Tauri, worker thread
in `git-rpc`) and return `void` except `create_worktree`, which returns the
canonical path of the new worktree so the UI can open it in a new tab. The UI
performs one scoped `get_snapshot` refresh after each success.
### Stashes on `RepoSnapshot` (GIT-72)

`git-core/src/stashes.rs` reads `git stash list --format=...` (a metadata-only
reflog read, like worktrees) and exposes `list_stashes`, `stash_push`,
`stash_apply`, `stash_pop`, `stash_drop`, `stash_files` and `stash_file_diff`.
Every snapshot — including `includeStatus: false` — carries `stashes` newest
first (`stash@{0}`), with **no new RPC command for listing**. `stash_files` /
`stash_file_diff` reuse `commit_files` / `commit_file_diff` on the stash OID
(and include the `--include-untracked` snapshot from `stash^3`); the Inspector
selects the stash hash and uses the existing commit diff commands.

```rust
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CreateWorktreeOptions {
    pub target_path: String,
    pub start_point: Option<String>,
    pub new_branch: Option<String>,
    #[serde(default)]
    pub detach: bool,
}
```

The TS mirror is `CreateWorktreeOptions` in `ui/src/types.ts`
(`targetPath`, `startPoint`, `newBranch`, `detach`). The core methods are:

- `create_worktree(&CreateWorktreeOptions) -> String` — rejects an empty or
  leading-dash destination and an existing non-empty directory, validates the
  new branch with `git check-ref-format refs/heads/<name>` and the start point
  with `git rev-parse --verify --end-of-options <start>^{commit}`, then runs
  `git worktree add [--detach | -b <new_branch>] -- <target_path> [<start_point>]`.
- `remove_worktree(worktreePath, force)` — only registered non-main,
  non-current worktrees; runs `git worktree remove [--force] -- <path>`.
- `lock_worktree(worktreePath, reason)` / `unlock_worktree(worktreePath)` —
  only registered non-main worktrees; `reason` is optional/nullable and travels
  as `--reason <reason>`.
- `prune_worktrees()` — runs `git worktree prune`.

Every path/ref argument is validated before being passed to Git, and `--` is
used before user-supplied paths so a leading dash can never become a flag.
```rust
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StashEntry {
    pub index: usize,
    pub reference: String,
    pub hash: String,
    pub short_hash: String,
    pub message: String,
    pub branch: Option<String>,
    pub timestamp: i64,
}
```

`ui/src/types.ts` mirrors it as `StashEntry` with camelCase fields (`shortHash`)
and `RepoSnapshot.stashes: StashEntry[]`. `scripts/check-contract.mjs` checks
this parity in both languages. Apply/pop/drop accept only `stash@{<digits>}`;
the backend reconstructs the canonical selector before invoking Git, and maps
apply/pop conflicts to `GitErrorKind::Conflict`.

## UI contract (`ui/src/types.ts` + `ui/src/api.ts`, owner: Worker D)

`types.ts` re-declares the camelCase models as TypeScript interfaces with the
same field names (snake→camel). `api.ts` exports one function per Tauri command
above, all `async`, taking the same args in the same order, e.g.:
```ts
export const getSnapshot = (path: string): Promise<RepoSnapshot> =>
  invoke('get_snapshot', { path });
```
Also export `openRepository`, `validatePath`, `getCommitDiff`,
`getCommitFiles`, `getCommitFileDiff`, `getFileHistory`, `getFileDiffAtCommit`,
`getWorkingDiff`, `getWorkingFileDiff`,
`getHistoryPage`, `getCommitDetail`, `getBranchDeleteInfo`,
`checkoutBranch`, `createBranch`, `deleteBranch`, `mergeBranch`, `rebaseBranch`,
`renameBranch`, `continueOperation`, `abortOperation`, `stageFiles`,
`unstageFiles`, `discardFiles`, `stageAll`, `unstageAll`, `commitChanges`,
`squashCommits`, `createFixupCommit`, `headLabel`.
`checkoutBranch`, `createBranch`, `deleteBranch`, `mergeBranch`, `rebaseBranch`,
`renameBranch`, `continueOperation`, `abortOperation`, `checkoutCommit`,
`createTag`, `deleteTag`, `getTagDetails`, `cherryPick`, `revertCommit`, `resetBranch`, `squashCommits`,
`createFixupCommit`, `stageFiles`, `unstageFiles`, `discardFiles`, `stageAll`,
`unstageAll`, `commitChanges`, `stashPush`, `stashApply`, `stashPop`,
`stashDrop`, `headLabel`.
`checkoutBranch`, `createBranch`, `checkoutCommit`, `createTag`, `deleteTag`, `getTagDetails`, `cherryPick`,
`revertCommit`, `resetBranch`, `squashCommits`, `createFixupCommit`,
`deleteBranch`, `stageFiles`, `unstageFiles`, `discardFiles`, `stageAll`,
`unstageAll`, `commitChanges`, `headLabel`.
`checkoutBranch`, `createBranch`, `deleteBranch`, `stageFiles`, `unstageFiles`,
`discardFiles`, `applyWorkingPatch`, `stageAll`, `unstageAll`, `commitChanges`,
`stashPush`, `stashApply`, `stashPop`, `stashDrop`, `headLabel`.

`store.ts` (Worker D) exports a small React context/hook:
```ts
interface AppState {
  repoPath: string | null;
  snapshot: RepoSnapshot | null;
  loading: boolean;
  toasts: Toast[];
  selectedHash: string | null;
  refresh(): Promise<void>;
  openRepo(path: string): Promise<void>;
  pushToast(kind: string, message: string, details?: string): void;
  dismissToast(id: string): void;
  selectCommit(hash: string | null): void;
}
export const useApp = (): AppState;
```
`Toast { id, kind, message, hint?, details?, friendly? }`.

Components (props fixed so owners stay independent):
- `TopBar` (D): `{ snapshot: RepoSnapshot | null; onRefresh: () => void; onOpen: () => void; onShortcuts: () => void }`
- `Sidebar` (D): `{ snapshot: RepoSnapshot; selectedHash: string|null; onSelect(hash:string):void; onCheckout(name:string):void; onNewBranch():void; onDelete(name:string):void }`
- `Timeline` + `GraphCanvas` (E): `{ snapshot: RepoSnapshot; layout: GraphLayout; selectedHash: string|null; onSelect(hash:string):void }`
- `Inspector` (E): `{ snapshot: RepoSnapshot; hash: string|null; onSelect(hash:string):void }`
- `DiffView` (E): `{ files: FileDiff[]; loading: boolean }` — reusable for commits and working tree.
- `StagingPanel` (F): `{ snapshot: RepoSnapshot; onStage(paths:string[]):void; onUnstage(paths:string[]):void; onDiscard(paths:string[]):void; onDiscardAll():void; onStageAll():void; onUnstageAll():void; onSelectFile(path:string,staged:boolean,oldPath:string|null):void; onRefresh():void; onNotice(message:string):void; onIgnoreError?(message:string,details?:string):void }`. Discard is offered only on unstaged/untracked rows and always goes through a `ConfirmDialog` in `App`. Untracked rows also expose an "Ignore…" menu (GIT-97) that calls `addToGitignore`, refreshes the snapshot and shows a toast.
- `CommitComposer` (F): `{ stagedCount: number; identityOk: boolean; onCommit(summary:string, description:string):void }`
- `EmptyState`, `ErrorToasts`, `ShortcutsOverlay`, `useShortcuts` (F).

`App.tsx` (D) wires these together and is the only place that imports all components.

## Tests

- Unit tests live beside modules (`#[cfg(test)] mod tests`). Workers A/B/C each
  add tests for their own module using temp repos created with `git init` and
  helper functions in `git-core/tests/common/mod.rs` (owner: Worker G).
- Worker G owns `git-core/tests/integration.rs` + `git-core/tests/common/mod.rs`
  and the `tests/fixtures` builder script. It tests all 6 core scenarios from
  GIT-27 against real temporary repositories.
- Worker G also writes `docs/adr/0001-tech-stack.md` (GIT-6) and `README.md`.

## Force push and remote tag operations (GIT-89)

GIT-89 extends the remote sync contract above with safe history rewriting and
single-tag publish/delete. See the updated `git-core`, command and frontend
blocks in this section for the exact signatures and camelCase keys.

## Remote sync additions (GIT-50)

Backend support for Fetch / Pull / Push and their IPC surface. These extend the
contract above; all pre-existing commands and types are unchanged.

### `git-core/src/remotes.rs`

```rust
impl GitRepo {
    /// Legacy method form keeps its historical `--prune` behaviour: it
    /// delegates to `fetch_repo(path, Some(true))`.
    pub fn fetch(&self) -> Result<()>;
    /// Plain `git pull` (honours pull.ff / pull.rebase); requires an upstream
    /// and a real branch. Conflicts map to `GitErrorKind::Conflict`.
    pub fn pull(&self) -> Result<()>;
    /// `git push` when an upstream exists, otherwise `git push -u <remote> <branch>`
    /// against `origin` or the sole remote. Detached/unborn HEAD is rejected.
    /// Delegates to `push_repo(&PushOptions::default())`.
    pub fn push(&self) -> Result<()>;
    /// Same rules as `push`, with explicit options: `force_with_lease` adds
    /// `--force-with-lease` (never raw `--force`), `push_tags` adds `--tags`.
    pub fn push_repo(&self, options: &PushOptions) -> Result<()>;
    /// Publish one tag: `git push -- <remote> refs/tags/<name>`, returning
    /// git's combined output.
    pub fn push_tag(&self, remote: &str, tag_name: &str) -> Result<String>;
    /// Delete one remote tag: `git push -- <remote> :refs/tags/<name>`.
    pub fn delete_remote_tag(&self, remote: &str, tag_name: &str) -> Result<String>;
}

/// GIT-89: camelCase on the wire; absent fields keep historical defaults
/// (setUpstream defaults to true, the other two to false).
pub struct PushOptions {
    pub force_with_lease: bool, // forceWithLease
    pub set_upstream: bool,     // setUpstream
    pub push_tags: bool,        // pushTags
}

// GIT-91: explicit pull strategy. `None` == Default (plain `git pull`).
pub fn pull_repo(repo_path: &Path, strategy: Option<PullStrategy>) -> Result<OperationOutcome>;

#[serde(rename_all = "kebab-case")]
pub enum PullStrategy { Default, Merge, Rebase, FfOnly }
```

`PullStrategy` is deserialized strictly from its four kebab-case wire values
(`default` | `merge` | `rebase` | `ff-only`); user strings never become git
flags. It maps to no flag / `--no-rebase` / `--rebase` / `--ff-only`
respectively. Every pull runs with `GIT_TERMINAL_PROMPT=0` **and**
`GIT_EDITOR=true`, so a `--no-rebase` merge commit can never block on an
editor. A merge/rebase conflict is returned as
`OperationOutcome::Conflicts` (`{ type: 'conflicts', message }`) with the
operation state left in place for the existing Continue/Abort banner; other
failures remain `GitError`s.

## Remote management & fetch --prune (GIT-90)

Adds full remote administration and an opt-in prune. All commands pass values
as separate argv entries after `--` (never through a shell), inherit
`GIT_TERMINAL_PROMPT=0`, and reject empty/control-character/leading-dash names
and URLs. `user:pass@` is redacted from any returned error before a toast shows
it. `git-core/src/remotes.rs` exposes free functions taking `repo_path`:

```rust
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteInfo {
    pub name: String,       // -> name
    pub fetch_url: String,  // -> fetchUrl
    pub push_url: String,   // -> pushUrl
}

pub fn list_remotes(repo_path: &Path) -> Result<Vec<RemoteInfo>>;
pub fn add_remote(repo_path: &Path, name: &str, url: &str) -> Result<()>;
pub fn set_remote_url(repo_path: &Path, name: &str, url: &str, push_url: Option<&str>) -> Result<()>;
pub fn remove_remote(repo_path: &Path, name: &str) -> Result<()>;
pub fn set_branch_upstream(repo_path: &Path, branch: &str, upstream: Option<&str>) -> Result<()>;
pub fn fetch_repo(repo_path: &Path, prune: Option<bool>) -> Result<()>;
```

`git remote -v` prints a fetch and a push line per remote; `list_remotes` folds
them into one `RemoteInfo` each. `--prune` is only passed when `prune` is
`Some(true)`; plain fetch leaves stale remote-tracking refs in place.

Both hosts wrap `fetch_repo`, `add_remote`, `set_remote_url`, `remove_remote`
and `set_branch_upstream` in `blocking_with_clean` (listing is read-only and
uses the plain blocking pool). The UI exposes a Remote Manager modal (list,
add, edit URL, fetch & prune, confirmed remove), a Fetch split-button, branch
upstream actions and command-palette entries.

All git invocations inherit `GIT_TERMINAL_PROMPT=0` from the shared
`git-core/src/util.rs` command builder, so credential prompts can never hang
the desktop app. Remote failures (auth, unreachable host, no remote,
no upstream, non-fast-forward rejection) map to `GitErrorKind::Network` with
actionable messages; pull merge/rebase conflicts map to
`GitErrorKind::Conflict`. Unborn/detached HEAD maps to
`GitErrorKind::DetachedHead`.

### Tauri commands (`src-tauri/src/commands.rs`, registered in `src-tauri/src/lib.rs`)

```rust
async fn fetch_repo(path: String, prune: Option<bool>, state: State<_, WatcherState>) -> Result<()>;
async fn pull_remote(
    path: String,
    strategy: Option<PullStrategy>,
    state: State<_, WatcherState>,
) -> Result<OperationOutcome>;
async fn push_remote(
    path: String,
    options: Option<PushOptions>,
    state: State<_, WatcherState>,
) -> Result<()>;
async fn push_tag(
    path: String,
    remote: String,
    tag_name: String,
    state: State<_, WatcherState>,
) -> Result<String>;
async fn delete_remote_tag(
    path: String,
    remote: String,
    tag_name: String,
    state: State<_, WatcherState>,
) -> Result<String>;
// GIT-90
async fn list_remotes(path: String) -> Result<Vec<RemoteInfo>>;
async fn add_remote(path: String, name: String, url: String, state: State<_, WatcherState>) -> Result<()>;
async fn set_remote_url(path: String, name: String, url: String, push_url: Option<String>, state: State<_, WatcherState>) -> Result<()>;
async fn remove_remote(path: String, name: String, state: State<_, WatcherState>) -> Result<()>;
async fn set_branch_upstream(path: String, branch: String, upstream: Option<String>, state: State<_, WatcherState>) -> Result<()>;
```

Fetch, push and tag commands use `blocking_with_clean`: the network I/O runs on the blocking
pool and `WatcherState` is refreshed so the next external-change poll is not
confused by our own sync. `push_remote` returns `void` and the UI issues one scoped
snapshot refresh (GIT-63); the tag commands return git's output as a `string`. Pull uses
`blocking_with_clean_result` (GIT-91) so a merge/rebase conflict still refreshes the
baseline and returns an `OperationOutcome`; the UI refreshes the originating tab and
shows the operation banner immediately.

GIT-89 security rules: every mutating push command above (both hosts) validates
the remote (non-empty, no leading `-`, present in `git remote`) and every tag
name (`git check-ref-format refs/tags/<name>`, no leading `-`) before spawning
`git`. Explicit refspecs (`refs/tags/<name>` / `:refs/tags/<name>`) mean a tag
name shared with a branch can never delete a remote branch. All commands
inherit `GIT_TERMINAL_PROMPT=0`; raw `--force` is never emitted.

### Frontend (`ui/src/api.ts`)

```ts
fetchRepo(path: string, prune?: boolean): Promise<void> // invoke('fetch_repo', { path, prune })
pullRemote(path: string, strategy?: PullStrategy | null): Promise<OperationOutcome>
    // invoke('pull_remote', { path, strategy })
pushRepo(path: string, options?: PushOptions): Promise<void> // invoke('push_remote', { path, options }); pushRemote is a legacy alias
pushTag(path: string, remote: string, tagName: string): Promise<string>
deleteRemoteTag(path: string, remote: string, tagName: string): Promise<string>
// GIT-90
listRemotes(path: string): Promise<RemoteInfo[]>        // invoke('list_remotes', { path })
addRemote(path: string, name: string, url: string): Promise<void>
setRemoteUrl(path: string, name: string, url: string, pushUrl: string | null): Promise<void>
removeRemote(path: string, name: string): Promise<void>
setBranchUpstream(path: string, branch: string, upstream: string | null): Promise<void>
```

`PullStrategy` is a flat string parameter on all three surfaces (ui, Tauri and
git-rpc), never nested inside an `opts` object. `strategy: null` or an omitted
field means "Git config default".

### Pull strategy selector (GIT-91)

The TopBar Pull control is a split button. Its primary click invokes
`pullRemote(path, config.defaultPullStrategy)` with a tooltip naming the active
strategy (`Pull (Rebase)`); the caret menu offers `Pull (Merge)`,
`Pull (Rebase)`, `Pull (Fast-Forward Only)`, `Pull (Git Config Default)` and a
"Set as Default Strategy" item that persists the highlighted choice. Palette
commands `Pull (Merge)`, `Pull (Rebase)` and `Pull (Fast-Forward Only)` call the
same handler with an explicit strategy.

`AppConfig.defaultPullStrategy` is persisted with the other preferences through
`HostBridge.getStoredValue` / `setStoredValue` (`git.settings.config`) and is
validated against the four allowed values on every load, host event and write.
The VS Code extension contributes `gitClient.defaultPullStrategy`
(`default | merge | rebase | ff-only`, default `default`) and pushes it into the
webview's config event (`HostConfig.defaultPullStrategy`) on `ready` and on
setting changes; the webview keeps it in `setState` storage when the user
overrides the default in-app.

A pull returning `{ type: 'conflicts' }` triggers exactly one scoped refresh of
the originating tab, so `RepoSnapshot.operation` shows the in-progress
Continue/Abort banner and the conflicted files appear without another click.

## Dual-host architecture and JSON-RPC wire contract (GIT-53 / GIT-52)

### Two hosts, one core, one UI

```
   shared React UI (`ui/`)  ── HostBridge ──┬── Tauri `invoke` → `src-tauri` commands
                                            └── NDJSON stdio  → `git-rpc` binary
                                                          both → `git-core` → `git` CLI
```

- **`git-core`** is UI- and host-agnostic. It owns `GitRepo`, every view model,
  `GitError`, and — since GIT-53 — the shared watcher lifecycle
  (`git_core::WatcherState`, re-exported from `git-core/src/lib.rs`).
- **Desktop host:** `src-tauri` registers the 39 commands below with Tauri and
  manages one `git_core::WatcherState` via `State`. The UI calls them through
  `@tauri-apps/api/core`'s `invoke`.
- **VS Code host (planned):** a long-lived `git-rpc` process speaks the
  newline-delimited JSON-RPC protocol below over stdin/stdout. The extension
  embeds the *same* `ui/` build in a webview and supplies a `HostBridge` that
  forwards the UI's command calls (method + params) to `git-rpc`. It also owns
  one `git_core::WatcherState`.
- The UI never talks to Git or to either host directly. `ui/src/api.ts` remains
  the single set of command names and camelCase parameter keys; `HostBridge`
  only changes the transport underneath it.

Both hosts must refresh the shared watcher the same way: compute the repository
fingerprint **before** taking the state lock, then call
`WatcherState::observe(root, fingerprint)`. The policy is identical everywhere:
at most `MAX_WATCHERS = 32` entries, `WATCHER_TTL = 15 min`, least-recently-used
eviction at capacity, TTL eviction on access, and poison recovery via
`PoisonError::into_inner()` so one panicking worker cannot break future polls.

### Transport: newline-delimited JSON-RPC

`git-rpc` reads one UTF-8 JSON object per line from stdin and writes one JSON
object per line to stdout. The trailing `\n` is the only frame delimiter; there
is no `Content-Length` header and no batch array. stdout carries **only**
protocol messages — diagnostics go to stderr. Requests may be pipelined, and
responses may be written in a different order; clients correlate by `id`.

Request:

```json
{"id":1,"method":"open_repository","params":{"path":"..."}}
```

Success:

```json
{"id":1,"ok":true,"result":...}
```

Failure:

```json
{"id":1,"ok":false,"error":<GitError>}
```

Field rules:

- `id` — caller-generated JSON integer, echoed verbatim in the response. Match
  responses by `id`; do not assume in-order replies.
- `method` — the exact snake_case command name from the table below (the first
  argument passed to `invoke` in `ui/src/api.ts`). Names are **not** renamed
  between hosts.
- `params` — always an object whose keys are the **camelCase** keys used by
  `ui/src/api.ts`. The `git-rpc` dispatcher maps them onto the snake_case Rust
  parameters (e.g. `deleteRemote` → `delete_remote`). Nested `opts` objects use
  the camelCase fields in `ui/src/types.ts`: `CommitOptions` is
  `{ summary, description, amend? }` (`amend` defaults to `false`);
  `BranchOptions` is `{ name, startPoint, checkout }`; `CreateWorktreeOptions` is `{ targetPath, startPoint, newBranch, detach }`.
- `result` — the same serde model Tauri returns (`RepoSnapshot`, `FileDiff[]`,
  `RepoValidation`, `boolean`, `string` as listed), serialized camelCase.
- `error` — the exact `GitError` serialization from `git-core/src/error.rs`:

  ```json
  {"kind":"notARepository","message":"...","hint":"...","details":null,"friendly":"..."}
  ```

  `hint` and `details` are `string | null`. `kind` is one of `notARepository`,
  `invalidPath`, `gitCommand`, `io`, `missingIdentity`, `branchExists`,
  `branchNotFound`, `activeBranch`, `unmerged`, `conflict`, `detachedHead`,
  `nothingToCommit`, `network`, `other`. There is no separate error code field:
  `ok` is the discriminator and the whole `GitError` is preserved so the shared
  UI can render the same friendly message, hint, and expandable details in both
  hosts.

This is deliberately a small transport envelope, not the full JSON-RPC 2.0
spec: no `jsonrpc` version field, no `error.code`/`error.message` object, no
notifications, and no batch requests. See `docs/adr/0002-dual-host-vscode.md`
for the decision and rationale.

### Command registry (names and params from `ui/src/api.ts`)

| `method` | JS export (`ui/src/api.ts`) | `params` keys (camelCase) | `result` |
| --- | --- | --- | --- |
| `open_repository` | `openRepository` | `path`, `opts` (optional) | `RepoSnapshot` |
| `validate_path` | `validatePath` | `path` | `RepoValidation` |
| `clone_repository` | `cloneRepository` | `url`, `parentDir`, `folderName` (optional) | `string` |
| `init_repository` | `initRepository` | `targetDir`, `defaultBranch` (optional) | `string` |
| `get_snapshot` | `getSnapshot` | `path`, `opts` (optional) | `RepoSnapshot` |
| `get_status` | `getStatus` | `path` | `WorkingTreeStatus` |
| `check_external_changes` | `checkExternalChanges` | `path` | `boolean` |
| `get_commit_diff` | `getCommitDiff` | `path`, `hash`, `options` (optional) | `FileDiff[]` |
| `get_file_content_at_rev` | `getFileContentAtRev` | `path`, `rev`, `filePath` | `FileBlobContent` |
| `get_commit_files` | `getCommitFiles` | `path`, `hash` | `FileDiffSummary[]` |
| `get_commit_file_diff` | `getCommitFileDiff` | `path`, `hash`, `filePath`, `oldPath`, `options` (optional) | `FileDiff \| null` |
| `get_file_blame` | `getFileBlame` | `path`, `filePath`, `rev` | `BlameResult` |
| `get_file_history` | `getFileHistory` | `path`, `filePath`, `maxCount`, `skip` | `FileHistoryPage` |
| `get_file_diff_at_commit` | `getFileDiffAtCommit` | `path`, `oid`, `filePath` | `FileDiff` |
| `get_compare_files` | `getCompareFiles` | `path`, `base`, `target`, `threeDot` | `FileDiffSummary[]` |
| `get_compare_file_diff` | `getCompareFileDiff` | `path`, `base`, `target`, `threeDot`, `filePath`, `oldPath`, `options` (optional) | `FileDiff \| null` |
| `get_compare_diff` | `getCompareDiff` | `path`, `base`, `target`, `threeDot`, `options` (optional) | `FileDiff[]` |
| `get_working_diff` | `getWorkingDiff` | `path`, `staged`, `options` (optional) | `FileDiff[]` |
| `get_working_file_diff` | `getWorkingFileDiff` | `path`, `staged`, `filePath`, `oldPath`, `options` (optional) | `FileDiff \| null` |
| `get_history_page` | `getHistoryPage` | `path`, `opts` | `HistoryPage` |
| `get_commit_detail` | `getCommitDetail` | `path`, `hash` | `CommitSummary \| null` |
| `get_reflog` | `getReflog` | `path`, `maxCount` (optional) | `ReflogEntry[]` |
| `get_branch_delete_info` | `getBranchDeleteInfo` | `path`, `name` | `BranchDeleteInfo` |
| `checkout_branch` | `checkoutBranch` | `path`, `name` | `void` |
| `create_branch` | `createBranch` | `path`, `opts` | `void` |
| `checkout_commit` | `checkoutCommit` | `path`, `hash` | `void` |
| `create_tag` | `createTag` | `path`, `name`, `target`, `message` | `void` |
| `delete_tag` | `deleteTag` | `path`, `name` | `void` |
| `get_tag_details` | `getTagDetails` | `path`, `name` | `TagDetails` |
| `cherry_pick` | `cherryPick` | `path`, `hash` | `void` |
| `revert_commit` | `revertCommit` | `path`, `hash` | `void` |
| `reset_branch` | `resetBranch` | `path`, `hash`, `mode` | `void` |
| `squash_commits` | `squashCommits` | `path`, `oldestOid`, `message` | `string` |
| `create_fixup_commit` | `createFixupCommit` | `path`, `targetOid` | `string` |
| `delete_branch` | `deleteBranch` | `path`, `name`, `force`, `deleteRemote` | `void` |
| `merge_branch` | `mergeBranch` | `path`, `name`, `noFastForward` | `void` |
| `rebase_branch` | `rebaseBranch` | `path`, `onto` | `void` |
| `get_rebase_todo` | `getRebaseTodo` | `path`, `ontoOid` | `RebaseTodo` |
| `run_interactive_rebase` | `runInteractiveRebase` | `path`, `ontoOid`, `entries` | `OperationOutcome` |
| `rename_branch` | `renameBranch` | `path`, `oldName`, `newName` | `void` |
| `continue_operation` | `continueOperation` | `path` | `void` |
| `abort_operation` | `abortOperation` | `path` | `void` |
| `get_conflict_file` | `getConflictFile` | `path`, `filePath` | `ConflictFileContent` |
| `resolve_conflict_file` | `resolveConflictFile` | `path`, `filePath`, `resolution` | `void` |
| `fetch_repo` | `fetchRepo` | `path`, `prune` (optional) | `void` |
| `pull_remote` | `pullRemote` | `path`, `strategy` | `OperationOutcome` |
| `push_remote` | `pushRepo` | `path`, `options` (optional) | `void` |
| `push_tag` | `pushTag` | `path`, `remote`, `tagName` | `string` |
| `delete_remote_tag` | `deleteRemoteTag` | `path`, `remote`, `tagName` | `string` |
| `list_remotes` | `listRemotes` | `path` | `RemoteInfo[]` |
| `add_remote` | `addRemote` | `path`, `name`, `url` | `void` |
| `set_remote_url` | `setRemoteUrl` | `path`, `name`, `url`, `pushUrl` (optional) | `void` |
| `remove_remote` | `removeRemote` | `path`, `name` | `void` |
| `set_branch_upstream` | `setBranchUpstream` | `path`, `branch`, `upstream` (optional) | `void` |
| `stage_files` | `stageFiles` | `path`, `paths` | `WorkingTreeStatus` |
| `unstage_files` | `unstageFiles` | `path`, `paths` | `WorkingTreeStatus` |
| `discard_files` | `discardFiles` | `path`, `trackedPaths`, `untrackedPaths` | `WorkingTreeStatus` |
| `apply_working_patch` | `applyWorkingPatch` | `path`, `patch`, `target`, `reverse` | `WorkingTreeStatus` |
| `stage_all` | `stageAll` | `path` | `WorkingTreeStatus` |
| `unstage_all` | `unstageAll` | `path` | `WorkingTreeStatus` |
| `add_to_gitignore` | `addToGitignore` | `path`, `pattern` | `AddGitignoreResult` |
| `commit` | `commitChanges` | `path`, `opts` | `void` |
| `create_worktree` | `createWorktree` | `path`, `opts` | `string` |
| `remove_worktree` | `removeWorktree` | `path`, `worktreePath`, `force` | `void` |
| `lock_worktree` | `lockWorktree` | `path`, `worktreePath`, `reason` | `void` |
| `unlock_worktree` | `unlockWorktree` | `path`, `worktreePath` | `void` |
| `prune_worktrees` | `pruneWorktrees` | `path` | `void` |
| `list_submodules` | `listSubmodules` | `path` | `SubmoduleInfo[]` |
| `update_submodules` | `updateSubmodules` | `path`, `submodulePath` (optional), `init`, `recursive` | `string` |
| `stash_push` | `stashPush` | `path`, `message`, `includeUntracked` | `void` |
| `stash_apply` | `stashApply` | `path`, `reference` | `void` |
| `stash_pop` | `stashPop` | `path`, `reference` | `void` |
| `stash_drop` | `stashDrop` | `path`, `reference` | `void` |
| `head_label` | `headLabel` | `path` | `string` |
| `get_command_log` | `getCommandLog` | `repoPath` (optional), `limit` (optional) | `GitCommandLogEntry[]` |
| `clear_command_log` | `clearCommandLog` | (none) | `void` |
| `get_repo_commit_config` | `getRepoCommitConfig` | `path` | `RepoCommitConfig` |
| `set_repo_identity` | `setRepoIdentity` | `path`, `name`, `email` | `void` |
| `get_commit_signature` | `getCommitSignature` | `path`, `oid` | `CommitSignature` |

GIT-64 adds a lightweight summary model and three lazy diff paths. The UI opens
a commit with `getCommitFiles` (raw + numstat, no hunks), then loads each visible
patch with `getCommitFileDiff`; the Changes tab loads one file at a time with
`getWorkingFileDiff`. Both `filePath` and `oldPath` are literal pathspecs (the
latter is `null` except for renames), so names containing globs, colons, spaces
or leading dashes stay exact. The full `getCommitDiff` / `getWorkingDiff`
endpoints remain only for explicit "load all" actions and are capped at
`MAX_COMMIT_DIFF_LINES` in total.

### Diff viewer options and full-file view (GIT-88)

All six diff commands above accept an optional `options` object (absent/`null`
keeps the historical behaviour), so existing callers need no changes:

```ts
interface DiffOptions {
  ignoreWhitespace?: boolean | null; // pass -w (--ignore-all-space) when true
  contextLines?: number | null;      // pass -U<n>, clamped to 0..=10000 in Rust
}
```

The four commit/compare diff methods and the two working-tree diff methods have
`*_with_options` counterparts in `git-core/src/diff.rs` and `staging.rs`; the
old signatures delegate with `DiffOptions::default()`. Rust never receives a
raw user string for `-U`: the `u32` is clamped with `.min(10_000)` before the
flag is appended to the argv. When ignore-whitespace is active on the staging
diff the UI disables hunk/line stage & discard actions, since `-w` patches
cannot be reliably applied with `git apply --cached`.

`get_file_content_at_rev(path, rev, filePath)` serves the "View Full File"
toggle. The rev is trimmed, rejected when empty/leading-dash/NUL and resolved
with `rev-parse --verify --end-of-options <rev>^{commit}`; the path is a safe
repo-relative path (no absolute path, `..`, NUL, `.git` component or leading
dash). The blob is sized with `git cat-file -s <oid>:<path>` and capped at 2 MiB:
oversized blobs report their true `sizeBytes` with `truncated: true`, NUL bytes
set `isBinary: true`, and `content` is `null` for binary/oversized blobs.

```ts
interface FileBlobContent {
  path: string;
  rev: string;
  content: string | null;
  isBinary: boolean;
  truncated: boolean;
  sizeBytes: number;
}
```

```ts
interface FileDiffSummary {
  path: string;
  oldPath: string | null;
  status: FileStatus;
  additions: number;
  deletions: number;
  isBinary: boolean;
}
```

### Per-file history (GIT-86)

Two read-only commands add a dedicated file-history viewer. Both are implemented
in `git-core/src/history.rs` (free functions re-exported from `lib.rs`) and
wired identically through the Tauri command list and the `git-rpc` dispatcher:

```ts
getFileHistory(path, filePath, maxCount?, skip?): Promise<FileHistoryPage>
getFileDiffAtCommit(path, oid, filePath): Promise<FileDiff>
```

`getFileHistory` runs
`git --literal-pathspecs log --follow --name-status -z --max-count=<limit+1>
--skip=<skip> -- <file_path>` and parses the NUL-delimited name-status records.
The `filePath` is validated as a repo-relative path (no `..`, no leading `-`,
no NUL, no `.git` component), backslashes are normalized to `/`, and the global
`--literal-pathspecs` plus the `--` separator keep spaces, tabs, quotes and glob
characters literal. `%x1e`/`%x1f` bracket the commit metadata so a multi-word
subject cannot shift the following fields. One extra record answers `hasMore`
without a second walk; `maxCount` defaults to 50 and is clamped to 1..=5000.

Each `FileHistoryEntry` is camelCase (`oid`, `shortOid`, `summary`, `authorName`,
`authorEmail`, `timestamp` in milliseconds, `status` as `A`/`M`/`D`/`R`/`C`/`T`,
`pathAtCommit`, `previousPath`). `pathAtCommit` is the path the file had *at that
commit*: for a `git mv old.ts new.ts`, the rename entry has `pathAtCommit:
"new.ts"` and `previousPath: "old.ts"`, while older commits report
`pathAtCommit: "old.ts"`. The UI therefore fetches the patch with the path that
was current at the selected commit.

`getFileDiffAtCommit` verifies `oid` with
`git rev-parse --verify --end-of-options <oid>^{commit}`, validates `filePath`,
then runs `git show --format= --patch -M --root -- <file_path>` (with
`-c core.quotePath=false`, `--literal-pathspecs`, `--no-color` and
`--no-ext-diff`). `--root` includes root commits and the shared unified-diff
parser builds the same `FileDiff` model used by every other diff endpoint. An
untracked file yields an empty `FileHistoryPage` rather than an error, and the UI
shows “No commit history for this file yet”.

```ts
interface FileHistoryEntry {
  oid: string;
  shortOid: string;
  summary: string;
  authorName: string;
  authorEmail: string;
  timestamp: number;
  status: 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U';
  pathAtCommit: string;
  previousPath: string | null;
}
interface FileHistoryPage {
  entries: FileHistoryEntry[];
  hasMore: boolean;
}
```

`discardFiles(path, trackedPaths, untrackedPaths)` passes two flat string
arrays (not a nested `opts` object). `trackedPaths` entries are restored from
the index with literal pathspecs; `untrackedPaths` entries are re-checked as
`??` and only then removed, with strict repo-root containment. The UI's
`DiscardOptions` interface mirrors the pairing but is not a wire object.

`stashPush(path, message, includeUntracked)` sends `message` as `string | null`
(an empty/blank value means no `-m`); `includeUntracked` maps to Git's
`--include-untracked`. The three selection-based commands take a flat
`reference` string that must be exactly `stash@{<digits>}` — the backend never
forwards an unvalidated selector to Git. All four return `void`; like other
history/ref mutations they refresh `WatcherState` and are followed by one UI
`getSnapshot` refresh. Conflicting apply/pop returns `kind: "conflict"`.

Note the one intentional name mismatch: the Rust command and wire method are
`commit`, while the JS export is `commitChanges` to avoid shadowing. Unknown
methods, malformed lines, missing/invalid `params`, and duplicate in-flight
`id`s are protocol errors the host must report without terminating the process.

Adding a command means updating `ui/src/api.ts`, this registry, the Tauri
handler list, and the `git-rpc` dispatcher together — the wire contract is the
shared source of truth for both hosts.

### Git blame / annotate viewer (GIT-87)

`get_file_blame(path, filePath, rev)` is read-only on all three surfaces
(Tauri, `git-rpc`, and the shared UI). `filePath` is validated as a safe
repo-relative path (`/` separators, no `..`, NUL, leading `-` or `.git`
component) and passed as a literal pathspec after `--`. `rev` defaults to
`HEAD` when `null`/omitted; a non-null value may not start with `-` and is
peeled with `git rev-parse --verify --end-of-options <rev>^{commit}`. Blobs
larger than 1 MiB are flagged `truncated: true` and binary blobs (NUL byte in
the first 8 KiB, checked via `git cat-file`) are flagged `isBinary: true`; in
either case no `git blame` subprocess is started and `lines` is empty. A file
that does not exist at the revision returns a normal `GitError`.

The command runs `git --literal-pathspecs blame --porcelain <oid> -- <path>`.
Because `--porcelain` emits `author`, `author-mail`, `author-time` and `summary`
only the first time an OID appears, the parser caches that metadata per OID in
`commits`. Zero-OID (uncommitted) lines, if any, are labelled "Not Committed
Yet". `BlameResult` is camelCase on the wire:

```ts
interface BlameCommitMeta {
  author: string;
  authorEmail: string;
  authorTime: number;  // Unix ms
  summary: string;
}
interface BlameLine {
  lineNumber: number;
  oid: string;
  content: string;
}
interface BlameResult {
  path: string;
  rev: string;
  isBinary: boolean;
  truncated: boolean;
  commits: Record<string, BlameCommitMeta>; // deduplicated by full OID
  lines: BlameLine[];
}
```

The Rust models live in `git-core/src/blame.rs` (exported from `lib.rs`) with
`#[serde(rename_all = "camelCase")]`; `ui/src/types.ts` mirrors them verbatim.
The UI opens blame from the Inspector (at that commit's OID), the StagingPanel
(at `HEAD`) and the FullDiffModal header. Clicking a short SHA in the gutter
closes the modal and selects the full OID in the Timeline/Inspector.

### Commit-level actions (GIT-74)

Five mutations complement the Timeline's right-click commit menu. Every one
resolves `hash`/`target` to a full commit OID through `resolve_commit` (leading
dashes rejected, `rev-parse --verify --end-of-options`) before running git, so
a user-supplied revision can never become an option or an ambiguous path.
Tag names are validated with `git check-ref-format refs/tags/<name>` and may
not begin with `-`. Conflicts from cherry-pick/revert are mapped to
`GitErrorKind::Conflict` with resolution/abort instructions; merge commits get
an explicit "choose a parent with `-m`" message.

```rust
impl GitRepo {
    pub fn checkout_commit(&self, hash: &str) -> Result<()>;        // git checkout --detach <oid> --
    pub fn create_tag(&self, name: &str, target: &str,
                      message: Option<&str>) -> Result<()>;         // lightweight or -a -m annotated
    pub fn cherry_pick(&self, hash: &str) -> Result<()>;            // git cherry-pick <oid>
    pub fn revert_commit(&self, hash: &str) -> Result<()>;          // git revert --no-edit <oid>
    pub fn reset_branch(&self, hash: &str, mode: ResetMode) -> Result<()>;
    pub fn squash_commits(&self, oldest_oid: &str,
                          message: &str) -> Result<String>;        // reset --soft + commit -F -
    pub fn create_fixup_commit(&self, target_oid: &str) -> Result<String>; // commit --fixup=<oid>
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ResetMode { Soft, Mixed, Hard }  // "soft" | "mixed" | "hard"
```

`create_tag`'s `message` is sent explicitly (`null` for a lightweight tag) on
all three surfaces. `reset_branch` takes a flat `mode` string, not a nested
opts object. Those five commands run via `blocking_with_clean` on both hosts,
return `void`, and are followed by exactly one scoped UI `refreshTab`; the
destructive `checkout --detach` and `reset --hard` paths are confirmed in the
UI before the command is invoked.

### Tag management & annotated tag details (GIT-92)

`delete_tag(path, name)` and `get_tag_details(path, name)` extend the GIT-74 tag
support with a flat camelCase `name` on all three surfaces. Both validate the
name with `git check-ref-format refs/tags/<name>` and reject a leading dash, so
no user text can become a git option; `delete_tag` then runs `git tag -d -- <name>`
and returns `void`, while `get_tag_details` returns:

```ts
interface TagDetails {
  name: string;
  targetOid: string;       // peeled commit OID, or the object OID for lightweight tags
  isAnnotated: boolean;
  taggerName: string | null;
  taggerEmail: string | null;
  taggerDate: string | null;  // ISO 8601
  message: string | null;     // full multi-line body of an annotated tag
}
```

The Rust model lives in `git-core/src/model.rs` with
`#[serde(rename_all = "camelCase")]` and is mirrored verbatim in
`ui/src/types.ts`. `get_tag_details` uses one
`git for-each-ref --format=... refs/tags/<name>` call (unit/record separators
keep multi-line bodies parseable), distinguishes lightweight (`objecttype !=
"tag"`, all detail fields `null`) from annotated (`objecttype == "tag"`), and
reports tags whose target is not a commit without trying to peel them into one.

`delete_tag` is a ref mutation and runs through `WatcherState::blocking_with_clean`
in **both** hosts (`src-tauri/src/commands.rs`, `git-rpc/src/main.rs`); the UI
performs one scoped refresh after success. `get_tag_details` is read-only and
uses the plain blocking pool. Deletion is confirmed in the UI with the explicit
warning that the tag is **not** removed from remotes. Both methods are exported
from `git-core/src/lib.rs` via `pub mod commit` / `pub use model::*`.

### Git command log console (GIT-94)

`get_command_log(repoPath?, limit?)` and `clear_command_log()` expose a
process-global, in-memory ring buffer of completed `git` subprocesses. This is
**not** a repository mutation: no `GitRepo` is opened and **neither host touches
`WatcherState`** (`blocking` in Tauri, plain dispatch in `git-rpc`). The two
flat camelCase params are `repoPath` (optional repository filter,
`null`/omitted means all tabs) and `limit` (optional, clamped to 200). The
filter compares repository roots after stripping trailing separators and
folding Windows drive-letter case, exactly like the UI's `rootKey`, so a
trailing `/` never hides an entry. Entries are returned most recent first;
`clear_command_log` empties only the buffer and leaves ids monotonic.

`git-core/src/activity.rs` owns `Mutex<VecDeque<GitCommandLogEntry>>`, capped at
200 entries (`id`, `timestampMs`, `repoPath`, `args`, `exitCode`, `durationMs`,
`stdoutPreview`, `stderrPreview`, `isMutation`, plus an optional `ioError` when
the child could not be started — `exitCode` is then `-1` — all camelCase via
serde). The
central runner in `git-core/src/util.rs` calls `activity::record` **after** the
child has been waited on, so the lock is never held while spawning. Before an
entry is buffered, `scheme://user:pass@host` becomes `scheme://***@host` in
arguments, stdout and stderr, and each preview is truncated to 4 KiB on a
UTF-8 character boundary. `isMutation` is a subcommand heuristic (commit, push,
fetch, pull, reset, checkout, merge, rebase, tag, branch, stash, add, rm, ... vs
status/log/diff/show/blame/rev-parse/...); read-only forms of otherwise
mutating commands (`stash list`/`show`, `worktree list`, `remote`/`remote -v`/
`show`/`get-url`, `config --get*`/`--list`/one-key reads, list/query `branch`
and `tag`, `hash-object` without `-w`) are classified as reads so background
polls can be filtered out of the default "Mutations only" view.

The shared UI fetches all entries and filters "mutations only" and "current
repo only" client-side; `CommandLogDrawer` is closed by default and refreshes
while open after repo actions. Both hosts register the two commands in the
registry above.
### Clone and initialize repositories (GIT-96)

`clone_repository(url, parentDir, folderName?)` and
`init_repository(targetDir, defaultBranch?)` create a brand-new repository and
return its **canonical path** as a plain `string`. Both take flat camelCase
params on all three surfaces (Tauri camel-cases `parent_dir` / `folder_name` /
`target_dir` / `default_branch`), and neither opens a `GitRepo` nor refreshes
`WatcherState`: the repository is not watched yet, so the UI simply opens the
returned path in a tab (a new tab when one is already open, otherwise the
current empty tab) and the normal open path starts the watcher.

The implementation lives in `git-core/src/repository.rs` and is re-exported
from `lib.rs`. `clone_repository` validates the URL (non-empty, trimmed, no
leading `-`, no NUL/control characters, no case-insensitive `ext::`/`fd::`
transport), derives the folder name from the URL's final path segment when
omitted (trailing `/` and `.git` are stripped), and validates an explicit name
as exactly one safe component (no `/`, `\`, `..`, leading `-` or control
characters). It requires an existing parent directory and a target that is
absent or an empty directory, then runs `git clone -- <url> <target>` with no
shell and `GIT_TERMINAL_PROMPT=0`. `init_repository` requires an existing,
non-repository directory, validates an optional branch with
`git check-ref-format --branch`, and runs `git init -b <branch>`. Any URL echoed
in an error (message or details) is passed through the shared
`redact_credentials` helper so `user:pass@` never reaches a toast.

The EmptyState offers **Clone Repository…** and **Initialize Repository…**
beside Open Repository; the Command Palette offers **Clone Repository…** and
**Initialize New Repository…**. The clone dialog auto-derives an editable
folder name while the URL is typed, picks a parent directory through
`HostBridge.pickRepoDirectory()` (a thin alias of the shared native directory
picker on both hosts) with a manual path fallback, previews the full target path,
disables its submit button and shows "Cloning repository..." while in flight,
and redacts any credentials in displayed errors.

### Commit signing, identity and message guides (GIT-98)

`get_repo_commit_config(path)` returns the effective `user.name` / `user.email`
(local override or global/system fallback), `isLocalIdentity` (either field is
overridden in `--local` config), the UTF-8 content of `commit.template` read via
`git config --path commit.template` (capped at 64 KiB, `null` when missing or
unreadable — the file is never executed) and `gpgSignEnabled` from
`git config --bool commit.gpgsign`. The free function lives in
`git-core/src/commit.rs` and is re-exported by `lib.rs` alongside
`set_repo_identity(path, name, email)`.

`set_repo_identity` trims both fields, rejects blank values and any newline or
NUL, then writes only `git config --local user.name` / `user.email`. It is a
config mutation, so **both** hosts refresh `WatcherState` through
`blocking_with_clean`. The UI's identity pill opens an Edit Local Identity
popover that calls this command.

`get_commit_signature(path, oid)` validates/resolves the OID and runs
`git log -1 --format=%G?%x00%GS%x00%GK <oid>` with `GIT_TERMINAL_PROMPT=0`, so a
missing GPG agent or keyserver never blocks the webview. The `%G?` code maps to
`good` (`G`), `bad` (`B`), `untrusted` (`U`), `expired_key` (`X`),
`expired_sig` (`Y`), `revoked` (`R`), `no_key` (`E`), `unsigned` (`N`) (and
`unknown` for future codes); `%GS`/`%GK` become nullable `signer`/`keyId`. The
free function lives in `git-core/src/history.rs`. The Inspector renders a
signature badge next to the author unless the status is `unsigned`.

The UI also renders a 50-character subject counter (amber above 50, red above
72), a subtle 72-column guide in the monospace body textarea, and a Load
Template action (with one-time auto-prefill for an empty, non-amend composer).

### Submodule status & update actions (GIT-95)

`list_submodules(path)` and `update_submodules(path, submodulePath?, init,
recursive)` are flat camelCase commands on all three surfaces (Tauri,
`git-rpc` and the shared `ui/src/api.ts`). Both are implemented as free
functions in `git-core/src/submodules.rs` and re-exported from `lib.rs`; the
camelCase `SubmoduleInfo` model is mirrored field-for-field in
`ui/src/types.ts`.

`list_submodules` is read-only and refreshes **no** watcher baseline. When
`<repo>/.gitmodules` is absent it returns `Ok(vec![])` with zero git spawns, so
ordinary repositories pay nothing. Otherwise it runs a fixed argv
`git submodule status --recursive` (never a shell, `GIT_TERMINAL_PROMPT=0` come
from the shared command builder) and parses each
`[ -+U]<sha> <path> [(<describe>)]` line: `' '` → `clean`, `'-'` →
`uninitialized`, `'+'` → `modified` (HEAD differs from the superproject index),
`'U'` → `conflicted`. Each entry carries `path` (repo-relative POSIX),
`absPath` (resolved absolute path for the multi-tab "Open in New Tab" flow),
`oid`, `shortOid`, `describe`, `status` and an optional `url` read with
`git config --file .gitmodules --get submodule.<name>.url`.

`update_submodules` mutates submodule working trees, so **both** hosts wrap it
in `blocking_with_clean`. Its argv is built from literals:
`git submodule update [--init] [--recursive] [-- <path>]`. A supplied
`submodulePath` must be a safe repo-relative path (no `..`, no leading `-`, no
absolute path) and must exist in `.gitmodules`; the `--` separator keeps it
from ever being parsed as an option. `GIT_TERMINAL_PROMPT=0` makes an
auth-requiring update fail cleanly instead of hanging. The result is git's
stdout as a string.

```ts
type SubmoduleStatus = 'clean' | 'uninitialized' | 'modified' | 'conflicted';

interface SubmoduleInfo {
  path: string;        // repo-relative POSIX path
  absPath: string;     // resolved absolute path (open in a new tab)
  oid: string;         // full pinned OID
  shortOid: string;    // seven-character OID
  describe: string | null;
  status: SubmoduleStatus;
  url: string | null;
}
```

The Sidebar renders a collapsible Submodules section only for repositories
that have at least one submodule. Its header offers **Update All**
(`submodulePath: null`, `init: true`, `recursive: true`) with a loading spinner;
each row offers **Update** (one submodule) and **Open in New Tab** (through the
existing worktree/tab-open flow using `absPath`, disabled while uninitialized).
The Command Palette gains "Update Submodules (Init & Recursive)" only when the
current repository has submodules.

### Reflog viewer & commit recovery (GIT-93)

`get_reflog(path, maxCount?)` is a read-only command on all three surfaces
(Tauri `#[tauri::command]`, `git-rpc` dispatch and the shared UI `api.ts`). It
takes a flat camelCase `path` plus an optional `maxCount` (`absent`/`null` means
the backend default of 100, clamped to `1..=500`) and returns `ReflogEntry[]`.
The implementation lives in `git-core/src/reflog.rs` as a free function
re-exported from `lib.rs`; the camelCase `ReflogEntry` model lives in
`git-core/src/model.rs` and is mirrored in `ui/src/types.ts`.

The command runs a fixed argv — never a shell:
`git reflog show --date=iso-strict -n <limit> --format=%H%x00%h%x00%gd%x00%gs%x00%cd%x00%s HEAD`.
Six NUL-delimited fields (`oid`, `shortOid`, `selector`, `action`, `timestamp`,
`commitSubject`) keep commit subjects and reflog actions containing pipes, tabs
or other punctuation parseable. `--date=iso-strict` makes `timestamp` an ISO
8601 string and `%gd` the reflog selector (`HEAD@{...}`). An unborn HEAD (empty
repository) returns `Ok(vec![])`; a missing/invalid path returns a typed
`GitError`. No watcher baseline is refreshed because the read cannot mutate refs.

```ts
interface ReflogEntry {
  oid: string;          // full commit OID (recovery target)
  shortOid: string;     // git's %h abbreviation, copyable in the UI
  selector: string;     // HEAD@{...}
  action: string;       // e.g. `reset: moving to HEAD~1`, `commit: ...`
  timestamp: string;    // ISO-8601
  commitSubject: string;
}
```

The UI opens the modal from the Command Palette ("Open Reflog (Recover Commits)")
and a TopBar utility button. Rows are filterable by selector, action, short SHA
or commit subject. Recovery reuses existing validated commands so watcher
refreshes and confirmation guardrails apply: **Create Branch Here** opens the
`BranchNameDialog` with `startPoint = entry.oid`, **Cherry-Pick** calls
`cherryPick(path, entry.oid)`, and **Reset Here…** opens `ResetDialog` with
`hash = entry.oid` (Soft/Mixed/Hard confirmation).

### Add to .gitignore (GIT-97)

`add_to_gitignore(path, pattern)` is a mutating command on all three surfaces
with flat camelCase `path` / `pattern` params. It returns the camelCase
`AddGitignoreResult` model (`added`, `alreadyPresent`, `pattern`), defined in
`git-core/src/staging.rs`, re-exported from `lib.rs` and mirrored in
`ui/src/types.ts`. Both hosts run it through `WatcherState::blocking_with_clean`
so the ignored file leaves Untracked and `.gitignore` enters Modified on the
next refresh.

The core trims and validates the rule (non-empty, single line — CR/LF/NUL are
rejected) and normalises Windows backslashes to `/`. It resolves
`<repo>/.gitignore` from the canonical root and rejects a symlink that escapes
the repository. An exact rule already present (ignoring trailing whitespace) is
not duplicated: the result reports `alreadyPresent: true`, `added: false`.
Existing CRLF/LF style is preserved, a missing trailing newline is inserted
before appending, and the write is atomic (temp file in the repo root plus
rename). The UI offers three rules for an untracked path from
`gitignorePatterns.ts`: the exact path, a `*.ext` rule (only when an extension
exists) and the parent `dir/` rule (only when inside a subdirectory); dotfiles
like `.env` get no extension rule.

```ts
interface AddGitignoreResult {
  added: boolean;         // false when the rule was already present
  alreadyPresent: boolean;
  pattern: string;        // trimmed, slash-normalised rule
}
```

GIT-85 adds `squash_commits` (`path`, `oldestOid`, `message`) and
`create_fixup_commit` (`path`, `targetOid`). Their params are flat camelCase on
all three surfaces and both return the new commit OID as a `string`. Both run
via `blocking_with_clean` on both hosts. `squash_commits` refuses staged
changes, merge commits inside `oldestOid..HEAD`, a root `oldestOid` and a
non-ancestor/HEAD target before mutating; it feeds the message to
`git commit -F -` through stdin and rolls HEAD back to the original commit if
the commit fails. `create_fixup_commit` requires staged changes and runs
`git commit --fixup=<oid>` with `GIT_EDITOR=true` / `GIT_TERMINAL_PROMPT=0`.

### Webview ↔ extension messages (GIT-55)

`ui/src/host-vscode.ts` is the only webview code that talks to the extension.
It acquires the VS Code API once, posts messages, and correlates replies by an
integer `id`; replies may arrive out of order.

The webview announces readiness first: as soon as `host-vscode.ts` attaches its
`window` `message` listener it posts `{ type: 'ready' }` exactly once (one
announcement per `HostBridge` instance; the runtime `host` is a singleton). The
extension must wait for this handshake before pushing workspace folders or any
other unsolicited event — messages sent before the listener exists cannot be
received by a webview, and retry timers are not a substitute for the handshake.
Host events received before a listener subscribes are replayed by
`subscribeHostEvents`, so a listener registered after the folders arrive still
sees them.

| Direction | Message | Notes |
| --- | --- | --- |
| webview → extension | `{ type: 'ready' }` | Sent once when the message listener attaches; the extension may then push host events. No `id`, no reply. |
| webview → extension | `{ type: 'rpc', id, method, params }` | `method`/`params` are the registry entries above. |
| extension → webview | `{ type: 'rpcResult', id, ok, result }` or `{ type: 'rpcResult', id, ok: false, error }` | `error` is the exact `GitError` object, not a wrapper. |
| webview → extension | `{ type: 'openDirectoryDialog', id, title }` | Ask the extension to show a native folder picker. |
| extension → webview | `{ type: 'openDirectoryDialogResult', id, ok, path }` | `path: null` means cancelled; `ok: false` may carry `error`. |
| webview → extension | `{ type: 'openFileInEditor', repoPath, relativePath, line? }` | No reply required. |
| extension → webview | `{ type: 'hostEvent', event: { type: 'workspaceFolders', folders } }` | A bare `{ type: 'workspaceFolders', folders }` is also accepted. The store opens each folder in a tab and deduplicates replays. |
| extension → webview | `{ type: 'hostEvent', event: { type: 'config', config } }` | Pushed on `{ type: 'ready' }` and on `onDidChangeConfiguration`. Bare `{ type: 'config', config }` is also accepted. Replayed to late subscribers. |
| extension → webview | `{ type: 'hostEvent', event: { type: 'visibility', visible } }` | Pushed on `{ type: 'ready' }` and on `panel.onDidChangeViewState`. The store pauses polling while hidden. Replayed to late subscribers. |
| webview → extension | `{ type: 'openSettings' }` | Ask the extension to run `workbench.action.openSettings` for the `overlyCaffeinatedGit` section. No reply required. |

### GIT-65 lightweight configuration

The VS Code manifest contributes three settings under the `overlyCaffeinatedGit`
namespace; the shared UI reads the same values from Tauri host storage:

- `overlyCaffeinatedGit.pageSize` — `number`, default `1000`, range `100..5000`.
- `overlyCaffeinatedGit.pollIntervalSeconds` — `number`, default `5`, range
  `0..300`; `0` disables auto-refresh.
- `overlyCaffeinatedGit.defaultHistoryScope` — `"currentBranch"` or
  `"allBranches"`, default `"currentBranch"`. The wire/UI scope name for
  `"allBranches"` is `"allRefs"` (see `HistoryScope` above).

The config event's `config` object uses the setting keys directly:
`{ pageSize, pollIntervalSeconds, defaultHistoryScope }`. Tauri persists the
same preferences through `HostBridge.setStoredValue`, read back on startup.
Polling touches only the active tab, is suppressed while `document.hidden` or
the VS Code webview is hidden, and switching tabs runs a single
`check_external_changes` that reloads only when it reports a real change.
`RepoWatcher` caches its canonical root alongside the resolved git/common dirs
after the first fingerprint and uses a bounded fingerprint (no recursive
loose-ref reads), so steady-state polls spawn no `git rev-parse` subprocesses.
On `{ type: 'ready' }` the extension pushes `config` and `visibility` before
`workspaceFolders` (late subscribers get the same replay order), so auto-opened
workspace tabs use the configured page size/scope and never poll while hidden.

Webview persistence uses `vscode.getState()`/`setState()` (all UI keys live in
one state object) because `localStorage` is blocked in VS Code webviews. The
Tauri host instead uses `@tauri-apps/api/core` `invoke`, the dialog plugin and
`localStorage`; `ui/src/api.ts`, `App.tsx` and `store.tsx` see only the
`HostBridge` interface. `npm --prefix ui run build:vscode` aliases `./host` to
`host-vscode.ts` so no `@tauri-apps/*` code enters the webview bundle.

