import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { failedIdbRequest, stubIndexedDb } from '@/tests/indexed-db-stub-support';
import { fakeOpfsRoot } from '@/tests/opfs-stub-support';

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  create: vi.fn(),
  runMigrations: vi.fn(async () => {}),
  initCopyTarget: vi.fn(async (): Promise<unknown> => ({ emscriptenOpts: {} })),
  vector: { name: 'vector' },
  uuidOssp: { name: 'uuid-ossp' },
  pgTrgm: { name: 'pg-trgm' },
}));

vi.mock('@electric-sql/pglite', () => ({ PGlite: { create: mocks.create } }));
vi.mock('@electric-sql/pglite/opfs-ahp', () => ({
  OpfsAhpFS: class {
    private readonly sizes = new Map<string, number>();
    init = mocks.initCopyTarget;
    writeFile(path: string, data: Uint8Array) {
      mocks.events.push(`copy ${path}`);
      this.sizes.set(path, data.byteLength);
    }
    mkdir() {}
    lstat(path: string) {
      return { size: this.sizes.get(path) };
    }
    utimes() {}
    async maintainPool() {}
    async checkpointState() {}
    async closeFs() {
      mocks.events.push('close copy');
    }
  },
}));
vi.mock('@electric-sql/pglite-pgvector', () => ({ vector: mocks.vector }));
vi.mock('@electric-sql/pglite/contrib/uuid_ossp', () => ({ uuid_ossp: mocks.uuidOssp }));
vi.mock('@electric-sql/pglite/contrib/pg_trgm', () => ({ pg_trgm: mocks.pgTrgm }));
vi.mock('../migrations', () => ({ runMigrations: mocks.runMigrations }));

const IDB_NAME = '/pglite/favbase';
const VERSION_KEY = `${IDB_NAME}/PG_VERSION`;
const OPFS_DIR = 'favbase';
const MARKER = 'favbase-storage.json';
const HAS_ITEMS_SQL = 'select exists (select 1 from items) as found';
const DURABLE_OPTIONS = {
  relaxedDurability: false,
  extensions: {
    vector: mocks.vector,
    uuid_ossp: mocks.uuidOssp,
    pg_trgm: mocks.pgTrgm,
  },
};

type Listener = (event: never) => void;

function stubWorkerScope() {
  const posted: unknown[] = [];
  const listeners = new Map<string, Set<Listener>>();
  const listenersOf = (type: string) => [...(listeners.get(type) ?? [])];
  const scope = {
    postMessage: vi.fn((message: unknown) => {
      posted.push(message);
    }),
    addEventListener: vi.fn((type: string, listener: Listener) => {
      listeners.set(type, new Set([...listenersOf(type), listener]));
    }),
    removeEventListener: vi.fn((type: string, listener: Listener) => {
      listeners.get(type)?.delete(listener);
    }),
  };
  vi.stubGlobal('self', scope);
  return {
    scope,
    posted,
    listenersOf,
    deliver(data: unknown) {
      for (const listener of listenersOf('message')) listener({ data } as never);
    },
    rejectUnhandled(reason: unknown) {
      for (const listener of listenersOf('unhandledrejection')) listener({ reason } as never);
    },
  };
}

/** The Worker opens the library as it loads, so every stub must be in place first. */
async function loadWorker(): Promise<void> {
  await import('./pglite-worker');
}

const GRANTED_LOCK = {
  request: (_name: string, callback: () => Promise<never>) => callback(),
};

/** A lock granted when the test says so. `grant` returns the promise that keeps it held. */
function deferredLock() {
  let holder: (() => Promise<never>) | undefined;
  const request = vi.fn((_name: string, callback: () => Promise<never>) => {
    holder = callback;
    return new Promise<never>(() => {});
  });
  return { locks: { request }, request, grant: () => holder!() };
}

function stubOpfs(
  entries: readonly string[] = [],
  locks: unknown = GRANTED_LOCK,
  stateText?: string | null,
) {
  const opfs = fakeOpfsRoot(entries, mocks.events, stateText);
  const getDirectory = vi.fn(async () => opfs.root);
  vi.stubGlobal('navigator', { locks, storage: { getDirectory } });
  return { ...opfs, getDirectory };
}

function stubIdbLibrary() {
  return stubIndexedDb(
    { [IDB_NAME]: [VERSION_KEY] },
    {
      [VERSION_KEY]: {
        timestamp: new Date(1000),
        mode: 33188,
        contents: new TextEncoder().encode('17'),
      },
    },
  );
}

