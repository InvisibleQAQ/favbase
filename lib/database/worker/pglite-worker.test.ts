import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { stubIndexedDb } from '@/tests/indexed-db-stub-support';

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  runMigrations: vi.fn(async () => {}),
  vector: { name: 'vector' },
  uuidOssp: { name: 'uuid-ossp' },
  pgTrgm: { name: 'pg-trgm' },
}));

vi.mock('@electric-sql/pglite', () => ({
  IdbFs: class {
    constructor(readonly dataDir: string) {}
  },
  PGlite: { create: mocks.create },
}));
vi.mock('@electric-sql/pglite-pgvector', () => ({ vector: mocks.vector }));
vi.mock('@electric-sql/pglite/contrib/uuid_ossp', () => ({ uuid_ossp: mocks.uuidOssp }));
vi.mock('@electric-sql/pglite/contrib/pg_trgm', () => ({ pg_trgm: mocks.pgTrgm }));
vi.mock('../migrations', () => ({ runMigrations: mocks.runMigrations }));

const IDB_NAME = '/pglite/favbase';
const DURABLE_OPTIONS = {
  relaxedDurability: false,
  extensions: {
    vector: mocks.vector,
    uuid_ossp: mocks.uuidOssp,
    pg_trgm: mocks.pgTrgm,
  },
};

type MessageListener = (event: { data: unknown }) => void;

function stubWorkerScope() {
  const posted: unknown[] = [];
  const listeners: MessageListener[] = [];
  const scope = {
    postMessage: vi.fn((message: unknown) => {
      posted.push(message);
    }),
    addEventListener: vi.fn((_type: string, listener: MessageListener) => {
      listeners.push(listener);
    }),
  };
  vi.stubGlobal('self', scope);
  return {
    scope,
    posted,
    deliver(data: unknown) {
      for (const listener of listeners) listener({ data });
    },
  };
}

/** A lock granted when the test says so. `grant` returns the promise that keeps it held. */
function stubLocks() {
  let holder: (() => Promise<never>) | undefined;
  const request = vi.fn((_name: string, callback: () => Promise<never>) => {
    holder = callback;
    return new Promise<never>(() => {});
  });
  vi.stubGlobal('navigator', { locks: { request } });
  return { request, grant: () => holder!() };
}

function stubGrantedLock() {
  vi.stubGlobal('navigator', {
    locks: { request: (_name: string, callback: () => Promise<never>) => callback() },
  });
}

