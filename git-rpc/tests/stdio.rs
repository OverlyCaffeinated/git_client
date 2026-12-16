//! End-to-end stdio JSON-RPC tests against a real temporary Git repository.
//!
//! The binary is spawned with piped stdin/stdout; tests exchange NDJSON exactly
//! as the planned VS Code extension host will, then correlate responses by id.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

use serde_json::{json, Value};

static NEXT: AtomicU64 = AtomicU64::new(0);

fn git(repo: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(repo)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_AUTHOR_NAME", "RPC Test")
        .env("GIT_AUTHOR_EMAIL", "rpc@example.com")
        .env("GIT_COMMITTER_NAME", "RPC Test")
        .env("GIT_COMMITTER_EMAIL", "rpc@example.com")
        .args(args)
        .output()
        .expect("run git");
    assert!(
        output.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

/// Like `git`, for commands whose non-zero exit is the expected outcome (a
/// conflicting merge, for example).
fn git_allow_fail(repo: &Path, args: &[&str]) -> std::process::Output {
    Command::new("git")
        .current_dir(repo)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_AUTHOR_NAME", "RPC Test")
        .env("GIT_AUTHOR_EMAIL", "rpc@example.com")
        .env("GIT_COMMITTER_NAME", "RPC Test")
        .env("GIT_COMMITTER_EMAIL", "rpc@example.com")
        .env("GIT_MERGE_AUTOEDIT", "no")
        .args(args)
        .output()
        .expect("run git")
}

/// An isolated repository that cleans itself up after each test.
struct TempRepo {
    path: PathBuf,
}

impl TempRepo {
    fn new() -> Self {
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let raw = std::env::temp_dir().join(format!(
            "git-rpc-test-{}-{id}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&raw).expect("create temp dir");
        // Canonicalize so the path we send over the wire matches git's
        // `--show-toplevel` (macOS TMPDIR is often a symlink to /private/var).
        let path = std::fs::canonicalize(&raw).expect("canonicalize temp dir");
        git(&path, &["init", "-q", "-b", "main"]);
        git(&path, &["config", "user.name", "RPC Test"]);
        git(&path, &["config", "user.email", "rpc@example.com"]);
        Self { path }
    }

    fn path(&self) -> &str {
        self.path.to_str().expect("utf-8 path")
    }

    fn write(&self, rel: &str, content: &str) {
        let target = self.path.join(rel);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).expect("create parent dir");
        }
        std::fs::write(target, content).expect("write file");
    }

    /// Simulate an external tool committing directly through the CLI.
    fn commit_file(&self, rel: &str, content: &str) {
        self.write(rel, content);
        git(&self.path, &["add", "-A"]);
        git(&self.path, &["commit", "-q", "-m", "external"]);
    }
}

impl Drop for TempRepo {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// A thin client over the spawned `git-rpc` process.
struct RpcClient {
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
    next_id: i64,
    /// Responses that arrived before the one a caller is waiting for (the
    /// protocol explicitly allows out-of-order replies).
    pending: Vec<Value>,
}

impl RpcClient {
    fn spawn() -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_git-rpc"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_AUTHOR_NAME", "RPC Test")
            .env("GIT_AUTHOR_EMAIL", "rpc@example.com")
            .env("GIT_COMMITTER_NAME", "RPC Test")
            .env("GIT_COMMITTER_EMAIL", "rpc@example.com")
            .spawn()
            .expect("spawn git-rpc");
        let stdin = child.stdin.take().expect("stdin pipe");
        let stdout = child.stdout.take().expect("stdout pipe");
        Self {
            child: Some(child),
            stdin: Some(stdin),
            stdout: BufReader::new(stdout),
            next_id: 1,
            pending: Vec::new(),
        }
    }

    fn next_id(&mut self) -> i64 {
        let id = self.next_id;
        self.next_id += 1;
        id
    }

    fn send_line(&mut self, line: &str) {
        let stdin = self.stdin.as_mut().expect("stdin still open");
        writeln!(stdin, "{line}").expect("write request");
        stdin.flush().expect("flush request");
    }

    fn send_raw(&mut self, request: &Value) {
        self.send_line(&request.to_string());
    }

    fn send(&mut self, method: &str, params: Value) -> Value {
        let id = self.next_id();
        self.send_raw(&json!({ "id": id, "method": method, "params": params }));
        self.response(id)
    }

    /// Read one line. A failure here means a request's JSON was split across
    /// lines by another worker writing at the same time.
    fn read_response(&mut self) -> Value {
        let mut line = String::new();
        let read = self.stdout.read_line(&mut line).expect("read response");
        assert!(read > 0, "git-rpc closed stdout before responding");
        serde_json::from_str(line.trim())
            .unwrap_or_else(|err| panic!("invalid or interleaved JSON line {line:?}: {err}"))
    }

    fn response(&mut self, id: i64) -> Value {
        if let Some(index) = self
            .pending
            .iter()
            .position(|value| value.get("id").and_then(Value::as_i64) == Some(id))
        {
            return self.pending.remove(index);
        }
        loop {
            let response = self.read_response();
            if response.get("id").and_then(Value::as_i64) == Some(id) {
                return response;
            }
            self.pending.push(response);
        }
    }

    fn close_stdin(&mut self) {
        self.stdin = None;
    }

    fn take_child(&mut self) -> Child {
        self.child.take().expect("child still owned")
    }
}

impl Drop for RpcClient {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn assert_ok(response: &Value) -> Value {
    assert_eq!(response["ok"], true, "unexpected error: {response}");
    response["result"].clone()
}

#[test]
fn validate_path_reports_valid_and_missing_repositories() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();

    let result = assert_ok(&client.send("validate_path", json!({ "path": path })));
    assert_eq!(result["valid"], true);
    assert_eq!(result["path"], path);
    assert_eq!(result["root"], path);
    assert_eq!(result["isEmpty"], true);
    assert_eq!(result["reason"], Value::Null);

    let missing = format!("{path}-does-not-exist");
    let result = assert_ok(&client.send("validate_path", json!({ "path": missing })));
    assert_eq!(result["valid"], false);
    assert!(result["reason"].as_str().is_some());
}

#[test]
fn open_repository_and_get_snapshot_return_camel_case_models() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();

    let result = assert_ok(&client.send("open_repository", json!({ "path": path })));
    assert_eq!(result["root"], path);
    assert_eq!(result["head"]["unborn"], true);
    assert_eq!(result["commits"].as_array().map(Vec::len), Some(0));

    repo.commit_file("a.txt", "a\n");
    let result = assert_ok(&client.send("get_snapshot", json!({ "path": path })));
    assert_eq!(result["head"]["branch"], "main");
    assert_eq!(result["head"]["unborn"], false);
    assert_eq!(result["commits"].as_array().map(Vec::len), Some(1));
    assert_eq!(result["commits"][0]["subject"], "external");
    assert_eq!(result["status"]["untracked"].as_array().map(Vec::len), Some(0));
}

#[test]
fn check_external_changes_observes_the_shared_watcher_baseline() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();

    // Opening a repo refreshes the watcher baseline, just as in the Tauri host.
    assert_ok(&client.send("open_repository", json!({ "path": path })));
    let result = assert_ok(&client.send("check_external_changes", json!({ "path": path })));
    assert_eq!(result, false);

    repo.commit_file("b.txt", "b\n");
    let result = assert_ok(&client.send("check_external_changes", json!({ "path": path })));
    assert_eq!(result, true, "external CLI commit must be detected");

    // The poll advances the baseline, so the next poll is quiet again.
    let result = assert_ok(&client.send("check_external_changes", json!({ "path": path })));
    assert_eq!(result, false);
}

#[test]
fn staging_and_commit_round_trip_through_the_commands() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();
    repo.write("staged.txt", "one\n");

    let result = assert_ok(&client.send(
        "stage_files",
        json!({ "path": path, "paths": ["staged.txt"] }),
    ));
    // Staging commands return only WorkingTreeStatus — no full snapshot.
    let staged = result["staged"].as_array().expect("staged array");
    assert_eq!(staged.len(), 1);
    assert_eq!(staged[0]["path"], "staged.txt");

    let result = assert_ok(&client.send(
        "unstage_files",
        json!({ "path": path, "paths": ["staged.txt"] }),
    ));
    assert_eq!(result["staged"].as_array().map(Vec::len), Some(0));
    assert_eq!(result["untracked"].as_array().map(Vec::len), Some(1));

    let result = assert_ok(&client.send("stage_all", json!({ "path": path })));
    assert_eq!(result["staged"].as_array().map(Vec::len), Some(1));

    // History/ref mutations return void; the UI does one scoped refresh.
    let result = assert_ok(&client.send(
        "commit",
        json!({
            "path": path,
            "opts": { "summary": "Add staged file", "description": "with a body" }
        }),
    ));
    assert_eq!(result, Value::Null);
    let result = assert_ok(&client.send("get_snapshot", json!({ "path": path })));
    assert_eq!(result["commits"].as_array().map(Vec::len), Some(1));
    assert_eq!(result["commits"][0]["subject"], "Add staged file");
    assert_eq!(
        result["status"]["staged"].as_array().map(Vec::len),
        Some(0)
    );

    let result = assert_ok(&client.send("head_label", json!({ "path": path })));
    assert_eq!(result, "main");
}

