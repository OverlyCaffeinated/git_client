//! `git-rpc` — a long-lived stdio bridge over [`git_core`] (GIT-54).
//!
//! One newline-delimited JSON request is read per stdin line. Requests are
//! dispatched onto their own threads so a slow remote operation never blocks a
//! local one, and responses are serialized under a shared stdout mutex so no
//! two JSON lines can interleave. The command registry, camelCase parameter
//! keys, watcher lifecycle and error envelope are the ones documented in
//! `docs/CONTRACT.md` and implemented by `src-tauri/src/commands.rs`.

use std::collections::HashSet;
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};

use serde::Serialize;
use serde_json::{json, Value};

use git_core::{
    BranchOptions, CommitOptions, GitError, GitErrorKind, GitRepo, RepoWatcher, Result,
    WatcherState,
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

fn success_response(id: Value, result: Value) -> Value {
    json!({ "id": id, "ok": true, "result": result })
}

fn error_response(id: Value, error: GitError) -> Value {
    json!({ "id": id, "ok": false, "error": error })
}

/// Write exactly one complete JSON line. The lock covers the write *and* the
/// flush, so concurrently finishing requests cannot interleave their bytes.
fn write_response(stdout: &Arc<Mutex<io::Stdout>>, response: &Value) {
    let line = serde_json::to_string(response).unwrap_or_else(|err| {
        // Our response shapes are always serializable; keep the frame valid
        // even if an unexpected value slips through.
        let fallback = GitError::with_details(
            GitErrorKind::Other,
            "Could not serialize response",
            err.to_string(),
        );
        json!({ "id": Value::Null, "ok": false, "error": fallback }).to_string()
    });
    let mut stdout = lock(stdout);
    if writeln!(stdout, "{line}").and_then(|_| stdout.flush()).is_err() {
        eprintln!("git-rpc: could not write response (stdout closed?)");
    }
}

/// A parsed request: either an immediate protocol error or work for a thread.
enum Prepared {
    Respond(Value),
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
            return Prepared::Respond(error_response(
                Value::Null,
                GitError::with_details(
                    GitErrorKind::Other,
                    "Malformed JSON request",
                    err.to_string(),
                ),
            ));
        }
    };

    let Some(object) = value.as_object() else {
        return Prepared::Respond(error_response(
            Value::Null,
            protocol_error("Request must be a JSON object"),
        ));
    };

    let id = match object.get("id") {
        Some(id @ (Value::Number(_) | Value::String(_))) => id.clone(),
        Some(raw) => {
            return Prepared::Respond(error_response(
                raw.clone(),
                protocol_error("'id' must be a number or string"),
            ))
        }
        None => {
            return Prepared::Respond(error_response(
                Value::Null,
                protocol_error("Missing required field 'id'"),
            ))
        }
    };

    let method = match object.get("method").and_then(Value::as_str) {
        Some(method) => method.to_string(),
        None => {
            return Prepared::Respond(error_response(
                id,
                protocol_error("Missing or invalid field 'method' (expected a string)"),
            ))
        }
    };

    let params = match object.get("params").and_then(Value::as_object) {
        Some(params) => params.clone(),
        None => {
            return Prepared::Respond(error_response(
                id,
                protocol_error("Missing or invalid field 'params' (expected an object)"),
            ))
        }
    };

    let key = id.to_string();
    {
        let mut ids = lock(in_flight);
        if !ids.insert(key.clone()) {
            return Prepared::Respond(error_response(
                id,
                protocol_error("Duplicate in-flight request id"),
            ));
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

/// The canonical command registry. Method names and params are taken verbatim
/// from `ui/src/api.ts` / `docs/CONTRACT.md`; results match the Tauri commands.
fn dispatch(method: &str, params: &serde_json::Map<String, Value>, watchers: &WatcherState) -> Result<Value> {
    match method {
        "open_repository" | "get_snapshot" => {
            let path = param_string(params, "path")?;
            let snapshot = blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                let snapshot = repo.snapshot()?;
                Ok((repo.root().to_path_buf(), snapshot))
            })?;
            to_value(snapshot)
        }
        "validate_path" => {
            let path = param_string(params, "path")?;
            to_value(GitRepo::validate(&path))
        }
        "check_external_changes" => {
            let path = param_string(params, "path")?;
            let repo = GitRepo::open(&path)?;
            let root = repo.root().to_path_buf();
            let current = RepoWatcher::new(&root).fingerprint()?;
            to_value(watchers.observe(&root, current))
        }
        "get_commit_diff" => {
            let path = param_string(params, "path")?;
            let hash = param_string(params, "hash")?;
            to_value(GitRepo::open(&path)?.commit_diff(&hash)?)
        }
        "get_working_diff" => {
            let path = param_string(params, "path")?;
            let staged = param_bool(params, "staged")?;
            to_value(GitRepo::open(&path)?.working_diff(staged)?)
        }
        "checkout_branch" => {
            let path = param_string(params, "path")?;
            let name = param_string(params, "name")?;
            let snapshot = blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                repo.checkout_branch(&name)?;
                let snapshot = repo.snapshot()?;
                Ok((repo.root().to_path_buf(), snapshot))
            })?;
            to_value(snapshot)
        }
        "create_branch" => {
            let path = param_string(params, "path")?;
            let opts = param_value::<BranchOptions>(params, "opts")?;
            let snapshot = blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                repo.create_branch(&opts)?;
                let snapshot = repo.snapshot()?;
                Ok((repo.root().to_path_buf(), snapshot))
            })?;
            to_value(snapshot)
        }
        "delete_branch" => {
            let path = param_string(params, "path")?;
            let name = param_string(params, "name")?;
            let force = param_bool(params, "force")?;
            let delete_remote = param_bool(params, "deleteRemote")?;
            let snapshot = blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                repo.delete_branch(&name, force, delete_remote)?;
                let snapshot = repo.snapshot()?;
                Ok((repo.root().to_path_buf(), snapshot))
            })?;
            to_value(snapshot)
        }
        "fetch_remote" | "pull_remote" | "push_remote" => {
            let path = param_string(params, "path")?;
            let snapshot = blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                match method {
                    "fetch_remote" => repo.fetch()?,
                    "pull_remote" => repo.pull()?,
                    "push_remote" => repo.push()?,
                    _ => unreachable!("matched by the outer arm"),
                }
                let snapshot = repo.snapshot()?;
                Ok((repo.root().to_path_buf(), snapshot))
            })?;
            to_value(snapshot)
        }
        "stage_files" | "unstage_files" => {
            let path = param_string(params, "path")?;
            let paths = param_strings(params, "paths")?;
            let staging = method == "stage_files";
            let snapshot = blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                if staging {
                    repo.stage_files(&paths)?;
                } else {
                    repo.unstage_files(&paths)?;
                }
                let snapshot = repo.snapshot()?;
                Ok((repo.root().to_path_buf(), snapshot))
            })?;
            to_value(snapshot)
        }
        "stage_all" | "unstage_all" => {
            let path = param_string(params, "path")?;
            let staging = method == "stage_all";
            let snapshot = blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                if staging {
                    repo.stage_all()?;
                } else {
                    repo.unstage_all()?;
                }
                let snapshot = repo.snapshot()?;
                Ok((repo.root().to_path_buf(), snapshot))
            })?;
            to_value(snapshot)
        }
        "commit" => {
            let path = param_string(params, "path")?;
            let opts = param_value::<CommitOptions>(params, "opts")?;
            let snapshot = blocking_with_clean(watchers, || {
                let repo = GitRepo::open(&path)?;
                repo.commit(&opts)?;
                let snapshot = repo.snapshot()?;
                Ok((repo.root().to_path_buf(), snapshot))
            })?;
            to_value(snapshot)
        }
        "head_label" => {
            let path = param_string(params, "path")?;
            to_value(GitRepo::open(&path)?.head_label()?)
        }
        _ => {
            eprintln!("git-rpc: unknown method: {method}");
            Err(protocol_error(format!("Unknown method: {method}")))
        }
    }
}

fn main() {
    let watchers = Arc::new(WatcherState::new());
    let stdout = Arc::new(Mutex::new(io::stdout()));
    let in_flight = Arc::new(Mutex::new(HashSet::<String>::new()));

    let stdin = io::stdin();
    let mut workers: Vec<JoinHandle<()>> = Vec::new();

    for line in stdin.lock().lines() {
        workers.retain(|worker| !worker.is_finished());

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
                let watchers = Arc::clone(&watchers);
                let stdout = Arc::clone(&stdout);
                workers.push(thread::spawn(move || {
                    let _guard = guard;
                    let response = match dispatch(&method, &params, &watchers) {
                        Ok(result) => success_response(id, result),
                        Err(err) => error_response(id, err),
                    };
                    write_response(&stdout, &response);
                }));
            }
        }
    }

    // EOF: let accepted requests finish so their responses are not lost, then
    // exit cleanly with status 0.
    for worker in workers {
        if worker.join().is_err() {
            eprintln!("git-rpc: a worker panicked");
        }
    }
}