function fakeDatabase() {
  return {
    query: vi.fn(async (): Promise<unknown> => ({ rows: [], fields: [], affectedRows: 0 })),
    exec: vi.fn(async (): Promise<unknown> => []),
    close: vi.fn(async () => {}),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

async function flushMacrotask(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.create.mockReset();
  mocks.runMigrations.mockReset();
  mocks.runMigrations.mockImplementation(async () => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function bootWorker() {
  const worker = stubWorkerScope();
  stubGrantedLock();
  stubIndexedDb({ [IDB_NAME]: [`${IDB_NAME}/PG_VERSION`] });
  const pg = fakeDatabase();
  mocks.create.mockResolvedValue(pg);

  await import('./pglite-worker');
  await vi.waitFor(() => expect(worker.posted).toEqual([{ type: 'ready' }]));
  worker.posted.length = 0;
  return { ...worker, pg };
}

describe('pglite-worker startup', () => {
  it('touches neither IndexedDB nor PGlite before it holds the Web Lock (docs/42 R3)', async () => {
    const { posted } = stubWorkerScope();
    const { request, grant } = stubLocks();
    stubIndexedDb({ [IDB_NAME]: [`${IDB_NAME}/PG_VERSION`] });
    const databases = vi.spyOn(indexedDB, 'databases');
    mocks.create.mockResolvedValue(fakeDatabase());

    await import('./pglite-worker');
    await flushMacrotask();

    expect(request).toHaveBeenCalledExactlyOnceWith('favbase-pglite', expect.any(Function));
    expect(databases).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(posted).toEqual([]);

    const held = grant();
    await vi.waitFor(() => expect(posted).toEqual([{ type: 'ready' }]));

    expect(databases).toHaveBeenCalledOnce();
    const stillHeld = Symbol('still held');
    await expect(Promise.race([held, Promise.resolve(stillHeld)])).resolves.toBe(stillHeld);
  });

  it('opens an initialized library once, through the trimming fs', async () => {
    const { posted } = stubWorkerScope();
    stubGrantedLock();
    stubIndexedDb({ [IDB_NAME]: [`${IDB_NAME}/PG_VERSION`] });
    const pg = fakeDatabase();
    mocks.create.mockResolvedValue(pg);
    const { TrimmingIdbFs } = await import('../trimming-idb-fs');

    await import('./pglite-worker');
    await vi.waitFor(() => expect(posted).toEqual([{ type: 'ready' }]));

    expect(mocks.create).toHaveBeenCalledOnce();
    const [options] = mocks.create.mock.calls[0];
    expect(options).toMatchObject(DURABLE_OPTIONS);
    expect(options.fs).toBeInstanceOf(TrimmingIdbFs);
    expect(options.fs.dataDir).toBe('favbase');
    expect(mocks.runMigrations).toHaveBeenCalledWith(pg);
  });

  it.each([
    ['is missing', {}],
    ['is empty after an interrupted first boot', { [IDB_NAME]: [] }],
  ])('builds the library with a string dataDir before the fs open when it %s', async (_, databases) => {
    const { posted } = stubWorkerScope();
    stubGrantedLock();
    stubIndexedDb(databases);
    const events: string[] = [];
    const initdbInstance = {
      close: vi.fn(async () => {
        await Promise.resolve();
        events.push('string instance closed');
      }),
    };
    const pg = fakeDatabase();
    mocks.create.mockImplementation(async (target: unknown) => {
      if (typeof target === 'string') {
        events.push('string create');
        return initdbInstance;
      }
      events.push('fs create');
      return pg;
    });
    const { TrimmingIdbFs } = await import('../trimming-idb-fs');

    await import('./pglite-worker');
    await vi.waitFor(() => expect(posted).toEqual([{ type: 'ready' }]));

    expect(events).toEqual(['string create', 'string instance closed', 'fs create']);
    expect(mocks.create).toHaveBeenNthCalledWith(
      1,
      'idb://favbase',
      expect.objectContaining(DURABLE_OPTIONS),
    );
    const [options] = mocks.create.mock.calls[1];
    expect(options).toMatchObject(DURABLE_OPTIONS);
    expect(options.fs).toBeInstanceOf(TrimmingIdbFs);
    expect(mocks.runMigrations).toHaveBeenCalledWith(pg);
  });

  it('listens only once migrations are done, and announces ready after that', async () => {
    const { scope, posted } = stubWorkerScope();
    stubGrantedLock();
    stubIndexedDb({ [IDB_NAME]: [`${IDB_NAME}/PG_VERSION`] });
    mocks.create.mockResolvedValue(fakeDatabase());
    const migrated = deferred<void>();
    mocks.runMigrations.mockReturnValue(migrated.promise);

    await import('./pglite-worker');
    await vi.waitFor(() => expect(mocks.runMigrations).toHaveBeenCalledOnce());
    await flushMacrotask();

    expect(scope.addEventListener).not.toHaveBeenCalled();
    expect(posted).toEqual([]);

    migrated.resolve();
    await vi.waitFor(() => expect(posted).toEqual([{ type: 'ready' }]));

    const calledAt = (mock: { mock: { invocationCallOrder: number[] } }) =>
      mock.mock.invocationCallOrder[0];
    expect(calledAt(scope.addEventListener)).toBeLessThan(calledAt(scope.postMessage));
  });

  it.each<[string, () => void, string]>([
    [
      'the Web Lock is refused',
      () => {
        vi.stubGlobal('navigator', {
          locks: { request: () => Promise.reject(new Error('lock refused')) },
        });
      },
      'lock refused',
    ],
    [
      'the Web Locks API is missing',
      () => {
        vi.stubGlobal('navigator', {});
      },
      'request',
    ],
    [
      'the initialized check fails',
      () => {
        vi.stubGlobal('indexedDB', {
          databases: () => Promise.reject(new Error('IndexedDB unavailable')),
        });
      },
      'IndexedDB unavailable',
    ],
    [
      'the database does not open',
      () => {
        mocks.create.mockRejectedValue(new Error('open failed'));
      },
      'open failed',
    ],
    [
      'a migration fails',
      () => {
        mocks.runMigrations.mockRejectedValue(new Error('migration failed'));
      },
      'migration failed',
    ],
  ])('reports open-failed and never listens when %s', async (_, arrange, message) => {
    const { scope, posted } = stubWorkerScope();
    stubGrantedLock();
    stubIndexedDb({ [IDB_NAME]: [`${IDB_NAME}/PG_VERSION`] });
    mocks.create.mockResolvedValue(fakeDatabase());
    arrange();

    await import('./pglite-worker');
    await vi.waitFor(() => expect(posted).toHaveLength(1));

    expect(posted[0]).toEqual({ type: 'open-failed', error: expect.stringContaining(message) });
    expect(scope.addEventListener).not.toHaveBeenCalled();
  });
});

describe('pglite-worker requests', () => {
  it('runs a query with its params and row mode, and returns only the result fields', async () => {
    const { posted, deliver, pg } = await bootWorker();
    const at = new Date(0);
    pg.query.mockResolvedValue({
      rows: [[1]],
      fields: [{ name: 'n', dataTypeID: 23 }],
      affectedRows: 0,
      blob: new Blob(['not part of the contract']),
    });

    deliver({ id: 1, op: 'query', sql: 'SELECT $1', params: [at], rowMode: 'array' });
    await vi.waitFor(() => expect(posted).toHaveLength(1));

    expect(pg.query).toHaveBeenCalledExactlyOnceWith('SELECT $1', [at], { rowMode: 'array' });
    expect(posted).toEqual([
      {
        id: 1,
        ok: true,
        data: { rows: [[1]], fields: [{ name: 'n', dataTypeID: 23 }], affectedRows: 0 },
      },
    ]);
  });

  it('answers an exec with null, not with PGlite results', async () => {
    const { posted, deliver, pg } = await bootWorker();
    pg.exec.mockResolvedValue([{ rows: [{ secret: true }], fields: [] }]);

    deliver({ id: 1, op: 'exec', sql: 'SELECT 1; SELECT 2' });
    await vi.waitFor(() => expect(posted).toHaveLength(1));

    expect(pg.exec).toHaveBeenCalledExactlyOnceWith('SELECT 1; SELECT 2');
    expect(posted).toEqual([{ id: 1, ok: true, data: null }]);
  });

  it('runs requests strictly one at a time, in arrival order', async () => {
    const { posted, deliver, pg } = await bootWorker();
    const firstResult = deferred<unknown>();
    pg.query.mockReturnValueOnce(firstResult.promise);

    deliver({ id: 1, op: 'query', sql: 'slow' });
    deliver({ id: 2, op: 'exec', sql: 'next' });
    deliver({ id: 3, op: 'query', sql: 'last' });
    await flushMacrotask();

    expect(pg.query).toHaveBeenCalledOnce();
    expect(pg.exec).not.toHaveBeenCalled();
    expect(posted).toEqual([]);

    firstResult.resolve({ rows: [], fields: [] });
    await vi.waitFor(() => expect(posted).toHaveLength(3));

    expect(posted.map((message) => (message as { id: number }).id)).toEqual([1, 2, 3]);
  });

  it('keeps going after a failed request and sends only the message', async () => {
    const { posted, deliver, pg } = await bootWorker();
    pg.query.mockRejectedValueOnce(
      Object.assign(new Error('division by zero'), { code: '22012', cause: new Error('inner') }),
    );

    deliver({ id: 1, op: 'query', sql: 'SELECT 1/0' });
    deliver({ id: 2, op: 'query', sql: 'SELECT 1' });
    await vi.waitFor(() => expect(posted).toHaveLength(2));

    expect(posted[0]).toEqual({ id: 1, ok: false, error: 'division by zero' });
    expect(posted[1]).toMatchObject({ id: 2, ok: true });
  });

  it('answers with a failure when the result cannot be cloned', async () => {
    const { scope, posted, deliver, pg } = await bootWorker();
    pg.query.mockResolvedValue({ rows: [[() => {}]], fields: [] });
    scope.postMessage.mockImplementationOnce((message: unknown) => {
      structuredClone(message);
    });

    deliver({ id: 1, op: 'query', sql: 'SELECT 1' });
    await vi.waitFor(() => expect(posted).toHaveLength(1));

    expect(posted[0]).toEqual({ id: 1, ok: false, error: expect.stringContaining('could not be cloned') });
  });

  it.each([
    ['an unknown op', { id: 1, op: 'close' }],
    ['a non-string statement', { id: 1, op: 'query', sql: 42 }],
    ['a forged message', 'SELECT 1'],
  ])('silently drops %s', async (_, message) => {
    const { posted, deliver, pg } = await bootWorker();

    deliver(message);
    await flushMacrotask();

    expect(pg.query).not.toHaveBeenCalled();
    expect(pg.exec).not.toHaveBeenCalled();
    expect(posted).toEqual([]);
  });
});
