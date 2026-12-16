//! `git-rpc` — a long-lived stdio bridge over [`git_core`] (GIT-54).
//!
//! One newline-delimited JSON request is read per stdin line. Requests are
//! dispatched onto a bounded pool of worker threads reading from a shared
//! channel, so a burst of input cannot spawn unlimited threads or git
//! subprocesses while a slow remote operation still never blocks a local one.
//! Each response is serialized to a complete line *before* taking the shared
//! stdout mutex; the lock covers only `write_all` + `flush`, so a large payload
//! never stalls another worker while it is being encoded. The command registry,
//! camelCase parameter keys, watcher lifecycle and error envelope are the ones
//! documented in `docs/CONTRACT.md` and implemented by `src-tauri/src/commands.rs`.

use std::any::Any;
use std::collections::HashSet;
use std::io::{self, BufRead, Write};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};

use serde::Serialize;
use serde_json::Value;

use git_core::{
    add_remote, fetch_repo, list_remotes, list_submodules, remove_remote, root_and_fingerprint,
    set_branch_upstream, set_remote_url, update_submodules, BranchOptions, CommitOptions,
    ConflictResolution, CreateWorktreeOptions, DiffOptions, GitError, GitErrorKind, GitRepo,
    HistoryOptions, PatchTarget, PullStrategy, PushOptions, RebasePlanEntry, RepoWatcher, ResetMode,
    Result, SnapshotOptions, WatcherState,
};

/// Removes an id from the in-flight set when a worker finishes (or panics), so
/// a client may reuse an id after its previous response has been emitted.
struct InFlightGuard {
    ids: Arc<Mutex<HashSet<String>>>,
    key: String,
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        lock(&self.ids).remove(&self.key);
    }
}

/// Recover from a poisoned lock instead of taking down the whole daemon.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn protocol_error(message: impl Into<String>) -> GitError {
    GitError::new(GitErrorKind::Other, message)
}

/// Immediate (reader-thread) protocol errors also use the typed envelope.
fn protocol_error_line(id: &Value, message: impl Into<String>) -> String {
    serialize_error(id, &protocol_error(message))
}

/// Typed wire envelopes. Serializing these directly avoids building a second
/// `serde_json::Value` tree for the envelope: the result (already a `Value`
/// from `dispatch`) is streamed straight into the final line.
#[derive(Serialize)]
struct RpcOk<'a> {
    id: &'a Value,
    ok: bool,
    result: &'a Value,
}

#[derive(Serialize)]
struct RpcErr<'a> {
    id: &'a Value,
    ok: bool,
    error: &'a GitError,
}

/// Last-resort frame if even the typed envelope cannot be serialized. These
/// types are infallible in practice; this only keeps stdout protocol-valid.
fn serialization_fallback(id: &Value, err: serde_json::Error) -> String {
    let fallback = GitError::with_details(
        GitErrorKind::Other,
        "Could not serialize response",
        err.to_string(),
    );
    serde_json::to_string(&RpcErr {
        id,
        ok: false,
        error: &fallback,
    })
    .unwrap_or_else(|_| {
        r#"{"id":null,"ok":false,"error":{"kind":"other","message":"Could not serialize response"}}"#
            .to_string()
    })
}

/// Encode a complete response line *outside* any lock.
fn serialize_ok(id: &Value, result: &Value) -> String {
    serde_json::to_string(&RpcOk {
        id,
        ok: true,
        result,
    })
    .unwrap_or_else(|err| serialization_fallback(id, err))
}

fn serialize_error(id: &Value, error: &GitError) -> String {
    serde_json::to_string(&RpcErr {
        id,
        ok: false,
        error,
    })
    .unwrap_or_else(|err| serialization_fallback(id, err))
}

/// Write exactly one pre-serialized JSON line. The lock covers the write *and*
/// the flush, so concurrently finishing requests cannot interleave their bytes,
/// but no encoding work happens while the lock is held.
fn write_response<W: Write>(stdout: &Arc<Mutex<W>>, line: &str) {
    let mut frame = String::with_capacity(line.len() + 1);
    frame.push_str(line);
    frame.push('\n');
    let mut stdout = lock(stdout);
    if stdout
        .write_all(frame.as_bytes())
        .and_then(|_| stdout.flush())
        .is_err()
    {
        eprintln!("git-rpc: could not write response (stdout closed?)");
    }
}

/// A queued request ready for a worker. The `guard` keeps its id reserved from
/// the moment [`prepare`] accepts the line until the worker has finished with
/// it, so a duplicate id cannot slip in while the job sits in the queue.
struct Job {
    id: Value,
    method: String,
    params: serde_json::Map<String, Value>,
    guard: InFlightGuard,
}

/// Shared receiver for the bounded worker pool. `mpsc::Receiver` is not
/// `Clone`, so workers take turns locking it around a blocking `recv`.
type JobReceiver = Arc<Mutex<mpsc::Receiver<Job>>>;

/// Number of concurrent requests the daemon services at once. Extra requests
/// queue in the channel instead of spawning more OS threads (and git
/// subprocesses) without bound.
///
/// Six (up from four) leaves spare capacity for quick interactive calls such
/// as `check_external_changes` / `get_commit_detail` while a few heavy
/// snapshot or diff requests are in flight. It is deliberately modest and
/// fixed: each worker may spawn git subprocesses, so sizing it to every CPU on
/// a large machine would multiply that load without helping interactive latency.
const WORKER_COUNT: usize = 6;

/// Pull a human-readable message out of a panic payload.
fn panic_payload(payload: &dyn Any) -> String {
    if let Some(message) = payload.downcast_ref::<&str>() {
        (*message).to_owned()
    } else if let Some(message) = payload.downcast_ref::<String>() {
        message.clone()
    } else {
        "non-string panic payload".to_owned()
    }
}

