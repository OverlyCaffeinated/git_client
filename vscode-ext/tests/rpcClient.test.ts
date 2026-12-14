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
  killCount = 0;

  kill(): boolean {
    this.killed = true;
    this.killCount += 1;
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

/** Split a wire buffer at a fixed size plus any explicitly requested offsets. */
function chunkBuffer(buffer: Buffer, size: number, extraCuts: number[] = []): Buffer[] {
  const cuts = new Set<number>([0, buffer.length, ...extraCuts]);
  for (let offset = size; offset < buffer.length; offset += size) cuts.add(offset);
  const sorted = [...cuts].sort((a, b) => a - b);
  return sorted.slice(0, -1).map((start, index) => buffer.subarray(start, sorted[index + 1]));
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

test('frames multiple lines in one chunk and rejoins split UTF-8 characters', async () => {
  const { client, processes, logs } = harness();
  const first = client.call<string>('head_label', { path: '/one' });
  const second = client.call<string>('head_label', { path: '/two' });

  const wire = Buffer.from(
    `${JSON.stringify({ id: 1, ok: true, result: 'män' })}\n` +
      `${JSON.stringify({ id: 2, ok: true, result: '🌍 branch' })}\n`,
    'utf8',
  );
  // Deliberately cut inside the two-byte 'ä' and the four-byte emoji; Node's
  // `setEncoding('utf8')` decoder must reassemble them before framing.
  const umlaut = wire.indexOf(Buffer.from('ä', 'utf8'));
  const emoji = wire.indexOf(Buffer.from('🌍', 'utf8'));
  assert.ok(umlaut > 0 && emoji > umlaut);
  for (const piece of chunkBuffer(wire, 1024, [umlaut + 1, emoji + 2])) {
    processes[0].stdout.write(piece);
  }

  assert.equal(await first, 'män');
  assert.equal(await second, '🌍 branch');
  assert.equal(logs.length, 0, 'both complete frames parse in one pass');
  client.dispose();
});

test('parses a multi-megabyte NDJSON response split across hundreds of chunks', async () => {
  const { client, processes } = harness();
  const first = client.call<string>('head_label', { path: '/one' });
  const big = client.call<{ blob: string; marker: string }>('get_snapshot', { path: '/big' });
  const last = client.call<number>('check_external_changes', { path: '/two' });

  const expected = { blob: 'x'.repeat(3 * 1024 * 1024), marker: 'héllo 🌍' };
  const wire = Buffer.from(
    [
      JSON.stringify({ id: 1, ok: true, result: 'main' }),
      JSON.stringify({ id: 2, ok: true, result: expected }),
      JSON.stringify({ id: 3, ok: true, result: 42 }),
    ].join('\n') + '\n',
    'utf8',
  );
  assert.ok(wire.length > 3 * 1024 * 1024, 'the payload must be multi-megabyte');

  // 8 KiB pipe-sized pieces (~400 of them), with one cut forced inside the
  // emoji. The middle chunk contains both the end of frame 1 and the start of
  // frame 2; a later chunk contains all of frame 3.
  const emoji = wire.indexOf(Buffer.from('🌍', 'utf8'));
  const pieces = chunkBuffer(wire, 8 * 1024, [emoji + 1]);
  assert.ok(pieces.length > 300, `expected hundreds of chunks, got ${pieces.length}`);

  const started = Date.now();
  const child = processes[0];
  for (const piece of pieces) child.stdout.write(piece);

  assert.equal(await first, 'main');
  assert.deepEqual(await big, expected, 'no bytes lost or duplicated across chunks');
  assert.equal(await last, 42);
  const elapsed = Date.now() - started;
  // O(N^2) framing would rescan ~600 MB of prefix here and take seconds; a
  // linear scan of 3 MiB is milliseconds. Keep the bound generous for CI.
  assert.ok(elapsed < 2000, `framing/parsing took ${elapsed}ms`);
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

test('keeps many concurrent calls independent and resolves each by id', async () => {
  const { client, processes } = harness();
  const calls = Array.from({ length: 8 }, (_, index) =>
    client.call<number>('get_working_diff', { path: `/repo-${index}`, staged: false }),
  );

  const child = processes[0];
  // Replies arrive in a deliberately shuffled order; each promise must still
  // resolve with the value that belongs to its own request id.
  for (const index of [7, 3, 0, 5, 1, 6, 2, 4]) reply(child, index + 1, index * 10);

  assert.deepEqual(await Promise.all(calls), [0, 10, 20, 30, 40, 50, 60, 70]);
  client.dispose();
});

test('a crash rejects every pending call and restarts exactly one child', async () => {
  const { client, processes, logs } = harness();
  const first = client.call('get_snapshot', { path: '/one' });
  const second = client.call('head_label', { path: '/two' });
  assert.equal(processes.length, 1);

  processes[0].emit('exit', null, 'SIGKILL');
  await assert.rejects(first, /exited unexpectedly \(signal SIGKILL\)/);
  await assert.rejects(second, /exited unexpectedly \(signal SIGKILL\)/);
  assert.ok(logs.some((line) => line.includes('SIGKILL')));

  const next = client.call<string>('head_label', { path: '/three' });
  assert.equal(processes.length, 2);
  const another = client.call<string>('head_label', { path: '/four' });
  assert.equal(processes.length, 2, 'a healthy replacement child is reused');

  reply(processes[1], 4, 'four');
  reply(processes[1], 3, 'three');
  assert.equal(await next, 'three');
  assert.equal(await another, 'four');
  client.dispose();
});

test('ignores stale or non-numeric response ids without disturbing live calls', async () => {
  const { client, processes, logs } = harness();
  const pending = client.call<string>('head_label', { path: '/one' });

  processes[0].stdout.write(`${JSON.stringify({ id: 99, ok: true, result: 'stale' })}\n`);
  processes[0].stdout.write(`${JSON.stringify({ id: '1', ok: true, result: 'wrong type' })}\n`);
  reply(processes[0], 1, 'main');

  assert.equal(await pending, 'main');
  assert.ok(logs.some((line) => line.includes('no pending request for id 99')));
  assert.ok(logs.some((line) => line.includes('without a numeric id')));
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

test('dispose is idempotent and never kills the same child twice', () => {
  const { client, processes } = harness();
  client.call('head_label', { path: '/one' }).catch(() => undefined);

  client.dispose();
  client.dispose();

  assert.equal(processes.length, 1);
  assert.equal(processes[0].killCount, 1);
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
