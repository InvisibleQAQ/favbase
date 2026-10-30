import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import * as ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { stubWorkerGlobal, type FakeWorker } from '@/tests/fake-worker-support';

const mocks = vi.hoisted(() => ({
  startListening: vi.fn(),
  setPGlite: vi.fn(),
  stop: vi.fn(async () => {}),
}));

vi.mock('./bridges/rpc-handler', () => ({
  DatabaseRpcHandler: {
    getInstance: () => ({
      startListening: mocks.startListening,
      setPGlite: mocks.setPGlite,
      stop: mocks.stop,
    }),
  },
}));

const calledAt = (mock: { mock: { invocationCallOrder: number[] } }) =>
  mock.mock.invocationCallOrder[0];

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('initDbMain', () => {
  it('keeps the library in the same IndexedDB data directory', async () => {
    const { DB_DATA_DIR } = await import('./constants');

    expect(DB_DATA_DIR).toBe('idb://favbase');
  });

  it('registers the RPC listener synchronously, before the Worker exists', async () => {
    const { construct, workers } = stubWorkerGlobal();
    const { initDbMain, closeDb } = await import('./db');

    const init = initDbMain();

    expect(mocks.startListening).toHaveBeenCalledExactlyOnceWith('favbase-db');
    expect(construct).toHaveBeenCalledOnce();
    expect(calledAt(mocks.startListening)).toBeLessThan(calledAt(construct));

    workers[0].reply({ type: 'ready' });
    await init;
    await closeDb();
  });

  it('starts the Worker entry as a module Worker', async () => {
    const { construct, workers } = stubWorkerGlobal();
    const { initDbMain, closeDb } = await import('./db');

    const init = initDbMain();

    const [url, options] = construct.mock.calls[0];
    expect(String(url)).toContain('pglite-worker');
    expect(options).toEqual({ type: 'module' });

    workers[0].reply({ type: 'ready' });
    await init;
    await closeDb();
  });

  it('releases queued requests only after the Worker is ready', async () => {
    const { workers } = stubWorkerGlobal();
    const { initDbMain, closeDb } = await import('./db');

    const init = initDbMain();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(mocks.setPGlite).not.toHaveBeenCalled();

    workers[0].reply({ type: 'ready' });
    await init;

    const { PGliteWorkerClient } = await import('./worker/client');
    expect(mocks.setPGlite).toHaveBeenCalledOnce();
    expect(mocks.setPGlite.mock.calls[0]).toEqual([expect.any(PGliteWorkerClient)]);
    expect(mocks.stop).not.toHaveBeenCalled();

    await closeDb();
  });

  it('starts one Worker for concurrent initialization', async () => {
    const { construct, workers } = stubWorkerGlobal();
    const { initDbMain, closeDb } = await import('./db');

    const first = initDbMain();
    const second = initDbMain();
    workers[0].reply({ type: 'ready' });
    await Promise.all([first, second]);
    await initDbMain();

    expect(construct).toHaveBeenCalledOnce();
    expect(mocks.startListening).toHaveBeenCalledOnce();
    expect(mocks.setPGlite).toHaveBeenCalledOnce();

    await closeDb();
  });

  it('stops the handler and ends the Worker when the library does not open', async () => {
    const { workers } = stubWorkerGlobal();
    const { initDbMain, closeDb } = await import('./db');

    const init = initDbMain();
    workers[0].reply({
      type: 'open-failed',
      phase: 'open',
      fallback: false,
      error: 'IndexedDB unavailable',
    });

    await expect(init).rejects.toThrow('IndexedDB unavailable');
    expect(mocks.stop).toHaveBeenCalledOnce();
    expect(mocks.setPGlite).not.toHaveBeenCalled();
    expect(workers[0].terminate).toHaveBeenCalledOnce();

    await closeDb();
  });

  it('asks the first Worker for OPFS', async () => {
    const { workers } = stubWorkerGlobal();
    const { initDbMain, closeDb } = await import('./db');

    const init = initDbMain();

    expect(workers[0].posted).toEqual([{ type: 'start', preferIdb: false }]);

    workers[0].reply({ type: 'ready' });
    await init;
    await closeDb();
  });

  it('stops the handler when the Worker crashes before ready', async () => {
    const { workers } = stubWorkerGlobal();
    const { initDbMain, closeDb } = await import('./db');

    const init = initDbMain();
    workers[0].dispatch('error', { message: 'script failed to load' });

    await expect(init).rejects.toThrow('script failed to load');
    expect(mocks.stop).toHaveBeenCalledOnce();
    expect(workers[0].terminate).toHaveBeenCalledOnce();

    await closeDb();
  });

  it('stops the handler when the Worker cannot be constructed', async () => {
    const failure = new Error('blocked by CSP');
    vi.stubGlobal('Worker', class {
      constructor() {
        throw failure;
      }
    });
    const { initDbMain, closeDb } = await import('./db');

    await expect(initDbMain()).rejects.toBe(failure);

    expect(mocks.stop).toHaveBeenCalledOnce();
    await closeDb();
  });
});