/** Empty unless a test says otherwise: an old library goes only if `items: true` says so. */
function fakeDatabase({ items = false } = {}) {
  return {
    query: vi.fn(async (sql: string): Promise<unknown> => ({
      rows: sql === HAS_ITEMS_SQL ? [{ found: items }] : [],
      fields: [],
      affectedRows: 0,
    })),
    exec: vi.fn(async (): Promise<unknown> => []),
    close: vi.fn(async () => {}),
  };
}

/** A database that records opening, migrating and querying into `mocks.events`. */
function tracedDatabase(options?: { items: boolean }) {
  const pg = fakeDatabase(options);
  const answer = pg.query.getMockImplementation()!;
  pg.query.mockImplementation(async (sql) => {
    mocks.events.push(sql);
    return answer(sql);
  });
  mocks.create.mockImplementation(async () => {
    mocks.events.push('open');
    return pg;
  });
  mocks.runMigrations.mockImplementation(async () => {
    mocks.events.push('migrate');
  });
  return pg;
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
  mocks.events.length = 0;
  mocks.create.mockReset();
  mocks.runMigrations.mockReset();
  mocks.runMigrations.mockImplementation(async () => {});
  mocks.initCopyTarget.mockReset();
  mocks.initCopyTarget.mockImplementation(async () => ({ emscriptenOpts: {} }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function bootWorker() {
  const worker = stubWorkerScope();
  stubOpfs([MARKER, OPFS_DIR]);
  stubIndexedDb({});
  const pg = fakeDatabase();
  mocks.create.mockResolvedValue(pg);

  await loadWorker();
  await vi.waitFor(() => expect(worker.posted).toEqual([{ type: 'ready' }]));
  worker.posted.length = 0;
  return { ...worker, pg };
}

describe('pglite-worker storage selection (docs/42 Step 3)', () => {
  it('touches no storage before it holds the Web Lock (docs/42 R3)', async () => {
    const worker = stubWorkerScope();
    const { locks, request, grant } = deferredLock();
    const { getDirectory } = stubOpfs([], locks);
    stubIdbLibrary();
    const databases = vi.spyOn(indexedDB, 'databases');
    mocks.create.mockResolvedValue(fakeDatabase());

    await loadWorker();
    await flushMacrotask();

    expect(request).toHaveBeenCalledExactlyOnceWith('favbase-pglite', expect.any(Function));
    expect(getDirectory).not.toHaveBeenCalled();
    expect(databases).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(worker.posted).toEqual([]);

    const held = grant();
    await vi.waitFor(() => expect(worker.posted).toEqual([{ type: 'ready' }]));

    expect(getDirectory).toHaveBeenCalledOnce();
    const stillHeld = Symbol('still held');
    await expect(Promise.race([held, Promise.resolve(stillHeld)])).resolves.toBe(stillHeld);
  });

  it('with a marker, opens OPFS by its dataDir string and changes nothing else', async () => {
    const worker = stubWorkerScope();
    const opfs = stubOpfs([MARKER, OPFS_DIR]);
    const { open } = stubIndexedDb({});
    const databases = vi.spyOn(indexedDB, 'databases');
    const pg = fakeDatabase();
    mocks.create.mockResolvedValue(pg);

    await loadWorker();
    await vi.waitFor(() => expect(worker.posted).toEqual([{ type: 'ready' }]));
    await flushMacrotask();

    expect(mocks.create).toHaveBeenCalledExactlyOnceWith(
      'opfs-ahp://favbase',
      expect.objectContaining(DURABLE_OPTIONS),
    );
    expect(mocks.create.mock.calls[0][1]).not.toHaveProperty('fs');
    // The library is found without IndexedDB. Only retiring the old one asks, after ready.
    expect(worker.scope.postMessage.mock.invocationCallOrder[0]).toBeLessThan(
      databases.mock.invocationCallOrder[0],
    );
    expect(open).not.toHaveBeenCalled();
    expect(opfs.removeEntry).not.toHaveBeenCalled();
    expect(opfs.syncHandle.write).not.toHaveBeenCalled();
    expect(mocks.initCopyTarget).not.toHaveBeenCalled();
    expect(pg.query).not.toHaveBeenCalled();
    expect(mocks.runMigrations).toHaveBeenCalledWith(pg);
  });

  it('checks a marked library before it opens it', async () => {
    const worker = stubWorkerScope();
    const { getDirectoryHandle } = stubOpfs([MARKER, OPFS_DIR]);
    stubIndexedDb({});
    mocks.create.mockResolvedValue(fakeDatabase());

    await loadWorker();
    await vi.waitFor(() => expect(worker.posted).toEqual([{ type: 'ready' }]));

    expect(getDirectoryHandle).toHaveBeenCalledExactlyOnceWith(OPFS_DIR);
    expect(getDirectoryHandle.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.create.mock.invocationCallOrder[0],
    );
  });

  it('does not check a directory it is about to rebuild: only a marked one must be intact', async () => {
    const worker = stubWorkerScope();
    const { getDirectoryHandle } = stubOpfs([OPFS_DIR], GRANTED_LOCK, '');
    stubIdbLibrary();
    tracedDatabase();

    await loadWorker();
    await vi.waitFor(() => expect(worker.posted).toEqual([{ type: 'ready' }]));

    expect(getDirectoryHandle).not.toHaveBeenCalled();
  });

  it('without a marker, removes the leftover, copies, opens, migrates, verifies, then marks', async () => {
    const worker = stubWorkerScope();
    const opfs = stubOpfs([OPFS_DIR]);
    stubIdbLibrary();
    tracedDatabase();

    await loadWorker();
    await vi.waitFor(() => expect(worker.posted).toEqual([{ type: 'ready' }]));

    expect(mocks.events).toEqual([
      `remove ${OPFS_DIR}`,
      'copy /PG_VERSION',
      'close copy',
      'open',
      'migrate',
      'select count(*) from _migrations',
      'select count(*) from items',
      'select count(*) from item_chunks',
      `create ${MARKER}`,
      'write',
      'flush',
      'close',
    ]);
    expect(JSON.parse(opfs.written[0])).toEqual({
      version: 1,
      migratedFrom: 'idb',
      at: expect.any(String),
    });
  });

  it('never opens IndexedDB as a database while it migrates it (docs/42 R8)', async () => {
    const worker = stubWorkerScope();
    stubOpfs();
    stubIdbLibrary();
    tracedDatabase();

    await loadWorker();
    await vi.waitFor(() => expect(worker.posted).toEqual([{ type: 'ready' }]));

    expect(mocks.create).toHaveBeenCalledExactlyOnceWith(
      'opfs-ahp://favbase',
      expect.objectContaining(DURABLE_OPTIONS),
    );
    expect(mocks.create.mock.calls[0][1]).not.toHaveProperty('fs');
  });

  it.each([
    ['no IndexedDB library', {}],
    ['the empty database an interrupted first boot leaves', { [IDB_NAME]: [] }],
  ])('with %s, builds fresh in OPFS and marks it as not migrated', async (_, databases) => {
    const worker = stubWorkerScope();
    const opfs = stubOpfs();
    stubIndexedDb(databases);
    tracedDatabase();

    await loadWorker();
    await vi.waitFor(() => expect(worker.posted).toEqual([{ type: 'ready' }]));

    expect(mocks.events).toEqual([
      'open',
      'migrate',
      `create ${MARKER}`,
      'write',
      'flush',
      'close',
    ]);
    expect(JSON.parse(opfs.written[0])).toMatchObject({ version: 1, migratedFrom: null });
  });

  it('removes what an interrupted first boot left before it builds fresh (docs/42 R5)', async () => {
    const worker = stubWorkerScope();
    stubOpfs([OPFS_DIR]);
    stubIndexedDb({});
    tracedDatabase();

    await loadWorker();
    await vi.waitFor(() => expect(worker.posted).toEqual([{ type: 'ready' }]));

    expect(mocks.events.slice(0, 2)).toEqual([`remove ${OPFS_DIR}`, 'open']);
  });

  it('listens for requests only once the library is open, and announces ready after that', async () => {
    const worker = stubWorkerScope();
    stubOpfs([MARKER, OPFS_DIR]);
    stubIndexedDb({});
    mocks.create.mockResolvedValue(fakeDatabase());
    const migrated = deferred<void>();
    mocks.runMigrations.mockReturnValue(migrated.promise);

    await loadWorker();
    await vi.waitFor(() => expect(mocks.runMigrations).toHaveBeenCalledOnce());
    await flushMacrotask();

    expect(worker.listenersOf('message')).toEqual([]);
    expect(worker.posted).toEqual([]);

    migrated.resolve();
    await vi.waitFor(() => expect(worker.posted).toEqual([{ type: 'ready' }]));

    expect(worker.listenersOf('message')).toHaveLength(1);
    expect(worker.scope.addEventListener.mock.invocationCallOrder.at(-1)).toBeLessThan(
      worker.scope.postMessage.mock.invocationCallOrder[0],
    );
  });
});

type OpenFailureContext = {
  opfs: ReturnType<typeof stubOpfs>;
  pg: ReturnType<typeof fakeDatabase>;
};

describe('pglite-worker open failures', () => {
  async function failOpen(
    { entries, idbLibrary = true }: { entries: readonly string[]; idbLibrary?: boolean },
    arrange: (context: OpenFailureContext) => void,
  ) {
    const worker = stubWorkerScope();
    const opfs = stubOpfs(entries);
    if (idbLibrary) stubIdbLibrary();
    else stubIndexedDb({});
    const pg = fakeDatabase();
    mocks.create.mockResolvedValue(pg);
    arrange({ opfs, pg });

    await loadWorker();
    await vi.waitFor(() => expect(worker.posted).toHaveLength(1));

    expect(worker.listenersOf('message')).toEqual([]);
    return { posted: worker.posted[0], opfs };
  }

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
  ])('reports the lock phase when %s', async (_, arrange, message) => {
    const { posted } = await failOpen({ entries: [] }, arrange);

    expect(posted).toEqual({
      type: 'open-failed',
      phase: 'lock',
      error: expect.stringContaining(message),
    });
  });

  it.each<[string, (context: OpenFailureContext) => void, string]>([
    [
      'the OPFS root is unavailable',
      ({ opfs }) => opfs.getDirectory.mockRejectedValue(new Error('storage denied')),
      'storage denied',
    ],
    [
      'the marker cannot be read',
      ({ opfs }) =>
        opfs.getFileHandle.mockRejectedValue(new DOMException('denied', 'SecurityError')),
      'denied',
    ],
  ])('reports the storage phase when %s: it does not know where the library is', async (_, arrange, message) => {
    const { posted, opfs } = await failOpen({ entries: [] }, arrange);

    expect(posted).toEqual({ type: 'open-failed', phase: 'storage', error: message });
    expect(opfs.names.has(MARKER)).toBe(false);
  });

  it.each<[string, string, (context: OpenFailureContext) => void]>([
    ['open', 'the library does not open', () => mocks.create.mockRejectedValue(new Error('boom'))],
    ['migrate', 'a migration fails', () => mocks.runMigrations.mockRejectedValue(new Error('boom'))],
  ])('leaves a marked library in place when it fails (%s): %s', async (phase, _, arrange) => {
    const { posted, opfs } = await failOpen({ entries: [MARKER, OPFS_DIR] }, arrange);

    expect(posted).toEqual({ type: 'open-failed', phase, error: 'boom' });
    expect(opfs.names.has(OPFS_DIR)).toBe(true);
  });

  it.each<[string, readonly string[], string | null | undefined]>([
    ['the library directory is gone', [MARKER], undefined],
    ['state.txt is gone', [MARKER, OPFS_DIR], null],
    ['state.txt is empty', [MARKER, OPFS_DIR], ''],
    ['state.txt was cut off', [MARKER, OPFS_DIR], '{"root":{"chil'],
    ['the state has no PG_VERSION', [MARKER, OPFS_DIR], '{"root":{"children":{}},"pool":[]}'],
  ])('never lets PGlite near a marked library when %s: it would run initdb', async (_, entries, stateText) => {
    const worker = stubWorkerScope();
    const opfs = stubOpfs(entries, GRANTED_LOCK, stateText);
    stubIdbLibrary();
    const databases = vi.spyOn(indexedDB, 'databases');

    await loadWorker();
    await vi.waitFor(() => expect(worker.posted).toHaveLength(1));

    expect(worker.posted[0]).toEqual({
      type: 'open-failed',
      phase: 'open',
      error: expect.any(String),
    });
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.runMigrations).not.toHaveBeenCalled();
    expect(databases).not.toHaveBeenCalled();
    expect(opfs.removeEntry).not.toHaveBeenCalled();
    expect(opfs.syncHandle.write).not.toHaveBeenCalled();
  });

  it('reports a ready it could not deliver, with the marker already written', async () => {
    const worker = stubWorkerScope();
    const opfs = stubOpfs();
    stubIdbLibrary();
    mocks.create.mockResolvedValue(fakeDatabase());
    worker.scope.postMessage.mockImplementationOnce(() => {
      throw new Error('ready not delivered');
    });

    await loadWorker();
    await vi.waitFor(() => expect(worker.posted).toHaveLength(1));

    expect(opfs.names.has(MARKER)).toBe(true);
    expect(worker.posted[0]).toEqual({
      type: 'open-failed',
      phase: 'marker',
      error: 'ready not delivered',
    });
  });

  it.each<[string, string, (context: OpenFailureContext) => void]>([
    [
      'storage',
      'the leftover directory cannot be removed',
      ({ opfs }) => opfs.removeEntry.mockRejectedValue(new DOMException('boom', 'SecurityError')),
    ],
    [
      'storage',
      'the initialized check fails',
      () => {
        vi.stubGlobal('indexedDB', { databases: () => Promise.reject(new Error('boom')) });
      },
    ],
    ['copy', 'the copy target does not open', () => mocks.initCopyTarget.mockRejectedValue(new Error('boom'))],
    ['open', 'the copy does not open', () => mocks.create.mockRejectedValue(new Error('boom'))],
    ['migrate', 'a migration fails', () => mocks.runMigrations.mockRejectedValue(new Error('boom'))],
    ['verify', 'the copy does not read', ({ pg }) => pg.query.mockRejectedValue(new Error('boom'))],
  ])('writes no marker when a step before it fails (%s): %s', async (phase, _, arrange) => {
    const { posted, opfs } = await failOpen({ entries: [] }, arrange);

    expect(posted).toEqual({ type: 'open-failed', phase, error: 'boom' });
    expect(opfs.names.has(MARKER)).toBe(false);
  });

  it('reports a marker it could not write', async () => {
    const { posted } = await failOpen({ entries: [] }, ({ opfs }) => {
      opfs.syncHandle.write.mockImplementation(() => {
        throw new Error('boom');
      });
    });

    expect(posted).toEqual({ type: 'open-failed', phase: 'marker', error: 'boom' });
  });

  it('reports a fresh OPFS library that fails to build', async () => {
    const { posted, opfs } = await failOpen({ entries: [], idbLibrary: false }, () => {
      mocks.create.mockRejectedValue(new Error('boom'));
    });

    expect(posted).toEqual({ type: 'open-failed', phase: 'open', error: 'boom' });
    expect(opfs.names.has(MARKER)).toBe(false);
  });
});

