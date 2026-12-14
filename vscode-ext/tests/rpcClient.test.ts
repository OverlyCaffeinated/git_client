/** Pure-Node tests for RpcClient — no VS Code runtime is required. */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  RpcClient,
  type RpcProcess,
  type SpawnFunction,
} from '../src/rpcClient';

class FakeProcess extends EventEmitter implements RpcProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;

  kill(): boolean {
    this.killed = true;
    return true;
  }
}

function harness() {
  const processes: FakeProcess[] = [];
  const logs: string[] = [];
  const client = new RpcClient({
    binaryPath: '/fake/git-rpc',
    logger: { appendLine: (line) => logs.push(line) },
    spawn: (() => {
      const child = new FakeProcess();
      processes.push(child);
      return child;
    }) as SpawnFunction,
  });
  return { client, processes, logs };
}

function reply(child: FakeProcess, id: number, result: unknown): void {
  child.stdout.write(`${JSON.stringify({ id, ok: true, result })}\n`);
}

test('correlates responses by id even when they arrive out of order', async () => {
  const { client, processes } = harness();
  const first = client.call<{ path: string }>('open_repository', { path: '/one' });
  const second = client.call<string>('head_label', { path: '/two' });

  const child = processes[0];
  reply(child, 2, 'main');
  reply(child, 1, { path: '/one' });

  assert.deepEqual(await second, 'main');
  assert.deepEqual(await first, { path: '/one' });
  client.dispose();
});

test('rejects with the exact GitError object from a failed response', async () => {
  const { client, processes } = harness();
  const gitError = {
    kind: 'notARepository',
    message: 'Not a git repository',
    hint: 'Open a repository',
    details: null,
    friendly: 'This folder is not a Git repository.',
  };
  const pending = client.call('get_snapshot', { path: '/nope' });
  processes[0].stdout.write(`${JSON.stringify({ id: 1, ok: false, error: gitError })}\n`);

  await assert.rejects(pending, (thrown: unknown) => {
    assert.deepEqual(thrown, gitError);
    return true;
  });
  client.dispose();
});

test('buffers partial NDJSON frames and ignores malformed lines', async () => {
  const { client, processes, logs } = harness();
  const pending = client.call<number>('check_external_changes', { path: '/one' });
  const frame = `${JSON.stringify({ id: 1, ok: true, result: 42 })}\n`;
  processes[0].stdout.write('not json\n');
  processes[0].stdout.write(frame.slice(0, 12));
  processes[0].stdout.write(frame.slice(12));

  assert.equal(await pending, 42);
  assert.ok(logs.some((line) => line.includes('malformed response')));
  client.dispose();
});

test('logs child stderr to the supplied output channel', async () => {
  const { client, processes, logs } = harness();
  const pending = client.call('head_label', { path: '/one' });
  processes[0].stderr.write('git-rpc: advisory message\n');
  reply(processes[0], 1, 'main');

  assert.equal(await pending, 'main');
  assert.ok(logs.some((line) => line.includes('advisory message')));
  client.dispose();
});

test('unexpected exit rejects pending requests and the next call restarts the child', async () => {
  const { client, processes } = harness();
  const pending = client.call('get_snapshot', { path: '/one' });
  processes[0].emit('exit', 7, null);

  await assert.rejects(pending, /exited unexpectedly \(code 7\)/);

  const next = client.call<boolean>('validate_path', { path: '/two' });
  assert.equal(processes.length, 2);
  reply(processes[1], 2, true);
  assert.equal(await next, true);
  client.dispose();
});

test('spawn errors reject pending requests and allow a restart', async () => {
  const { client, processes } = harness();
  const pending = client.call('head_label', { path: '/one' });
  processes[0].emit('error', new Error('spawn ENOENT'));

  await assert.rejects(pending, /failed to start: spawn ENOENT/);

  const next = client.call<string>('head_label', { path: '/two' });
  assert.equal(processes.length, 2);
  reply(processes[1], 2, 'main');
  assert.equal(await next, 'main');
  client.dispose();
});

test('dispose kills the child, rejects pending calls and refuses new ones', async () => {
  const { client, processes } = harness();
  const pending = client.call('head_label', { path: '/one' });

  client.dispose();

  assert.equal(processes[0].killed, true);
  await assert.rejects(pending, /disposed/);
  await assert.rejects(client.call('head_label', { path: '/two' }), /disposed/);
});

test('stdin stream errors are handled instead of crashing the extension host', async () => {
  const { client, processes, logs } = harness();
  const pending = client.call<string>('head_label', { path: '/one' });

  // Node treats an unhandled 'error' on a stream as uncaught; with the listener
  // in place this emit must not throw.
  processes[0].stdin.emit('error', new Error('write EPIPE'));

  assert.ok(logs.some((line) => line.includes('stdin error: write EPIPE')));
  reply(processes[0], 1, 'main');
  assert.equal(await pending, 'main');
  client.dispose();
});

test('stale events from a dead child cannot clobber a restarted child', async () => {
  const { client, processes, logs } = harness();
  const first = client.call<string>('head_label', { path: '/one' });
  processes[0].emit('error', new Error('spawn ENOENT'));
  await assert.rejects(first, /failed to start: spawn ENOENT/);

  const second = client.call<string>('head_label', { path: '/two' });
  assert.equal(processes.length, 2);

  // Late stdout/error/exit from the orphaned child must all be ignored.
  processes[0].stdout.write(`${JSON.stringify({ id: 2, ok: true, result: 'stale' })}\n`);
  processes[0].emit('error', new Error('late process error'));
  processes[0].emit('exit', 1, null);

  reply(processes[1], 2, 'main');
  assert.equal(await second, 'main');
  assert.equal(logs.some((line) => line.includes('late process error')), false);

  const third = client.call<string>('head_label', { path: '/three' });
  assert.equal(processes.length, 2, 'a stale exit must not orphan the live child');
  reply(processes[1], 3, 'develop');
  assert.equal(await third, 'develop');
  client.dispose();
});

test('unserializable params reject without leaving a pending request', async () => {
  const { client, processes, logs } = harness();
  const circular: Record<string, unknown> = {};
  circular.self = circular;

  await assert.rejects(client.call('head_label', circular), /circular/i);

  // The id consumed by the failed call must have no entry in `pending`.
  processes[0].stdout.write(`${JSON.stringify({ id: 1, ok: true, result: 'ghost' })}\n`);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(logs.some((line) => line.includes('no pending request for id 1')));

  const next = client.call<string>('head_label', { path: '/two' });
  reply(processes[0], 2, 'main');
  assert.equal(await next, 'main');
  client.dispose();
});
