import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { stubIndexedDb } from '@/tests/indexed-db-stub-support';
import { fakeOpfsRoot, INTACT_OPFS_STATE } from '@/tests/opfs-stub-support';

import {
  assertOpfsLibrary,
  copyIdbToOpfs,
  hasStorageMarker,
  openCopyTarget,
  openOpfs,
  removeOpfsLibrary,
  writeStorageMarker,
} from './opfs-storage';

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  constructFs: vi.fn(),
  initFs: vi.fn(async () => ({ emscriptenOpts: {} })),
}));

vi.mock('@electric-sql/pglite', () => ({ PGlite: { create: mocks.create } }));
vi.mock('@electric-sql/pglite/opfs-ahp', () => ({
  OpfsAhpFS: class {
    init = mocks.initFs;
    constructor(dataDir: string) {
      mocks.constructFs(dataDir);
    }
  },
}));

const IDB_NAME = '/pglite/favbase';
const MARKER = 'favbase-storage.json';
const FILE_MODE = 33188;
const DIR_MODE = 16877;
const AT = new Date(1_700_000_000_000);

const dir = (timestamp = AT) => ({ timestamp, mode: DIR_MODE });
const file = (contents: Uint8Array, timestamp = AT) => ({ timestamp, mode: FILE_MODE, contents });

/** `calls` is the order the copy reached the target in. `lstat` reports what was written. */
function fakeCopyTarget() {
  const sizes = new Map<string, number>();
  const calls: string[] = [];
  return {
    calls,
    writeFile: vi.fn((path: string, data: string | Uint8Array) => {
      calls.push(`write ${path}`);
      sizes.set(path, data.length);
    }),
    mkdir: vi.fn((path: string, _options?: { recursive?: boolean; mode?: number }) => {
      calls.push(`mkdir ${path}`);
    }),
    lstat: vi.fn((path: string) => ({ size: sizes.get(path) ?? 0 }) as never),
    utimes: vi.fn(),
    maintainPool: vi.fn(async () => {
      calls.push('maintainPool');
    }),
    checkpointState: vi.fn(async () => {
      calls.push('checkpointState');
    }),
    closeFs: vi.fn(async () => {
      calls.push('closeFs');
    }),
  };
}

