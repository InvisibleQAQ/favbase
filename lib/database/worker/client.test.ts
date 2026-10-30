import { describe, expect, it, vi } from 'vitest';

import { FakeWorker } from '@/tests/fake-worker-support';

import {
  PGliteWorkerClient,
  PGliteWorkerOpenError,
  PGliteWorkerProtocolError,
} from './client';

function startClient() {
  const worker = new FakeWorker();
  return {
    worker,
    client: new PGliteWorkerClient(worker as unknown as Worker, { preferIdb: false }),
  };
}

async function startReadyClient() {
  const started = startClient();
  started.worker.reply({ type: 'ready' });
  await started.client.ready;
  return started;
}

/** Everything posted after `start`, which is always first. */
function requestsTo(worker: FakeWorker): unknown[] {
  return worker.posted.slice(1);
}

/** Requests post a tick after the call, once `ready` has been awaited. */
async function postedRequest(worker: FakeWorker, index: number) {
  await vi.waitFor(() => expect(requestsTo(worker).length).toBeGreaterThan(index));
  return requestsTo(worker)[index] as { id: number };
}

describe('PGliteWorkerClient start', () => {
  it.each([true, false])('posts start with preferIdb %s before anything else', (preferIdb) => {
    const worker = new FakeWorker();

    new PGliteWorkerClient(worker as unknown as Worker, { preferIdb });

    expect(worker.posted).toEqual([{ type: 'start', preferIdb }]);
  });

  it('listens before it posts start, so an instant failure is not lost', () => {
    const worker = new FakeWorker();
    const postMessage = vi.spyOn(worker, 'postMessage');
    const addEventListener = vi.spyOn(worker, 'addEventListener');

    new PGliteWorkerClient(worker as unknown as Worker, { preferIdb: false });

    expect(addEventListener.mock.calls.map(([type]) => type)).toEqual([
      'message',
      'error',
      'messageerror',
    ]);
    const lastListen = addEventListener.mock.invocationCallOrder.at(-1)!;
    expect(lastListen).toBeLessThan(postMessage.mock.invocationCallOrder[0]);
  });
});

describe('PGliteWorkerClient requests', () => {
  it('holds requests back until the Worker is listening', async () => {
    const { worker, client } = startClient();

    const query = client.query('SELECT 1');
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(requestsTo(worker)).toEqual([]);

    worker.reply({ type: 'ready' });
    const { id } = await postedRequest(worker, 0);
    worker.reply({ id, ok: true, data: { rows: [[1]] } });

    await expect(query).resolves.toEqual({ rows: [[1]] });
  });

  it('sends only sql, params and rowMode, with Date params intact', async () => {
    const { worker, client } = await startReadyClient();
    const at = new Date(0);

    void client.query('SELECT $1', [at], { rowMode: 'array' });

    expect(await postedRequest(worker, 0)).toEqual({
      id: expect.any(Number),
      op: 'query',
      sql: 'SELECT $1',
      params: [at],
      rowMode: 'array',
    });
  });

  it('settles each request from its own response, in any order', async () => {
    const { worker, client } = await startReadyClient();

    const first = client.query('SELECT 1');
    const second = client.query('SELECT 2');
    const { id: firstId } = await postedRequest(worker, 0);
    const { id: secondId } = await postedRequest(worker, 1);

    worker.reply({ id: secondId, ok: true, data: { rows: [[2]] } });
    worker.reply({ id: firstId, ok: true, data: { rows: [[1]] } });

    await expect(first).resolves.toMatchObject({ rows: [[1]] });
    await expect(second).resolves.toMatchObject({ rows: [[2]] });
  });

  it('returns rows, fields and affectedRows as the Worker sent them', async () => {
    const { worker, client } = await startReadyClient();
    const at = new Date(0);
    const data = {
      rows: [{ at }],
      fields: [{ name: 'at', dataTypeID: 1114 }],
      affectedRows: 3,
    };

    const query = client.query('SELECT now() AS at', undefined, { rowMode: 'object' });
    const { id } = await postedRequest(worker, 0);
    worker.reply({ id, ok: true, data });

    await expect(query).resolves.toEqual(data);
  });

  it('resolves an exec on its null result', async () => {
    const { worker, client } = await startReadyClient();

    const exec = client.exec('SELECT 1');
    expect(await postedRequest(worker, 0)).toEqual({
      id: expect.any(Number),
      op: 'exec',
      sql: 'SELECT 1',
    });
    worker.reply({ id: (requestsTo(worker)[0] as { id: number }).id, ok: true, data: null });

    await expect(exec).resolves.toBeUndefined();
  });

  it('rejects a query the Worker answered with no result', async () => {
    const { worker, client } = await startReadyClient();

    const query = client.query('SELECT 1');
    const { id } = await postedRequest(worker, 0);
    worker.reply({ id, ok: true, data: null });

    await expect(query).rejects.toBeInstanceOf(PGliteWorkerProtocolError);
  });

  it('passes a database error through and stays usable', async () => {
    const { worker, client } = await startReadyClient();

    const failing = client.query('SELECT 1/0');
    const { id: failingId } = await postedRequest(worker, 0);
    worker.reply({ id: failingId, ok: false, error: 'division by zero' });
    await expect(failing).rejects.toThrow('division by zero');

    const next = client.query('SELECT 1');
    const { id: nextId } = await postedRequest(worker, 1);
    worker.reply({ id: nextId, ok: true, data: { rows: [[1]] } });
    await expect(next).resolves.toMatchObject({ rows: [[1]] });
    expect(worker.terminate).not.toHaveBeenCalled();
  });

  it('ignores a response nobody is waiting for', async () => {
    const { worker, client } = await startReadyClient();

    worker.reply({ id: 999, ok: true, data: null });

    expect(worker.terminate).not.toHaveBeenCalled();
    const query = client.query('SELECT 1');
    const { id } = await postedRequest(worker, 0);
    worker.reply({ id, ok: true, data: { rows: [] } });
    await expect(query).resolves.toEqual({ rows: [] });
  });

  it.each([
    ['a non-string statement', 42, undefined, undefined],
    ['params that are not an array', 'SELECT 1', 'a', undefined],
    ['an unknown row mode', 'SELECT 1', undefined, { rowMode: 'table' }],
  ])('rejects %s locally without posting it', async (_, sql, params, options) => {
    const { worker, client } = await startReadyClient();

    await expect(
      client.query(sql as string, params as unknown as unknown[], options as never),
    ).rejects.toBeInstanceOf(PGliteWorkerProtocolError);

    expect(requestsTo(worker)).toEqual([]);
    expect(worker.terminate).not.toHaveBeenCalled();
  });

  it('fails only the request that cannot be cloned', async () => {
    const { worker, client } = await startReadyClient();

    const inFlight = client.query('SELECT 1');
    const { id: inFlightId } = await postedRequest(worker, 0);

    await expect(client.query('SELECT $1', [() => {}])).rejects.toMatchObject({
      name: 'DataCloneError',
    });
    expect(worker.terminate).not.toHaveBeenCalled();

    worker.reply({ id: inFlightId, ok: true, data: { rows: [[1]] } });
    await expect(inFlight).resolves.toMatchObject({ rows: [[1]] });

    const next = client.query('SELECT 2');
    const { id: nextId } = await postedRequest(worker, 1);
    worker.reply({ id: nextId, ok: true, data: { rows: [[2]] } });
    await expect(next).resolves.toMatchObject({ rows: [[2]] });
  });
});

