import { IdbFs } from '@electric-sql/pglite';

/** IDBFS's object store and record shape. Directories have no `contents`. */
const IDBFS_STORE = 'FILE_DATA';

interface IdbfsEntry {
  timestamp: Date;
  mode: number;
  contents?: Uint8Array;
}

interface IdbfsInternals {
  storeRemoteEntry(
    store: IDBObjectStore,
    path: string,
    entry: IdbfsEntry,
    callback: (err?: unknown) => void,
  ): void;
}

/**
 * A structured clone of a `subarray` serializes its whole ArrayBuffer, so the
 * capacity MEMFS reserves when it grows a file by 1.125x counts toward
 * Chromium's per-record IndexedDB limit (docs/42 §0).
 */
export function trimFileEntry<T extends { contents?: Uint8Array }>(entry: T): T {
  const { contents } = entry;
  if (!contents || contents.buffer.byteLength === contents.byteLength) return entry;
  return { ...entry, contents: contents.slice() };
}

/**
 * `put` reports its own failures, but the trim runs before it. A throw here would
 * escape IDBFS's reconcile: the files sorted after this one are dropped, the
 * transaction still commits, and the sync reports success. Abort instead, so a
 * failed sync leaves the last complete one in place, as a too-large `put` does.
 */
function failSync(
  store: IDBObjectStore,
  err: unknown,
  callback: (err?: unknown) => void,
): void {
  try {
    store.transaction.abort();
  } catch { /* an earlier failure in this sync already aborted it */ }
  callback(err);
}

export class TrimmingIdbFs extends IdbFs {
  async init(...args: Parameters<IdbFs['init']>): ReturnType<IdbFs['init']> {
    const { emscriptenOpts } = await super.init(...args);
    return {
      emscriptenOpts: {
        ...emscriptenOpts,
        preRun: [
          ...(emscriptenOpts.preRun ?? []),
          (mod) => {
            const idbfs = mod.FS.filesystems.IDBFS as unknown as IdbfsInternals;
            const storeRemoteEntry = idbfs.storeRemoteEntry;
            idbfs.storeRemoteEntry = (store, path, entry, callback) => {
              let trimmed: IdbfsEntry;
              try {
                trimmed = trimFileEntry(entry);
              } catch (err) {
                failSync(store, err, callback);
                return;
              }
              storeRemoteEntry(store, path, trimmed, callback);
            };
          },
        ],
      },
    };
  }
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * Whether initdb's output has landed in IndexedDB. The database alone proves
 * nothing: PGlite creates it seconds before initdb's single atomic sync, so an
 * interrupted first boot leaves it present but empty, and opening that with an
 * `fs` instance silently loses data (docs/42 R2).
 */
export async function isIdbDatabaseInitialized(dataDir: string): Promise<boolean> {
  const name = `/pglite/${dataDir}`;
  // `indexedDB.open` alone would create the database.
  const databases = await indexedDB.databases();
  if (!databases.some((db) => db.name === name)) return false;

  const db = await request(indexedDB.open(name));
  try {
    const store = db.transaction(IDBFS_STORE).objectStore(IDBFS_STORE);
    return (await request(store.getKey(`${name}/PG_VERSION`))) !== undefined;
  } finally {
    db.close();
  }
}

/** Visits every record, parents first. `path` is relative to the data directory. */
export async function forEachIdbRecord(
  dataDir: string,
  visit: (path: string, record: IdbfsEntry) => Promise<void>,
): Promise<void> {
  const name = `/pglite/${dataDir}`;
  const db = await request(indexedDB.open(name));
  try {
    // A fresh transaction per read: one would not outlive the `await` in this loop.
    const store = () => db.transaction(IDBFS_STORE).objectStore(IDBFS_STORE);
    const keys = (await request(store().getAllKeys())) as string[];
    for (const key of keys.sort()) {
      const record = (await request(store().get(key))) as IdbfsEntry;
      await visit(key.slice(name.length), record);
    }
  } finally {
    db.close();
  }
}