describe('initDbMain falling back to IndexedDB (docs/42 D8)', () => {
  const OPEN_FAILED = { type: 'open-failed', phase: 'copy', error: 'OPFS is full' };

  let logged: MockInstance<typeof console.error>;

  beforeEach(() => {
    logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    logged.mockRestore();
  });

  async function failFirstWorker() {
    const { construct, workers } = stubWorkerGlobal();
    const { initDbMain, closeDb } = await import('./db');
    const init = initDbMain();

    workers[0].reply({ ...OPEN_FAILED, fallback: true });
    await vi.waitFor(() => expect(workers).toHaveLength(2));
    return { construct, workers, init, closeDb };
  }

  it('starts a second Worker on IndexedDB and hands that one to the handler', async () => {
    const { workers, init, closeDb } = await failFirstWorker();

    expect(workers[0].terminate).toHaveBeenCalledOnce();
    expect(workers[1].posted).toEqual([{ type: 'start', preferIdb: true }]);
    expect(mocks.setPGlite).not.toHaveBeenCalled();

    workers[1].reply({ type: 'ready' });
    await init;

    expect(mocks.setPGlite).toHaveBeenCalledOnce();
    const [client] = mocks.setPGlite.mock.calls[0] as [{ query(sql: string): Promise<unknown> }];
    void client.query('SELECT 1').catch(() => {});
    await vi.waitFor(() => expect(workers[1].posted).toHaveLength(2));
    expect(workers[0].posted).toHaveLength(1);
    expect(mocks.stop).not.toHaveBeenCalled();

    await closeDb();
  });

  it('names the failed phase in the log', async () => {
    const { workers, init, closeDb } = await failFirstWorker();
    workers[1].reply({ type: 'ready' });
    await init;

    expect(logged).toHaveBeenCalledExactlyOnceWith(
      '[database] OPFS copy failed, staying on IndexedDB:',
      expect.objectContaining({ message: 'OPFS is full' }),
    );

    await closeDb();
  });

  it('stops the handler when the second Worker fails too', async () => {
    const { workers, init, closeDb } = await failFirstWorker();

    workers[1].reply({
      type: 'open-failed',
      phase: 'open',
      fallback: false,
      error: 'IndexedDB unavailable',
    });

    await expect(init).rejects.toThrow('IndexedDB unavailable');
    expect(workers).toHaveLength(2);
    expect(workers[1].terminate).toHaveBeenCalledOnce();
    expect(mocks.stop).toHaveBeenCalledOnce();
    expect(mocks.setPGlite).not.toHaveBeenCalled();

    await closeDb();
  });

  it('does not start a third Worker, whatever the second one says', async () => {
    const { workers, init, closeDb } = await failFirstWorker();

    workers[1].reply({ ...OPEN_FAILED, fallback: true });

    await expect(init).rejects.toThrow('OPFS is full');
    expect(workers).toHaveLength(2);
    expect(mocks.stop).toHaveBeenCalledOnce();

    await closeDb();
  });

  it('reaches the second Worker from closeDb', async () => {
    const { workers, init, closeDb } = await failFirstWorker();
    workers[1].reply({ type: 'ready' });
    await init;

    await closeDb();

    expect(workers[1].terminate).toHaveBeenCalledOnce();
  });

  it('reaches a second Worker that is still opening, so it cannot keep the Web Lock', async () => {
    const { workers, init, closeDb } = await failFirstWorker();

    await closeDb();

    expect(workers[1].terminate).toHaveBeenCalledOnce();
    await expect(init).rejects.toThrow('terminated');
    expect(mocks.setPGlite).not.toHaveBeenCalled();
  });

  it.each<[string, (worker: FakeWorker) => void, string]>([
    [
      'the Worker says IndexedDB may be stale',
      (worker) => worker.reply({ ...OPEN_FAILED, fallback: false }),
      'OPFS is full',
    ],
    [
      'the Worker crashes: nobody knows how far it got',
      (worker) => worker.dispatch('error', { message: 'Worker blew up' }),
      'Worker blew up',
    ],
    [
      'the Worker sends something undecodable',
      (worker) => worker.dispatch('messageerror'),
      'Undecodable message',
    ],
  ])('starts no second Worker when %s', async (_, crash, message) => {
    const { construct, workers } = stubWorkerGlobal();
    const { initDbMain, closeDb } = await import('./db');

    const init = initDbMain();
    crash(workers[0]);

    await expect(init).rejects.toThrow(message);
    expect(construct).toHaveBeenCalledOnce();
    expect(mocks.stop).toHaveBeenCalledOnce();

    await closeDb();
  });

  it('starts no second Worker when closeDb ended the first one', async () => {
    const { construct } = stubWorkerGlobal();
    const { initDbMain, closeDb } = await import('./db');
    const init = initDbMain();

    await closeDb();

    await expect(init).rejects.toThrow('terminated');
    expect(construct).toHaveBeenCalledOnce();
  });
});