/// Process one job. `dispatch` runs under `catch_unwind` so a panicking worker
/// still emits an error response for its id instead of hanging the client
/// forever. The response is built *before* the in-flight id is released, and
/// the id is released *before* the response line is written, so a client that
/// reads the response and immediately reuses the id cannot hit a spurious
/// duplicate-in-flight error.
fn handle_job<F, W>(job: Job, dispatch_fn: &F, stdout: &Arc<Mutex<W>>)
where
    F: Fn(&str, &serde_json::Map<String, Value>) -> Result<Value> + ?Sized,
    W: Write,
{
    let Job {
        id,
        method,
        params,
        guard,
    } = job;
    // Serialize the envelope here, outside the stdout lock: a multi-megabyte
    // diff or snapshot cannot hold up other workers' writes while encoding.
    let response = match catch_unwind(AssertUnwindSafe(|| dispatch_fn(&method, &params))) {
        Ok(Ok(result)) => serialize_ok(&id, &result),
        Ok(Err(err)) => serialize_error(&id, &err),
        Err(panic) => {
            let message = panic_payload(panic.as_ref());
            eprintln!("git-rpc: request {id} panicked: {message}");
            serialize_error(
                &id,
                &GitError::new(
                    GitErrorKind::Other,
                    format!("Worker panicked while handling request: {message}"),
                ),
            )
        }
    };
    // The response line is fully built at this point; drop the guard before it
    // becomes visible to the client so the id is already reusable.
    drop(guard);
    write_response(stdout, &response);
}

/// Worker loop: drain jobs until the sender is dropped and the channel is
/// empty, then exit. The receiver lock is held only while waiting for the next
/// job, so different workers process different requests concurrently.
fn worker_loop<F, W>(receiver: JobReceiver, stdout: Arc<Mutex<W>>, dispatch_fn: &F)
where
    F: Fn(&str, &serde_json::Map<String, Value>) -> Result<Value> + ?Sized,
    W: Write,
{
    while let Ok(job) = {
        let rx = lock(&receiver);
        rx.recv()
    } {
        handle_job(job, dispatch_fn, &stdout);
    }
}

/// Spawn `count` workers sharing one receiver. All workers exit once every
/// sender is dropped and the queued jobs have been drained.
fn spawn_workers<F, W>(
    count: usize,
    receiver: JobReceiver,
    stdout: Arc<Mutex<W>>,
    dispatch_fn: Arc<F>,
) -> Vec<JoinHandle<()>>
where
    F: Fn(&str, &serde_json::Map<String, Value>) -> Result<Value> + Send + Sync + ?Sized + 'static,
    W: Write + Send + 'static,
{
    (0..count)
        .map(|_| {
            let receiver = Arc::clone(&receiver);
            let stdout = Arc::clone(&stdout);
            let dispatch_fn = Arc::clone(&dispatch_fn);
            thread::spawn(move || worker_loop(receiver, stdout, dispatch_fn.as_ref()))
        })
        .collect()
}

/// A parsed request: either an immediate (pre-serialized) protocol error or
/// work for a thread. Keeping the line a `String` means the reader thread never
/// allocates an envelope `Value` either.
enum Prepared {
    Respond(String),
    Dispatch {
        id: Value,
        method: String,
        params: serde_json::Map<String, Value>,
        guard: InFlightGuard,
    },
}

/// Parse and validate the envelope on the reader thread. All heavy work is
/// left to [`dispatch`] on a worker.
fn prepare(line: &str, in_flight: &Arc<Mutex<HashSet<String>>>) -> Prepared {
    let value: Value = match serde_json::from_str(line) {
        Ok(value) => value,
        Err(err) => {
            eprintln!("git-rpc: malformed JSON request: {err}");
            return Prepared::Respond(serialize_error(
                &Value::Null,
                &GitError::with_details(
                    GitErrorKind::Other,
                    "Malformed JSON request",
                    err.to_string(),
                ),
            ));
        }
    };

    let Some(object) = value.as_object() else {
        return Prepared::Respond(protocol_error_line(
            &Value::Null,
            "Request must be a JSON object",
        ));
    };

    let id = match object.get("id") {
        Some(id @ (Value::Number(_) | Value::String(_))) => id.clone(),
        Some(raw) => {
            return Prepared::Respond(protocol_error_line(raw, "'id' must be a number or string"))
        }
        None => {
            return Prepared::Respond(protocol_error_line(
                &Value::Null,
                "Missing required field 'id'",
            ))
        }
    };

    let method = match object.get("method").and_then(Value::as_str) {
        Some(method) => method.to_string(),
        None => {
            return Prepared::Respond(protocol_error_line(
                &id,
                "Missing or invalid field 'method' (expected a string)",
            ))
        }
    };

    let params = match object.get("params").and_then(Value::as_object) {
        Some(params) => params.clone(),
        None => {
            return Prepared::Respond(protocol_error_line(
                &id,
                "Missing or invalid field 'params' (expected an object)",
            ))
        }
    };

    let key = id.to_string();
    {
        let mut ids = lock(in_flight);
        if !ids.insert(key.clone()) {
            return Prepared::Respond(protocol_error_line(&id, "Duplicate in-flight request id"));
        }
    }

    Prepared::Dispatch {
        id,
        method,
        params,
        guard: InFlightGuard {
            ids: Arc::clone(in_flight),
            key,
        },
    }
}

/// Mirror of `blocking_with_clean` in `src-tauri/src/commands.rs`: run the
/// operation, then record a fresh watcher baseline (best effort) computed
/// while no state lock is held.
fn blocking_with_clean<T, F>(watchers: &WatcherState, func: F) -> Result<T>
where
    F: FnOnce() -> Result<(PathBuf, T)>,
{
    let (root, value) = func()?;
    if let Ok(fingerprint) = RepoWatcher::new(&root).fingerprint() {
        watchers.observe(&root, fingerprint);
    }
    Ok(value)
}

/// Mirror of `blocking_with_clean_result` in `src-tauri/src/commands.rs`:
/// refresh the watcher baseline even when the captured operation failed with a
/// conflict, then return that operation's result (GIT-76).
fn blocking_with_clean_result<T, F>(watchers: &WatcherState, func: F) -> Result<T>
where
    F: FnOnce() -> Result<(PathBuf, Result<T>)>,
{
    let (root, result) = func()?;
    if let Ok(fingerprint) = RepoWatcher::new(&root).fingerprint() {
        watchers.observe(&root, fingerprint);
    }
    result
}