#[test]
fn unknown_method_returns_structured_error_without_stopping_the_daemon() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();

    let response = client.send("no_such_method", json!({ "path": path }));
    assert_eq!(response["ok"], false);
    assert_eq!(response["error"]["kind"], "other");
    assert!(response["error"]["message"]
        .as_str()
        .expect("message")
        .contains("Unknown method"));
    assert_eq!(response["error"]["hint"], Value::Null);

    // The daemon must remain usable after a protocol error.
    let result = assert_ok(&client.send("head_label", json!({ "path": path })));
    assert_eq!(result, "No commits yet");
}

#[test]
fn malformed_json_returns_structured_errors_and_does_not_crash() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();

    client.send_line("{ this is not json");
    let response = client.read_response();
    assert_eq!(response["ok"], false);
    assert_eq!(response["id"], Value::Null);
    assert_eq!(response["error"]["kind"], "other");
    assert!(response["error"]["details"].as_str().is_some());

    client.send_line("[1, 2, 3]");
    let response = client.read_response();
    assert_eq!(response["id"], Value::Null);
    assert_eq!(response["ok"], false);
    assert!(response["error"]["message"]
        .as_str()
        .expect("message")
        .contains("JSON object"));

    client.send_raw(&json!({ "id": 99, "method": "head_label" }));
    let response = client.read_response();
    assert_eq!(response["id"], 99);
    assert_eq!(response["ok"], false);
    assert!(response["error"]["message"]
        .as_str()
        .expect("message")
        .contains("params"));

    let result = assert_ok(&client.send("head_label", json!({ "path": path })));
    assert_eq!(result, "No commits yet");
}

#[test]
fn lazy_single_file_diff_commands_use_the_camel_case_params() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();
    repo.commit_file("a.txt", "one\n");
    repo.commit_file("b.txt", "two\n");
    let hash = git(&repo.path, &["rev-parse", "HEAD"]);

    let summaries = assert_ok(&client.send(
        "get_commit_files",
        json!({ "path": path, "hash": hash }),
    ));
    assert_eq!(summaries.as_array().map(Vec::len), Some(1));
    assert_eq!(summaries[0]["path"], "b.txt");
    assert_eq!(summaries[0]["status"], "added");
    assert_eq!(summaries[0]["additions"], 1);

    let patch = assert_ok(&client.send(
        "get_commit_file_diff",
        json!({ "path": path, "hash": hash, "filePath": "b.txt", "oldPath": null }),
    ));
    assert_eq!(patch["path"], "b.txt");

    repo.write("untracked.txt", "preview\n");
    let working = assert_ok(&client.send(
        "get_working_file_diff",
        json!({
            "path": path,
            "staged": false,
            "filePath": "untracked.txt",
            "oldPath": null,
        }),
    ));
    assert_eq!(working["status"], "untracked");

    // An omitted optional key must behave exactly like an explicit null.
    let no_old_path = assert_ok(&client.send(
        "get_working_file_diff",
        json!({ "path": path, "staged": false, "filePath": "untracked.txt" }),
    ));
    assert_eq!(no_old_path["path"], "untracked.txt");
}

#[test]
fn compare_commands_support_two_dot_and_three_dot_over_stdio() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();

    repo.commit_file("shared.txt", "base\n");
    let main = git(&repo.path, &["symbolic-ref", "--short", "HEAD"]);

    git(&repo.path, &["checkout", "-q", "-b", "feature"]);
    repo.commit_file("feature.txt", "feature only\n");
    repo.write("shared.txt", "feature edit\n");
    git(&repo.path, &["add", "-A"]);
    git(&repo.path, &["commit", "-q", "-m", "feature edit"]);
    let feature = git(&repo.path, &["rev-parse", "HEAD"]);

    git(&repo.path, &["checkout", "-q", &main]);
    repo.commit_file("main.txt", "main only\n");
    let main_hash = git(&repo.path, &["rev-parse", "HEAD"]);

    let two = assert_ok(&client.send(
        "get_compare_files",
        json!({ "path": path, "base": main_hash, "target": feature, "threeDot": false }),
    ));
    assert_eq!(two.as_array().map(Vec::len), Some(3));

    let three = assert_ok(&client.send(
        "get_compare_files",
        json!({ "path": path, "base": main_hash, "target": feature, "threeDot": true }),
    ));
    assert_eq!(three.as_array().map(Vec::len), Some(2));
    let paths: Vec<&str> = three
        .as_array()
        .expect("array")
        .iter()
        .map(|file| file["path"].as_str().expect("path"))
        .collect();
    assert!(paths.contains(&"feature.txt"));
    assert!(!paths.contains(&"main.txt"));

    let patch = assert_ok(&client.send(
        "get_compare_file_diff",
        json!({
            "path": path,
            "base": main_hash,
            "target": feature,
            "threeDot": true,
            "filePath": "feature.txt",
            "oldPath": null,
        }),
    ));
    assert_eq!(patch["path"], "feature.txt");
    assert_eq!(patch["status"], "added");

    let all = assert_ok(&client.send(
        "get_compare_diff",
        json!({ "path": path, "base": main_hash, "target": feature, "threeDot": true }),
    ));
    assert_eq!(all.as_array().map(Vec::len), Some(2));
}

#[test]
fn compare_renames_literal_paths_and_rejects_invalid_revisions_over_stdio() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();

    repo.write("old name.txt", "same\n");
    repo.write("a*b.txt", "base\n");
    git(&repo.path, &["add", "-A"]);
    git(&repo.path, &["commit", "-q", "-m", "base"]);
    let base = git(&repo.path, &["rev-parse", "HEAD"]);

    std::fs::rename(repo.path.join("old name.txt"), repo.path.join("new name.txt"))
        .expect("rename");
    repo.write("a*b.txt", "changed\n");
    git(&repo.path, &["add", "-A"]);
    git(&repo.path, &["commit", "-q", "-m", "change"]);
    let target = git(&repo.path, &["rev-parse", "HEAD"]);

    let files = assert_ok(&client.send(
        "get_compare_files",
        json!({ "path": path, "base": base, "target": target, "threeDot": false }),
    ));
    let renamed = files
        .as_array()
        .expect("array")
        .iter()
        .find(|file| file["path"] == "new name.txt")
        .expect("renamed file");
    assert_eq!(renamed["status"], "renamed");
    assert_eq!(renamed["oldPath"], "old name.txt");

    let patch = assert_ok(&client.send(
        "get_compare_file_diff",
        json!({
            "path": path,
            "base": base,
            "target": target,
            "threeDot": false,
            "filePath": "new name.txt",
            "oldPath": "old name.txt",
        }),
    ));
    assert_eq!(patch["path"], "new name.txt");
    assert_eq!(patch["oldPath"], "old name.txt");
    assert_eq!(patch["status"], "renamed");

    // A glob-looking path is matched literally, not expanded as a pathspec.
    let odd = assert_ok(&client.send(
        "get_compare_file_diff",
        json!({
            "path": path,
            "base": base,
            "target": target,
            "threeDot": true,
            "filePath": "a*b.txt",
            "oldPath": null,
        }),
    ));
    assert_eq!(odd["path"], "a*b.txt");

    // Invalid and injected revisions fail before reaching `git diff`.
    let response = client.send(
        "get_compare_files",
        json!({ "path": path, "base": "--all", "target": target, "threeDot": false }),
    );
    assert_eq!(response["ok"], false);
    assert_eq!(response["error"]["kind"], "other");

    let response = client.send(
        "get_compare_diff",
        json!({ "path": path, "base": base, "target": "no-such-revision", "threeDot": true }),
    );
    assert_eq!(response["ok"], false);
    assert_eq!(response["error"]["kind"], "branchNotFound");

    // A revision with no matching path returns null rather than an error.
    let missing = assert_ok(&client.send(
        "get_compare_file_diff",
        json!({
            "path": path,
            "base": base,
            "target": target,
            "threeDot": false,
            "filePath": "not-there.txt",
            "oldPath": null,
        }),
    ));
    assert_eq!(missing, Value::Null);
}

#[test]
fn pipelined_concurrent_requests_are_complete_and_correlated_by_id() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();
    repo.commit_file("a.txt", "a\n");

    let mut ids = Vec::new();
    let mut methods = HashMap::new();
    for index in 0..12 {
        let id = client.next_id();
        ids.push(id);
        let (method, params) = match index % 3 {
            0 => ("head_label", json!({ "path": path })),
            1 => ("get_snapshot", json!({ "path": path })),
            _ => ("get_working_diff", json!({ "path": path, "staged": false })),
        };
        methods.insert(id, method);
        client.send_raw(&json!({ "id": id, "method": method, "params": params }));
    }

    let mut seen = HashSet::new();
    for _ in &ids {
        let response = client.read_response();
        assert_eq!(response["ok"], true, "unexpected error: {response}");
        let id = response["id"].as_i64().expect("integer id");
        assert!(ids.contains(&id), "unexpected response id {id}");
        assert!(seen.insert(id), "duplicate response for id {id}");

        match methods[&id] {
            "head_label" => assert_eq!(response["result"], "main"),
            "get_snapshot" => assert_eq!(response["result"]["root"], path),
            "get_working_diff" => assert!(response["result"].is_array()),
            other => panic!("unexpected method {other}"),
        }
    }
    assert_eq!(seen.len(), ids.len());
}

#[test]
fn request_id_can_be_reused_immediately_after_its_response() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();
    let id = client.next_id();

    client.send_raw(&json!({
        "id": id,
        "method": "head_label",
        "params": { "path": path }
    }));
    assert_ok(&client.response(id));

    // Reuse the exact same id as soon as the response has been read. The
    // worker must have released its in-flight reservation before publishing
    // the response, otherwise this races with Drop and gets a spurious
    // "Duplicate in-flight request id" error.
    client.send_raw(&json!({
        "id": id,
        "method": "head_label",
        "params": { "path": path }
    }));
    assert_ok(&client.response(id));
}

