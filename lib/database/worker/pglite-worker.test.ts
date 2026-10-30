import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { stubIndexedDb } from '@/tests/indexed-db-stub-support';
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

vi.mock('@electric-sql/pglite', () => ({
  IdbFs: class {
    constructor(readonly dataDir: string) {}
  },
  PGlite: { create: mocks.create },
}));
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

type WorkerStub = ReturnType<typeof stubWorkerScope>;

async function sendStart(worker: WorkerStub, preferIdb = false): Promise<void> {
  await import('./pglite-worker');
  worker.deliver({ type: 'start', preferIdb });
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

function fakeDatabase() {
  return {
    query: vi.fn(async (_sql: string): Promise<unknown> => ({
      rows: [],
      fields: [],
      affectedRows: 0,
    })),
    exec: vi.fn(async (): Promise<unknown> => []),
    close: vi.fn(async () => {}),
  };
}

/** A database that records opening, migrating and querying into `mocks.events`. */
function tracedDatabase() {
  const pg = fakeDatabase();
  pg.query.mockImplementation(async (sql) => {
    mocks.events.push(sql);
    return { rows: [] };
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
  stubIdbLibrary();
  const pg = fakeDatabase();
  mocks.create.mockResolvedValue(pg);

  await sendStart(worker);
  await vi.waitFor(() => expect(worker.posted).toEqual([{ type: 'ready' }]));
  worker.posted.length = 0;
  return { ...worker, pg };
}

describe('pglite-worker start message', () => {
  it('takes no lock until a start arrives', async () => {
    const worker = stubWorkerScope();
    const { locks, request } = deferredLock();
    stubOpfs([], locks);

    await import('./pglite-worker');
    await flushMacrotask();

    expect(request).not.toHaveBeenCalled();
    expect(worker.listenersOf('message')).toHaveLength(1);

    worker.deliver({ type: 'start', preferIdb: false });

    expect(request).toHaveBeenCalledOnce();
  });

  it('drops an invalid start and still waits for a valid one', async () => {
    const worker = stubWorkerScope();
    const { locks, request } = deferredLock();
    stubOpfs([], locks);
    await import('./pglite-worker');

    worker.deliver({ type: 'start', preferIdb: 'yes' });
    worker.deliver({ id: 1, op: 'exec', sql: 'SELECT 1' });
    worker.deliver('start');
    await flushMacrotask();

    expect(request).not.toHaveBeenCalled();
    expect(worker.posted).toEqual([]);

    worker.deliver({ type: 'start', preferIdb: false });

    expect(request).toHaveBeenCalledOnce();
  });

  it('starts once, whatever a second start asks for', async () => {
    const worker = stubWorkerScope();
    const { locks, request } = deferredLock();
    stubOpfs([], locks);
    await import('./pglite-worker');

    worker.deliver({ type: 'start', preferIdb: false });
    worker.deliver({ type: 'start', preferIdb: true });

    expect(request).toHaveBeenCalledOnce();
    expect(worker.listenersOf('message')).toEqual([]);
  });
});

describe('pglite-worker on IndexedDB (preferIdb)', () => {
  it('opens an initialized library once, through the trimming fs, without touching OPFS', async () => {
    const worker = stubWorkerScope();
    const { getDirectory } = stubOpfs();
    stubIdbLibrary();
    const pg = fakeDatabase();
    mocks.create.mockResolvedValue(pg);
    const { TrimmingIdbFs } = await import('../trimming-idb-fs');

    await sendStart(worker, true);
    await vi.waitFor(() => expect(worker.posted).toEqual([{ type: 'ready' }]));

    expect(mocks.create).toHaveBeenCalledOnce();
    const [options] = mocks.create.mock.calls[0];
    expect(options).toMatchObject(DURABLE_OPTIONS);
    expect(options.fs).toBeInstanceOf(TrimmingIdbFs);
    expect(options.fs.dataDir).toBe('favbase');
    expect(mocks.runMigrations).toHaveBeenCalledWith(pg);
    expect(getDirectory).not.toHaveBeenCalled();
  });

  it.each([
    ['is missing', {}],
    ['is empty after an interrupted first boot', { [IDB_NAME]: [] }],
  ])('builds the library with a string dataDir before the fs open when it %s', async (_, databases) => {
    const worker = stubWorkerScope();
    const { getDirectory } = stubOpfs();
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

    await sendStart(worker, true);
    await vi.waitFor(() => expect(worker.posted).toEqual([{ type: 'ready' }]));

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
    expect(getDirectory).not.toHaveBeenCalled();
  });
});

describe('pglite-worker storage selection (docs/42 Step 3)', () => {
  it('touches no storage before it holds the Web Lock (docs/42 R3)', async () => {
    const worker = stubWorkerScope();
    const { locks, request, grant } = deferredLock();
    const { getDirectory } = stubOpfs([], locks);
    stubIdbLibrary();
    const databases = vi.spyOn(indexedDB, 'databases');
    mocks.create.mockResolvedValue(fakeDatabase());

    await sendStart(worker);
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
    stubIdbLibrary();
    const databases = vi.spyOn(indexedDB, 'databases');
    const pg = fakeDatabase();
    mocks.create.mockResolvedValue(pg);

    await sendStart(worker);
    await vi.waitFor(() => expect(worker.posted).toEqual([{ type: 'ready' }]));

    expect(mocks.create).toHaveBeenCalledExactlyOnceWith(
      'opfs-ahp://favbase',
      expect.objectContaining(DURABLE_OPTIONS),
    );
    expect(mocks.create.mock.calls[0][1]).not.toHaveProperty('fs');
    expect(databases).not.toHaveBeenCalled();
    expect(opfs.removeEntry).not.toHaveBeenCalled();
    expect(opfs.syncHandle.write).not.toHaveBeenCalled();
    expect(mocks.initCopyTarget).not.toHaveBeenCalled();
    expect(pg.query).not.toHaveBeenCalled();
    expect(mocks.runMigrations).toHaveBeenCalledWith(pg);
  });

  it('checks a marked library before it opens it', async () => {
    const worker = stubWorkerScope();
    const { getDirectoryHandle } = stubOpfs([MARKER, OPFS_DIR]);
    mocks.create.mockResolvedValue(fakeDatabase());

    await sendStart(worker);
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

    await sendStart(worker);
    await vi.waitFor(() => expect(worker.posted).toEqual([{ type: 'ready' }]));

    expect(getDirectoryHandle).not.toHaveBeenCalled();
  });

  it('without a marker, removes the leftover, copies, opens, migrates, verifies, then marks', async () => {
    const worker = stubWorkerScope();
    const opfs = stubOpfs([OPFS_DIR]);
    stubIdbLibrary();
    tracedDatabase();

    await sendStart(worker);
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

    await sendStart(worker);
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

    await sendStart(worker);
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

  it('listens for requests only once the library is open, and announces ready after that', async () => {
    const worker = stubWorkerScope();
    stubOpfs([MARKER, OPFS_DIR]);
    mocks.create.mockResolvedValue(fakeDatabase());
    const migrated = deferred<void>();
    mocks.runMigrations.mockReturnValue(migrated.promise);

    await sendStart(worker);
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
    { entries, idbLibrary = true, preferIdb = false }: {
      entries: readonly string[];
      idbLibrary?: boolean;
      preferIdb?: boolean;
    },
    arrange: (context: OpenFailureContext) => void,
  ) {
    const worker = stubWorkerScope();
    const opfs = stubOpfs(entries);
    if (idbLibrary) stubIdbLibrary();
    else stubIndexedDb({});
    const pg = fakeDatabase();
    mocks.create.mockResolvedValue(pg);
    arrange({ opfs, pg });

    await sendStart(worker, preferIdb);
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
  ])('offers no fallback when %s', async (_, arrange, message) => {
    const { posted } = await failOpen({ entries: [] }, arrange);

    expect(posted).toEqual({
      type: 'open-failed',
      phase: 'lock',
      fallback: false,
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
  ])('offers no fallback when %s: it does not know where the library is', async (_, arrange, message) => {
    const { posted, opfs } = await failOpen({ entries: [] }, arrange);

    expect(posted).toEqual({ type: 'open-failed', phase: 'storage', fallback: false, error: message });
    expect(opfs.names.has(MARKER)).toBe(false);
  });

  it.each<[string, string, (context: OpenFailureContext) => void]>([
    ['open', 'the library does not open', () => mocks.create.mockRejectedValue(new Error('boom'))],
    ['migrate', 'a migration fails', () => mocks.runMigrations.mockRejectedValue(new Error('boom'))],
  ])('offers no fallback past the marker (%s): %s', async (phase, _, arrange) => {
    const { posted, opfs } = await failOpen({ entries: [MARKER, OPFS_DIR] }, arrange);

    expect(posted).toEqual({ type: 'open-failed', phase, fallback: false, error: 'boom' });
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

    await sendStart(worker);
    await vi.waitFor(() => expect(worker.posted).toHaveLength(1));

    expect(worker.posted[0]).toEqual({
      type: 'open-failed',
      phase: 'open',
      fallback: false,
      error: expect.any(String),
    });
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.runMigrations).not.toHaveBeenCalled();
    expect(databases).not.toHaveBeenCalled();
    expect(opfs.removeEntry).not.toHaveBeenCalled();
    expect(opfs.syncHandle.write).not.toHaveBeenCalled();
  });

  it('offers no fallback for a failure after the marker is written', async () => {
    const worker = stubWorkerScope();
    const opfs = stubOpfs();
    stubIdbLibrary();
    mocks.create.mockResolvedValue(fakeDatabase());
    worker.scope.postMessage.mockImplementationOnce(() => {
      throw new Error('ready not delivered');
    });

    await sendStart(worker);
    await vi.waitFor(() => expect(worker.posted).toHaveLength(1));

    expect(opfs.names.has(MARKER)).toBe(true);
    expect(worker.posted[0]).toEqual({
      type: 'open-failed',
      phase: 'marker',
      fallback: false,
      error: 'ready not delivered',
    });
  });

  it.each<[string, string, (context: OpenFailureContext) => void]>([
    [
      'open',
      'the initialized check fails',
      () => {
        vi.stubGlobal('indexedDB', { databases: () => Promise.reject(new Error('boom')) });
      },
    ],
    ['open', 'the library does not open', () => mocks.create.mockRejectedValue(new Error('boom'))],
    ['migrate', 'a migration fails', () => mocks.runMigrations.mockRejectedValue(new Error('boom'))],
  ])('offers no fallback from IndexedDB itself (%s): %s', async (phase, _, arrange) => {
    const { posted } = await failOpen({ entries: [], preferIdb: true }, arrange);

    expect(posted).toEqual({ type: 'open-failed', phase, fallback: false, error: 'boom' });
  });

  it.each<[string, string, (context: OpenFailureContext) => void]>([
    [
      'storage',
      'the leftover directory cannot be removed',
      ({ opfs }) =>
        opfs.removeEntry.mockRejectedValue(new DOMException('boom', 'NoModificationAllowedError')),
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
    [
      'marker',
      'the marker cannot be written',
      ({ opfs }) =>
        opfs.syncHandle.write.mockImplementation(() => {
          throw new Error('boom');
        }),
    ],
  ])('offers the fallback before the marker (%s): %s', async (phase, _, arrange) => {
    const { posted, opfs } = await failOpen({ entries: [] }, arrange);

    expect(posted).toEqual({ type: 'open-failed', phase, fallback: true, error: 'boom' });
    expect(opfs.names.has(MARKER)).toBe(false);
  });

  describe('when the marker cannot be written and its file outlives the failure', () => {
    function failWriteAndCleanup(opfs: OpenFailureContext['opfs']) {
      opfs.syncHandle.write.mockImplementation(() => {
        throw new Error('boom');
      });
      opfs.removeEntry.mockImplementation(async (name) => {
        if (name === MARKER) throw new DOMException('in use', 'NoModificationAllowedError');
        throw new DOMException('nothing there', 'NotFoundError');
      });
    }

    it('offers no fallback: the next boot would open OPFS and hide IndexedDB writes', async () => {
      const { posted, opfs } = await failOpen({ entries: [] }, (context) => {
        failWriteAndCleanup(context.opfs);
      });

      expect(opfs.names.has(MARKER)).toBe(true);
      expect(posted).toEqual({ type: 'open-failed', phase: 'marker', fallback: false, error: 'boom' });
    });

    it('offers no fallback when it cannot even tell whether the file is gone', async () => {
      const { posted } = await failOpen({ entries: [] }, ({ opfs }) => {
        failWriteAndCleanup(opfs);
        const fail = opfs.syncHandle.write.getMockImplementation()!;
        opfs.syncHandle.write.mockImplementation((data) => {
          opfs.getFileHandle.mockRejectedValue(new DOMException('denied', 'SecurityError'));
          return fail(data);
        });
      });

      expect(posted).toEqual({ type: 'open-failed', phase: 'marker', fallback: false, error: 'boom' });
    });
  });

  it('offers the fallback when a fresh OPFS library fails to build', async () => {
    const { posted, opfs } = await failOpen({ entries: [], idbLibrary: false }, () => {
      mocks.create.mockRejectedValue(new Error('boom'));
    });

    expect(posted).toEqual({ type: 'open-failed', phase: 'open', fallback: true, error: 'boom' });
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

    await sendStart(worker);
    await vi.waitFor(() => expect(mocks.initCopyTarget).toHaveBeenCalledOnce());
    worker.rejectUnhandled(new DOMException('no space', 'QuotaExceededError'));
    await vi.waitFor(() => expect(worker.posted).toHaveLength(1));

    expect(worker.posted[0]).toEqual({
      type: 'open-failed',
      phase: 'copy',
      fallback: true,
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

    await sendStart(worker);
    await vi.waitFor(() => expect(mocks.create).toHaveBeenCalledOnce());
    worker.rejectUnhandled(new Error('late rejection'));
    await vi.waitFor(() => expect(worker.posted).toHaveLength(1));

    expect(worker.posted[0]).toEqual({
      type: 'open-failed',
      phase: 'open',
      fallback: true,
      error: 'late rejection',
    });

    // Offscreen is now falling back to IndexedDB, and `terminate` has not landed yet.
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

    await sendStart(worker);
    await vi.waitFor(() => expect(worker.posted).toEqual([{ type: 'ready' }]));

    expect(listenersDuringWrite).toEqual([]);
  });

  it('offers no fallback when the marker already decided on OPFS', async () => {
    const worker = stubWorkerScope();
    stubOpfs([MARKER, OPFS_DIR]);
    mocks.create.mockImplementation(never);

    await sendStart(worker);
    await vi.waitFor(() => expect(mocks.create).toHaveBeenCalledOnce());
    worker.rejectUnhandled(new Error('pool failed'));
    await vi.waitFor(() => expect(worker.posted).toHaveLength(1));

    expect(worker.posted[0]).toEqual({
      type: 'open-failed',
      phase: 'open',
      fallback: false,
      error: 'pool failed',
    });
  });

  it('listens only while the library opens: not while it waits for the lock, not after ready', async () => {
    const worker = stubWorkerScope();
    const { locks, grant } = deferredLock();
    stubOpfs([MARKER, OPFS_DIR], locks);
    const created = deferred<ReturnType<typeof fakeDatabase>>();
    mocks.create.mockReturnValue(created.promise);

    await sendStart(worker);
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
    ['a late start', { type: 'start', preferIdb: true }],
  ])('silently drops %s', async (_, message) => {
    const { posted, deliver, pg } = await bootWorker();

    deliver(message);
    await flushMacrotask();

    expect(pg.query).not.toHaveBeenCalled();
    expect(pg.exec).not.toHaveBeenCalled();
    expect(posted).toEqual([]);
  });
});
