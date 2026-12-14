/**
 * Supervisor for the long-lived `git-rpc` child process (GIT-56).
 *
 * `git-rpc` speaks newline-delimited JSON over stdio: one request object per
 * line on stdin, one response object per line on stdout, responses correlated
 * by an integer `id` and allowed to arrive out of order. stdout is reserved for
 * protocol frames; diagnostics go to a VS Code OutputChannel supplied by the
 * caller. Keeping VS Code out of this module means the correlation/exit logic
 * can be unit tested in plain Node.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';

/** Minimal shape of a VS Code OutputChannel (avoids importing `vscode` here). */
export interface RpcLogger {
  appendLine(value: string): void;
}

/** The subset of `ChildProcess` this module needs; also easy to fake in tests. */
export interface RpcProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  on(event: string, listener: (...args: any[]) => void): RpcProcess;
  kill(signal?: string): boolean;
}

export interface SpawnOptions {
  cwd?: string;
  stdio: ['pipe', 'pipe', 'pipe'];
}

export type SpawnFunction = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => RpcProcess;

interface PendingRequest {
  resolve(value: unknown): void;
  reject(reason: unknown): void;
}

interface RpcResponse {
  id?: number;
  ok?: boolean;
  result?: unknown;
  error?: unknown;
}

export interface RpcClientOptions {
  /** Extension directory (`extensionUri.fsPath`). Defaults to the bundle's parent. */
  extensionPath?: string;
  /** Skip binary discovery; useful for tests or an explicitly located binary. */
  binaryPath?: string;
  logger?: RpcLogger;
  /** Injectable so tests can supply a fake child process. */
  spawn?: SpawnFunction;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class RpcClient {
  private readonly logger: RpcLogger;
  private readonly spawnProcess: SpawnFunction;
  private readonly extensionPath: string;
  private readonly configuredBinary: string | undefined;

  private child: RpcProcess | null = null;
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private buffer = '';
  private disposed = false;
  private stopping = false;

  constructor(options: RpcClientOptions = {}) {
    this.logger = options.logger ?? { appendLine: () => undefined };
    this.spawnProcess = options.spawn ?? (nodeSpawn as unknown as SpawnFunction);
    this.extensionPath = options.extensionPath ?? resolve(__dirname, '..');
    this.configuredBinary = options.binaryPath;
  }

  /**
   * Send one request and resolve with its `result` or reject with the raw
   * serialized `GitError` in `error`. A binary that exited is restarted lazily
   * on the next call.
   */
  call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new Error('Overly Caffeinated Git: RPC client has been disposed.'));
    }

    let child: RpcProcess;
    try {
      child = this.ensureStarted();
    } catch (error) {
      return Promise.reject(error);
    }

    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      const line = `${JSON.stringify({ id, method, params })}\n`;
      child.stdin.write(line, (error) => {
        if (!error) return;
        const request = this.pending.get(id);
        if (!request) return;
        this.pending.delete(id);
        this.logger.appendLine(`git-rpc: stdin write failed: ${error.message}`);
        request.reject(new Error(`Could not send request to git-rpc: ${error.message}`));
      });
    });
  }

  /** Kill the child and fail anything still in flight. Called on deactivate. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const child = this.child;
    this.child = null;
    this.buffer = '';
    this.stopping = true;
    if (child) {
      try {
        child.kill();
      } catch (error) {
        this.logger.appendLine(`git-rpc: could not stop process: ${messageOf(error)}`);
      }
    }
    this.rejectPending(new Error('Overly Caffeinated Git: RPC client was disposed.'));
  }

  /** Packaged binary first, then the local Cargo build outputs. */
  private resolveBinary(): string | null {
    if (this.configuredBinary) return this.configuredBinary;
    const names = process.platform === 'win32'
      ? ['git-rpc.exe', 'git-rpc']
      : ['git-rpc', 'git-rpc.exe'];
    const candidates = [
      ...names.map((name) => join(this.extensionPath, 'bin', name)),
      ...names.flatMap((name) => [
        join(this.extensionPath, '..', 'target', 'debug', name),
        join(this.extensionPath, '..', 'target', 'release', name),
      ]),
    ];
    return candidates.find((candidate) => existsSync(candidate)) ?? null;
  }

  private ensureStarted(): RpcProcess {
    if (this.child) return this.child;

    const binary = this.resolveBinary();
    if (!binary) {
      throw new Error(
        'git-rpc binary not found. Build it with "cargo build -p git-rpc" or package it as bin/git-rpc in the extension.',
      );
    }

    let child: RpcProcess;
    try {
      child = this.spawnProcess(binary, [], {
        cwd: this.extensionPath,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      throw new Error(`Could not start git-rpc: ${messageOf(error)}`);
    }

    this.child = child;
    this.buffer = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string | Buffer) => this.onStdout(chunk));
    child.stderr.on('data', (chunk: string | Buffer) => this.onStderr(chunk));
    child.on('error', (error: Error) => this.onProcessError(error));
    child.on('exit', (code: number | null, signal: string | null) => this.onExit(code, signal));
    return child;
  }

  private onStdout(chunk: string | Buffer): void {
    this.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let newline = this.buffer.indexOf('\n');
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) this.handleLine(line);
      newline = this.buffer.indexOf('\n');
    }
  }

  private handleLine(line: string): void {
    let response: RpcResponse;
    try {
      response = JSON.parse(line) as RpcResponse;
    } catch {
      this.logger.appendLine(`git-rpc: malformed response line: ${line}`);
      return;
    }

    if (typeof response?.id !== 'number') {
      this.logger.appendLine('git-rpc: ignored a response without a numeric id.');
      return;
    }
    const request = this.pending.get(response.id);
    if (!request) {
      this.logger.appendLine(`git-rpc: no pending request for id ${response.id}.`);
      return;
    }
    this.pending.delete(response.id);
    if (response.ok === true) {
      request.resolve(response.result);
    } else {
      // The contract preserves the whole GitError object so the shared UI can
      // render its friendly/hint/details fields exactly as on the desktop.
      request.reject(response.error ?? new Error('git-rpc request failed.'));
    }
  }

  private onStderr(chunk: string | Buffer): void {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    for (const line of text.split('\n')) {
      if (line.trim()) this.logger.appendLine(line);
    }
  }

  private onProcessError(error: Error): void {
    this.logger.appendLine(`git-rpc: process error: ${messageOf(error)}`);
    this.child = null;
    this.rejectPending(new Error(`git-rpc failed to start: ${messageOf(error)}`));
  }

  private onExit(code: number | null, signal: string | null): void {
    this.child = null;
    this.buffer = '';
    if (this.stopping) {
      this.stopping = false;
      return;
    }
    const reason = signal
      ? `git-rpc exited unexpectedly (signal ${signal}).`
      : `git-rpc exited unexpectedly (code ${code ?? 'unknown'}).`;
    this.logger.appendLine(`git-rpc: ${reason}`);
    this.rejectPending(new Error(reason));
  }

  private rejectPending(reason: unknown): void {
    for (const request of this.pending.values()) request.reject(reason);
    this.pending.clear();
  }
}