#[test]
fn eof_closes_the_daemon_cleanly() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let result = assert_ok(&client.send("head_label", json!({ "path": repo.path() })));
    assert_eq!(result, "No commits yet");

    client.close_stdin();
    let mut child = client.take_child();
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let _ = tx.send(child.wait());
    });
    let status = rx
        .recv_timeout(Duration::from_secs(10))
        .expect("git-rpc should exit promptly on stdin EOF")
        .expect("wait for git-rpc");
    assert!(status.success(), "git-rpc exited with {status}");
}

fn commit_with_message(repo: &TempRepo, file: &str, message: &str) -> String {
    repo.write(file, "content\n");
    git(&repo.path, &["add", "-A"]);
    git(&repo.path, &["commit", "-q", "-m", message]);
    git(&repo.path, &["rev-parse", "HEAD"])
}

/// Commit with a custom author identity for author-filter tests.
fn commit_with_author(
    repo: &TempRepo,
    file: &str,
    message: &str,
    author: &str,
    email: &str,
) -> String {
    repo.write(file, "content\n");
    git(&repo.path, &["add", "-A"]);
    let output = Command::new("git")
        .current_dir(repo.path())
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_AUTHOR_NAME", author)
        .env("GIT_AUTHOR_EMAIL", email)
        .env("GIT_COMMITTER_NAME", "RPC Test")
        .env("GIT_COMMITTER_EMAIL", "rpc@example.com")
        .args(["commit", "-q", "-m", message])
        .output()
        .expect("run git");
    assert!(
        output.status.success(),
        "commit failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    git(&repo.path, &["rev-parse", "HEAD"])
}

fn history_page(client: &mut RpcClient, path: &str, opts: Value) -> Value {
    assert_ok(&client.send("get_history_page", json!({ "path": path, "opts": opts })))
}

#[test]
fn history_page_scopes_and_paginates_over_stdio() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();

    let first = commit_with_message(&repo, "a.txt", "first");
    git(&repo.path, &["tag", "v1", &first]);
    commit_with_message(&repo, "b.txt", "second");
    let third = commit_with_message(&repo, "c.txt", "third");
    git(&repo.path, &["checkout", "-q", "-b", "side"]);
    let side = commit_with_message(&repo, "side.txt", "side only");
    git(&repo.path, &["checkout", "-q", "main"]);

    // Snapshot defaults and explicit options are both camelCase on the wire.
    let snapshot = assert_ok(&client.send(
        "get_snapshot",
        json!({
            "path": path,
            "opts": { "limit": 2, "includeStatus": false }
        }),
    ));
    assert_eq!(snapshot["historyScope"], "currentBranch");
    assert_eq!(snapshot["historyLimit"], 2);
    assert_eq!(snapshot["hasMoreCommits"], true);
    assert_eq!(snapshot["historyAnchor"], third);
    assert_eq!(snapshot["commits"].as_array().map(Vec::len), Some(2));
    assert!(
        snapshot["status"].is_null(),
        "includeStatus=false must leave status null for the async get_status call"
    );

    // The standalone command fills in exactly the same status shape.
    let status = assert_ok(&client.send("get_status", json!({ "path": path })));
    assert_eq!(status["staged"].as_array().map(Vec::len), Some(0));
    assert_eq!(status["untracked"].as_array().map(Vec::len), Some(0));
    assert!(
        snapshot["decorations"].get(&first).is_none(),
        "unloaded tag must not be serialized in the snapshot"
    );

    let page = assert_ok(&client.send(
        "get_history_page",
        json!({ "path": path, "opts": { "limit": 2 } }),
    ));
    assert_eq!(page["scope"], "currentBranch");
    assert_eq!(page["anchor"], third);
    assert_eq!(page["hasMore"], true);
    assert_eq!(page["commits"].as_array().map(Vec::len), Some(2));
    assert!(page["decorations"].get(&first).is_none());

    let last = assert_ok(&client.send(
        "get_history_page",
        json!({ "path": path, "opts": { "limit": 2, "skip": 2 } }),
    ));
    assert_eq!(last["commits"].as_array().map(Vec::len), Some(1));
    assert_eq!(last["commits"][0]["hash"], first);
    assert_eq!(last["hasMore"], false);

    let all = assert_ok(&client.send(
        "get_history_page",
        json!({
            "path": path,
            "opts": { "scope": "allRefs", "limit": 20 }
        }),
    ));
    assert_eq!(all["scope"], "allRefs");
    assert_eq!(all["anchor"], Value::Null);
    let hashes: Vec<&str> = all["commits"]
        .as_array()
        .expect("commits")
        .iter()
        .filter_map(|commit| commit["hash"].as_str())
        .collect();
    assert!(hashes.contains(&side.as_str()), "allRefs must include side");

    // A pinned anchor keeps the original tip even after a new HEAD commit.
    commit_with_message(&repo, "d.txt", "arrived later");
    let pinned = assert_ok(&client.send(
        "get_history_page",
        json!({
            "path": path,
            "opts": { "anchorHash": third, "limit": 20 }
        }),
    ));
    assert_eq!(pinned["anchor"], third);
    assert_eq!(pinned["commits"].as_array().map(Vec::len), Some(3));

    let missing_opts = client.send("get_history_page", json!({ "path": path }));
    assert_eq!(missing_opts["ok"], false);
    assert!(missing_opts["error"]["message"]
        .as_str()
        .expect("message")
        .contains("opts"));
}

#[test]
fn commit_detail_and_branch_delete_info_over_stdio() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();

    commit_with_message(&repo, "a.txt", "base");
    git(&repo.path, &["checkout", "-q", "-b", "feature"]);
    let tip = commit_with_message(&repo, "feature.txt", "feature work");
    git(&repo.path, &["checkout", "-q", "main"]);
    git(
        &repo.path,
        &["update-ref", "refs/remotes/origin/feature", &tip],
    );

    let detail = assert_ok(&client.send("get_commit_detail", json!({ "path": path, "hash": tip })));
    assert_eq!(detail["hash"], tip);
    assert_eq!(detail["subject"], "feature work");

    let missing = assert_ok(&client.send(
        "get_commit_detail",
        json!({ "path": path, "hash": "0000000000000000000000000000000000000000" }),
    ));
    assert_eq!(missing, Value::Null);

    let info = assert_ok(&client.send(
        "get_branch_delete_info",
        json!({ "path": path, "name": "feature" }),
    ));
    assert_eq!(info["name"], "feature");
    assert_eq!(info["isMerged"], false);
    assert_eq!(info["unmergedCount"], 1);
    assert_eq!(info["hasRemote"], true);

    let merged = assert_ok(&client.send(
        "get_branch_delete_info",
        json!({ "path": path, "name": "main" }),
    ));
    assert_eq!(merged["isMerged"], true);
    assert_eq!(merged["unmergedCount"], 0);

    let unknown = client.send(
        "get_branch_delete_info",
        json!({ "path": path, "name": "nope" }),
    );
    assert_eq!(unknown["ok"], false);
    assert_eq!(unknown["error"]["kind"], "branchNotFound");
}

/// GIT-93: the reflog command reads flat camelCase params over stdio, returns
/// camelCase entries and keeps a commit that was reset away recoverable.
#[test]
fn get_reflog_over_stdio() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();

    let first = commit_with_message(&repo, "a.txt", "first commit");
    let lost = commit_with_message(&repo, "b.txt", "lost commit");
    git(&repo.path, &["reset", "--hard", "-q", "HEAD~1"]);

    let entries = assert_ok(&client.send(
        "get_reflog",
        json!({ "path": path, "maxCount": 5 }),
    ));
    let list = entries.as_array().expect("reflog must be an array");
    assert!(list.iter().any(|entry| entry["oid"] == lost));
    assert!(list.iter().any(|entry| entry["oid"] == first));
    assert!(list
        .iter()
        .any(|entry| entry["action"].as_str().is_some_and(|a| a.starts_with("reset:"))));
    for entry in list {
        for key in ["oid", "shortOid", "selector", "action", "timestamp", "commitSubject"] {
            assert!(entry.get(key).is_some(), "missing camelCase field {key}");
        }
    }

    // `maxCount` is optional: an omitted key uses the backend default.
    let defaults = assert_ok(&client.send("get_reflog", json!({ "path": path })));
    assert!(defaults.as_array().is_some_and(|items| !items.is_empty()));

    // An unborn HEAD returns an empty list, not an error.
    let empty = TempRepo::new();
    let empty_entries = assert_ok(&client.send("get_reflog", json!({ "path": empty.path() })));
    assert_eq!(empty_entries, json!([]));
}