describe('pglite-worker unhandled rejections during open', () => {
  const never = () => new Promise<never>(() => {});

  it('reports a pool failure that would otherwise leave the copy hanging', async () => {
    const worker = stubWorkerScope();
    const opfs = stubOpfs();
    stubIdbLibrary();
    mocks.initCopyTarget.mockImplementation(never);

    await loadWorker();
    await vi.waitFor(() => expect(mocks.initCopyTarget).toHaveBeenCalledOnce());
    worker.rejectUnhandled(new DOMException('no space', 'QuotaExceededError'));
    await vi.waitFor(() => expect(worker.posted).toHaveLength(1));

    expect(worker.posted[0]).toEqual({
      type: 'open-failed',
      phase: 'copy',
      error: 'no space',
    });
    expect(opfs.names.has(MARKER)).toBe(false);
    expect(worker.listenersOf('unhandledrejection')).toEqual([]);
  });

  it('writes no marker when the open it gave up on completes anyway', async () => {
    const worker = stubWorkerScope();
    const opfs = stubOpfs();
    stubIdbLibrary();
    const created = deferred<ReturnType<typeof fakeDatabase>>();
    mocks.create.mockReturnValue(created.promise);

    await loadWorker();
    await vi.waitFor(() => expect(mocks.create).toHaveBeenCalledOnce());
    worker.rejectUnhandled(new Error('late rejection'));
    await vi.waitFor(() => expect(worker.posted).toHaveLength(1));

    expect(worker.posted[0]).toEqual({
      type: 'open-failed',
      phase: 'open',
      error: 'late rejection',
    });

    // Offscreen has given up on this Worker, and `terminate` has not landed yet.
    created.resolve(fakeDatabase());
    await vi.waitFor(() => expect(mocks.runMigrations).toHaveBeenCalledOnce());
    await flushMacrotask();

    expect(opfs.names.has(MARKER)).toBe(false);
    expect(opfs.syncHandle.write).not.toHaveBeenCalled();
    expect(worker.posted).toHaveLength(1);
  });

  it('is out of the race by the time it writes the marker', async () => {
    const worker = stubWorkerScope();
    const opfs = stubOpfs();
    stubIdbLibrary();
    mocks.create.mockResolvedValue(fakeDatabase());
    let listenersDuringWrite: unknown[] | undefined;
    opfs.syncHandle.write.mockImplementation((data) => {
      listenersDuringWrite = worker.listenersOf('unhandledrejection');
      return data.byteLength;
    });

    await loadWorker();
    await vi.waitFor(() => expect(worker.posted).toEqual([{ type: 'ready' }]));

    expect(listenersDuringWrite).toEqual([]);
  });

  it('reports a marked library hanging the same way', async () => {
    const worker = stubWorkerScope();
    stubOpfs([MARKER, OPFS_DIR]);
    mocks.create.mockImplementation(never);

    await loadWorker();
    await vi.waitFor(() => expect(mocks.create).toHaveBeenCalledOnce());
    worker.rejectUnhandled(new Error('pool failed'));
    await vi.waitFor(() => expect(worker.posted).toHaveLength(1));

    expect(worker.posted[0]).toEqual({
      type: 'open-failed',
      phase: 'open',
      error: 'pool failed',
    });
  });

  it('listens only while the library opens: not while it waits for the lock, not after ready', async () => {
    const worker = stubWorkerScope();
    const { locks, grant } = deferredLock();
    stubOpfs([MARKER, OPFS_DIR], locks);
    stubIndexedDb({});
    const created = deferred<ReturnType<typeof fakeDatabase>>();
    mocks.create.mockReturnValue(created.promise);

    await loadWorker();
    await flushMacrotask();
    expect(worker.listenersOf('unhandledrejection')).toEqual([]);

    void grant();
    await vi.waitFor(() => expect(mocks.create).toHaveBeenCalledOnce());
    expect(worker.listenersOf('unhandledrejection')).toHaveLength(1);

    created.resolve(fakeDatabase());
    await vi.waitFor(() => expect(worker.posted).toEqual([{ type: 'ready' }]));
    expect(worker.listenersOf('unhandledrejection')).toEqual([]);
  });
});