describe('closeDb', () => {
  it('stops the handler before it terminates the Worker', async () => {
    const { workers } = stubWorkerGlobal();
    const { initDbMain, closeDb } = await import('./db');
    const init = initDbMain();
    workers[0].reply({ type: 'ready' });
    await init;

    await closeDb();

    expect(mocks.stop).toHaveBeenCalledOnce();
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    expect(calledAt(mocks.stop)).toBeLessThan(calledAt(workers[0].terminate));
  });

  it('reaches a Worker that is still opening, so it cannot keep the Web Lock', async () => {
    const { workers } = stubWorkerGlobal();
    const { initDbMain, closeDb } = await import('./db');
    const init = initDbMain();

    await closeDb();

    expect(workers[0].terminate).toHaveBeenCalledOnce();
    await expect(init).rejects.toThrow('terminated');
    expect(mocks.setPGlite).not.toHaveBeenCalled();
  });

  it('lets initDbMain start a fresh Worker afterwards', async () => {
    const { workers } = stubWorkerGlobal();
    const { initDbMain, closeDb } = await import('./db');
    const first = initDbMain();
    workers[0].reply({ type: 'ready' });
    await first;
    await closeDb();

    const second = initDbMain();
    workers[1].reply({ type: 'ready' });

    await expect(second).resolves.toBeUndefined();
    await closeDb();
  });

  it('is a no-op when nothing was started', async () => {
    const { closeDb } = await import('./db');

    await expect(closeDb()).resolves.toBeUndefined();

    expect(mocks.stop).not.toHaveBeenCalled();
  });
});