#[test]
fn discard_files_restores_tracked_and_deletes_untracked_over_stdio() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();

    repo.write("tracked.txt", "base\n");
    git(&repo.path, &["add", "-A"]);
    git(&repo.path, &["commit", "-q", "-m", "base"]);

    repo.write("tracked.txt", "throwaway edit\n");
    repo.write("loose.txt", "scratch\n");
    repo.write("dir/one.txt", "one\n");
    repo.write("dir/nested/two.txt", "two\n");

    let result = assert_ok(&client.send(
        "discard_files",
        json!({
            "path": path,
            "trackedPaths": ["tracked.txt"],
            "untrackedPaths": ["loose.txt", "dir/"],
        }),
    ));
    // Like staging, only WorkingTreeStatus crosses the wire — no snapshot walk.
    assert_eq!(result["staged"].as_array().map(Vec::len), Some(0));
    assert_eq!(result["unstaged"].as_array().map(Vec::len), Some(0));
    assert_eq!(result["untracked"].as_array().map(Vec::len), Some(0));
    assert_eq!(
        std::fs::read_to_string(repo.path.join("tracked.txt")).expect("restored file"),
        "base\n"
    );
    assert!(!repo.path.join("loose.txt").exists());
    assert!(!repo.path.join("dir").exists());

    // A subsequent poll must not think our own discard was an external change.
    assert_ok(&client.send("open_repository", json!({ "path": path })));
    let changed = assert_ok(&client.send("check_external_changes", json!({ "path": path })));
    assert_eq!(changed, false);
}

#[cfg(unix)]
#[test]
fn discard_files_unlinks_symlinks_and_rejects_escapes_over_stdio() {
    use std::os::unix::fs::symlink;

    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();
    repo.write("base.txt", "base\n");
    git(&repo.path, &["add", "-A"]);
    git(&repo.path, &["commit", "-q", "-m", "base"]);

    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tag = format!("{}-{}", std::process::id(), nanos);
    let outside = std::env::temp_dir().join(format!("git69-rpc-outside-{tag}"));
    let escape_dir = std::env::temp_dir().join(format!("git69-rpc-escape-{tag}"));
    std::fs::write(&outside, "outside secret\n").expect("outside file");
    std::fs::create_dir_all(&escape_dir).expect("escape dir");
    std::fs::write(escape_dir.join("precious.txt"), "precious\n").expect("precious file");
    symlink(&outside, repo.path.join("outside-link")).expect("outside symlink");
    symlink(&escape_dir, repo.path.join("linkdir")).expect("directory symlink");

    let result = assert_ok(&client.send(
        "discard_files",
        json!({
            "path": path,
            "trackedPaths": [],
            "untrackedPaths": ["outside-link"],
        }),
    ));
    // `linkdir` (created below for the escape check) is still untracked, but
    // the symlink we asked to delete must be gone from both disk and status.
    let entries = result["untracked"].as_array().expect("untracked array");
    assert!(!entries
        .iter()
        .any(|entry| entry["path"] == "outside-link"));
    assert!(std::fs::symlink_metadata(repo.path.join("outside-link")).is_err());
    assert_eq!(
        std::fs::read_to_string(&outside).expect("outside target survives"),
        "outside secret\n"
    );

    let outside_path = outside.to_string_lossy().into_owned();
    for bad in [
        outside_path.as_str(),
        "../escape.txt",
        ".git/config",
        "linkdir/precious.txt",
        // Tracked but sent as untracked: must be refused, never removed.
        "base.txt",
    ] {
        let response = client.send(
            "discard_files",
            json!({
                "path": path,
                "trackedPaths": [],
                "untrackedPaths": [bad],
            }),
        );
        assert_eq!(response["ok"], false, "path {bad:?} must be rejected");
        assert_eq!(response["error"]["kind"], "invalidPath", "path {bad:?}");
    }
    assert_eq!(
        std::fs::read_to_string(repo.path.join("base.txt")).expect("tracked file survives"),
        "base\n"
    );
    assert_eq!(
        std::fs::read_to_string(escape_dir.join("precious.txt")).expect("precious survives"),
        "precious\n"
    );

    let _ = std::fs::remove_file(&outside);
    let _ = std::fs::remove_dir_all(&escape_dir);
}

#[test]
fn discard_files_handles_odd_filenames_over_stdio() {
    #[cfg(unix)]
    let odd = vec![
        "with space.txt",
        "a*b.txt",
        "q?.txt",
        "app/users/[id]/page.tsx",
        "-dash.txt",
    ];
    #[cfg(not(unix))]
    let odd = vec!["with space.txt", "app/users/[id]/page.tsx", "-dash.txt"];

    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();
    for &name in &odd {
        repo.write(name, "base\n");
    }
    git(&repo.path, &["add", "-A"]);
    git(&repo.path, &["commit", "-q", "-m", "base"]);

    let untracked: Vec<String> = odd
        .iter()
        .map(|name| {
            let scratch = format!("scratch {name}");
            repo.write(&scratch, "untracked\n");
            scratch
        })
        .collect();
    for &name in &odd {
        repo.write(name, "changed\n");
    }

    let result = assert_ok(&client.send(
        "discard_files",
        json!({
            "path": path,
            "trackedPaths": odd,
            "untrackedPaths": untracked,
        }),
    ));
    assert_eq!(result["unstaged"].as_array().map(Vec::len), Some(0));
    assert_eq!(result["untracked"].as_array().map(Vec::len), Some(0));
    for name in &odd {
        assert_eq!(
            std::fs::read_to_string(repo.path.join(name))
                .unwrap_or_else(|err| panic!("{name}: {err}")),
            "base\n",
            "tracked {name:?}"
        );
    }
    for name in &untracked {
        assert!(!repo.path.join(name).exists(), "untracked {name:?} survives");
    }
}

/* GIT-74: commit-level actions over the shared NDJSON contract. */

fn status_has(status: &Value, bucket: &str, path: &str) -> bool {
    status[bucket]
        .as_array()
        .is_some_and(|entries| entries.iter().any(|entry| entry["path"] == path))
}

#[test]
fn checkout_commit_detaches_head_over_stdio() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();
    let first = commit_with_message(&repo, "a.txt", "first");
    commit_with_message(&repo, "b.txt", "second");

    let result = assert_ok(&client.send(
        "checkout_commit",
        json!({ "path": path, "hash": first.clone() }),
    ));
    assert_eq!(result, Value::Null, "mutations return void");

    let snapshot = assert_ok(&client.send("get_snapshot", json!({ "path": path })));
    assert_eq!(snapshot["head"]["detached"], true);
    assert_eq!(snapshot["head"]["commitHash"], first);
    assert_eq!(snapshot["head"]["branch"], Value::Null);
    assert!(!repo.path.join("b.txt").exists());

    let bad = client.send(
        "checkout_commit",
        json!({ "path": path, "hash": "no-such-commit" }),
    );
    assert_eq!(bad["ok"], false);
    assert_eq!(bad["error"]["kind"], "branchNotFound");
}

#[test]
fn create_tag_lightweight_and_annotated_over_stdio() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();
    let hash = commit_with_message(&repo, "a.txt", "base");

    let result = assert_ok(&client.send(
        "create_tag",
        json!({ "path": path, "name": "v-light", "target": hash.clone(), "message": Value::Null }),
    ));
    assert_eq!(result, Value::Null);
    let result = assert_ok(&client.send(
        "create_tag",
        json!({
            "path": path,
            "name": "v-ann",
            "target": hash.clone(),
            "message": "release one",
        }),
    ));
    assert_eq!(result, Value::Null);

    let snapshot = assert_ok(&client.send("get_snapshot", json!({ "path": path })));
    let tags = snapshot["tags"].as_array().expect("tags array");
    assert_eq!(tags.len(), 2);
    let light = tags.iter().find(|tag| tag["name"] == "v-light").expect("v-light");
    assert_eq!(light["annotated"], false);
    assert_eq!(light["targetHash"], hash);
    let annotated = tags.iter().find(|tag| tag["name"] == "v-ann").expect("v-ann");
    assert_eq!(annotated["annotated"], true);
    assert_eq!(annotated["targetHash"], hash);

    let bad_name = client.send(
        "create_tag",
        json!({ "path": path, "name": "bad name", "target": hash, "message": Value::Null }),
    );
    assert_eq!(bad_name["ok"], false);
    assert_eq!(bad_name["error"]["kind"], "other");
    let bad_target = client.send(
        "create_tag",
        json!({ "path": path, "name": "v-missing", "target": "no-such-commit", "message": null }),
    );
    assert_eq!(bad_target["ok"], false);
    assert_eq!(bad_target["error"]["kind"], "branchNotFound");
}

#[test]
fn delete_tag_and_get_tag_details_over_stdio() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();
    let hash = commit_with_message(&repo, "a.txt", "base");

    assert_eq!(
        assert_ok(&client.send(
            "create_tag",
            json!({ "path": path, "name": "v-light", "target": hash, "message": Value::Null }),
        )),
        Value::Null
    );
    assert_eq!(
        assert_ok(&client.send(
            "create_tag",
            json!({
                "path": path,
                "name": "v-ann",
                "target": hash,
                "message": "release one\n\nsecond line",
            }),
        )),
        Value::Null
    );

    let light = assert_ok(&client.send(
        "get_tag_details",
        json!({ "path": path, "name": "v-light" }),
    ));
    assert_eq!(light["name"], "v-light");
    assert_eq!(light["targetOid"], hash);
    assert_eq!(light["isAnnotated"], false);
    assert!(light["taggerName"].is_null());
    assert!(light["message"].is_null());

    let ann = assert_ok(&client.send(
        "get_tag_details",
        json!({ "path": path, "name": "v-ann" }),
    ));
    assert_eq!(ann["targetOid"], hash);
    assert_eq!(ann["isAnnotated"], true);
    assert_eq!(ann["taggerName"], "RPC Test");
    assert_eq!(ann["taggerEmail"], "rpc@example.com");
    assert!(ann["taggerDate"].as_str().unwrap().contains('T'));
    assert!(ann["message"].as_str().unwrap().contains("second line"));

    // Local delete: the tag disappears from the snapshot and details now fail.
    assert_eq!(
        assert_ok(&client.send("delete_tag", json!({ "path": path, "name": "v-light" }))),
        Value::Null
    );
    let missing = client.send("get_tag_details", json!({ "path": path, "name": "v-light" }));
    assert_eq!(missing["ok"], false);
    assert_eq!(missing["error"]["kind"], "branchNotFound");
    let bad = client.send("delete_tag", json!({ "path": path, "name": "-bad" }));
    assert_eq!(bad["ok"], false);
    assert_eq!(bad["error"]["kind"], "other");
    let snapshot = assert_ok(&client.send("get_snapshot", json!({ "path": path })));
    let tags = snapshot["tags"].as_array().expect("tags array");
    assert_eq!(tags.len(), 1);
    assert_eq!(tags[0]["name"], "v-ann");
}

