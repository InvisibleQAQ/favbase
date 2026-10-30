import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { stubIndexedDb } from '@/tests/indexed-db-stub-support';

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  drizzle: vi.fn(() => ({ kind: 'db' })),
  runMigrations: vi.fn(),
  startListening: vi.fn(),
  setPGlite: vi.fn(),
  stop: vi.fn(async () => {}),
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
vi.mock('drizzle-orm/pglite', () => ({ drizzle: mocks.drizzle }));
vi.mock('./migrations', () => ({ runMigrations: mocks.runMigrations }));
vi.mock('./bridges/rpc-handler', () => ({
  DatabaseRpcHandler: {
    getInstance: () => ({
      startListening: mocks.startListening,
      setPGlite: mocks.setPGlite,
      stop: mocks.stop,
    }),
  },
}));
vi.mock('./bridges/proxy-driver', () => ({ PGliteSharedProxy: vi.fn() }));
vi.mock('./bridges/chrome-port-rpc', () => ({ createChromePortTransport: vi.fn() }));

const IDB_NAME = '/pglite/favbase';
const DURABLE_OPTIONS = {
  relaxedDurability: false,
  extensions: {
    vector: mocks.vector,
    uuid_ossp: mocks.uuidOssp,
    pg_trgm: mocks.pgTrgm,
  },
};

describe('initDbMain durability', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps the library in the same IndexedDB data directory', async () => {
    const { DB_DATA_DIR } = await import('./constants');

    expect(DB_DATA_DIR).toBe('idb://favbase');
  });

  it('opens an initialized library once, through the trimming fs', async () => {
    stubIndexedDb({ [IDB_NAME]: [`${IDB_NAME}/PG_VERSION`] });
    const pg = { close: vi.fn(async () => {}) };
    mocks.create.mockResolvedValue(pg);
    const { initDbMain, closeDb } = await import('./db');
    const { TrimmingIdbFs } = await import('./trimming-idb-fs');

    await initDbMain();

    expect(mocks.create).toHaveBeenCalledOnce();
    const [options] = mocks.create.mock.calls[0];
    expect(options).toMatchObject(DURABLE_OPTIONS);
    expect(options.fs).toBeInstanceOf(TrimmingIdbFs);
    expect(options.fs.dataDir).toBe('favbase');
    expect(mocks.runMigrations).toHaveBeenCalledWith(pg);
    expect(mocks.setPGlite).toHaveBeenCalledWith(pg);
    const calledAt = (mock: { mock: { invocationCallOrder: number[] } }) =>
      mock.mock.invocationCallOrder[0];
    expect(calledAt(mocks.startListening)).toBeLessThan(calledAt(mocks.create));
    expect(calledAt(mocks.create)).toBeLessThan(calledAt(mocks.runMigrations));
    expect(calledAt(mocks.runMigrations)).toBeLessThan(calledAt(mocks.setPGlite));

    await closeDb();
    expect(mocks.stop).toHaveBeenCalledOnce();
    expect(pg.close).toHaveBeenCalledOnce();
  });

  it.each([
    ['is missing', {}],
    ['is empty after an interrupted first boot', { [IDB_NAME]: [] }],
  ])('builds the library with a string dataDir before the fs open when it %s', async (_, databases) => {
    stubIndexedDb(databases);
    const events: string[] = [];
    const initdbInstance = {
      close: vi.fn(async () => {
        await Promise.resolve();
        events.push('string instance closed');
      }),
    };
    const pg = { close: vi.fn(async () => {}) };
    mocks.create.mockImplementation(async (target: unknown) => {
      if (typeof target === 'string') {
        events.push('string create');
        return initdbInstance;
      }
      events.push('fs create');
      return pg;
    });
    const { initDbMain, closeDb } = await import('./db');
    const { TrimmingIdbFs } = await import('./trimming-idb-fs');

    await initDbMain();

    expect(events).toEqual(['string create', 'string instance closed', 'fs create']);
    expect(mocks.create).toHaveBeenNthCalledWith(
      1,
      'idb://favbase',
      expect.objectContaining(DURABLE_OPTIONS),
    );
    const [options] = mocks.create.mock.calls[1];
    expect(options).toMatchObject(DURABLE_OPTIONS);
    expect(options.fs).toBeInstanceOf(TrimmingIdbFs);
    expect(mocks.setPGlite).toHaveBeenCalledWith(pg);

    await closeDb();
  });

  it('stops the handler when the initialized check fails', async () => {
    const failure = new Error('IndexedDB unavailable');
    vi.stubGlobal('indexedDB', {
      databases: async () => {
        throw failure;
      },
    });
    const { initDbMain, closeDb } = await import('./db');

    await expect(initDbMain()).rejects.toBe(failure);

    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.stop).toHaveBeenCalledOnce();
    await closeDb();
  });

  it('registers the RPC listener synchronously and deduplicates concurrent initialization', async () => {
    stubIndexedDb({ [IDB_NAME]: [`${IDB_NAME}/PG_VERSION`] });
    let resolveCreate!: (pg: { close(): Promise<void> }) => void;
    const pg = { close: vi.fn(async () => {}) };
    mocks.create.mockReturnValue(new Promise((resolve) => {
      resolveCreate = resolve;
    }));
    const { initDbMain, closeDb } = await import('./db');

    const first = initDbMain();
    const second = initDbMain();

    expect(mocks.startListening).toHaveBeenCalledOnce();

    await vi.waitFor(() => expect(mocks.create).toHaveBeenCalledOnce());
    resolveCreate(pg);
    const [firstDb, secondDb] = await Promise.all([first, second]);
    expect(firstDb).toBe(secondDb);
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(mocks.runMigrations).toHaveBeenCalledOnce();

    await closeDb();
  });
});