describe('pglite-worker retiring the IndexedDB library (docs/42 Step 5)', () => {
  let logged: MockInstance<typeof console.error>;

  beforeEach(() => {
    logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    logged.mockRestore();
  });

  /** `ready` went out, and a request after it gets its answer. */
  async function expectServing(worker: ReturnType<typeof stubWorkerScope>) {
    expect(worker.posted).toEqual([{ type: 'ready' }]);
    worker.deliver({ id: 1, op: 'exec', sql: 'SELECT 1' });
    await vi.waitFor(() => expect(worker.posted).toHaveLength(2));
    expect(worker.posted[1]).toEqual({ id: 1, ok: true, data: null });
  }

  it('deletes it after ready, once the reopened library has passed every check', async () => {
    const worker = stubWorkerScope();
    stubOpfs([MARKER, OPFS_DIR]);
    const { deleteDatabase, close } = stubIdbLibrary();
    const pg = tracedDatabase({ items: true });

    await loadWorker();
    await vi.waitFor(() => expect(deleteDatabase).toHaveBeenCalledOnce());

    expect(deleteDatabase).toHaveBeenCalledExactlyOnceWith(IDB_NAME);
    expect(mocks.events).toEqual([
      'open',
      'migrate',
      'select count(*) from _migrations',
      'select count(*) from items',
      'select count(*) from item_chunks',
      HAS_ITEMS_SQL,
    ]);
    const checks = pg.query.mock.invocationCallOrder;
    expect(worker.scope.postMessage.mock.invocationCallOrder[0]).toBeLessThan(checks[0]);
    expect(checks.at(-1)).toBeLessThan(deleteDatabase.mock.invocationCallOrder[0]);
    // The connection that looked inside the old library would block the delete for good.
    expect(close).toHaveBeenCalledOnce();
    expect(close.mock.invocationCallOrder[0]).toBeLessThan(deleteDatabase.mock.invocationCallOrder[0]);
    expect(logged).not.toHaveBeenCalled();
    await expectServing(worker);
  });

  it.each<[string, unknown[]]>([
    ['reports none', [{ found: false }]],
    ['gives no answer at all', []],
  ])('keeps an initialized old library when the new one %s: the data may never have arrived', async (_, rows) => {
    const worker = stubWorkerScope();
    stubOpfs([MARKER, OPFS_DIR]);
    const { deleteDatabase } = stubIdbLibrary();
    const pg = fakeDatabase();
    pg.query.mockImplementation(async (sql) => ({ rows: sql === HAS_ITEMS_SQL ? rows : [] }));
    mocks.create.mockResolvedValue(pg);

    await loadWorker();
    await vi.waitFor(() => expect(logged).toHaveBeenCalledOnce());
    await flushMacrotask();

    expect(logged).toHaveBeenCalledExactlyOnceWith(
      '[database] IndexedDB library kept for the next boot:',
      expect.objectContaining({ message: 'OPFS library has no items' }),
    );
    expect(deleteDatabase).not.toHaveBeenCalled();
    await expectServing(worker);
  });

  it('holds the delete until the new library has answered whether it has items', async () => {
    stubWorkerScope();
    stubOpfs([MARKER, OPFS_DIR]);
    const { deleteDatabase } = stubIdbLibrary();
    const pg = fakeDatabase();
    const answer = deferred<unknown>();
    pg.query.mockImplementation(async (sql) => (sql === HAS_ITEMS_SQL ? answer.promise : { rows: [] }));
    mocks.create.mockResolvedValue(pg);

    await loadWorker();
    await vi.waitFor(() => expect(pg.query).toHaveBeenCalledWith(HAS_ITEMS_SQL));
    await flushMacrotask();
    expect(deleteDatabase).not.toHaveBeenCalled();

    answer.resolve({ rows: [{ found: true }] });

    await vi.waitFor(() => expect(deleteDatabase).toHaveBeenCalledExactlyOnceWith(IDB_NAME));
  });

  it('still deletes a database initdb never reached, items or not: it has nothing to lose', async () => {
    stubWorkerScope();
    stubOpfs([MARKER, OPFS_DIR]);
    const { deleteDatabase } = stubIndexedDb({ [IDB_NAME]: [] });
    tracedDatabase({ items: false });

    await loadWorker();

    await vi.waitFor(() => expect(deleteDatabase).toHaveBeenCalledExactlyOnceWith(IDB_NAME));
    expect(logged).not.toHaveBeenCalled();
  });

  it('does nothing once the old library is gone', async () => {
    const worker = stubWorkerScope();
    stubOpfs([MARKER, OPFS_DIR]);
    const { deleteDatabase } = stubIndexedDb({});
    const pg = tracedDatabase();

    await loadWorker();
    await vi.waitFor(() => expect(worker.posted).toEqual([{ type: 'ready' }]));
    await flushMacrotask();

    expect(pg.query).not.toHaveBeenCalled();
    expect(deleteDatabase).not.toHaveBeenCalled();
    expect(logged).not.toHaveBeenCalled();
  });

  it.each<[string, () => ReturnType<typeof stubIndexedDb>]>([
    ['copied from it', stubIdbLibrary],
    ['built beside an empty one', () => stubIndexedDb({ [IDB_NAME]: [] })],
  ])('keeps it on the boot that wrote the marker: nothing has reopened the library %s', async (_, stub) => {
    const worker = stubWorkerScope();
    const opfs = stubOpfs();
    const { deleteDatabase } = stub();
    tracedDatabase({ items: true });

    await loadWorker();
    await vi.waitFor(() => expect(worker.posted).toEqual([{ type: 'ready' }]));
    await flushMacrotask();

    expect(opfs.names.has(MARKER)).toBe(true);
    expect(deleteDatabase).not.toHaveBeenCalled();
  });

  it('deletes it on the next boot, once the migrated library has reopened', async () => {
    const opfs = stubOpfs();
    const { deleteDatabase } = stubIdbLibrary();
    mocks.create.mockResolvedValue(fakeDatabase({ items: true }));

    const migrating = stubWorkerScope();
    await loadWorker();
    await vi.waitFor(() => expect(migrating.posted).toEqual([{ type: 'ready' }]));
    await flushMacrotask();
    expect(deleteDatabase).not.toHaveBeenCalled();

    opfs.names.add(OPFS_DIR); // the real copy leaves this behind, the mocked one does not
    vi.resetModules();
    stubWorkerScope();
    await loadWorker();

    await vi.waitFor(() => expect(deleteDatabase).toHaveBeenCalledExactlyOnceWith(IDB_NAME));
  });

  it.each<[string, () => void, string | undefined]>([
    ['does not open', () => mocks.create.mockRejectedValue(new Error('boom')), undefined],
    ['fails a migration', () => mocks.runMigrations.mockRejectedValue(new Error('boom')), undefined],
    ['has a damaged state.txt', () => {}, ''],
  ])('keeps it when the marked library %s: it may be the last copy', async (_, arrange, stateText) => {
    const worker = stubWorkerScope();
    stubOpfs([MARKER, OPFS_DIR], GRANTED_LOCK, stateText);
    const { deleteDatabase } = stubIdbLibrary();
    mocks.create.mockResolvedValue(fakeDatabase({ items: true }));
    arrange();

    await loadWorker();
    await vi.waitFor(() => expect(worker.posted).toHaveLength(1));
    await flushMacrotask();

    expect(worker.posted[0]).toMatchObject({ type: 'open-failed', phase: expect.any(String) });
    expect(deleteDatabase).not.toHaveBeenCalled();
  });

  it('keeps it when a marked open it gave up on completes anyway', async () => {
    const worker = stubWorkerScope();
    stubOpfs([MARKER, OPFS_DIR]);
    const { deleteDatabase } = stubIdbLibrary();
    const created = deferred<ReturnType<typeof fakeDatabase>>();
    mocks.create.mockReturnValue(created.promise);

    await loadWorker();
    await vi.waitFor(() => expect(mocks.create).toHaveBeenCalledOnce());
    worker.rejectUnhandled(new Error('late rejection'));
    await vi.waitFor(() => expect(worker.posted).toHaveLength(1));

    created.resolve(fakeDatabase({ items: true }));
    await vi.waitFor(() => expect(mocks.runMigrations).toHaveBeenCalledOnce());
    await flushMacrotask();

    expect(deleteDatabase).not.toHaveBeenCalled();
  });

  it('keeps it when ready could not be delivered: this session never served anyone', async () => {
    const worker = stubWorkerScope();
    stubOpfs([MARKER, OPFS_DIR]);
    const { deleteDatabase } = stubIdbLibrary();
    mocks.create.mockResolvedValue(fakeDatabase({ items: true }));
    worker.scope.postMessage.mockImplementationOnce(() => {
      throw new Error('ready not delivered');
    });

    await loadWorker();
    await vi.waitFor(() => expect(worker.posted).toHaveLength(1));
    await flushMacrotask();

    expect(worker.posted[0]).toMatchObject({ type: 'open-failed', error: 'ready not delivered' });
    expect(deleteDatabase).not.toHaveBeenCalled();
  });

  type RetireContext = Pick<ReturnType<typeof stubIndexedDb>, 'deleteDatabase' | 'open'> & {
    pg: ReturnType<typeof fakeDatabase>;
  };

  it.each<[string, (context: RetireContext) => void, number]>([
    [
      'IndexedDB cannot be listed',
      () => vi.spyOn(indexedDB, 'databases').mockRejectedValue(new Error('boom')),
      0,
    ],
    [
      'the last check does not read',
      ({ pg }) =>
        pg.query.mockImplementation(async (sql) => {
          if (sql.endsWith('item_chunks')) throw new Error('boom');
          return { rows: [] };
        }),
      0,
    ],
    [
      'it cannot tell whether the old library is initialized',
      ({ open }) => open.mockImplementation(() => failedIdbRequest(new Error('boom')) as never),
      0,
    ],
    [
      'it cannot tell whether the new library has items',
      ({ pg }) =>
        pg.query.mockImplementation(async (sql) => {
          if (sql === HAS_ITEMS_SQL) throw new Error('boom');
          return { rows: [] };
        }),
      0,
    ],
    [
      'the delete fails',
      ({ deleteDatabase }) =>
        deleteDatabase.mockImplementation(() => failedIdbRequest(new Error('boom'))),
      1,
    ],
  ])('logs it and keeps serving when %s', async (_, arrange, deletes) => {
    const worker = stubWorkerScope();
    stubOpfs([MARKER, OPFS_DIR]);
    const { deleteDatabase, open } = stubIdbLibrary();
    const pg = fakeDatabase({ items: true });
    mocks.create.mockResolvedValue(pg);
    arrange({ pg, deleteDatabase, open });

    await loadWorker();
    await vi.waitFor(() => expect(logged).toHaveBeenCalledOnce());

    expect(logged).toHaveBeenCalledExactlyOnceWith(
      '[database] IndexedDB library kept for the next boot:',
      expect.objectContaining({ message: 'boom' }),
    );
    expect(deleteDatabase).toHaveBeenCalledTimes(deletes);
    await expectServing(worker);
  });

  it('tries again on the next boot after a failed delete', async () => {
    stubWorkerScope();
    stubOpfs([MARKER, OPFS_DIR]);
    const { deleteDatabase } = stubIdbLibrary();
    mocks.create.mockResolvedValue(fakeDatabase({ items: true }));
    deleteDatabase.mockImplementationOnce(() => failedIdbRequest(new Error('boom')));

    await loadWorker();
    await vi.waitFor(() => expect(logged).toHaveBeenCalledOnce());

    vi.resetModules();
    stubWorkerScope();
    await loadWorker();

    await vi.waitFor(() => expect(deleteDatabase).toHaveBeenCalledTimes(2));
  });

  it('does not wait for a delete that never returns, as a blocked one does not', async () => {
    const worker = stubWorkerScope();
    stubOpfs([MARKER, OPFS_DIR]);
    const { deleteDatabase } = stubIdbLibrary();
    mocks.create.mockResolvedValue(fakeDatabase({ items: true }));
    deleteDatabase.mockReturnValue({} as IDBRequest<unknown>);

    await loadWorker();
    await vi.waitFor(() => expect(deleteDatabase).toHaveBeenCalledOnce());

    await expectServing(worker);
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
    ['a message with no op', { type: 'ready' }],
  ])('silently drops %s', async (_, message) => {
    const { posted, deliver, pg } = await bootWorker();

    deliver(message);
    await flushMacrotask();

    expect(pg.query).not.toHaveBeenCalled();
    expect(pg.exec).not.toHaveBeenCalled();
    expect(posted).toEqual([]);
  });
});