/** `records` is keyed by path and handed to `getAllKeys` in this order. */
function stubLibrary(records: Record<string, ReturnType<typeof dir>>) {
  const stored = Object.fromEntries(
    Object.entries(records).map(([path, record]) => [`${IDB_NAME}${path}`, record]),
  );
  return stubIndexedDb({ [IDB_NAME]: Object.keys(stored) }, stored);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.create.mockReset();
  mocks.initFs.mockReset();
  mocks.initFs.mockImplementation(async () => ({ emscriptenOpts: {} }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('copyIdbToOpfs', () => {
  it('creates every directory before its children, whatever order the keys come in', async () => {
    stubLibrary({
      '/base/5/1249': file(new Uint8Array(1)),
      '/PG_VERSION': file(new Uint8Array(1)),
      '/base/5': dir(),
      '/base': dir(),
      '/pg_wal': dir(),
    });
    const fs = fakeCopyTarget();

    await copyIdbToOpfs('favbase', fs);

    expect(fs.calls.slice(0, 5)).toEqual([
      'write /PG_VERSION',
      'mkdir /base',
      'mkdir /base/5',
      'write /base/5/1249',
      'mkdir /pg_wal',
    ]);
  });

  it('keeps each entry mode and timestamp', async () => {
    const dirAt = new Date(1_000);
    const fileAt = new Date(2_000);
    const contents = new Uint8Array([1, 2, 3]);
    stubLibrary({ '/base': dir(dirAt), '/base/1': file(contents, fileAt) });
    const fs = fakeCopyTarget();

    await copyIdbToOpfs('favbase', fs);

    expect(fs.mkdir).toHaveBeenCalledExactlyOnceWith('/base', { mode: DIR_MODE });
    expect(fs.writeFile).toHaveBeenCalledExactlyOnceWith('/base/1', contents, { mode: FILE_MODE });
    expect(fs.utimes.mock.calls).toEqual([
      ['/base', 1_000, 1_000],
      ['/base/1', 2_000, 2_000],
    ]);
  });

  it('copies an empty file as a file, not a directory', async () => {
    stubLibrary({ '/pg_logical/replorigin_checkpoint': file(new Uint8Array(0)) });
    const fs = fakeCopyTarget();

    await copyIdbToOpfs('favbase', fs);

    expect(fs.writeFile).toHaveBeenCalledOnce();
    expect(fs.mkdir).not.toHaveBeenCalled();
  });

  it('checks the view size, not the spare capacity behind it', async () => {
    const view = new Uint8Array(16).subarray(0, 4);
    stubLibrary({ '/f': file(view) });
    const fs = fakeCopyTarget();

    await expect(copyIdbToOpfs('favbase', fs)).resolves.toBeUndefined();
  });

  it('refills the pool every 50 entries (docs/42 R6)', async () => {
    const records = Object.fromEntries(
      Array.from({ length: 120 }, (_, index) => [
        `/f${String(index).padStart(3, '0')}`,
        file(new Uint8Array(1)),
      ]),
    );
    stubLibrary(records);
    const fs = fakeCopyTarget();

    await copyIdbToOpfs('favbase', fs);

    expect(fs.maintainPool).toHaveBeenCalledTimes(2);
    expect(fs.calls.indexOf('maintainPool')).toBe(50);
    expect(fs.calls.lastIndexOf('maintainPool')).toBe(101);
  });

  it('never uses the broken recursive mkdir (docs/42 R7)', async () => {
    stubLibrary({ '/a': dir(), '/a/b': dir(), '/a/b/c': dir() });
    const fs = fakeCopyTarget();

    await copyIdbToOpfs('favbase', fs);

    expect(fs.mkdir).toHaveBeenCalledTimes(3);
    for (const [, options] of fs.mkdir.mock.calls) {
      expect(options).not.toHaveProperty('recursive');
    }
  });

  it('checkpoints the state before it closes the handles', async () => {
    stubLibrary({ '/f': file(new Uint8Array(1)) });
    const fs = fakeCopyTarget();

    await copyIdbToOpfs('favbase', fs);

    expect(fs.calls.slice(-2)).toEqual(['checkpointState', 'closeFs']);
  });

  it('stops on a size mismatch and leaves the target unfinished', async () => {
    stubLibrary({ '/f': file(new Uint8Array(8)), '/g': file(new Uint8Array(1)) });
    const fs = fakeCopyTarget();
    fs.lstat.mockReturnValueOnce({ size: 4 } as never);

    await expect(copyIdbToOpfs('favbase', fs)).rejects.toThrow('Size mismatch: /f');

    expect(fs.writeFile).toHaveBeenCalledOnce();
    expect(fs.checkpointState).not.toHaveBeenCalled();
    expect(fs.closeFs).not.toHaveBeenCalled();
  });
});

describe('openCopyTarget', () => {
  it('opens the library directory with a Module whose quit closeFs can call', async () => {
    await openCopyTarget();

    expect(mocks.constructFs).toHaveBeenCalledExactlyOnceWith('favbase');
    const [pg, options] = (mocks.initFs.mock.calls[0] as unknown[]) as [
      { Module: { FS: { quit(): void } } },
      unknown,
    ];
    expect(() => pg.Module.FS.quit()).not.toThrow();
    expect(options).toEqual({});
  });
});

describe('hasStorageMarker', () => {
  it('is true when the file exists, whatever it contains', async () => {
    const { root } = fakeOpfsRoot([MARKER]);

    await expect(hasStorageMarker(root)).resolves.toBe(true);
  });

  it('is false only for NotFoundError', async () => {
    const { root } = fakeOpfsRoot();

    await expect(hasStorageMarker(root)).resolves.toBe(false);
  });

  it('does not create the file it looks for', async () => {
    const { root, names } = fakeOpfsRoot();

    await hasStorageMarker(root);

    expect(names.has(MARKER)).toBe(false);
  });

  it('rethrows any other failure: not knowing is not the same as no marker', async () => {
    const { root, getFileHandle } = fakeOpfsRoot([MARKER]);
    const failure = new DOMException('denied', 'SecurityError');
    getFileHandle.mockRejectedValue(failure);

    await expect(hasStorageMarker(root)).rejects.toBe(failure);
  });
});

describe('removeOpfsLibrary', () => {
  it('removes the library directory recursively', async () => {
    const { root, removeEntry, names } = fakeOpfsRoot(['favbase', MARKER]);

    await removeOpfsLibrary(root);

    expect(removeEntry).toHaveBeenCalledExactlyOnceWith('favbase', { recursive: true });
    expect([...names]).toEqual([MARKER]);
  });

  it('ignores a directory that is not there', async () => {
    const { root } = fakeOpfsRoot();

    await expect(removeOpfsLibrary(root)).resolves.toBeUndefined();
  });

  it('rethrows any other failure at once: only a held handle goes away by waiting', async () => {
    const { root, removeEntry } = fakeOpfsRoot(['favbase']);
    const failure = new DOMException('denied', 'SecurityError');
    removeEntry.mockRejectedValue(failure);

    await expect(removeOpfsLibrary(root)).rejects.toBe(failure);

    expect(removeEntry).toHaveBeenCalledOnce();
  });

  describe('while the dead Worker still holds handles (docs/42 R3)', () => {
    const inUse = new DOMException('in use', 'NoModificationAllowedError');

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('waits between attempts, and stops once the handles let go', async () => {
      const { root, removeEntry, names } = fakeOpfsRoot(['favbase']);
      removeEntry.mockRejectedValueOnce(inUse).mockRejectedValueOnce(inUse);

      const removed = removeOpfsLibrary(root);
      await vi.advanceTimersByTimeAsync(199);
      expect(removeEntry).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(201);
      await expect(removed).resolves.toBeUndefined();

      expect(removeEntry).toHaveBeenCalledTimes(3);
      expect(names.has('favbase')).toBe(false);
    });

    it('outlasts the longest window measured, 2.7 s', async () => {
      const { root, removeEntry } = fakeOpfsRoot(['favbase']);
      const releasedAt = Date.now() + 2_700;
      removeEntry.mockImplementation(async () => {
        if (Date.now() < releasedAt) throw inUse;
      });

      const removed = removeOpfsLibrary(root);
      await vi.advanceTimersByTimeAsync(3_000);

      await expect(removed).resolves.toBeUndefined();
    });

    it('treats a directory that went away meanwhile as removed', async () => {
      const { root, removeEntry } = fakeOpfsRoot();
      removeEntry.mockRejectedValueOnce(inUse);

      const removed = removeOpfsLibrary(root);
      await vi.advanceTimersByTimeAsync(200);

      await expect(removed).resolves.toBeUndefined();
    });

    it('gives up with the failure once its attempts run out', async () => {
      const { root, removeEntry } = fakeOpfsRoot(['favbase']);
      removeEntry.mockRejectedValue(inUse);

      const removed = removeOpfsLibrary(root).catch((err: unknown) => err);
      await vi.runAllTimersAsync();

      await expect(removed).resolves.toBe(inUse);
      expect(removeEntry).toHaveBeenCalledTimes(50);
    });

    it('stops waiting on the first failure that is not a held handle', async () => {
      const { root, removeEntry } = fakeOpfsRoot(['favbase']);
      const failure = new DOMException('no space', 'QuotaExceededError');
      removeEntry.mockRejectedValueOnce(inUse).mockRejectedValueOnce(failure);

      const removed = removeOpfsLibrary(root).catch((err: unknown) => err);
      await vi.runAllTimersAsync();

      await expect(removed).resolves.toBe(failure);
      expect(removeEntry).toHaveBeenCalledTimes(2);
    });
  });
});

describe('writeStorageMarker', () => {
  it.each(['idb', null] as const)('writes the marker with migratedFrom %s', async (migratedFrom) => {
    const { root, written } = fakeOpfsRoot();

    await writeStorageMarker(root, migratedFrom);

    const marker = JSON.parse(written[0]);
    expect(marker).toEqual({ version: 1, migratedFrom, at: expect.any(String) });
    expect(new Date(marker.at).toISOString()).toBe(marker.at);
  });

  it('flushes before it closes', async () => {
    const { root, events } = fakeOpfsRoot();

    await writeStorageMarker(root, 'idb');

    expect(events).toEqual([`create ${MARKER}`, 'write', 'flush', 'close']);
  });

  it.each(['write', 'flush'] as const)('closes the handle and rethrows when %s fails', async (step) => {
    const { root, syncHandle } = fakeOpfsRoot();
    const failure = new DOMException('no space', 'QuotaExceededError');
    syncHandle[step].mockImplementation(() => {
      throw failure;
    });

    await expect(writeStorageMarker(root, 'idb')).rejects.toBe(failure);

    expect(syncHandle.close).toHaveBeenCalledOnce();
  });

  it('leaves a half-written file in place: only existence counts, and every check has passed', async () => {
    const { root, names, removeEntry, syncHandle } = fakeOpfsRoot();
    syncHandle.write.mockImplementation(() => {
      throw new DOMException('no space', 'QuotaExceededError');
    });

    await writeStorageMarker(root, 'idb').catch(() => {});

    expect(removeEntry).not.toHaveBeenCalled();
    expect(names.has(MARKER)).toBe(true);
  });

  it('rethrows when the file cannot be created', async () => {
    const { root, getFileHandle } = fakeOpfsRoot();
    const failure = new DOMException('denied', 'SecurityError');
    getFileHandle.mockRejectedValue(failure);

    await expect(writeStorageMarker(root, 'idb')).rejects.toBe(failure);
  });
});

describe('assertOpfsLibrary', () => {
  it('passes an intact library, reading only the base line of the state', async () => {
    const { root } = fakeOpfsRoot(['favbase']);

    await expect(assertOpfsLibrary(root)).resolves.toBeUndefined();
  });

  it.each<[string, readonly string[], string | null, string]>([
    ['the library directory is gone', [], INTACT_OPFS_STATE, 'NotFoundError'],
    ['state.txt is gone', ['favbase'], null, 'NotFoundError'],
    ['state.txt is empty', ['favbase'], '', 'SyntaxError'],
    ['the first line does not parse', ['favbase'], '{"root":{"chil', 'SyntaxError'],
    ['the first line is not a state', ['favbase'], 'null', 'Error'],
    ['the tree is empty', ['favbase'], '{"root":{"children":{}},"pool":[]}', 'Error'],
  ])('rejects when %s', async (_, entries, state, name) => {
    const { root } = fakeOpfsRoot(entries, [], state);

    await expect(assertOpfsLibrary(root)).rejects.toMatchObject({ name });
  });

  it('does not take PG_VERSION from a WAL line: only the base line is trusted', async () => {
    const wal = JSON.stringify({ opp: 'createFileNode', args: ['/PG_VERSION', {}] });
    const { root } = fakeOpfsRoot(['favbase'], [], `{"root":{"children":{}},"pool":[]}\n${wal}`);

    await expect(assertOpfsLibrary(root)).rejects.toThrow('no PG_VERSION');
  });

  it('never opens a sync handle, so it cannot leave one behind for the open', async () => {
    const { root, getFileHandle, syncHandle } = fakeOpfsRoot(['favbase']);

    await assertOpfsLibrary(root);

    expect(getFileHandle).not.toHaveBeenCalled();
    expect(syncHandle.close).not.toHaveBeenCalled();
  });
});

describe('openOpfs', () => {
  const options = { relaxedDurability: false };

  it('opens by the dataDir string, never with an fs instance (docs/42 R1)', async () => {
    const pg = { close: vi.fn() };
    mocks.create.mockResolvedValue(pg);

    await expect(openOpfs(options)).resolves.toBe(pg);

    expect(mocks.create).toHaveBeenCalledExactlyOnceWith('opfs-ahp://favbase', options);
  });

  describe('console.error', () => {
    let realError: typeof console.error;
    let logged: Mock<typeof console.error>;

    beforeEach(() => {
      realError = console.error;
      logged = vi.fn<typeof console.error>();
      console.error = logged;
    });

    afterEach(() => {
      console.error = realError;
    });

    it('throws out of the log itself, so nothing after a failed handle ever runs', async () => {
      const node = { type: 'file' };
      const startPostgres = vi.fn();
      mocks.create.mockImplementation(async () => {
        console.error('Error opening file handle for node', node);
        startPostgres();
        return {};
      });

      await expect(openOpfs(options)).rejects.toThrow('OPFS access handle unavailable');

      expect(startPostgres).not.toHaveBeenCalled();
      expect(logged).toHaveBeenCalledExactlyOnceWith('Error opening file handle for node', node);
    });

    it('lets other errors through without failing the open', async () => {
      const pg = {};
      mocks.create.mockImplementation(async () => {
        console.error('something else went wrong');
        return pg;
      });

      await expect(openOpfs(options)).resolves.toBe(pg);

      expect(logged).toHaveBeenCalledExactlyOnceWith('something else went wrong');
    });

    it.each([
      ['it opened', () => mocks.create.mockResolvedValue({})],
      ['the open failed', () => mocks.create.mockRejectedValue(new Error('boom'))],
      [
        'a handle failed',
        () =>
          mocks.create.mockImplementation(async () => {
            console.error('Error opening file handle for node', {});
          }),
      ],
    ])('puts console.error back after %s', async (_, arrange) => {
      arrange();

      await openOpfs(options).catch(() => {});

      expect(console.error).toBe(logged);
    });
  });
});