#[test]
fn cherry_pick_applies_and_reports_conflicts_over_stdio() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();
    commit_with_message(&repo, "base.txt", "base");
    git(&repo.path, &["checkout", "-q", "-b", "feature"]);
    let tip = commit_with_message(&repo, "feature.txt", "feature");
    git(&repo.path, &["checkout", "-q", "main"]);

    let result = assert_ok(&client.send("cherry_pick", json!({ "path": path, "hash": tip })));
    assert_eq!(result, Value::Null);
    assert!(repo.path.join("feature.txt").exists());
    assert_eq!(git(&repo.path, &["log", "-1", "--format=%s"]), "feature");

    // A conflicting cherry-pick stops mid-sequence with a Conflict error.
    let conflict = TempRepo::new();
    let mut conflict_client = RpcClient::spawn();
    let conflict_path = conflict.path();
    conflict.write("file.txt", "base\n");
    git(&conflict.path, &["add", "-A"]);
    git(&conflict.path, &["commit", "-q", "-m", "base"]);
    git(&conflict.path, &["checkout", "-q", "-b", "other"]);
    conflict.write("file.txt", "other\n");
    git(&conflict.path, &["commit", "-qam", "other"]);
    let other = git(&conflict.path, &["rev-parse", "HEAD"]);
    git(&conflict.path, &["checkout", "-q", "main"]);
    conflict.write("file.txt", "main\n");
    git(&conflict.path, &["commit", "-qam", "main"]);

    let response = conflict_client.send(
        "cherry_pick",
        json!({ "path": conflict_path, "hash": other }),
    );
    assert_eq!(response["ok"], false);
    assert_eq!(response["error"]["kind"], "conflict");
    assert!(response["error"]["message"]
        .as_str()
        .expect("message")
        .to_lowercase()
        .contains("resolve"));
    git(&conflict.path, &["cherry-pick", "--abort"]);
}

#[test]
fn revert_commit_creates_an_inverse_commit_over_stdio() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();
    commit_with_message(&repo, "a.txt", "a");
    let second = commit_with_message(&repo, "b.txt", "b");

    let result = assert_ok(&client.send(
        "revert_commit",
        json!({ "path": path, "hash": second.clone() }),
    ));
    assert_eq!(result, Value::Null);
    assert!(!repo.path.join("b.txt").exists());
    assert!(git(&repo.path, &["log", "-1", "--format=%s"]).contains("Revert"));

    // A merge commit cannot be reverted without choosing a parent.
    let merge_repo = TempRepo::new();
    merge_repo.write("base.txt", "base\n");
    git(&merge_repo.path, &["add", "-A"]);
    git(&merge_repo.path, &["commit", "-q", "-m", "base"]);
    git(&merge_repo.path, &["checkout", "-q", "-b", "topic"]);
    merge_repo.write("topic.txt", "topic\n");
    git(&merge_repo.path, &["add", "-A"]);
    git(&merge_repo.path, &["commit", "-q", "-m", "topic"]);
    git(&merge_repo.path, &["checkout", "-q", "main"]);
    merge_repo.write("main.txt", "main\n");
    git(&merge_repo.path, &["add", "-A"]);
    git(&merge_repo.path, &["commit", "-q", "-m", "main"]);
    git(
        &merge_repo.path,
        &["merge", "-q", "--no-ff", "topic", "-m", "merge topic"],
    );
    let merge = git(&merge_repo.path, &["rev-parse", "HEAD"]);
    let response = client.send(
        "revert_commit",
        json!({ "path": merge_repo.path(), "hash": merge }),
    );
    assert_eq!(response["ok"], false);
    assert!(response["error"]["message"]
        .as_str()
        .expect("message")
        .contains("parent"));
}

#[test]
fn reset_branch_soft_mixed_and_hard_over_stdio() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();

    repo.write("file.txt", "A\n");
    git(&repo.path, &["add", "-A"]);
    git(&repo.path, &["commit", "-q", "-m", "A"]);
    let first = git(&repo.path, &["rev-parse", "HEAD"]);
    repo.write("file.txt", "B\n");
    git(&repo.path, &["add", "-A"]);
    git(&repo.path, &["commit", "-q", "-m", "B"]);

    // A dirty tracked edit plus a staged new file separates all three modes.
    // Only the new file is staged: file.txt stays unstaged so `--soft` still
    // shows a work-tree change after HEAD moves.
    repo.write("file.txt", "dirty\n");
    repo.write("staged.txt", "new\n");
    git(&repo.path, &["add", "staged.txt"]);

    let result = assert_ok(&client.send(
        "reset_branch",
        json!({ "path": path, "hash": first.clone(), "mode": "soft" }),
    ));
    assert_eq!(result, Value::Null);
    let soft = assert_ok(&client.send("get_snapshot", json!({ "path": path })));
    assert_eq!(soft["head"]["commitHash"], first);
    assert_eq!(status_has(&soft["status"], "staged", "file.txt"), true);
    assert_eq!(status_has(&soft["status"], "staged", "staged.txt"), true);
    assert_eq!(status_has(&soft["status"], "unstaged", "file.txt"), true);

    assert_ok(&client.send(
        "reset_branch",
        json!({ "path": path, "hash": first.clone(), "mode": "mixed" }),
    ));
    let mixed = assert_ok(&client.send("get_snapshot", json!({ "path": path })));
    assert_eq!(mixed["status"]["staged"].as_array().map(Vec::len), Some(0));
    assert_eq!(status_has(&mixed["status"], "unstaged", "file.txt"), true);
    assert_eq!(status_has(&mixed["status"], "untracked", "staged.txt"), true);

    assert_ok(&client.send(
        "reset_branch",
        json!({ "path": path, "hash": first.clone(), "mode": "hard" }),
    ));
    let hard = assert_ok(&client.send("get_snapshot", json!({ "path": path })));
    assert_eq!(hard["status"]["staged"].as_array().map(Vec::len), Some(0));
    assert_eq!(hard["status"]["unstaged"].as_array().map(Vec::len), Some(0));
    assert_eq!(
        std::fs::read_to_string(repo.path.join("file.txt")).expect("restored file"),
        "A\n"
    );
    assert!(repo.path.join("staged.txt").exists(), "untracked files survive");

    let bad_mode = client.send(
        "reset_branch",
        json!({ "path": path, "hash": first, "mode": "sideways" }),
    );
    assert_eq!(bad_mode["ok"], false);
    assert_eq!(bad_mode["error"]["kind"], "other");
}

#[test]
fn squash_and_fixup_commits_over_stdio() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();

    let root = commit_with_message(&repo, "root.txt", "root");
    let oldest = commit_with_message(&repo, "a.txt", "first");
    commit_with_message(&repo, "b.txt", "second");
    commit_with_message(&repo, "c.txt", "third");
    let tree = git(&repo.path, &["rev-parse", "HEAD^{tree}"]);

    // GIT-85: the flat camelCase params travel over stdio and return the OID.
    let squashed = assert_ok(&client.send(
        "squash_commits",
        json!({ "path": path, "oldestOid": oldest, "message": "  Combined  " }),
    ));
    let head = git(&repo.path, &["rev-parse", "HEAD"]);
    assert_eq!(squashed.as_str(), Some(head.as_str()));
    assert_eq!(git(&repo.path, &["rev-list", "--count", "HEAD"]), "2"); // root + squash
    assert_eq!(git(&repo.path, &["log", "-1", "--format=%s"]), "Combined");
    assert_eq!(git(&repo.path, &["rev-parse", "HEAD^{tree}"]), tree);

    // A root commit is refused without moving HEAD.
    let failed = client.send(
        "squash_commits",
        json!({ "path": path, "oldestOid": root, "message": "nope" }),
    );
    assert_eq!(failed["ok"], false);
    assert_eq!(git(&repo.path, &["rev-parse", "HEAD"]), head);

    // Fixup needs staged changes and copies the target subject.
    repo.write("a.txt", "amended\n");
    git(&repo.path, &["add", "-A"]);
    let fixup = assert_ok(&client.send(
        "create_fixup_commit",
        json!({ "path": path, "targetOid": head.clone() }),
    ));
    let fixup_head = git(&repo.path, &["rev-parse", "HEAD"]);
    assert_eq!(fixup.as_str(), Some(fixup_head.as_str()));
    assert_eq!(git(&repo.path, &["log", "-1", "--format=%s"]), "fixup! Combined");

    let no_staged = client.send(
        "create_fixup_commit",
        json!({ "path": path, "targetOid": head }),
    );
    assert_eq!(no_staged["ok"], false);
    assert_eq!(no_staged["error"]["kind"], "nothingToCommit");
}

