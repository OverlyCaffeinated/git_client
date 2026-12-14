# ADR 0002: Dual-host architecture — one core and one UI for Tauri desktop and VS Code

- **Status:** Accepted
- **Date:** 2026-12-13
- **Deciders:** Project maintainers
- **Related:** GIT-52, GIT-53, ADR 0001, `docs/CONTRACT.md`

## Context

ADR 0001 established a Tauri v2 desktop shell over a UI-agnostic Rust library
(`git-core`) driven by the installed `git` CLI, with a React + TypeScript UI.
The desktop host works, but users also want the same repository experience inside
VS Code. Two problems must be solved without forking the product:

1. **Backend duplication.** The behavior users rely on — error classification,
   history/graph layout, diff parsing, branch rules, and external-change
   detection — is encoded in `git-core` and its tests. Reimplementing it in
   TypeScript against the VS Code API would create a second implementation that
   drifts in subtle ways (different error messages, different watcher timing).
2. **UI duplication.** The React UI is the product surface. Copying it into a
   VS Code webview would double maintenance and let visual/interaction behavior
   diverge between hosts.

There is also a statefulness wrinkle: external-change polling needs one watcher
per repository with LRU/TTL eviction and poison recovery. That logic originally
lived in Tauri-managed state (`src-tauri/src/commands.rs`), so a second host had
no way to reuse it. GIT-53 moved it into `git-core` as `git_core::WatcherState`.

The build constraints from ADR 0001 still apply: no `cmake`/`pkg-config`, so
native `libgit2` bindings remain out; both hosts delegate Git work to the CLI
through the same `GitRepo` methods.

## Decision

We will run **two thin hosts over one shared core and one shared UI**:

```
   shared React UI (`ui/`)
            │
       HostBridge (interface: invoke(method, params))
            │
      ┌─────┴───────────────────────┐
      │                             │
  Tauri desktop                VS Code extension
  (src-tauri commands)         (git-rpc child process)
      │                             │
      └─────────────┬───────────────┘
                    ▼
              git-core → git CLI
```

1. **One core.** `git-core` owns `GitRepo`, all view models, `GitError`, and now
   the shared watcher registry (`git_core::WatcherState`, re-exported from
   `git-core/src/lib.rs`). Neither host contains Git business logic.
2. **One UI.** `ui/` is built once and embedded by both hosts. It talks to a
   `HostBridge` abstraction instead of a concrete transport. In the desktop
   host the bridge calls Tauri `invoke`; in VS Code it sends the same
   `{ method, params }` pair to `git-rpc`. `ui/src/api.ts` keeps the single
   canonical list of command names and camelCase parameter keys.
3. **`git-rpc` is a long-lived stdio process.** The VS Code extension spawns and
   supervises one binary that reads and writes **newline-delimited JSON**
   (NDJSON): one UTF-8 JSON object per line on stdin/stdout, `\n` as the only
   frame delimiter, stdout reserved for protocol messages, stderr for logs.
   Requests may be pipelined and answered out of order; the `id` correlates them.
   The envelope is:

   ```json
   {"id":1,"method":"open_repository","params":{"path":"..."}}
   ```
   ```json
   {"id":1,"ok":true,"result":...}
   ```
   ```json
   {"id":1,"ok":false,"error":<GitError>}
   ```

   The dispatcher registers exactly the 18 commands enumerated in
   `docs/CONTRACT.md`, keeps the snake_case method names used by Tauri, accepts
   the camelCase `params` keys used by `ui/src/api.ts` (mapping them onto the
   Rust parameters, e.g. `deleteRemote` → `delete_remote`), and serializes
   `result`/`error` with the same serde models as the desktop host. This is a
   small fixed contract, not full JSON-RPC 2.0: no `jsonrpc` version field, no
   `error.code`/`error.message` wrapper object, no notifications, no batches.
4. **Shared watcher lifecycle.** Each host owns one `git_core::WatcherState`.
   Callers compute the repository fingerprint on a blocking worker *before*
   taking the lock and then call `WatcherState::observe(root, fingerprint)`.
   `MAX_WATCHERS = 32`, `WATCHER_TTL = 15 min`, LRU eviction at capacity, TTL
   eviction on access, and `PoisonError::into_inner()` recovery are therefore
   identical in both hosts and covered by unit tests in `git-core/src/watcher.rs`.
5. **The contract is the source of truth.** Adding or changing a command requires
   a coordinated update to `ui/src/api.ts`, the Tauri handler list, the
   `git-rpc` dispatcher, and `docs/CONTRACT.md`.

## Rejected alternatives

- **Port `git-core` to TypeScript / drive Git through the VS Code API.** Would
  duplicate error classification, graph/diff algorithms and tests, and produce
  different user-visible behavior and timing between hosts. It also discards the
  ADR 0001 decision to delegate to the user's own `git` for hooks and auth.
- **Duplicate the React UI for the VS Code webview.** Doubles maintenance and
  invites visual drift; a `HostBridge` isolates the one real difference
  (transport) in a tiny adapter.
- **Embed a Tauri/WebView2 window inside VS Code.** Two nested native shells,
  separate lifecycles and installers, and no clean way to share one UI build.
- **Local HTTP/WebSocket server for the extension.** Port allocation, firewall
  prompts, and socket authentication are unnecessary when the extension owns
  the child process and can use its stdio pipes directly.
- **Full JSON-RPC 2.0 (notifications, batches, structured error objects).** The
  command set is fixed and request/response is sufficient. Keeping the envelope
  minimal makes both dispatcher and bridge trivial to implement and test; the
  whole `GitError` object is preserved instead of flattening it into a code.
- **Call `git-core` from the extension host via FFI/WASM.** Reintroduces the
  native build problems from ADR 0001 and complicates packaging; a small Rust
  binary with a text protocol is portable and debuggable.

## Consequences

**Positive**

- One implementation of Git behavior, one set of models, one UI, one error
  vocabulary, and one watcher policy across desktop and VS Code.
- The `HostBridge` seam is small: a UI command call is just
  `{ method, params }` plus an `id`, so neither host needs UI-specific branches.
- A human can reproduce bugs by piping the exact NDJSON request into `git-rpc`;
  both hosts can be compared against the same integration test suite.
- GIT-53's shared `WatcherState` means external-change detection improvements or
  fixes land in both hosts at once, with unit tests colocated in `git-core`.

**Negative / accepted costs**

- One extra process to spawn, supervise, and restart for the VS Code host.
- NDJSON parsing/serialization adds a thin layer of validation (unknown methods,
  malformed lines, invalid `params`, duplicate `id`s) that Tauri's typed invoke
  provides automatically.
- Results cross another serialization boundary; camelCase keys and the
  `GitError` shape must stay byte-compatible, so the contract and tests matter.
- Requests can complete out of order; UI code must not assume a global response
  sequence and must correlate by `id`.
- Two hosts still need separate packaging/release pipelines even though they
  ship the same core and UI assets.
