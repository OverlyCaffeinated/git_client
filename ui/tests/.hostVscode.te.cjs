"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// tests/hostVscode.test.ts
var import_strict = __toESM(require("node:assert/strict"), 1);

// src/host-vscode.ts
function isRecord(value) {
  return !!value && typeof value === "object";
}
function messageData(value) {
  if (isRecord(value)) return value;
  if (typeof value === "string" && value.trimStart().startsWith("{")) {
    try {
      const parsed = JSON.parse(value);
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}
function configFrom(value) {
  const config = {};
  if (typeof value.pageSize === "number" && Number.isFinite(value.pageSize)) {
    config.pageSize = value.pageSize;
  }
  if (typeof value.pollIntervalSeconds === "number" && Number.isFinite(value.pollIntervalSeconds)) {
    config.pollIntervalSeconds = value.pollIntervalSeconds;
  }
  if (typeof value.defaultHistoryScope === "string") {
    config.defaultHistoryScope = value.defaultHistoryScope;
  }
  return config;
}
function hostEventFrom(data) {
  const candidate = data.type === "hostEvent" && isRecord(data.event) ? data.event : data;
  if (candidate.type === "workspaceFolders" || candidate.type === "initialWorkspaceFolders") {
    const rawFolders = candidate.folders ?? candidate.paths;
    if (!Array.isArray(rawFolders)) return null;
    const folders = rawFolders.filter(
      (folder) => typeof folder === "string" && folder.trim().length > 0
    ).map((folder) => folder.trim());
    return { type: "workspaceFolders", folders };
  }
  if (candidate.type === "visibility") {
    return typeof candidate.visible === "boolean" ? { type: "visibility", visible: candidate.visible } : null;
  }
  if (candidate.type === "config" && isRecord(candidate.config)) {
    const config = configFrom(candidate.config);
    return Object.keys(config).length > 0 ? { type: "config", config } : null;
  }
  return null;
}
function createVsCodeHost(options = {}) {
  const acquire = options.getVsCodeApi ?? (() => {
    const global = globalThis;
    if (!global.acquireVsCodeApi) throw new Error("acquireVsCodeApi is unavailable.");
    return global.acquireVsCodeApi();
  });
  let api = null;
  const vscode = () => api ??= acquire();
  const pendingRpc = /* @__PURE__ */ new Map();
  const pendingDialogs = /* @__PURE__ */ new Map();
  const listeners = /* @__PURE__ */ new Set();
  let lastWorkspaceFolders;
  let lastConfig;
  let lastVisibility;
  let nextId = 1;
  const emit = (event) => {
    if (event.type === "workspaceFolders") lastWorkspaceFolders = event;
    else if (event.type === "config") lastConfig = event;
    else lastVisibility = event;
    for (const listener of listeners) listener(event);
  };
  const onMessage = (event) => {
    const data = messageData(event.data);
    if (!data || typeof data.id !== "number") {
      const hostEvent2 = data ? hostEventFrom(data) : null;
      if (hostEvent2) emit(hostEvent2);
      return;
    }
    if (data.type === "rpcResult") {
      const request = pendingRpc.get(data.id);
      if (!request) return;
      pendingRpc.delete(data.id);
      if (data.ok === true) {
        request.resolve(data.result);
      } else {
        request.reject(data.error ?? new Error("Git command failed."));
      }
      return;
    }
    if (data.type === "openDirectoryDialogResult") {
      const request = pendingDialogs.get(data.id);
      if (!request) return;
      pendingDialogs.delete(data.id);
      if (data.ok === false) {
        request.reject(data.error ?? new Error("Could not open the folder picker."));
        return;
      }
      const selection = data.path ?? data.folder ?? data.selection;
      request.resolve(
        typeof selection === "string" && selection.trim() ? selection : null
      );
      return;
    }
    const hostEvent = hostEventFrom(data);
    if (hostEvent) emit(hostEvent);
  };
  const post = (message) => {
    vscode().postMessage(message);
  };
  const port = (options.getMessagePort ?? (() => {
    const global = globalThis;
    if (!global.window) throw new Error("window is unavailable.");
    return global.window;
  }))();
  port.addEventListener("message", onMessage);
  post({ type: "ready" });
  return {
    kind: "vscode",
    invoke(command, args) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pendingRpc.set(id, {
          resolve,
          reject
        });
        try {
          post({ type: "rpc", id, method: command, params: args ?? {} });
        } catch (error) {
          pendingRpc.delete(id);
          reject(error);
        }
      });
    },
    async openDirectoryDialog(title = "Open Git repository") {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pendingDialogs.set(id, { resolve, reject });
        try {
          post({ type: "openDirectoryDialog", id, title });
        } catch (error) {
          pendingDialogs.delete(id);
          reject(error);
        }
      });
    },
    getStoredValue(key) {
      const state = vscode().getState() ?? {};
      const value = state[key];
      return typeof value === "string" ? value : null;
    },
    setStoredValue(key, value) {
      const state = { ...vscode().getState() ?? {} };
      state[key] = value;
      vscode().setState(state);
    },
    subscribeHostEvents(listener) {
      listeners.add(listener);
      if (lastConfig) listener(lastConfig);
      if (lastVisibility) listener(lastVisibility);
      if (lastWorkspaceFolders) listener(lastWorkspaceFolders);
      return () => {
        listeners.delete(listener);
      };
    },
    async openFileInEditor(repoPath, relativePath, line) {
      post({
        type: "openFileInEditor",
        repoPath,
        relativePath,
        ...line === void 0 ? {} : { line }
      });
    },
    openSettings() {
      post({ type: "openSettings" });
    }
  };
}