describe('runtime module graphs (docs/42 Step 2)', () => {
  const ROOT = path.resolve(__dirname, '../..');
  const OFFSCREEN_ENTRY = 'lib/offscreen/main.ts';
  const WORKER_ENTRY = 'lib/database/worker/pglite-worker.ts';
  const OFF_THE_OFFSCREEN_GRAPH =
    /^@electric-sql\/pglite|^drizzle-orm\/pglite|(^|\/)(proxy-db|trimming-idb-fs|migrations)$/;

  const parse = (file: string): ts.SourceFile =>
    ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);

  /** Value imports and re-exports, by AST: `import type` is erased at build. */
  function valueImports(file: string): string[] {
    const found: string[] = [];
    for (const node of parse(file).statements) {
      if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
        found.push((node.moduleSpecifier as ts.StringLiteral).text);
      } else if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier) {
        found.push((node.moduleSpecifier as ts.StringLiteral).text);
      }
    }
    return found;
  }

  /** The `@/` alias and barrels count: they are how `lib/offscreen` reaches this layer. */
  function resolveFirstParty(from: string, specifier: string): string | undefined {
    if (!specifier.startsWith('.') && !specifier.startsWith('@/')) return undefined;
    const base = specifier.startsWith('@/')
      ? path.join(ROOT, specifier.slice(2))
      : path.resolve(path.dirname(from), specifier);
    return [`${base}.ts`, path.join(base, 'index.ts')].find((file) => existsSync(file));
  }

  /** Everything `entry` loads, keyed by repo-relative path. */
  function moduleGraph(entry: string): Map<string, string[]> {
    const modules = new Map<string, string[]>();
    const visit = (file: string): void => {
      const key = path.relative(ROOT, file).split(path.sep).join('/');
      if (modules.has(key)) return;
      const imports = valueImports(file);
      modules.set(key, imports);
      for (const specifier of imports) {
        const resolved = resolveFirstParty(file, specifier);
        if (resolved) visit(resolved);
      }
    };
    visit(path.join(ROOT, entry));
    return modules;
  }

  function usesChromeGlobal(file: string): boolean {
    let found = false;
    const walk = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && node.text === 'chrome') found = true;
      ts.forEachChild(node, walk);
    };
    walk(parse(file));
    return found;
  }

  it('walks the modules each runtime really loads', () => {
    expect([...moduleGraph(OFFSCREEN_ENTRY).keys()]).toEqual(
      expect.arrayContaining([
        'lib/offscreen/db-subsystem.ts',
        'lib/database/db.ts',
        'lib/database/db-state.ts',
        'lib/database/bridges/rpc-handler.ts',
        'lib/database/worker/client.ts',
        'lib/database/worker/protocol.ts',
      ]),
    );
    expect([...moduleGraph(WORKER_ENTRY).keys()]).toEqual(
      expect.arrayContaining([
        'lib/database/migrations/index.ts',
        'lib/database/trimming-idb-fs.ts',
        'lib/database/worker/opfs-storage.ts',
        'lib/database/worker/protocol.ts',
      ]),
    );
  });

  it('keeps the PGlite runtime off Offscreen, so it loads only inside the Worker', () => {
    const offenders = [...moduleGraph(OFFSCREEN_ENTRY)].flatMap(([file, imports]) =>
      imports
        .filter((specifier) => OFF_THE_OFFSCREEN_GRAPH.test(specifier))
        .map((specifier) => `${file}: ${specifier}`),
    );

    expect(offenders).toEqual([]);
  });

  // The mocked `../migrations` in pglite-worker.test.ts hides this graph, and a
  // violation is a ReferenceError at open: `open-failed` for the whole library.
  it('keeps chrome.* and the Offscreen entry points off the Worker (docs/42 R10)', () => {
    const graph = [...moduleGraph(WORKER_ENTRY).keys()];

    expect(graph.filter((file) => usesChromeGlobal(path.join(ROOT, file)))).toEqual([]);
    expect(graph).not.toContain('lib/database/db.ts');
    expect(graph).not.toContain('lib/database/index.ts');
  });
});
