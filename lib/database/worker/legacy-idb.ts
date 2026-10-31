/** IDBFS's object store and record shape. Directories have no `contents`. */
const IDBFS_STORE = 'FILE_DATA';

interface IdbfsEntry {
  timestamp: Date;
  mode: number;
  contents?: Uint8Array;
}

function databaseName(dataDir: string): string {
  return `/pglite/${dataDir}`;
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Lists databases instead of opening this one: `indexedDB.open` alone would create it. */
export async function hasIdbDatabase(dataDir: string): Promise<boolean> {
  const name = databaseName(dataDir);
  const databases = await indexedDB.databases();
  return databases.some((db) => db.name === name);
}

/**
 * Whether initdb's output has landed in IndexedDB. The database alone proves
 * nothing: PGlite creates it seconds before initdb's single atomic sync, so an
 * interrupted first boot leaves it present but empty, and copying that would pass
 * an empty directory off as the migrated library (docs/42 R2).
 */
export async function isIdbDatabaseInitialized(dataDir: string): Promise<boolean> {
  if (!(await hasIdbDatabase(dataDir))) return false;

  const name = databaseName(dataDir);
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
  const name = databaseName(dataDir);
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

/**
 * Irreversible, so `retireIdbLibrary` decides when. Stays pending for as long as an
 * open connection blocks it: `blocked` is neither a success nor a failure.
 */
export async function deleteIdbDatabase(dataDir: string): Promise<void> {
  await request(indexedDB.deleteDatabase(databaseName(dataDir)));
}