#[test]
fn history_search_message_author_and_sha_over_stdio() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();

    let first = commit_with_message(&repo, "a.txt", "Fix [GIT-60] performance");
    let _ada = commit_with_author(
        &repo,
        "b.txt",
        "Ada authored this",
        "Ada Lovelace",
        "ada@example.com",
    );
    commit_with_message(&repo, "c.txt", "unrelated work");

    let grep = history_page(&mut client, path, json!({ "query": "[GIT-60]" }));
    let commits = grep["commits"].as_array().expect("commits");
    assert_eq!(commits.len(), 1);
    assert_eq!(commits[0]["subject"], "Fix [GIT-60] performance");

    // Fixed strings + ignore-case: the bracketed ticket id matches literally.
    let lower = history_page(&mut client, path, json!({ "query": "fix [git-60]" }));
    assert_eq!(lower["commits"].as_array().map(Vec::len), Some(1));

    // Full hash and an abbreviated prefix both resolve to the exact commit.
    for needle in [first.as_str(), &first[..8]] {
        let page = history_page(&mut client, path, json!({ "query": needle }));
        assert_eq!(page["commits"].as_array().map(Vec::len), Some(1), "{needle}");
        assert_eq!(page["commits"][0]["hash"], first);
        assert_eq!(page["hasMore"], false);
    }

    let author = history_page(&mut client, path, json!({ "author": "ADA" }));
    assert_eq!(author["commits"].as_array().map(Vec::len), Some(1));
    assert_eq!(author["commits"][0]["authorName"], "Ada Lovelace");

    // Filters combine, and flag-shaped values stay plain text.
    let both = history_page(
        &mut client,
        path,
        json!({ "query": "Fix [GIT-60]", "author": "ada" }),
    );
    assert_eq!(both["commits"].as_array().map(Vec::len), Some(0));
    let injected = history_page(&mut client, path, json!({ "query": "--all" }));
    assert_eq!(injected["commits"].as_array().map(Vec::len), Some(0));
    assert_eq!(injected["scope"], "currentBranch");
}

#[test]
fn history_search_path_filter_and_pagination_over_stdio() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();

    commit_with_message(&repo, "a.txt", "first work");
    commit_with_message(&repo, "src/main.rs", "second work");
    commit_with_message(&repo, "--odd.txt", "third work");
    commit_with_message(&repo, "*.txt", "fourth work");
    commit_with_message(&repo, "z.txt", "unrelated");

    let src = history_page(&mut client, path, json!({ "pathFilter": "src" }));
    assert_eq!(src["commits"].as_array().map(Vec::len), Some(1));
    assert_eq!(src["commits"][0]["subject"], "second work");

    let dashed = history_page(&mut client, path, json!({ "pathFilter": "--odd.txt" }));
    assert_eq!(dashed["commits"].as_array().map(Vec::len), Some(1));
    assert_eq!(dashed["commits"][0]["subject"], "third work");

    let glob = history_page(&mut client, path, json!({ "pathFilter": "*.txt" }));
    assert_eq!(glob["commits"].as_array().map(Vec::len), Some(1));
    assert_eq!(glob["commits"][0]["subject"], "fourth work");

    let first_page = history_page(
        &mut client,
        path,
        json!({ "query": "work", "limit": 2 }),
    );
    assert_eq!(first_page["commits"].as_array().map(Vec::len), Some(2));
    assert_eq!(first_page["hasMore"], true);
    assert_eq!(first_page["anchor"].is_string(), true);

    let last_page = history_page(
        &mut client,
        path,
        json!({ "query": "work", "limit": 2, "skip": 2 }),
    );
    assert_eq!(last_page["commits"].as_array().map(Vec::len), Some(2));
    assert_eq!(last_page["hasMore"], false);

    // Snapshots carry the filter too: the UI's first search page is a snapshot,
    // and switching scopes must re-run the same query.
    let snapshot = assert_ok(&client.send(
        "get_snapshot",
        json!({
            "path": path,
            "opts": { "query": "work", "includeStatus": false }
        }),
    ));
    assert_eq!(snapshot["commits"].as_array().map(Vec::len), Some(4));
    assert_eq!(snapshot["status"], Value::Null);

    let all = history_page(
        &mut client,
        path,
        json!({ "query": "work", "scope": "allRefs" }),
    );
    assert_eq!(all["commits"].as_array().map(Vec::len), Some(4));
    assert_eq!(all["scope"], "allRefs");
    assert_eq!(all["anchor"], Value::Null);
}

#[test]
fn stash_commands_round_trip_over_stdio() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();
    commit_with_message(&repo, "a.txt", "base");
    repo.write("a.txt", "stashed content\n");
    repo.write("new.txt", "untracked content\n");

    // Creation returns void and both the named message and untracked files are
    // preserved. An omitted / null message is equivalent to no `-m` flag.
    let result = assert_ok(&client.send(
        "stash_push",
        json!({ "path": path, "message": "rpc stash", "includeUntracked": true }),
    ));
    assert_eq!(result, Value::Null);
    assert_eq!(std::fs::read_to_string(repo.path.join("a.txt")).unwrap(), "content\n");
    assert!(!repo.path.join("new.txt").exists());

    let snapshot = assert_ok(&client.send("get_snapshot", json!({ "path": path })));
    let stashes = snapshot["stashes"].as_array().expect("stashes array");
    assert_eq!(stashes.len(), 1);
    assert_eq!(stashes[0]["index"], 0);
    assert_eq!(stashes[0]["reference"], "stash@{0}");
    assert_eq!(stashes[0]["shortHash"], stashes[0]["hash"].as_str().unwrap()[..7].to_string());
    assert!(stashes[0]["message"].as_str().unwrap().contains("rpc stash"));
    assert_eq!(stashes[0]["branch"], "main");
    assert!(stashes[0]["timestamp"].as_i64().unwrap() > 0);
    assert!(snapshot["status"]["unstaged"].as_array().unwrap().is_empty());
    assert!(snapshot["status"]["untracked"].as_array().unwrap().is_empty());

    // The stash hash is directly inspectable through the existing diff commands.
    let hash = stashes[0]["hash"].as_str().unwrap();
    let files = assert_ok(&client.send("get_commit_files", json!({ "path": path, "hash": hash })));
    assert_eq!(files[0]["path"], "a.txt");
    let patch = assert_ok(&client.send(
        "get_commit_file_diff",
        json!({ "path": path, "hash": hash, "filePath": "a.txt", "oldPath": null }),
    ));
    assert_eq!(patch["path"], "a.txt");

    // A mutation must advance the shared watcher baseline: our own stash call
    // is not an external change.
    assert_ok(&client.send("open_repository", json!({ "path": path })));
    assert_eq!(
        assert_ok(&client.send("check_external_changes", json!({ "path": path }))),
        false
    );

    // Apply keeps the entry; pop removes it after the working tree is clean.
    assert_eq!(
        assert_ok(&client.send(
            "stash_apply",
            json!({ "path": path, "reference": "stash@{0}" })
        )),
        Value::Null
    );
    assert_eq!(std::fs::read_to_string(repo.path.join("a.txt")).unwrap(), "stashed content\n");
    assert_eq!(
        assert_ok(&client.send("get_snapshot", json!({ "path": path })))["stashes"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        assert_ok(&client.send("check_external_changes", json!({ "path": path }))),
        false,
        "apply must refresh the watcher baseline"
    );

    git(&repo.path, &["checkout", "--", "a.txt"]);
    // Apply also restored the stashed untracked file; pop would refuse to
    // overwrite it, so clean it before popping the same entry.
    std::fs::remove_file(repo.path.join("new.txt")).unwrap();
    assert_eq!(
        assert_ok(&client.send(
            "stash_pop",
            json!({ "path": path, "reference": "stash@{0}" })
        )),
        Value::Null
    );
    assert_eq!(std::fs::read_to_string(repo.path.join("a.txt")).unwrap(), "stashed content\n");
    assert_eq!(
        assert_ok(&client.send("get_snapshot", json!({ "path": path })))["stashes"]
            .as_array()
            .unwrap()
            .len(),
        0
    );

    // Drop and a null message both work; the daemon stays usable afterwards.
    repo.write("a.txt", "second stash\n");
    assert_eq!(
        assert_ok(&client.send(
            "stash_push",
            json!({ "path": path, "message": null, "includeUntracked": false })
        )),
        Value::Null
    );
    assert_eq!(
        assert_ok(&client.send(
            "stash_drop",
            json!({ "path": path, "reference": "stash@{0}" })
        )),
        Value::Null
    );
    assert_eq!(
        assert_ok(&client.send("get_snapshot", json!({ "path": path })))["stashes"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    assert_eq!(assert_ok(&client.send("head_label", json!({ "path": path }))), "main");
}

#[test]
fn stash_references_and_conflicts_are_typed_over_stdio() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();
    commit_with_message(&repo, "a.txt", "base");

    // Nothing to stash and untracked-only without opt-in are both actionable.
    let empty = client.send(
        "stash_push",
        json!({ "path": path, "message": null, "includeUntracked": false }),
    );
    assert_eq!(empty["ok"], false);
    assert_eq!(empty["error"]["kind"], "nothingToCommit");
    repo.write("loose.txt", "loose\n");
    let untracked_only = client.send(
        "stash_push",
        json!({ "path": path, "message": "nope", "includeUntracked": false }),
    );
    assert_eq!(untracked_only["ok"], false);
    assert_eq!(untracked_only["error"]["kind"], "nothingToCommit");
    std::fs::remove_file(repo.path.join("loose.txt")).unwrap();

    repo.write("a.txt", "stashed version\n");
    assert_eq!(
        assert_ok(&client.send(
            "stash_push",
            json!({ "path": path, "message": "to apply", "includeUntracked": false })
        )),
        Value::Null
    );

    for bad in ["HEAD", "stash@{-1}", "stash@{0}; echo x", "stash@{0} --all"] {
        for method in ["stash_apply", "stash_pop", "stash_drop"] {
            let response = client.send(
                method,
                json!({ "path": path, "reference": bad }),
            );
            assert_eq!(response["ok"], false, "{method} accepted {bad:?}");
            assert_eq!(response["error"]["kind"], "other", "{method} {bad:?}");
            assert!(response["error"]["message"]
                .as_str()
                .unwrap()
                .contains("Invalid stash reference"));
        }
    }

    // Advance the same file so the stash can no longer be applied cleanly.
    write_and_commit(&repo, "a.txt", "other version");
    let conflict = client.send(
        "stash_apply",
        json!({ "path": path, "reference": "stash@{0}" }),
    );
    assert_eq!(conflict["ok"], false);
    assert_eq!(conflict["error"]["kind"], "conflict");
    assert!(conflict["error"]["message"]
        .as_str()
        .unwrap()
        .to_lowercase()
        .contains("conflict"));
    assert!(conflict["error"]["details"]
        .as_str()
        .unwrap()
        .to_lowercase()
        .contains("conflict"));
    assert_eq!(
        assert_ok(&client.send("get_snapshot", json!({ "path": path })))["stashes"]
            .as_array()
            .unwrap()
            .len(),
        1,
        "a failed apply must keep the stash"
    );

    // A missing selector is not a conflict, and the daemon survives all errors.
    let missing = client.send(
        "stash_apply",
        json!({ "path": path, "reference": "stash@{9}" }),
    );
    assert_eq!(missing["ok"], false);
    assert_ne!(missing["error"]["kind"], "conflict");
    assert_eq!(assert_ok(&client.send("head_label", json!({ "path": path }))), "main");
}

fn write_and_commit(repo: &TempRepo, file: &str, content: &str) {
    repo.write(file, content);
    git(&repo.path, &["add", "-A"]);
    git(&repo.path, &["commit", "-q", "-m", "advance"]);
}

/// A unique sibling directory for a linked worktree of `repo`.
fn worktree_path(repo: &TempRepo, name: &str) -> String {
    let base = repo.path.parent().expect("temp repo has a parent directory");
    let leaf = repo
        .path
        .file_name()
        .expect("temp repo has a name")
        .to_string_lossy();
    base.join(format!("{leaf}-{name}"))
        .to_string_lossy()
        .into_owned()
}

fn worktree_entry<'a>(snapshot: &'a Value, name: &str) -> Value {
    snapshot["worktrees"]
        .as_array()
        .expect("worktrees array")
        .iter()
        .find(|entry| {
            entry["path"]
                .as_str()
                .map(|path| path.ends_with(name))
                .unwrap_or(false)
        })
        .unwrap_or_else(|| panic!("worktree {name} missing from {snapshot}"))
        .clone()
}

