import { afterEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

import { stubIndexedDb } from '@/tests/indexed-db-stub-support';

import {
  forEachIdbRecord,
  isIdbDatabaseInitialized,
  TrimmingIdbFs,
  trimFileEntry,
} from './trimming-idb-fs';

function viewWithSpareCapacity(): Uint8Array {
  const buffer = new Uint8Array(16);
  buffer.set([1, 2, 3, 4]);
  return buffer.subarray(0, 4);
}

describe('trimFileEntry', () => {
  it('copies a view with spare capacity into a compact buffer and keeps the other fields', () => {
    const timestamp = new Date(0);
    const entry = { timestamp, mode: 33188, contents: viewWithSpareCapacity() };

    const trimmed = trimFileEntry(entry);

    expect(trimmed.contents.buffer.byteLength).toBe(trimmed.contents.byteLength);
    expect(trimmed.contents).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(trimmed.timestamp).toBe(timestamp);
    expect(trimmed.mode).toBe(33188);
  });

  it('copies only the viewed bytes when the view does not start at offset 0', () => {
    const buffer = new Uint8Array(16);
    buffer.set([9, 9, 1, 2, 3, 4, 9, 9]);

    const { contents } = trimFileEntry({ contents: buffer.subarray(2, 6) });

    expect(contents.byteOffset).toBe(0);
    expect(contents.buffer.byteLength).toBe(4);
    expect(contents).toEqual(new Uint8Array([1, 2, 3, 4]));
  });

  it('returns an entry without spare capacity untouched', () => {
    const entry = { timestamp: new Date(0), mode: 33188, contents: new Uint8Array(8) };

    expect(trimFileEntry(entry)).toBe(entry);
  });

  it('returns a directory entry untouched', () => {
    const entry: { mode: number; contents?: Uint8Array } = { mode: 16877 };

    expect(trimFileEntry(entry)).toBe(entry);
  });
});

describe('TrimmingIdbFs.init', () => {
  function fakeModule() {
    const storeRemoteEntry = vi.fn();
    return {
      storeRemoteEntry,
      mod: {
        FS: {
          filesystems: { IDBFS: { storeRemoteEntry } },
          analyzePath: () => ({ exists: false }),
          mkdir: vi.fn(),
          mount: vi.fn(),
          symlink: vi.fn(),
        },
      },
    };
  }

  it('keeps the IDBFS mount and hands storeRemoteEntry a compact entry', async () => {
    const earlierPreRun = vi.fn();
    const { emscriptenOpts } = await new TrimmingIdbFs('favbase').init({} as PGlite, {
      thisProgram: 'postgres',
      preRun: [earlierPreRun],
    });
    const { mod, storeRemoteEntry } = fakeModule();

    for (const run of emscriptenOpts.preRun ?? []) run(mod as never);

    expect(emscriptenOpts.thisProgram).toBe('postgres');
    expect(earlierPreRun).toHaveBeenCalledWith(mod);
    expect(mod.FS.mount).toHaveBeenCalledWith(
      mod.FS.filesystems.IDBFS,
      {},
      '/pglite/favbase',
    );

    const store = { kind: 'store' };
    const callback = vi.fn();
    const entry = { timestamp: new Date(0), mode: 33188, contents: viewWithSpareCapacity() };
    mod.FS.filesystems.IDBFS.storeRemoteEntry(store, '/pglite/favbase/f', entry, callback);

    expect(storeRemoteEntry).toHaveBeenCalledOnce();
    const [storeArg, pathArg, entryArg, callbackArg] = storeRemoteEntry.mock.calls[0];
    expect(storeArg).toBe(store);
    expect(pathArg).toBe('/pglite/favbase/f');
    expect(callbackArg).toBe(callback);
    expect(entryArg.contents.buffer.byteLength).toBe(4);
    expect(entryArg.contents).toEqual(new Uint8Array([1, 2, 3, 4]));
  });

  describe('when the trim cannot allocate', () => {
    const failure = new RangeError('Array buffer allocation failed');

    async function storeUntrimmableEntry(abort: () => void) {
      const { emscriptenOpts } = await new TrimmingIdbFs('favbase').init({} as PGlite, {});
      const { mod, storeRemoteEntry } = fakeModule();
      for (const run of emscriptenOpts.preRun ?? []) run(mod as never);

      const contents = viewWithSpareCapacity();
      contents.slice = () => {
        throw failure;
      };
      const callback = vi.fn();
      mod.FS.filesystems.IDBFS.storeRemoteEntry(
        { transaction: { abort } },
        '/pglite/favbase/f',
        { timestamp: new Date(0), mode: 33188, contents },
        callback,
      );
      return { callback, storeRemoteEntry };
    }

    it('aborts the sync and reports the failure instead of throwing past reconcile', async () => {
      const abort = vi.fn();

      const { callback, storeRemoteEntry } = await storeUntrimmableEntry(abort);

      expect(abort).toHaveBeenCalledOnce();
      expect(callback).toHaveBeenCalledExactlyOnceWith(failure);
      expect(storeRemoteEntry).not.toHaveBeenCalled();
    });

    it('still reports the failure when an earlier one already aborted the transaction', async () => {
      const abort = vi.fn(() => {
        throw new DOMException('already aborted', 'InvalidStateError');
      });

      const { callback } = await storeUntrimmableEntry(abort);

      expect(callback).toHaveBeenCalledExactlyOnceWith(failure);
    });
  });

  it('wraps a hook the installed PGlite build really has', async () => {
    const pg = await PGlite.create();
    try {
      expect(pg.Module.FS.filesystems.IDBFS).toHaveProperty(
        'storeRemoteEntry',
        expect.any(Function),
      );
    } finally {
      await pg.close();
    }
  }, 30_000);
});

describe('isIdbDatabaseInitialized', () => {
  const name = '/pglite/favbase';

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is false without opening anything when the database does not exist', async () => {
    const { open } = stubIndexedDb({ '/pglite/other': ['/pglite/other/PG_VERSION'] });

    await expect(isIdbDatabaseInitialized('favbase')).resolves.toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it('is true once the PG_VERSION record has landed', async () => {
    const { close } = stubIndexedDb({ [name]: [`${name}/PG_VERSION`] });

    await expect(isIdbDatabaseInitialized('favbase')).resolves.toBe(true);
    expect(close).toHaveBeenCalledOnce();
  });

  it('is false for the empty database an interrupted first boot leaves behind', async () => {
    const { close } = stubIndexedDb({ [name]: [] });

    await expect(isIdbDatabaseInitialized('favbase')).resolves.toBe(false);
    expect(close).toHaveBeenCalledOnce();
  });
});

describe('forEachIdbRecord', () => {
  const name = '/pglite/favbase';
  const directory = { timestamp: new Date(0), mode: 16877 };
  const file = { timestamp: new Date(1), mode: 33188, contents: new Uint8Array([1]) };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('visits each record by its path under the data directory, parents first', async () => {
    const childKey = `${name}/base/1`;
    const parentKey = `${name}/base`;
    stubIndexedDb({ [name]: [childKey, parentKey] }, { [childKey]: file, [parentKey]: directory });
    const visited: [string, unknown][] = [];

    await forEachIdbRecord('favbase', async (path, record) => {
      visited.push([path, record]);
    });

    expect(visited).toEqual([
      ['/base', directory],
      ['/base/1', file],
    ]);
  });

  it('opens a fresh transaction for each read, because the visitor awaits in between', async () => {
    const keys = [`${name}/a`, `${name}/b`, `${name}/c`];
    const { transaction } = stubIndexedDb(
      { [name]: keys },
      Object.fromEntries(keys.map((key) => [key, file])),
    );

    await forEachIdbRecord('favbase', async () => {});

    expect(transaction).toHaveBeenCalledTimes(keys.length + 1);
  });

  it('waits for each visit before it reads the next record', async () => {
    const keys = [`${name}/a`, `${name}/b`];
    stubIndexedDb({ [name]: keys }, Object.fromEntries(keys.map((key) => [key, file])));
    const order: string[] = [];

    await forEachIdbRecord('favbase', async (path) => {
      order.push(`start ${path}`);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      order.push(`end ${path}`);
    });

    expect(order).toEqual(['start /a', 'end /a', 'start /b', 'end /b']);
  });

  it('closes the database, and passes on the failure, when a visit fails', async () => {
    const key = `${name}/a`;
    const { close } = stubIndexedDb({ [name]: [key] }, { [key]: file });
    const failure = new Error('copy failed');

    await expect(
      forEachIdbRecord('favbase', () => Promise.reject(failure)),
    ).rejects.toBe(failure);

    expect(close).toHaveBeenCalledOnce();
  });
});