// tests/hostVscode.test.ts
function fakePort() {
  const listeners = /* @__PURE__ */ new Set();
  return {
    addEventListener(_type, listener) {
      listeners.add(listener);
    },
    removeEventListener(_type, listener) {
      listeners.delete(listener);
    },
    emit(data) {
      for (const listener of listeners) listener({ data });
    },
    get listenerCount() {
      return listeners.size;
    }
  };
}
function fakeApi(initialState = {}) {
  let state = { ...initialState };
  let acquisitions = 0;
  const posted = [];
  const api = {
    postMessage(message) {
      posted.push(message);
    },
    getState() {
      return state;
    },
    setState(next) {
      state = { ...next };
    }
  };
  return {
    acquire() {
      acquisitions += 1;
      return api;
    },
    posted,
    state: () => state,
    acquisitions: () => acquisitions
  };
}
async function main() {
  {
    const port = fakePort();
    const api = fakeApi();
    const host = createVsCodeHost({
      getVsCodeApi: api.acquire,
      getMessagePort: () => port
    });
    const first = host.invoke("get_snapshot", { path: "/repo-a" });
    const second = host.invoke("head_label", { path: "/repo-b" });
    import_strict.default.equal(port.listenerCount, 1);
    import_strict.default.equal(api.posted.length, 3);
    import_strict.default.deepEqual(api.posted[0], { type: "ready" });
    import_strict.default.deepEqual(api.posted[1], {
      type: "rpc",
      id: 1,
      method: "get_snapshot",
      params: { path: "/repo-a" }
    });
    import_strict.default.deepEqual(api.posted[2], {
      type: "rpc",
      id: 2,
      method: "head_label",
      params: { path: "/repo-b" }
    });
    port.emit({ type: "rpcResult", id: 2, ok: true, result: "main" });
    port.emit({ type: "rpcResult", id: 1, ok: true, result: { value: "snapshot" } });
    import_strict.default.deepEqual(await first, { value: "snapshot" });
    import_strict.default.equal(await second, "main");
    import_strict.default.equal(api.acquisitions(), 1);
    port.emit({ type: "rpcResult", id: 1, ok: true, result: "stale" });
    import_strict.default.deepEqual(await first, { value: "snapshot" });
  }
  {
    const port = fakePort();
    const api = fakeApi();
    const host = createVsCodeHost({
      getVsCodeApi: api.acquire,
      getMessagePort: () => port
    });
    const gitError = {
      kind: "notARepository",
      message: "/tmp is not a Git repository",
      hint: "Choose a repository root.",
      details: "fatal: not a git repository",
      friendly: "/tmp is not a Git repository. Choose a repository root."
    };
    const request = host.invoke("open_repository", { path: "/tmp" });
    port.emit({ type: "rpcResult", id: 1, ok: false, error: gitError });
    let rejected;
    try {
      await request;
      import_strict.default.fail("expected the invoke to reject");
    } catch (error) {
      rejected = error;
    }
    import_strict.default.deepEqual(rejected, gitError);
    import_strict.default.equal(rejected.kind, "notARepository");
    import_strict.default.equal(rejected.friendly, gitError.friendly);
    import_strict.default.equal(rejected.hint, gitError.hint);
    import_strict.default.equal(rejected.details, gitError.details);
    import_strict.default.equal(rejected instanceof Error, false);
  }
  {
    const port = fakePort();
    const api = fakeApi({ "other.extension": "keep-me" });
    const host = createVsCodeHost({
      getVsCodeApi: api.acquire,
      getMessagePort: () => port
    });
    host.setStoredValue("git.panes.leftWidth", "246");
    host.setStoredValue("git.panes.rightWidth", "380");
    import_strict.default.deepEqual(api.state(), {
      "other.extension": "keep-me",
      "git.panes.leftWidth": "246",
      "git.panes.rightWidth": "380"
    });
    import_strict.default.equal(host.getStoredValue("git.panes.leftWidth"), "246");
    import_strict.default.equal(host.getStoredValue("git.panes.rightWidth"), "380");
    import_strict.default.equal(host.getStoredValue("git.panes.missing"), null);
    import_strict.default.equal(api.acquisitions(), 1);
  }
  {
    const port = fakePort();
    const api = fakeApi();
    const host = createVsCodeHost({
      getVsCodeApi: api.acquire,
      getMessagePort: () => port
    });
    const first = host.openDirectoryDialog("Open Git repository");
    const second = host.openDirectoryDialog("Pick another");
    import_strict.default.deepEqual(api.posted[0], { type: "ready" });
    import_strict.default.deepEqual(api.posted[1], {
      type: "openDirectoryDialog",
      id: 1,
      title: "Open Git repository"
    });
    import_strict.default.deepEqual(api.posted[2], {
      type: "openDirectoryDialog",
      id: 2,
      title: "Pick another"
    });
    port.emit({ type: "openDirectoryDialogResult", id: 2, ok: true, path: "/second" });
    port.emit({ type: "openDirectoryDialogResult", id: 1, ok: true, path: null });
    import_strict.default.equal(await second, "/second");
    import_strict.default.equal(await first, null);
  }
  {
    const port = fakePort();
    const api = fakeApi();
    const host = createVsCodeHost({
      getVsCodeApi: api.acquire,
      getMessagePort: () => port
    });
    port.emit({
      type: "hostEvent",
      event: { type: "workspaceFolders", folders: ["/one", " /two ", ""] }
    });
    const seen = [];
    const unsubscribe = host.subscribeHostEvents((event) => seen.push(event));
    import_strict.default.deepEqual(seen, [{ type: "workspaceFolders", folders: ["/one", "/two"] }]);
    port.emit({ type: "workspaceFolders", folders: ["/three"] });
    import_strict.default.deepEqual(seen[1], { type: "workspaceFolders", folders: ["/three"] });
    unsubscribe();
    port.emit({ type: "workspaceFolders", folders: ["/four"] });
    import_strict.default.equal(seen.length, 2);
  }
  {
    const port = fakePort();
    const api = fakeApi();
    const host = createVsCodeHost({
      getVsCodeApi: api.acquire,
      getMessagePort: () => port
    });
    await host.openFileInEditor?.("/repo", "src/main.ts", 12);
    import_strict.default.deepEqual(api.posted[0], { type: "ready" });
    import_strict.default.deepEqual(api.posted[1], {
      type: "openFileInEditor",
      repoPath: "/repo",
      relativePath: "src/main.ts",
      line: 12
    });
  }
  {
    const port = fakePort();
    const api = fakeApi();
    const host = createVsCodeHost({
      getVsCodeApi: api.acquire,
      getMessagePort: () => port
    });
    import_strict.default.equal(port.listenerCount, 1);
    import_strict.default.deepEqual(api.posted, [{ type: "ready" }]);
    const unsubscribe = host.subscribeHostEvents(() => {
    });
    void host.invoke("head_label", { path: "/repo" });
    import_strict.default.deepEqual(
      api.posted.filter((message) => message.type === "ready"),
      [{ type: "ready" }]
    );
    port.emit({ type: "workspaceFolders", folders: ["/workspace"] });
    const seen = [];
    host.subscribeHostEvents((event) => seen.push(event));
    import_strict.default.deepEqual(seen, [{ type: "workspaceFolders", folders: ["/workspace"] }]);
    unsubscribe();
  }
  {
    const port = fakePort();
    const api = fakeApi();
    const host = createVsCodeHost({
      getVsCodeApi: api.acquire,
      getMessagePort: () => port
    });
    port.emit({
      type: "hostEvent",
      event: {
        type: "config",
        config: {
          pageSize: 250,
          pollIntervalSeconds: 0,
          defaultHistoryScope: "allBranches"
        }
      }
    });
    port.emit({ type: "hostEvent", event: { type: "visibility", visible: false } });
    const seen = [];
    const unsubscribe = host.subscribeHostEvents((event) => seen.push(event));
    import_strict.default.deepEqual(seen, [
      {
        type: "config",
        config: {
          pageSize: 250,
          pollIntervalSeconds: 0,
          defaultHistoryScope: "allBranches"
        }
      },
      { type: "visibility", visible: false }
    ]);
    port.emit({ type: "visibility", visible: true });
    port.emit({
      type: "config",
      config: {
        pageSize: 5e3,
        pollIntervalSeconds: 300,
        defaultHistoryScope: "currentBranch"
      }
    });
    import_strict.default.deepEqual(seen[2], { type: "visibility", visible: true });
    import_strict.default.deepEqual(seen[3], {
      type: "config",
      config: {
        pageSize: 5e3,
        pollIntervalSeconds: 300,
        defaultHistoryScope: "currentBranch"
      }
    });
    port.emit({ type: "config", config: { pageSize: "big" } });
    port.emit({ type: "visibility", visible: "yes" });
    import_strict.default.equal(seen.length, 4);
    unsubscribe();
  }
  {
    const port = fakePort();
    const api = fakeApi();
    const host = createVsCodeHost({
      getVsCodeApi: api.acquire,
      getMessagePort: () => port
    });
    host.openSettings?.();
    import_strict.default.deepEqual(api.posted, [{ type: "ready" }, { type: "openSettings" }]);
  }
  console.log("host-vscode bridge tests passed");
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