/* ---------- GIT-77: worktree lifecycle over stdio ---------- */

#[test]
fn create_worktree_variants_over_stdio() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();
    let hash = commit_with_message(&repo, "base.txt", "base");
    git(&repo.path, &["branch", "feature/existing"]);

    let fresh = worktree_path(&repo, "new-branch");
    let result = assert_ok(&client.send(
        "create_worktree",
        json!({
            "path": path,
            "opts": {
                "targetPath": fresh,
                "newBranch": "feature/fresh",
                "startPoint": hash,
                "detach": false,
            },
        }),
    ));
    let canonical = result.as_str().expect("canonical path result");
    assert_eq!(
        std::fs::canonicalize(canonical).expect("created directory"),
        std::fs::canonicalize(&fresh).expect("requested directory"),
    );
    let snapshot = assert_ok(&client.send("get_snapshot", json!({ "path": path })));
    assert_eq!(
        worktree_entry(&snapshot, "new-branch")["branch"],
        "feature/fresh"
    );

    // Existing branch is carried as startPoint without newBranch.
    let existing = worktree_path(&repo, "existing-branch");
    assert_ok(&client.send(
        "create_worktree",
        json!({
            "path": path,
            "opts": { "targetPath": existing, "startPoint": "feature/existing" },
        }),
    ));
    let snapshot = assert_ok(&client.send("get_snapshot", json!({ "path": path })));
    let entry = worktree_entry(&snapshot, "existing-branch");
    assert_eq!(entry["branch"], "feature/existing");
    assert_eq!(entry["isDetached"], false);
    assert_eq!(entry["isCurrent"], false);

    // Detached HEAD: no branch, explicit detach flag.
    let detached = worktree_path(&repo, "detached");
    assert_ok(&client.send(
        "create_worktree",
        json!({
            "path": path,
            "opts": { "targetPath": detached, "startPoint": hash, "detach": true },
        }),
    ));
    let snapshot = assert_ok(&client.send("get_snapshot", json!({ "path": path })));
    let entry = worktree_entry(&snapshot, "detached");
    assert_eq!(entry["isDetached"], true);
    assert_eq!(entry["branch"], Value::Null);

    // Validation errors keep the daemon usable.
    let rejected = client.send(
        "create_worktree",
        json!({
            "path": path,
            "opts": { "targetPath": "-danger", "newBranch": "feature/bad" },
        }),
    );
    assert_eq!(rejected["ok"], false);
    assert_eq!(rejected["error"]["kind"], "invalidPath");
    let missing = client.send(
        "create_worktree",
        json!({
            "path": path,
            "opts": { "targetPath": worktree_path(&repo, "no-ref"), "startPoint": "nope" },
        }),
    );
    assert_eq!(missing["ok"], false);
    assert_eq!(missing["error"]["kind"], "branchNotFound");
    assert_ok(&client.send("head_label", json!({ "path": path })));

    for target in [&fresh, &existing, &detached] {
        let _ = std::fs::remove_dir_all(target);
    }
}

#[test]
fn lock_unlock_remove_and_prune_worktrees_over_stdio() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();
    commit_with_message(&repo, "base.txt", "base");

    let linked = worktree_path(&repo, "lifecycle");
    assert_ok(&client.send(
        "create_worktree",
        json!({
            "path": path,
            "opts": { "targetPath": linked, "newBranch": "feature/lifecycle" },
        }),
    ));

    assert_ok(&client.send(
        "lock_worktree",
        json!({ "path": path, "worktreePath": linked, "reason": "keep for QA" }),
    ));
    let snapshot = assert_ok(&client.send("get_snapshot", json!({ "path": path })));
    assert_eq!(worktree_entry(&snapshot, "lifecycle")["isLocked"], true);

    assert_ok(&client.send(
        "unlock_worktree",
        json!({ "path": path, "worktreePath": linked }),
    ));
    let snapshot = assert_ok(&client.send("get_snapshot", json!({ "path": path })));
    assert_eq!(worktree_entry(&snapshot, "lifecycle")["isLocked"], false);

    // Dirty worktrees require --force; main and unregistered paths are rejected.
    std::fs::write(Path::new(&linked).join("scratch.txt"), "dirty\n").expect("write scratch");
    let refused = client.send(
        "remove_worktree",
        json!({ "path": path, "worktreePath": linked, "force": false }),
    );
    assert_eq!(refused["ok"], false);
    assert_ok(&client.send(
        "remove_worktree",
        json!({ "path": path, "worktreePath": linked, "force": true }),
    ));
    assert!(!Path::new(&linked).exists());

    let main = client.send(
        "remove_worktree",
        json!({ "path": path, "worktreePath": path, "force": true }),
    );
    assert_eq!(main["ok"], false);
    let unregistered = client.send(
        "lock_worktree",
        json!({
            "path": path,
            "worktreePath": worktree_path(&repo, "never-created"),
            "reason": null,
        }),
    );
    assert_eq!(unregistered["ok"], false);
    assert_eq!(unregistered["error"]["kind"], "invalidPath");

    // A missing directory becomes prunable; prune clears the registry entry.
    let stale = worktree_path(&repo, "stale");
    assert_ok(&client.send(
        "create_worktree",
        json!({
            "path": path,
            "opts": { "targetPath": stale, "newBranch": "feature/stale" },
        }),
    ));
    std::fs::remove_dir_all(&stale).expect("remove directory");
    let snapshot = assert_ok(&client.send("get_snapshot", json!({ "path": path })));
    assert_eq!(worktree_entry(&snapshot, "stale")["isPrunable"], true);
    assert_ok(&client.send("prune_worktrees", json!({ "path": path })));
    let snapshot = assert_ok(&client.send("get_snapshot", json!({ "path": path })));
    assert_eq!(snapshot["worktrees"].as_array().map(Vec::len), Some(1));
}