fn to_value<T: Serialize>(value: T) -> Result<Value> {
    serde_json::to_value(value).map_err(|err| {
        GitError::with_details(
            GitErrorKind::Other,
            "Could not serialize result",
            err.to_string(),
        )
    })
}

fn param_string(params: &serde_json::Map<String, Value>, key: &str) -> Result<String> {
    match params.get(key) {
        Some(Value::String(value)) => Ok(value.clone()),
        Some(_) => Err(protocol_error(format!(
            "Parameter '{key}' must be a string"
        ))),
        None => Err(protocol_error(format!("Missing required parameter '{key}'"))),
    }
}

fn param_bool(params: &serde_json::Map<String, Value>, key: &str) -> Result<bool> {
    match params.get(key) {
        Some(Value::Bool(value)) => Ok(*value),
        Some(_) => Err(protocol_error(format!(
            "Parameter '{key}' must be a boolean"
        ))),
        None => Err(protocol_error(format!("Missing required parameter '{key}'"))),
    }
}

fn param_strings(params: &serde_json::Map<String, Value>, key: &str) -> Result<Vec<String>> {
    match params.get(key) {
        Some(Value::Array(values)) => values
            .iter()
            .map(|value| {
                value
                    .as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| protocol_error(format!("Parameter '{key}' must be an array of strings")))
            })
            .collect(),
        Some(_) => Err(protocol_error(format!(
            "Parameter '{key}' must be an array of strings"
        ))),
        None => Err(protocol_error(format!("Missing required parameter '{key}'"))),
    }
}

fn param_value<T: serde::de::DeserializeOwned>(
    params: &serde_json::Map<String, Value>,
    key: &str,
) -> Result<T> {
    match params.get(key) {
        Some(value) => serde_json::from_value(value.clone()).map_err(|err| {
            GitError::with_details(
                GitErrorKind::Other,
                format!("Invalid parameter '{key}'"),
                err.to_string(),
            )
        }),
        None => Err(protocol_error(format!("Missing required parameter '{key}'"))),
    }
}

/// Like `param_value`, but an absent or explicit `null` means "use defaults".
fn param_opt_value<T: serde::de::DeserializeOwned>(
    params: &serde_json::Map<String, Value>,
    key: &str,
) -> Result<Option<T>> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => serde_json::from_value(value.clone())
            .map(Some)
            .map_err(|err| {
                GitError::with_details(
                    GitErrorKind::Other,
                    format!("Invalid parameter '{key}'"),
                    err.to_string(),
                )
            }),
    }
}