describe('PGliteWorkerClient failure', () => {
  it.each<[string, (worker: FakeWorker) => void, string]>([
    ['an uncaught error', (w) => w.dispatch('error', { message: 'Worker blew up' }), 'Worker blew up'],
    ['a script load failure', (w) => w.dispatch('error'), 'PGlite Worker crashed'],
    ['a messageerror', (w) => w.dispatch('messageerror'), 'Undecodable message'],
    ['an invalid message', (w) => w.reply({ id: 'x' }), 'Invalid message'],
  ])('rejects everything in flight and afterwards on %s', async (_, crash, message) => {
    const { worker, client } = await startReadyClient();
    const first = client.query('SELECT 1');
    const second = client.exec('SELECT 2');
    await postedRequest(worker, 1);

    crash(worker);

    await expect(first).rejects.toThrow(message);
    await expect(second).rejects.toThrow(message);
    await expect(client.query('SELECT 3')).rejects.toThrow(message);
    await expect(client.exec('SELECT 4')).rejects.toThrow(message);
    expect(requestsTo(worker)).toHaveLength(2);
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it('rejects ready and later calls when the Worker dies before ready', async () => {
    const { worker, client } = startClient();
    const beforeReady = client.query('SELECT 1');

    worker.dispatch('error', { message: 'load failed' });

    await expect(client.ready).rejects.toThrow('load failed');
    await expect(beforeReady).rejects.toThrow('load failed');
    await expect(client.exec('SELECT 2')).rejects.toThrow('load failed');
    expect(requestsTo(worker)).toEqual([]);
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it('rejects ready with the Worker message on open-failed', async () => {
    const { worker, client } = startClient();

    worker.reply({
      type: 'open-failed',
      phase: 'open',
      fallback: false,
      error: 'IndexedDB unavailable',
    });

    await expect(client.ready).rejects.toThrow('IndexedDB unavailable');
    await expect(client.query('SELECT 1')).rejects.toThrow('IndexedDB unavailable');
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it.each([
    ['copy', true],
    ['open', false],
  ])('carries the %s phase and fallback %s on the open error', async (phase, fallback) => {
    const { worker, client } = startClient();

    worker.reply({ type: 'open-failed', phase, fallback, error: 'boom' });

    const failure = await client.ready.catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(PGliteWorkerOpenError);
    expect(failure).toMatchObject({ message: 'boom', phase, fallback });
  });

  it('does not offer a fallback for a crash', async () => {
    const { worker, client } = startClient();

    worker.dispatch('error', { message: 'Worker blew up' });

    const failure = await client.ready.catch((err: unknown) => err);
    expect(failure).not.toBeInstanceOf(PGliteWorkerOpenError);
  });

  it('does not report an unhandled rejection when nobody awaits ready', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const { worker } = startClient();
      worker.dispatch('error', { message: 'load failed' });
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('terminate is idempotent and rejects what is in flight', async () => {
    const { worker, client } = await startReadyClient();
    const query = client.query('SELECT 1');
    await postedRequest(worker, 0);

    client.terminate();
    client.terminate();

    await expect(query).rejects.toThrow('terminated');
    await expect(client.query('SELECT 2')).rejects.toThrow('terminated');
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it('does not terminate twice, or change the failure, after a crash', async () => {
    const { worker, client } = await startReadyClient();

    worker.dispatch('error', { message: 'first failure' });
    worker.dispatch('messageerror');
    worker.reply({
      type: 'open-failed',
      phase: 'open',
      fallback: false,
      error: 'second failure',
    });
    client.terminate();

    await expect(client.query('SELECT 1')).rejects.toThrow('first failure');
    expect(worker.terminate).toHaveBeenCalledOnce();
  });
});