#[test]
fn apply_working_patch_stages_unstages_and_discards_over_stdio() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();

    repo.write("file.txt", "base\n");
    git(&repo.path, &["add", "-A"]);
    git(&repo.path, &["commit", "-q", "-m", "base"]);
    repo.write("file.txt", "changed\n");

    let patch = concat!(
        "diff --git a/file.txt b/file.txt\n",
        "--- a/file.txt\n",
        "+++ b/file.txt\n",
        "@@ -1 +1 @@\n",
        "-base\n",
        "+changed\n",
    );

    let staged = assert_ok(&client.send(
        "apply_working_patch",
        json!({ "path": path, "patch": patch, "target": "index", "reverse": false }),
    ));
    assert_eq!(staged["staged"].as_array().map(Vec::len), Some(1));
    assert_eq!(staged["unstaged"].as_array().map(Vec::len), Some(0));

    let unstaged = assert_ok(&client.send(
        "apply_working_patch",
        json!({ "path": path, "patch": patch, "target": "index", "reverse": true }),
    ));
    assert_eq!(unstaged["staged"].as_array().map(Vec::len), Some(0));
    assert_eq!(unstaged["unstaged"].as_array().map(Vec::len), Some(1));

    let discarded = assert_ok(&client.send(
        "apply_working_patch",
        json!({ "path": path, "patch": patch, "target": "worktree", "reverse": true }),
    ));
    assert_eq!(discarded["unstaged"].as_array().map(Vec::len), Some(0));
    assert_eq!(
        std::fs::read_to_string(repo.path.join("file.txt")).expect("restored file"),
        "base\n"
    );

    // Our own mutation must not look like an external change on the next poll.
    assert_ok(&client.send("open_repository", json!({ "path": path })));
    let changed = assert_ok(&client.send("check_external_changes", json!({ "path": path })));
    assert_eq!(changed, false);
}

#[test]
fn apply_working_patch_rejects_bad_patches_and_targets_over_stdio() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();
    repo.write("file.txt", "base\n");
    git(&repo.path, &["add", "-A"]);
    git(&repo.path, &["commit", "-q", "-m", "base"]);

    let stale = concat!(
        "diff --git a/file.txt b/file.txt\n",
        "--- a/file.txt\n",
        "+++ b/file.txt\n",
        "@@ -1 +1 @@\n",
        "-not base\n",
        "+changed\n",
    );
    let failed = client.send(
        "apply_working_patch",
        json!({ "path": path, "patch": stale, "target": "worktree", "reverse": false }),
    );
    assert_eq!(failed["ok"], false);
    assert_eq!(failed["error"]["kind"], "gitCommand");
    assert!(failed["error"]["details"]
        .as_str()
        .is_some_and(|details| details.contains("git apply")));
    assert_eq!(
        std::fs::read_to_string(repo.path.join("file.txt")).expect("file unchanged"),
        "base\n"
    );

    let bad_target = client.send(
        "apply_working_patch",
        json!({ "path": path, "patch": stale, "target": "HEAD", "reverse": false }),
    );
    assert_eq!(bad_target["ok"], false);
    let missing = client.send(
        "apply_working_patch",
        json!({ "path": path, "patch": stale, "reverse": false }),
    );
    assert_eq!(missing["ok"], false);
}

#[test]
fn branch_integration_operations_round_trip_over_stdio() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();

    repo.write("a.txt", "base\n");
    git(&repo.path, &["add", "-A"]);
    git(&repo.path, &["commit", "-q", "-m", "base"]);

    git(&repo.path, &["checkout", "-q", "-b", "feature"]);
    repo.write("feature.txt", "feature\n");
    git(&repo.path, &["add", "-A"]);
    git(&repo.path, &["commit", "-q", "-m", "feature"]);
    let feature_hash = git(&repo.path, &["rev-parse", "HEAD"]);
    git(&repo.path, &["checkout", "-q", "main"]);
    repo.write("main.txt", "main\n");
    git(&repo.path, &["add", "-A"]);
    git(&repo.path, &["commit", "-q", "-m", "main"]);

    assert_eq!(
        assert_ok(&client.send(
            "merge_branch",
            json!({ "path": path, "name": "feature", "noFastForward": true })
        )),
        Value::Null
    );
    // The generated subject uses the short name, not `refs/heads/feature`.
    assert_eq!(
        git(&repo.path, &["log", "-1", "--format=%s"]),
        "Merge branch 'feature'"
    );
    assert_eq!(
        assert_ok(&client.send("get_snapshot", json!({ "path": path })))["operation"],
        Value::Null
    );

    assert_eq!(
        assert_ok(&client.send(
            "rename_branch",
            json!({ "path": path, "oldName": "feature", "newName": "renamed" })
        )),
        Value::Null
    );
    assert!(
        git(&repo.path, &["branch", "--list", "renamed"]).contains("renamed")
    );

    // Rebase a side branch onto main, again with no operation left behind.
    git(&repo.path, &["checkout", "-q", "-b", "side", &feature_hash]);
    repo.write("side.txt", "side\n");
    git(&repo.path, &["add", "-A"]);
    git(&repo.path, &["commit", "-q", "-m", "side"]);
    assert_eq!(
        assert_ok(&client.send("rebase_branch", json!({ "path": path, "onto": "main" }))),
        Value::Null
    );
    assert!(git(&repo.path, &["log", "--format=%s", "-6"]).contains("main"));
    assert_eq!(
        assert_ok(&client.send("get_snapshot", json!({ "path": path })))["operation"],
        Value::Null
    );
}

#[test]
fn operation_recovery_reports_conflicts_and_clears_them_over_stdio() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();

    repo.write("a.txt", "base\n");
    git(&repo.path, &["add", "-A"]);
    git(&repo.path, &["commit", "-q", "-m", "base"]);

    git(&repo.path, &["checkout", "-q", "-b", "other"]);
    repo.write("a.txt", "other\n");
    git(&repo.path, &["commit", "-qam", "other"]);
    git(&repo.path, &["checkout", "-q", "main"]);
    repo.write("a.txt", "main\n");
    git(&repo.path, &["commit", "-qam", "main"]);

    let conflict = client.send(
        "merge_branch",
        json!({ "path": path, "name": "other", "noFastForward": true }),
    );
    assert_eq!(conflict["ok"], false);
    assert_eq!(conflict["error"]["kind"], "conflict");
    assert_eq!(
        assert_ok(&client.send("get_snapshot", json!({ "path": path })))["operation"],
        "merge"
    );

    // Resolve on disk, then continue the merge through the stdio command.
    repo.write("a.txt", "resolved\n");
    git(&repo.path, &["add", "-A"]);
    assert_eq!(
        assert_ok(&client.send("continue_operation", json!({ "path": path }))),
        Value::Null
    );
    assert_eq!(
        assert_ok(&client.send("get_snapshot", json!({ "path": path })))["operation"],
        Value::Null
    );

    // A conflicting rebase is aborted instead.
    git(&repo.path, &["checkout", "-q", "-b", "rb"]);
    repo.write("b.txt", "rb\n");
    git(&repo.path, &["add", "-A"]);
    git(&repo.path, &["commit", "-q", "-m", "rb"]);
    git(&repo.path, &["checkout", "-q", "main"]);
    repo.write("b.txt", "main-b\n");
    git(&repo.path, &["add", "-A"]);
    git(&repo.path, &["commit", "-q", "-m", "main-b"]);
    git(&repo.path, &["checkout", "-q", "rb"]);

    let rebase = client.send("rebase_branch", json!({ "path": path, "onto": "main" }));
    assert_eq!(rebase["ok"], false);
    assert_eq!(rebase["error"]["kind"], "conflict");
    assert_eq!(
        assert_ok(&client.send("get_snapshot", json!({ "path": path })))["operation"],
        "rebase"
    );
    assert_eq!(
        assert_ok(&client.send("abort_operation", json!({ "path": path }))),
        Value::Null
    );
    assert_eq!(
        assert_ok(&client.send("get_snapshot", json!({ "path": path })))["operation"],
        Value::Null
    );
}

#[test]
fn conflict_commands_round_trip_over_stdio() {
    let repo = TempRepo::new();
    let mut client = RpcClient::spawn();
    let path = repo.path();

    repo.commit_file("conflict.txt", "base\n");
    git(&repo.path, &["checkout", "-b", "feature"]);
    repo.commit_file("conflict.txt", "feature\n");
    git(&repo.path, &["checkout", "main"]);
    repo.commit_file("conflict.txt", "main\n");
    let merge = git_allow_fail(&repo.path, &["merge", "feature"]);
    assert!(!merge.status.success(), "expected a conflicting merge");

    let result = assert_ok(&client.send(
        "get_conflict_file",
        json!({ "path": path, "filePath": "conflict.txt" }),
    ));
    assert_eq!(result["path"], "conflict.txt");
    assert_eq!(result["conflictKind"], "content");
    assert_eq!(result["ours"], "main\n");
    assert_eq!(result["theirs"], "feature\n");
    assert!(result["workingTree"].as_str().unwrap().contains("<<<<<<<"));
    assert_eq!(result["oursLabel"], "main");

    // Unsafe paths never reach the repository, even over the wire protocol.
    let error = client.send(
        "get_conflict_file",
        json!({ "path": path, "filePath": "../secret.txt" }),
    );
    assert_eq!(error["ok"], false);
    assert_eq!(error["error"]["kind"], "invalidPath");

    // The internally tagged resolution object is passed through unchanged.
    assert_eq!(
        assert_ok(&client.send(
            "resolve_conflict_file",
            json!({
                "path": path,
                "filePath": "conflict.txt",
                "resolution": { "mode": "content", "content": "fixed\n" }
            }),
        )),
        Value::Null
    );
    assert_eq!(
        std::fs::read_to_string(repo.path.join("conflict.txt")).unwrap(),
        "fixed\n"
    );
    let status = assert_ok(&client.send("get_status", json!({ "path": path })));
    assert_eq!(status["hasConflicts"], false);
}