/// The canonical command registry. Method names and params are taken verbatim
/// from `ui/src/api.ts` / `docs/CONTRACT.md`; results match the Tauri commands.
fn dispatch(method: &str, params: &serde_json::Map<String, Value>, watchers: &WatcherState) -> Result<Value> {
    match method {
        "open_repository" | "get_snapshot" => {
            let path = param_string(params, "path")?;
            let opts = param_opt_value::<SnapshotOptions>(params, "opts")?;
            let snapshot = blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                let snapshot = match &opts {
                    Some(opts) => repo.snapshot_with_options(opts)?,
                    None => repo.snapshot()?,
                };
                Ok((repo.root().to_path_buf(), snapshot))
            })?;
            to_value(snapshot)
        }
        "get_status" => {
            let path = param_string(params, "path")?;
            to_value(GitRepo::open(&path)?.get_status()?)
        }
        "validate_path" => {
            let path = param_string(params, "path")?;
            to_value(GitRepo::validate(&path))
        }
        // GIT-96: clone/init build brand-new repositories. No `GitRepo` is
        // opened and no watcher baseline is taken; the returned canonical path
        // is opened by the UI, which starts a watcher as usual.
        "clone_repository" => {
            let url = param_string(params, "url")?;
            let parent_dir = param_string(params, "parentDir")?;
            let folder_name = param_opt_value::<String>(params, "folderName")?;
            to_value(git_core::clone_repository(
                &url,
                Path::new(&parent_dir),
                folder_name,
            )?)
        }
        "init_repository" => {
            let target_dir = param_string(params, "targetDir")?;
            let default_branch = param_opt_value::<String>(params, "defaultBranch")?;
            to_value(git_core::init_repository(
                Path::new(&target_dir),
                default_branch,
            )?)
        }
        "check_external_changes" => {
            let path = param_string(params, "path")?;
            // The cached helper resolves the root only on a miss, so repeated
            // polls spawn no `git rev-parse` subprocesses.
            let (root, current) = root_and_fingerprint(Path::new(&path))?;
            to_value(watchers.observe(&root, current))
        }
        "get_commit_diff" => {
            let path = param_string(params, "path")?;
            let hash = param_string(params, "hash")?;
            let options = param_opt_value::<DiffOptions>(params, "options")?.unwrap_or_default();
            to_value(GitRepo::open(&path)?.commit_diff_with_options(&hash, &options)?)
        }
        "get_file_content_at_rev" => {
            let path = param_string(params, "path")?;
            let rev = param_string(params, "rev")?;
            let file_path = param_string(params, "filePath")?;
            to_value(GitRepo::open(&path)?.get_file_content_at_rev(&rev, &file_path)?)
        }
        "get_commit_files" => {
            let path = param_string(params, "path")?;
            let hash = param_string(params, "hash")?;
            to_value(GitRepo::open(&path)?.commit_files(&hash)?)
        }
        "get_commit_file_diff" => {
            let path = param_string(params, "path")?;
            let hash = param_string(params, "hash")?;
            let file_path = param_string(params, "filePath")?;
            let old_path = param_opt_value::<String>(params, "oldPath")?;
            let options = param_opt_value::<DiffOptions>(params, "options")?.unwrap_or_default();
            to_value(GitRepo::open(&path)?.commit_file_diff_with_options(
                &hash,
                &file_path,
                old_path.as_deref(),
                &options,
            )?)
        }
        // GIT-86: per-file history is a pure read, so it needs no watcher refresh.
        // `maxCount`/`skip` are optional: absent or null means "use defaults".
        "get_file_history" => {
            let path = param_string(params, "path")?;
            let file_path = param_string(params, "filePath")?;
            let max_count = param_opt_value::<usize>(params, "maxCount")?;
            let skip = param_opt_value::<usize>(params, "skip")?;
            to_value(git_core::get_file_history(
                Path::new(&path),
                &file_path,
                max_count,
                skip,
            )?)
        }
        "get_file_diff_at_commit" => {
            let path = param_string(params, "path")?;
            let oid = param_string(params, "oid")?;
            let file_path = param_string(params, "filePath")?;
            to_value(git_core::get_file_diff_at_commit(
                Path::new(&path),
                &oid,
                &file_path,
            )?)
        }
        "get_file_blame" => {
            let path = param_string(params, "path")?;
            let file_path = param_string(params, "filePath")?;
            let rev = param_opt_value::<String>(params, "rev")?;
            to_value(git_core::get_file_blame(Path::new(&path), &file_path, rev)?)
        }
        "get_compare_files" => {
            let path = param_string(params, "path")?;
            let base = param_string(params, "base")?;
            let target = param_string(params, "target")?;
            let three_dot = param_bool(params, "threeDot")?;
            to_value(GitRepo::open(&path)?.get_compare_files(&base, &target, three_dot)?)
        }
        "get_compare_file_diff" => {
            let path = param_string(params, "path")?;
            let base = param_string(params, "base")?;
            let target = param_string(params, "target")?;
            let three_dot = param_bool(params, "threeDot")?;
            let file_path = param_string(params, "filePath")?;
            let old_path = param_opt_value::<String>(params, "oldPath")?;
            let options = param_opt_value::<DiffOptions>(params, "options")?.unwrap_or_default();
            to_value(GitRepo::open(&path)?.get_compare_file_diff_with_options(
                &base,
                &target,
                three_dot,
                &file_path,
                old_path.as_deref(),
                &options,
            )?)
        }
        "get_compare_diff" => {
            let path = param_string(params, "path")?;
            let base = param_string(params, "base")?;
            let target = param_string(params, "target")?;
            let three_dot = param_bool(params, "threeDot")?;
            let options = param_opt_value::<DiffOptions>(params, "options")?.unwrap_or_default();
            to_value(GitRepo::open(&path)?.get_compare_diff_with_options(
                &base, &target, three_dot, &options,
            )?)
        }
        "get_working_diff" => {
            let path = param_string(params, "path")?;
            let staged = param_bool(params, "staged")?;
            let options = param_opt_value::<DiffOptions>(params, "options")?.unwrap_or_default();
            to_value(GitRepo::open(&path)?.working_diff_with_options(staged, &options)?)
        }
        "get_working_file_diff" => {
            let path = param_string(params, "path")?;
            let staged = param_bool(params, "staged")?;
            let file_path = param_string(params, "filePath")?;
            let old_path = param_opt_value::<String>(params, "oldPath")?;
            let options = param_opt_value::<DiffOptions>(params, "options")?.unwrap_or_default();
            to_value(GitRepo::open(&path)?.working_file_diff_with_options(
                staged,
                &file_path,
                old_path.as_deref(),
                &options,
            )?)
        }
        "get_history_page" => {
            let path = param_string(params, "path")?;
            let opts = param_value::<HistoryOptions>(params, "opts")?;
            to_value(GitRepo::open(&path)?.walk_history_page(&opts)?)
        }
        "get_commit_detail" => {
            let path = param_string(params, "path")?;
            let hash = param_string(params, "hash")?;
            to_value(GitRepo::open(&path)?.commit_detail(&hash)?)
        }
        // GIT-93: reflog reading is pure; `maxCount` is optional (absent/null
        // means the Rust default of 100, clamped to 1..=500).
        "get_reflog" => {
            let path = param_string(params, "path")?;
            let max_count = param_opt_value::<usize>(params, "maxCount")?;
            to_value(git_core::get_reflog(Path::new(&path), max_count)?)
        }
        "get_branch_delete_info" => {
            let path = param_string(params, "path")?;
            let name = param_string(params, "name")?;
            to_value(GitRepo::open(&path)?.branch_delete_info(&name)?)
        }
        "checkout_branch" => {
            let path = param_string(params, "path")?;
            let name = param_string(params, "name")?;
            blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                repo.checkout_branch(&name)?;
                Ok((repo.root().to_path_buf(), ()))
            })?;
            // One scoped refresh happens in the UI after this succeeds.
            to_value(())
        }
        "create_branch" => {
            let path = param_string(params, "path")?;
            let opts = param_value::<BranchOptions>(params, "opts")?;
            blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                repo.create_branch(&opts)?;
                Ok((repo.root().to_path_buf(), ()))
            })?;
            to_value(())
        }
        "delete_branch" => {
            let path = param_string(params, "path")?;
            let name = param_string(params, "name")?;
            let force = param_bool(params, "force")?;
            let delete_remote = param_bool(params, "deleteRemote")?;
            blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                repo.delete_branch(&name, force, delete_remote)?;
                Ok((repo.root().to_path_buf(), ()))
            })?;
            to_value(())
        }
        // GIT-76: branch integration and conflict recovery. The operation
        // result is captured inside blocking_with_clean_result so the watcher
        // baseline is refreshed even when the operation stops at a conflict.
        "merge_branch" => {
            let path = param_string(params, "path")?;
            let name = param_string(params, "name")?;
            let no_fast_forward = param_bool(params, "noFastForward")?;
            blocking_with_clean_result(watchers, || {
                let repo = GitRepo::open(&path)?;
                let result = repo.merge_branch(&name, no_fast_forward);
                Ok((repo.root().to_path_buf(), result))
            })?;
            to_value(())
        }
        "rebase_branch" => {
            let path = param_string(params, "path")?;
            let onto = param_string(params, "onto")?;
            blocking_with_clean_result(watchers, || {
                let repo = GitRepo::open(&path)?;
                let result = repo.rebase_branch(&onto);
                Ok((repo.root().to_path_buf(), result))
            })?;
            to_value(())
        }
        // GIT-84: the todo read is pure; applying a plan refreshes the
        // watcher baseline even when rebase stops at a conflict or `edit`.
        "get_rebase_todo" => {
            let path = param_string(params, "path")?;
            let onto_oid = param_string(params, "ontoOid")?;
            to_value(GitRepo::open(&path)?.get_rebase_todo(&onto_oid)?)
        }
        "run_interactive_rebase" => {
            let path = param_string(params, "path")?;
            let onto_oid = param_string(params, "ontoOid")?;
            let entries: Vec<RebasePlanEntry> = param_value(params, "entries")?;
            let outcome = blocking_with_clean_result(watchers, || {
                let repo = GitRepo::open(&path)?;
                let result = repo.run_interactive_rebase(&onto_oid, entries);
                Ok((repo.root().to_path_buf(), result))
            })?;
            to_value(outcome)
        }
        "rename_branch" => {
            let path = param_string(params, "path")?;
            let old_name = param_string(params, "oldName")?;
            let new_name = param_string(params, "newName")?;
            blocking_with_clean_result(watchers, || {
                let repo = GitRepo::open(&path)?;
                let result = repo.rename_branch(&old_name, &new_name);
                Ok((repo.root().to_path_buf(), result))
            })?;
            to_value(())
        }
        "continue_operation" | "abort_operation" => {
            let path = param_string(params, "path")?;
            let continuing = method == "continue_operation";
            blocking_with_clean_result(watchers, || {
                let repo = GitRepo::open(&path)?;
                let result = if continuing {
                    repo.continue_operation()
                } else {
                    repo.abort_operation()
                };
                Ok((repo.root().to_path_buf(), result))
            })?;
            to_value(())
        }
        /* GIT-83: conflict reading is a plain lookup; resolution is a mutation
         * and therefore refreshes WatcherState through blocking_with_clean. */
        "get_conflict_file" => {
            let path = param_string(params, "path")?;
            let file_path = param_string(params, "filePath")?;
            to_value(git_core::get_conflict_file(Path::new(&path), &file_path)?)
        }
        "resolve_conflict_file" => {
            let path = param_string(params, "path")?;
            let file_path = param_string(params, "filePath")?;
            let resolution = param_value::<ConflictResolution>(params, "resolution")?;
            blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                repo.resolve_conflict_file(&file_path, resolution)?;
                Ok((repo.root().to_path_buf(), ()))
            })?;
            to_value(())
        }
        /* GIT-74: commit-level history actions. Each mutates refs/worktree,
         * refreshes the watcher through `blocking_with_clean`, and returns void
         * so the UI owns the single scoped snapshot refresh. */
        "checkout_commit" => {
            let path = param_string(params, "path")?;
            let hash = param_string(params, "hash")?;
            blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                repo.checkout_commit(&hash)?;
                Ok((repo.root().to_path_buf(), ()))
            })?;
            to_value(())
        }
        "create_tag" => {
            let path = param_string(params, "path")?;
            let name = param_string(params, "name")?;
            let target = param_string(params, "target")?;
            let message = param_opt_value::<String>(params, "message")?;
            blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                repo.create_tag(&name, &target, message.as_deref())?;
                Ok((repo.root().to_path_buf(), ()))
            })?;
            to_value(())
        }
        /* GIT-92: deleting a local tag refreshes WatcherState just like the
         * other ref mutations; reading its details is a plain lookup. */
        "delete_tag" => {
            let path = param_string(params, "path")?;
            let name = param_string(params, "name")?;
            blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                repo.delete_tag(&name)?;
                Ok((repo.root().to_path_buf(), ()))
            })?;
            to_value(())
        }
        "get_tag_details" => {
            let path = param_string(params, "path")?;
            let name = param_string(params, "name")?;
            to_value(GitRepo::open(&path)?.get_tag_details(&name)?)
        }
        "cherry_pick" => {
            let path = param_string(params, "path")?;
            let hash = param_string(params, "hash")?;
            blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                repo.cherry_pick(&hash)?;
                Ok((repo.root().to_path_buf(), ()))
            })?;
            to_value(())
        }
        "revert_commit" => {
            let path = param_string(params, "path")?;
            let hash = param_string(params, "hash")?;
            blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                repo.revert_commit(&hash)?;
                Ok((repo.root().to_path_buf(), ()))
            })?;
            to_value(())
        }
        "reset_branch" => {
            let path = param_string(params, "path")?;
            let hash = param_string(params, "hash")?;
            let mode = param_value::<ResetMode>(params, "mode")?;
            blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                repo.reset_branch(&hash, mode)?;
                Ok((repo.root().to_path_buf(), ()))
            })?;
            to_value(())
        }
        // GIT-85: quick squash / fixup commits. Both mutate refs, so both run
        // through blocking_with_clean and return the new commit OID as a string.
        "squash_commits" => {
            let path = param_string(params, "path")?;
            let oldest_oid = param_string(params, "oldestOid")?;
            let message = param_string(params, "message")?;
            let oid = blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                let oid = repo.squash_commits(&oldest_oid, &message)?;
                Ok((repo.root().to_path_buf(), oid))
            })?;
            to_value(oid)
        }
        "create_fixup_commit" => {
            let path = param_string(params, "path")?;
            let target_oid = param_string(params, "targetOid")?;
            let oid = blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                let oid = repo.create_fixup_commit(&target_oid)?;
                Ok((repo.root().to_path_buf(), oid))
            })?;
            to_value(oid)
        }
        // GIT-90: fetch takes an optional prune flag; all remote mutations run
        // through blocking_with_clean so both hosts refresh their watcher.
        "fetch_repo" => {
            let path = param_string(params, "path")?;
            let prune = param_opt_value::<bool>(params, "prune")?;
            blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                fetch_repo(repo.root(), prune)?;
                Ok((repo.root().to_path_buf(), ()))
            })?;
            to_value(())
        }
        // GIT-91: `strategy` is a strict four-value enum (absent/null = default),
        // never a free-form git flag. A conflict is a normal OperationOutcome,
        // but the watcher baseline still has to be refreshed while git is in a
        // merge/rebase state so the next poll does not report a false change.
        "pull_remote" => {
            let path = param_string(params, "path")?;
            let strategy = param_opt_value::<PullStrategy>(params, "strategy")?;
            let outcome = blocking_with_clean_result(watchers, || {
                let repo = GitRepo::open(&path)?;
                let root = repo.root().to_path_buf();
                Ok((root, repo.pull_with_strategy(strategy)))
            })?;
            to_value(outcome)
        }
        // GIT-89: options are optional so a caller that only sends `path` keeps
        // the historical fast-forward push behaviour. Force always means lease.
        "push_remote" => {
            let path = param_string(params, "path")?;
            let options = param_opt_value::<PushOptions>(params, "options")?;
            blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                let options = options.unwrap_or_default();
                repo.push_repo(&options)?;
                Ok((repo.root().to_path_buf(), ()))
            })?;
            to_value(())
        }
        // Explicit refspecs keep a tag name that matches a branch from ever
        // deleting that remote branch (GIT-89).
        "push_tag" | "delete_remote_tag" => {
            let path = param_string(params, "path")?;
            let remote = param_string(params, "remote")?;
            let tag_name = param_string(params, "tagName")?;
            let output = blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                let output = if method == "push_tag" {
                    repo.push_tag(&remote, &tag_name)?
                } else {
                    repo.delete_remote_tag(&remote, &tag_name)?
                };
                Ok((repo.root().to_path_buf(), output))
            })?;
            to_value(output)
        }
        // Listing is read-only: no watcher baseline refresh is needed.
        "list_remotes" => {
            let path = param_string(params, "path")?;
            to_value(list_remotes(GitRepo::open(&path)?.root())?)
        }
        "add_remote" => {
            let path = param_string(params, "path")?;
            let name = param_string(params, "name")?;
            let url = param_string(params, "url")?;
            blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                add_remote(repo.root(), &name, &url)?;
                Ok((repo.root().to_path_buf(), ()))
            })?;
            to_value(())
        }
        "set_remote_url" => {
            let path = param_string(params, "path")?;
            let name = param_string(params, "name")?;
            let url = param_string(params, "url")?;
            let push_url = param_opt_value::<String>(params, "pushUrl")?;
            blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                set_remote_url(repo.root(), &name, &url, push_url.as_deref())?;
                Ok((repo.root().to_path_buf(), ()))
            })?;
            to_value(())
        }
        "remove_remote" => {
            let path = param_string(params, "path")?;
            let name = param_string(params, "name")?;
            blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                remove_remote(repo.root(), &name)?;
                Ok((repo.root().to_path_buf(), ()))
            })?;
            to_value(())
        }
        "set_branch_upstream" => {
            let path = param_string(params, "path")?;
            let branch = param_string(params, "branch")?;
            let upstream = param_opt_value::<String>(params, "upstream")?;
            blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                set_branch_upstream(repo.root(), &branch, upstream.as_deref())?;
                Ok((repo.root().to_path_buf(), ()))
            })?;
            to_value(())
        }
        // Staging changes only the index: return the new status, not a full
        // snapshot, so no commit history or ref list is re-walked.
        "stage_files" | "unstage_files" => {
            let path = param_string(params, "path")?;
            let paths = param_strings(params, "paths")?;
            let staging = method == "stage_files";
            let status = blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                if staging {
                    repo.stage_files(&paths)?;
                } else {
                    repo.unstage_files(&paths)?;
                }
                let status = repo.get_status()?;
                Ok((repo.root().to_path_buf(), status))
            })?;
            to_value(status)
        }
        // GIT-97: append one rule to .gitignore. The watcher baseline is refreshed
        // in the blocking pool so the ignored file leaves Untracked immediately.
        "add_to_gitignore" => {
            let path = param_string(params, "path")?;
            let pattern = param_string(params, "pattern")?;
            let result = blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                let result = git_core::add_to_gitignore(repo.root(), &pattern)?;
                Ok((repo.root().to_path_buf(), result))
            })?;
            to_value(result)
        }
        // GIT-69: restore tracked work-tree edits and delete untracked entries,
        // both from explicit path lists. Same status-only return as staging.
        "discard_files" => {
            let path = param_string(params, "path")?;
            let tracked_paths = param_strings(params, "trackedPaths")?;
            let untracked_paths = param_strings(params, "untrackedPaths")?;
            let status = blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                repo.discard_files(&tracked_paths, &untracked_paths)?;
                let status = repo.get_status()?;
                Ok((repo.root().to_path_buf(), status))
            })?;
            to_value(status)
        }
        // GIT-70: one hunk or a partial line selection is applied through a
        // piped `git apply`; only the new status returns, never a full snapshot.
        "apply_working_patch" => {
            let path = param_string(params, "path")?;
            let patch = param_string(params, "patch")?;
            let target = param_value::<PatchTarget>(params, "target")?;
            let reverse = param_bool(params, "reverse")?;
            let status = blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                repo.apply_patch(&patch, target, reverse)?;
                let status = repo.get_status()?;
                Ok((repo.root().to_path_buf(), status))
            })?;
            to_value(status)
        }
        "stage_all" | "unstage_all" => {
            let path = param_string(params, "path")?;
            let staging = method == "stage_all";
            let status = blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                if staging {
                    repo.stage_all()?;
                } else {
                    repo.unstage_all()?;
                }
                let status = repo.get_status()?;
                Ok((repo.root().to_path_buf(), status))
            })?;
            to_value(status)
        }
        // GIT-98: writing the local identity is a config mutation, so both
        // hosts refresh WatcherState just like a commit does.
        "set_repo_identity" => {
            let path = param_string(params, "path")?;
            let name = param_string(params, "name")?;
            let email = param_string(params, "email")?;
            blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                let root = repo.root().to_path_buf();
                git_core::set_repo_identity(&root, &name, &email)?;
                Ok((root, ()))
            })?;
            to_value(())
        }
        "commit" => {
            let path = param_string(params, "path")?;
            let opts = param_value::<CommitOptions>(params, "opts")?;
            blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                repo.commit(&opts)?;
                Ok((repo.root().to_path_buf(), ()))
            })?;
            to_value(())
        }
        // GIT-77: worktree lifecycle. Every mutation refreshes the shared
        // watcher through blocking_with_clean; the UI then issues one scoped
        // snapshot refresh (and opens newly created worktrees in a new tab).
        "create_worktree" => {
            let path = param_string(params, "path")?;
            let opts = param_value::<CreateWorktreeOptions>(params, "opts")?;
            let created = blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                let created = repo.create_worktree(&opts)?;
                Ok((repo.root().to_path_buf(), created))
            })?;
            to_value(created)
        }
        "remove_worktree" => {
            let path = param_string(params, "path")?;
            let worktree_path = param_string(params, "worktreePath")?;
            let force = param_bool(params, "force")?;
            blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                repo.remove_worktree(&worktree_path, force)?;
                Ok((repo.root().to_path_buf(), ()))
            })?;
            to_value(())
        }
        // GIT-72: stash mutations mirror the Tauri commands — void result and a
        // refreshed watcher baseline, with the single UI refresh after success.
        "stash_push" => {
            let path = param_string(params, "path")?;
            let message = param_opt_value::<String>(params, "message")?;
            let include_untracked = param_bool(params, "includeUntracked")?;
            blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                repo.stash_push(message.as_deref(), include_untracked)?;
                Ok((repo.root().to_path_buf(), ()))
            })?;
            to_value(())
        }
        "lock_worktree" => {
            let path = param_string(params, "path")?;
            let worktree_path = param_string(params, "worktreePath")?;
            let reason = param_opt_value::<String>(params, "reason")?;
            blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                repo.lock_worktree(&worktree_path, reason.as_deref())?;
                Ok((repo.root().to_path_buf(), ()))
            })?;
            to_value(())
        }
        "unlock_worktree" => {
            let path = param_string(params, "path")?;
            let worktree_path = param_string(params, "worktreePath")?;
            blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                repo.unlock_worktree(&worktree_path)?;
                Ok((repo.root().to_path_buf(), ()))
            })?;
            to_value(())
        }
        "prune_worktrees" => {
            let path = param_string(params, "path")?;
            blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                repo.prune_worktrees()?;
                Ok((repo.root().to_path_buf(), ()))
            })?;
            to_value(())
        }
        // GIT-95: listing is read-only, so no watcher baseline is refreshed.
        // A repository without .gitmodules returns [] without spawning git.
        "list_submodules" => {
            let path = param_string(params, "path")?;
            to_value(list_submodules(GitRepo::open(&path)?.root())?)
        }
        // GIT-95: the optional path is validated against .gitmodules in the
        // core and passed after `--`; the mutation refreshes the watcher on
        // this host just like the Tauri command does.
        "update_submodules" => {
            let path = param_string(params, "path")?;
            let submodule_path = param_opt_value::<String>(params, "submodulePath")?;
            let init = param_bool(params, "init")?;
            let recursive = param_bool(params, "recursive")?;
            let output = blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                let output = update_submodules(
                    repo.root(),
                    submodule_path.clone(),
                    init,
                    recursive,
                )?;
                Ok((repo.root().to_path_buf(), output))
            })?;
            to_value(output)
        }
        "stash_apply" | "stash_pop" | "stash_drop" => {
            let path = param_string(params, "path")?;
            let reference = param_string(params, "reference")?;
            blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                match method {
                    "stash_apply" => repo.stash_apply(&reference)?,
                    "stash_pop" => repo.stash_pop(&reference)?,
                    "stash_drop" => repo.stash_drop(&reference)?,
                    _ => unreachable!("matched by the outer arm"),
                }
                Ok((repo.root().to_path_buf(), ()))
            })?;
            to_value(())
        }
        // GIT-98: config and signature lookups are read-only, so neither takes
        // a watcher baseline (just like head_label and the command log).
        "get_repo_commit_config" => {
            let path = param_string(params, "path")?;
            to_value(git_core::get_repo_commit_config(Path::new(&path))?)
        }
        "get_commit_signature" => {
            let path = param_string(params, "path")?;
            let oid = param_string(params, "oid")?;
            to_value(git_core::get_commit_signature(Path::new(&path), &oid)?)
        }
        "head_label" => {
            let path = param_string(params, "path")?;
            to_value(GitRepo::open(&path)?.head_label()?)
        }
        // GIT-94: the command log lives in process memory; no repository is
        // opened and no watcher baseline is refreshed on either host.
        "get_command_log" => {
            let repo_path = param_opt_value::<String>(params, "repoPath")?;
            let limit = param_opt_value::<usize>(params, "limit")?;
            to_value(git_core::get_command_log(repo_path, limit)?)
        }
        "clear_command_log" => {
            git_core::clear_command_log()?;
            to_value(())
        }
        _ => {
            eprintln!("git-rpc: unknown method: {method}");
            Err(protocol_error(format!("Unknown method: {method}")))
        }
    }
}

