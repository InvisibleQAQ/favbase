import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { drizzle } from 'drizzle-orm/pglite';
import { asc, eq } from 'drizzle-orm';
import * as schema from '@/lib/database/schema';
import { runMigrations } from '@/lib/database/migrations';
import type { FavbaseDb } from '@/lib/database';
import { replaceItemChunks } from '@/lib/embedding/vector-store';
import type { DatabaseExecutor, RpcRequest, RpcResponse, RpcTransport } from './types';
import { PGliteSharedProxy } from './proxy-driver';
import { DatabaseRpcHandler } from './rpc-handler';

const CHANNEL_NAME = 'test-database-rpc';

type PortMessageListener = (message: unknown) => void;
type PortConnectListener = (port: chrome.runtime.Port) => void;

interface TestRpcClient {
  transport: RpcTransport;
  disconnect(): void;
}

describe('DatabaseRpcHandler transaction ownership', () => {
  let pg: PGlite;
  let connectListener: PortConnectListener;
  let proxyA: PGliteSharedProxy;
  let proxyB: PGliteSharedProxy;
  let dbA: FavbaseDb;
  let dbB: FavbaseDb;

  let rawRequestId = 8_000_000_000_000_000;
  let connectionCount = 0;

  /** The handler's seam over real Postgres. Delegates per call so `rejectAfterRunning` spies apply. */
  function executorOver(session: DatabaseExecutor): DatabaseExecutor {
    return {
      query: (sql, params, options) => session.query(sql, params, options),
      exec: (sql) => session.exec(sql),
    };
  }

  function createClient(name = `${CHANNEL_NAME}:${++connectionCount}`): TestRpcClient {
    let requestListener: PortMessageListener | null = null;
    let disconnectListener: (() => void) | null = null;
    const responseListeners = new Set<(response: RpcResponse) => void>();
    const port = {
      name,
      onMessage: {
        addListener(listener: PortMessageListener) {
          requestListener = listener;
        },
      },
      onDisconnect: {
        addListener(listener: () => void) {
          disconnectListener = listener;
        },
      },
      postMessage(message: RpcResponse) {
        for (const listener of responseListeners) listener(message);
      },
    } as unknown as chrome.runtime.Port;

    connectListener(port);

    return {
      transport: {
        post(request: RpcRequest) {
          queueMicrotask(() => requestListener?.(request));
        },
        subscribe(listener) {
          responseListeners.add(listener);
          return () => responseListeners.delete(listener);
        },
      },
      disconnect() {
        disconnectListener?.();
      },
    };
  }

  function callRaw(
    client: TestRpcClient,
    request: Omit<RpcRequest, 'id'>,
  ): Promise<RpcResponse> {
    return callRawWithId(client, ++rawRequestId, request);
  }

  function callRawWithId(
    client: TestRpcClient,
    id: number,
    request: Omit<RpcRequest, 'id'>,
  ): Promise<RpcResponse> {
    return new Promise((resolve) => {
      const unsubscribe = client.transport.subscribe((response) => {
        if (response.id !== id) return;
        unsubscribe();
        resolve(response);
      });
      client.transport.post({ ...request, id });
    });
  }

  /** Each listed statement runs inside Postgres; only its post-statement sync rejects. */
  function rejectAfterRunning(failures: Partial<Record<string, Error>>) {
    const query = pg.query.bind(pg);
    return vi.spyOn(pg, 'query').mockImplementation((async (
      ...args: Parameters<typeof query>
    ) => {
      const result = await query(...args);
      const failure = failures[args[0]];
      if (failure) throw failure;
      return result;
    }) as typeof pg.query);
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeAll(async () => {
    vi.stubGlobal('chrome', {
      runtime: {
        onConnect: {
          addListener(listener: PortConnectListener) {
            connectListener = listener;
          },
        },
      },
    });

    const handler = DatabaseRpcHandler.getInstance();
    handler.startListening(CHANNEL_NAME);
    pg = await PGlite.create({ extensions: { vector, uuid_ossp, pg_trgm } });
    await runMigrations(pg);
    await pg.exec(`
      CREATE TABLE transaction_probe (
        id INTEGER PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE deferred_commit_probe (
        value INTEGER,
        CONSTRAINT deferred_commit_probe_unique
          UNIQUE (value) DEFERRABLE INITIALLY DEFERRED
      );
    `);
    handler.setPGlite(executorOver(pg));

    proxyA = new PGliteSharedProxy(createClient().transport);
    proxyB = new PGliteSharedProxy(createClient().transport);
    await Promise.all([proxyA.waitReady, proxyB.waitReady]);
    dbA = drizzle({ client: proxyA as unknown as PGlite, schema });
    dbB = drizzle({ client: proxyB as unknown as PGlite, schema });
  });

  afterAll(async () => {
    await Promise.all([proxyA.close(), proxyB.close()]);
    await DatabaseRpcHandler.getInstance().stop();
    await pg.close();
    vi.unstubAllGlobals();
  });

  it('keeps one proxy transaction durable when another proxy rolls back', async () => {
    let releaseProxyA!: () => void;
    const proxyACanCommit = new Promise<void>((resolve) => {
      releaseProxyA = resolve;
    });
    let proxyAInserted!: () => void;
    const proxyAInsertFinished = new Promise<void>((resolve) => {
      proxyAInserted = resolve;
    });

    const transactionA = proxyA.transaction(async (tx) => {
      const inserted = await tx.query<[number, string]>(
        'INSERT INTO transaction_probe (id, value) VALUES ($1, $2) RETURNING id, value',
        [1, 'must-survive'],
      );
      proxyAInserted();
      await proxyACanCommit;
      return inserted.rows;
    });

    await proxyAInsertFinished;
    let proxyBTransactionStarted = false;
    const transactionB = proxyB.transaction(async () => {
      proxyBTransactionStarted = true;
      throw new Error('proxy B aborts only its own transaction');
    });

    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(proxyBTransactionStarted).toBe(false);

    releaseProxyA();
    await expect(transactionA).resolves.toEqual([[1, 'must-survive']]);
    await expect(transactionB).rejects.toThrow('proxy B aborts only its own transaction');

    const visible = await proxyB.query<[number, string]>(
      'SELECT id, value FROM transaction_probe ORDER BY id',
    );
    expect(visible.rows).toEqual([[1, 'must-survive']]);
  });

  it('correlates equal request ids independently on different ports', async () => {
    const clientA = createClient();
    const clientB = createClient();
    const sharedRequestId = 7_000_000_000_000_001;
    const responses = Promise.all([
      callRawWithId(clientA, sharedRequestId, {
        op: 'query',
        payload: { sql: 'SELECT 11', rowMode: 'array' },
      }),
      callRawWithId(clientB, sharedRequestId, {
        op: 'query',
        payload: { sql: 'SELECT 22', rowMode: 'array' },
      }),
    ]);

    const settled = await Promise.race([
      responses,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 250)),
    ]);
    expect(settled).toEqual([
      expect.objectContaining({
        ok: true,
        data: expect.objectContaining({ rows: [[11]] }),
      }),
      expect.objectContaining({
        ok: true,
        data: expect.objectContaining({ rows: [[22]] }),
      }),
    ]);

    clientA.disconnect();
    clientB.disconnect();
  });

  it('queues a foreign normal query until the active transaction commits', async () => {
    let releaseTransaction!: () => void;
    const mayCommit = new Promise<void>((resolve) => {
      releaseTransaction = resolve;
    });
    let inserted!: () => void;
    const insertFinished = new Promise<void>((resolve) => {
      inserted = resolve;
    });

    const transaction = proxyA.transaction(async (tx) => {
      await tx.query(
        'INSERT INTO transaction_probe (id, value) VALUES ($1, $2)',
        [2, 'visible-after-commit'],
      );
      inserted();
      await mayCommit;
    });
    await insertFinished;

    let observerSettled = false;
    const observerQuery = proxyB
      .query<[number, string]>(
        'SELECT id, value FROM transaction_probe WHERE id = $1',
        [2],
      )
      .then((result) => {
        observerSettled = true;
        return result;
      });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(observerSettled).toBe(false);

    releaseTransaction();
    await expect(transaction).resolves.toBeUndefined();
    await expect(observerQuery).resolves.toMatchObject({
      rows: [[2, 'visible-after-commit']],
    });
  });

  it('keeps concurrent transactions on one proxy serialized', async () => {
    let releaseFirst!: () => void;
    const firstMayCommit = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstStarted!: () => void;
    const firstDidStart = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });

    const first = proxyA.transaction(async () => {
      firstStarted();
      await firstMayCommit;
      return 'first';
    });
    await firstDidStart;

    let secondStarted = false;
    const second = proxyA.transaction(async () => {
      secondStarted = true;
      return 'second';
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(secondStarted).toBe(false);

    releaseFirst();
    await expect(Promise.all([first, second])).resolves.toEqual(['first', 'second']);
  });

  it('rolls back and releases ownership when the owning port disconnects', async () => {
    const owner = createClient();
    const observer = createClient();

    await expect(
      callRaw(owner, {
        op: 'transaction-begin',
        transactionId: 'disconnected-owner',
      }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      callRaw(owner, {
        op: 'query',
        transactionId: 'disconnected-owner',
        payload: {
          sql: "INSERT INTO transaction_probe (id, value) VALUES (3, 'must-roll-back')",
          rowMode: 'array',
        },
      }),
    ).resolves.toMatchObject({ ok: true });

    let observerSettled = false;
    const observerQuery = callRaw(observer, {
      op: 'query',
      payload: {
        sql: 'SELECT id FROM transaction_probe WHERE id = 3',
        rowMode: 'array',
      },
    }).then((response) => {
      observerSettled = true;
      return response;
    });

    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(observerSettled).toBe(false);

    owner.disconnect();

    await expect(
      Promise.race([
        observerQuery,
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error('observer remained blocked')), 250);
        }),
      ]),
    ).resolves.toMatchObject({
      ok: true,
      data: { rows: [] },
    });
    observer.disconnect();
  });

  it('rejects wrong-port and stale transaction identities', async () => {
    const owner = createClient();
    const intruder = createClient();
    const transactionId = 'identity-validation';

    await expect(
      callRaw(owner, { op: 'transaction-begin', transactionId }),
    ).resolves.toMatchObject({ ok: true });

    await expect(
      callRaw(intruder, {
        op: 'query',
        transactionId,
        payload: { sql: 'SELECT 1', rowMode: 'array' },
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('not the active owner'),
    });

    await expect(
      callRaw(owner, { op: 'transaction-rollback', transactionId }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      callRaw(owner, { op: 'transaction-begin', transactionId }),
    ).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('Stale transaction identity'),
    });
    await expect(
      callRaw(intruder, {
        op: 'query',
        payload: { sql: 'SELECT 1', rowMode: 'array' },
      }),
    ).resolves.toMatchObject({ ok: true, data: { rows: [[1]] } });

    owner.disconnect();
    intruder.disconnect();
  });

  it('rejects an expired transaction begin without acquiring ownership', async () => {
    const client = createClient();
    const expired = await callRaw(
      client,
      {
        op: 'transaction-begin',
        transactionId: 'expired-transaction',
        deadlineAt: Date.now() - 1,
      } as Omit<RpcRequest, 'id'>,
    );

    if (expired.ok) {
      await callRaw(client, {
        op: 'transaction-rollback',
        transactionId: 'expired-transaction',
      });
    }
    expect(expired).toMatchObject({
      ok: false,
      error: expect.stringContaining('expired'),
    });
    await expect(
      callRaw(client, {
        op: 'query',
        payload: { sql: 'SELECT 1', rowMode: 'array' },
      }),
    ).resolves.toMatchObject({ ok: true, data: { rows: [[1]] } });
    client.disconnect();
  });

  it('rolls back a BEGIN that took effect before its sync rejected', async () => {
    const client = createClient();
    const syncFailure = new Error('The serialized keys and/or value are too large');
    const query = rejectAfterRunning({ BEGIN: syncFailure });

    await expect(
      callRaw(client, { op: 'transaction-begin', transactionId: 'begin-sync-failed' }),
    ).resolves.toMatchObject({ ok: false, error: syncFailure.message });

    expect(query.mock.calls.map(([sql]) => sql)).toEqual(['BEGIN', 'ROLLBACK']);
    query.mockRestore();
    expect(pg.isInTransaction()).toBe(false);

    await expect(
      callRaw(client, {
        op: 'query',
        payload: { sql: 'SELECT 1', rowMode: 'array' },
      }),
    ).resolves.toMatchObject({ ok: true, data: { rows: [[1]] } });
    await expect(
      callRaw(client, { op: 'transaction-begin', transactionId: 'after-failed-begin' }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      callRaw(client, { op: 'transaction-commit', transactionId: 'after-failed-begin' }),
    ).resolves.toMatchObject({ ok: true });
    expect(pg.isInTransaction()).toBe(false);

    client.disconnect();
  });

  it('keeps the BEGIN error when the rollback after it rejects too', async () => {
    const client = createClient();
    const query = rejectAfterRunning({
      BEGIN: new Error('begin sync failed'),
      ROLLBACK: new Error('rollback sync failed'),
    });

    await expect(
      callRaw(client, { op: 'transaction-begin', transactionId: 'rollback-sync-failed' }),
    ).resolves.toMatchObject({ ok: false, error: 'begin sync failed' });

    query.mockRestore();
    expect(pg.isInTransaction()).toBe(false);
    client.disconnect();
  });

  it('releases the owner when its lifecycle deadline is invalid', async () => {
    const owner = createClient();
    const observer = createClient();
    const transactionId = 'invalid-deadline-owner';

    await expect(
      callRaw(owner, { op: 'transaction-begin', transactionId }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      callRaw(owner, {
        op: 'transaction-rollback',
        transactionId,
        deadlineAt: Number.NaN,
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('invalid deadline'),
    });

    const observerQuery = callRaw(observer, {
      op: 'query',
      payload: { sql: 'SELECT 1', rowMode: 'array' },
    });
    const settled = await Promise.race([
      observerQuery,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 250)),
    ]);
    if (settled === null) {
      await callRaw(owner, { op: 'transaction-rollback', transactionId });
    }
    expect(settled).toMatchObject({ ok: true, data: { rows: [[1]] } });

    owner.disconnect();
    observer.disconnect();
  });

  it('makes replaced item chunks visible after commit from another proxy', async () => {
    const [author] = await dbB
      .insert(schema.authors)
      .values({
        platform: 'bookmarks',
        platformAuthorId: 'rpc-chunk-author',
        name: 'RPC Author',
      })
      .returning();
    const [item] = await dbB
      .insert(schema.items)
      .values({
        platform: 'bookmarks',
        platformItemId: 'rpc-chunk-item',
        authorId: author.id,
        title: 'RPC chunk persistence',
        authorName: author.name,
        originalUrl: 'https://example.com/rpc-chunk-item',
        contentState: 'has_content',
      })
      .returning();

    await expect(
      replaceItemChunks(dbA, item.id, [
        { text: 'first durable chunk' },
        { text: 'second durable chunk' },
      ]),
    ).resolves.toEqual([
      expect.objectContaining({ chunkIndex: 0, chunkText: 'first durable chunk' }),
      expect.objectContaining({ chunkIndex: 1, chunkText: 'second durable chunk' }),
    ]);

    await expect(
      dbB
        .select({
          chunkIndex: schema.itemChunks.chunkIndex,
          chunkText: schema.itemChunks.chunkText,
        })
        .from(schema.itemChunks)
        .where(eq(schema.itemChunks.itemId, item.id))
        .orderBy(asc(schema.itemChunks.chunkIndex)),
    ).resolves.toEqual([
      { chunkIndex: 0, chunkText: 'first durable chunk' },
      { chunkIndex: 1, chunkText: 'second durable chunk' },
    ]);

    await expect(
      replaceItemChunks(dbA, item.id, [{ text: null as unknown as string }]),
    ).rejects.toThrow();
    await expect(
      dbB
        .select({ chunkText: schema.itemChunks.chunkText })
        .from(schema.itemChunks)
        .where(eq(schema.itemChunks.itemId, item.id))
        .orderBy(asc(schema.itemChunks.chunkIndex)),
    ).resolves.toEqual([
      { chunkText: 'first durable chunk' },
      { chunkText: 'second durable chunk' },
    ]);
  });

  it('rejects a transaction whose commit fails and releases the owner', async () => {
    await expect(
      proxyA.transaction(async (tx) => {
        await tx.query('INSERT INTO deferred_commit_probe (value) VALUES (1), (1)');
        return 'must-not-resolve';
      }),
    ).rejects.toThrow('duplicate key value violates unique constraint');

    await expect(
      proxyB.query<[number]>('SELECT count(*)::int FROM deferred_commit_probe'),
    ).resolves.toMatchObject({ rows: [[0]] });
  });

  it('runs a request once when both ports of a connection carry it', async () => {
    const name = `${CHANNEL_NAME}:both-paths`;
    const direct = createClient(name);
    const relay = createClient(name);
    const relayAnswers: RpcResponse[] = [];
    relay.transport.subscribe((response) => relayAnswers.push(response));
    const id = ++rawRequestId;
    // Not `VALUES`: a second run has to add a row, not trip the primary key.
    const insert: Omit<RpcRequest, 'id'> = {
      op: 'query',
      payload: {
        sql: `
          INSERT INTO transaction_probe (id, value)
          SELECT COALESCE(max(id), 0) + 1, 'one-connection' FROM transaction_probe
        `,
        rowMode: 'array',
      },
    };

    relay.transport.post({ ...insert, id });
    await expect(callRawWithId(direct, id, insert)).resolves.toMatchObject({ ok: true });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(relayAnswers).toEqual([]);
    await expect(
      pg.query("SELECT value FROM transaction_probe WHERE value = 'one-connection'"),
    ).resolves.toMatchObject({ rows: [{ value: 'one-connection' }] });

    direct.disconnect();
    relay.disconnect();
  });

  it('accepts a connection name again once its served port disconnects', async () => {
    const name = `${CHANNEL_NAME}:reconnected`;
    createClient(name).disconnect();

    const client = createClient(name);

    await expect(
      callRaw(client, { op: 'query', payload: { sql: 'SELECT 1', rowMode: 'array' } }),
    ).resolves.toMatchObject({ ok: true, data: { rows: [[1]] } });
    client.disconnect();
  });

  it('keeps a name claimed when only the ignored port leaves', async () => {
    const name = `${CHANNEL_NAME}:ignored-leaves`;
    const direct = createClient(name);
    createClient(name).disconnect();

    const late = createClient(name);
    const answers: RpcResponse[] = [];
    late.transport.subscribe((response) => answers.push(response));
    late.transport.post({ id: ++rawRequestId, op: 'health' });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(answers).toEqual([]);
    await expect(callRaw(direct, { op: 'health' })).resolves.toMatchObject({ ok: true });
    direct.disconnect();
  });

  it('rolls back the served port\'s transaction when it leaves, with the ignored port still open', async () => {
    const name = `${CHANNEL_NAME}:direct-leaves`;
    const direct = createClient(name);
    const relay = createClient(name);
    const transactionId = 'direct-leaves';
    await expect(
      callRaw(direct, { op: 'transaction-begin', transactionId }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      callRaw(direct, {
        op: 'query',
        transactionId,
        payload: {
          sql: "INSERT INTO transaction_probe (id, value) VALUES (51, 'gone-with-the-port')",
          rowMode: 'array',
        },
      }),
    ).resolves.toMatchObject({ ok: true });

    direct.disconnect();

    // An ordinary query waits behind the owner, so it answering means the owner was released.
    await expect(
      callRaw(createClient(), {
        op: 'query',
        payload: { sql: 'SELECT value FROM transaction_probe WHERE id = 51', rowMode: 'array' },
      }),
    ).resolves.toMatchObject({ ok: true, data: { rows: [] } });
    relay.disconnect();
  });

  it('ignores a port named after the bare channel', async () => {
    const client = createClient(CHANNEL_NAME);
    const answers: RpcResponse[] = [];
    client.transport.subscribe((response) => answers.push(response));

    client.transport.post({ id: ++rawRequestId, op: 'health' });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(answers).toEqual([]);
  });

  it('keeps the served port\'s transaction when the ignored port disconnects', async () => {
    const name = `${CHANNEL_NAME}:relay-leaves`;
    const direct = createClient(name);
    const relay = createClient(name);
    const transactionId = 'relay-leaves';

    await expect(
      callRaw(direct, { op: 'transaction-begin', transactionId }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      callRaw(direct, {
        op: 'query',
        transactionId,
        payload: {
          sql: "INSERT INTO transaction_probe (id, value) VALUES (50, 'outlives-the-relay')",
          rowMode: 'array',
        },
      }),
    ).resolves.toMatchObject({ ok: true });

    relay.disconnect();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    await expect(
      callRaw(direct, { op: 'transaction-commit', transactionId }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      pg.query('SELECT value FROM transaction_probe WHERE id = 50'),
    ).resolves.toMatchObject({ rows: [{ value: 'outlives-the-relay' }] });

    direct.disconnect();
  });

  it('answers what arrives after stop with an error, and runs none of it', async () => {
    const handler = DatabaseRpcHandler.getInstance();
    const stopped = { ok: false, error: 'DatabaseRpcHandler stopped' };
    const client = createClient();
    await handler.stop();
    const query = vi.spyOn(pg, 'query');
    const exec = vi.spyOn(pg, 'exec');

    try {
      await expect(callRaw(client, { op: 'health' })).resolves.toMatchObject(stopped);
      await expect(
        callRaw(client, {
          op: 'query',
          payload: {
            sql: "INSERT INTO transaction_probe (id, value) VALUES (77, 'after-stop')",
            rowMode: 'array',
          },
        }),
      ).resolves.toMatchObject(stopped);
      await expect(
        callRaw(client, { op: 'exec', payload: { sql: 'DELETE FROM transaction_probe' } }),
      ).resolves.toMatchObject(stopped);
      await expect(
        callRaw(client, { op: 'transaction-begin', transactionId: 'after-stop' }),
      ).resolves.toMatchObject(stopped);
    } finally {
      handler.startListening(CHANNEL_NAME);
      handler.setPGlite(executorOver(pg));
    }

    // Recovery is what would release a request that was answered but left at the ready gate.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await expect(callRaw(client, { op: 'health' })).resolves.toMatchObject({ ok: true });
    expect(query).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
  });

  it('holds one answer for copies of a waiting health, and answers a copy landing after it', async () => {
    const handler = DatabaseRpcHandler.getInstance();
    const client = createClient();
    const answers: RpcResponse[] = [];
    client.transport.subscribe((response) => answers.push(response));
    const health: RpcRequest = { id: ++rawRequestId, op: 'health' };
    await handler.stop();
    handler.startListening(CHANNEL_NAME);

    client.transport.post(health);
    client.transport.post(health);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(answers).toEqual([]);

    handler.setPGlite(executorOver(pg));
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(answers).toHaveLength(1);

    client.transport.post(health);
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    expect(answers[1]).toMatchObject({ id: health.id, ok: true });
  });

  it('fails a new proxy at once after stop, instead of leaving it on the health timeout', async () => {
    const handler = DatabaseRpcHandler.getInstance();
    await handler.stop();

    try {
      const proxy = new PGliteSharedProxy(createClient().transport);

      await expect(proxy.waitReady).rejects.toThrow('DatabaseRpcHandler stopped');
    } finally {
      handler.startListening(CHANNEL_NAME);
      handler.setPGlite(executorOver(pg));
    }
  });

  it('rolls back on stop and rejects a begin whose port disconnected before readiness', async () => {
    const handler = DatabaseRpcHandler.getInstance();
    const owner = createClient();
    const observer = createClient();
    const transactionId = 'stop-owner';

    await expect(
      callRaw(owner, { op: 'transaction-begin', transactionId }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      callRaw(owner, {
        op: 'query',
        transactionId,
        payload: {
          sql: "INSERT INTO transaction_probe (id, value) VALUES (99, 'rollback-on-stop')",
          rowMode: 'array',
        },
      }),
    ).resolves.toMatchObject({ ok: true });

    const queuedObserver = callRaw(observer, {
      op: 'query',
      payload: { sql: 'SELECT 1', rowMode: 'array' },
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await handler.stop();
    await expect(queuedObserver).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('stopped'),
    });

    const rowsAfterStop = await pg.query('SELECT id FROM transaction_probe WHERE id = 99');
    if (rowsAfterStop.rows.length > 0) await pg.query('ROLLBACK');
    const stopRolledBack = rowsAfterStop.rows.length === 0;

    handler.startListening(CHANNEL_NAME);
    const disconnected = createClient();
    const lateBegin = callRaw(disconnected, {
      op: 'transaction-begin',
      transactionId: 'disconnected-before-ready',
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    disconnected.disconnect();
    handler.setPGlite(executorOver(pg));

    const lateResponse = await lateBegin;
    if (lateResponse.ok) {
      await callRaw(disconnected, {
        op: 'transaction-rollback',
        transactionId: 'disconnected-before-ready',
      });
    }
    expect(stopRolledBack).toBe(true);
    expect(lateResponse).toMatchObject({
      ok: false,
      error: expect.stringContaining('disconnected'),
    });
    await expect(
      callRaw(createClient(), {
        op: 'query',
        payload: { sql: 'SELECT 1', rowMode: 'array' },
      }),
    ).resolves.toMatchObject({ ok: true, data: { rows: [[1]] } });

    owner.disconnect();
    observer.disconnect();
  });
});