fn main() {
    // GIT-84: `git rebase -i` runs this executable as its non-interactive
    // sequence/commit-message editor when the private helper flag is present.
    if git_core::maybe_run_editor_helper() {
        return;
    }
    let watchers = Arc::new(WatcherState::new());
    let stdout = Arc::new(Mutex::new(io::stdout()));
    let in_flight = Arc::new(Mutex::new(HashSet::<String>::new()));

    // A fixed pool reads jobs from one channel. `prepare` (on this thread)
    // validates requests in stdin order and enqueues dispatch work; workers
    // pull from the queue in the same FIFO order and write to the shared,
    // mutex-serialized stdout.
    let (tx, rx) = mpsc::channel::<Job>();
    let receiver: JobReceiver = Arc::new(Mutex::new(rx));
    let dispatch_fn: Arc<
        dyn Fn(&str, &serde_json::Map<String, Value>) -> Result<Value> + Send + Sync,
    > = Arc::new({
        let watchers = Arc::clone(&watchers);
        move |method, params| dispatch(method, params, &watchers)
    });
    let workers = spawn_workers(WORKER_COUNT, receiver, Arc::clone(&stdout), dispatch_fn);

    let stdin = io::stdin();
    for line in stdin.lock().lines() {
        let line = match line {
            Ok(line) => line,
            Err(err) => {
                eprintln!("git-rpc: stdin read error: {err}");
                break;
            }
        };
        if line.trim().is_empty() {
            continue;
        }

        match prepare(&line, &in_flight) {
            Prepared::Respond(response) => write_response(&stdout, &response),
            Prepared::Dispatch {
                id,
                method,
                params,
                guard,
            } => {
                let job = Job {
                    id,
                    method,
                    params,
                    guard,
                };
                if tx.send(job).is_err() {
                    eprintln!("git-rpc: worker pool unavailable; dropping request");
                    break;
                }
            }
        }
    }

    // EOF (or a read error): drop the sender so the channel disconnects. Each
    // worker drains every queued job before `recv` fails and it exits; join
    // them all so no accepted request's response is lost.
    drop(tx);
    for worker in workers {
        if worker.join().is_err() {
            eprintln!("git-rpc: a worker panicked outside request handling");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    /// Reserve an id exactly as `prepare` does and wrap it in a guard.
    fn make_job(id: &str, in_flight: &Arc<Mutex<HashSet<String>>>) -> Job {
        let key = id.to_string();
        assert!(
            lock(in_flight).insert(key.clone()),
            "test id must not already be in flight"
        );
        Job {
            id: Value::String(id.to_string()),
            method: "test_method".to_string(),
            params: serde_json::Map::new(),
            guard: InFlightGuard {
                ids: Arc::clone(in_flight),
                key,
            },
        }
    }

    /// A writer that notices if the id is still reserved when stdout sees the
    /// response bytes — i.e. whether the guard was dropped too late.
    struct ReuseCheckingWriter {
        bytes: Vec<u8>,
        in_flight: Arc<Mutex<HashSet<String>>>,
        id: String,
        flagged_during_write: bool,
    }

    impl Write for ReuseCheckingWriter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            if lock(&self.in_flight).contains(&self.id) {
                self.flagged_during_write = true;
            }
            self.bytes.extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn worker_panic_becomes_error_response_and_releases_id() {
        let in_flight = Arc::new(Mutex::new(HashSet::new()));
        let writer = Arc::new(Mutex::new(Vec::new()));
        let job = make_job("panicking-id", &in_flight);

        let panicking = |_: &str, _: &serde_json::Map<String, Value>| -> Result<Value> {
            panic!("boom in dispatch")
        };
        handle_job(job, &panicking, &writer);

        let output = String::from_utf8(lock(&writer).clone()).expect("utf-8 response");
        let response: Value = serde_json::from_str(output.trim()).expect("one JSON line");
        assert_eq!(response["id"], "panicking-id");
        assert_eq!(response["ok"], false);
        assert_eq!(response["error"]["kind"], "other");
        assert!(response["error"]["message"]
            .as_str()
            .expect("message")
            .contains("boom in dispatch"));
        assert!(
            !lock(&in_flight).contains("panicking-id"),
            "a panicking worker must still release its id"
        );
    }

    #[test]
    fn in_flight_id_is_released_before_the_response_is_written() {
        let in_flight = Arc::new(Mutex::new(HashSet::new()));
        let writer = Arc::new(Mutex::new(ReuseCheckingWriter {
            bytes: Vec::new(),
            in_flight: Arc::clone(&in_flight),
            id: "reused-id".to_string(),
            flagged_during_write: false,
        }));
        let job = make_job("reused-id", &in_flight);
        let ok = |_: &str, _: &serde_json::Map<String, Value>| -> Result<Value> {
            Ok(Value::String("done".to_string()))
        };
        handle_job(job, &ok, &writer);

        assert!(
            !lock(&writer).flagged_during_write,
            "the id must be removed from in-flight before stdout sees the response"
        );
        assert!(!lock(&in_flight).contains("reused-id"));
        // The same id can be registered again immediately after the response.
        let _again = make_job("reused-id", &in_flight);
    }

    #[test]
    fn worker_pool_never_exceeds_configured_concurrency() {
        const WORKERS: usize = 2;
        const REQUESTS: usize = 12;

        let in_flight = Arc::new(Mutex::new(HashSet::new()));
        let writer = Arc::new(Mutex::new(Vec::new()));
        let (tx, rx) = mpsc::channel::<Job>();
        let receiver: JobReceiver = Arc::new(Mutex::new(rx));

        let active = Arc::new(AtomicUsize::new(0));
        let max_active = Arc::new(AtomicUsize::new(0));
        let dispatch_fn: Arc<
            dyn Fn(&str, &serde_json::Map<String, Value>) -> Result<Value> + Send + Sync,
        > = {
            let active = Arc::clone(&active);
            let max_active = Arc::clone(&max_active);
            Arc::new(move |_method, _params| {
                let current = active.fetch_add(1, Ordering::SeqCst) + 1;
                max_active.fetch_max(current, Ordering::SeqCst);
                thread::sleep(Duration::from_millis(2));
                active.fetch_sub(1, Ordering::SeqCst);
                Ok(Value::String("ok".to_string()))
            })
        };

        let workers = spawn_workers(WORKERS, receiver, Arc::clone(&writer), dispatch_fn);
        for index in 0..REQUESTS {
            let job = make_job(&format!("id-{index}"), &in_flight);
            tx.send(job).expect("queue job");
        }
        drop(tx);
        for worker in workers {
            worker.join().expect("worker should not panic");
        }

        let peak = max_active.load(Ordering::SeqCst);
        assert!(peak <= WORKERS, "peak concurrency {peak} exceeds {WORKERS}");
        assert!(peak >= 1, "some work should have overlapped");
        assert!(lock(&in_flight).is_empty(), "every guard must be released");
        let output = String::from_utf8(lock(&writer).clone()).expect("utf-8 output");
        assert_eq!(output.lines().count(), REQUESTS, "no response lost");
    }
}
