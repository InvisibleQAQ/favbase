import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';

import type { QueryResult } from '../bridges/types';
import { DB_DATA_DIR, DB_IDB_NAME, DB_LOCK_NAME } from '../constants';
import { runMigrations } from '../migrations';
import { isIdbDatabaseInitialized, TrimmingIdbFs } from '../trimming-idb-fs';
import {
  assertOpfsLibrary,
  copyIdbToOpfs,
  hasStorageMarker,
  openCopyTarget,
  openOpfs,
  removeOpfsLibrary,
  writeStorageMarker,
} from './opfs-storage';
import {
  decodePGliteWorkerRequest,
  decodePGliteWorkerStart,
  type PGliteOpenPhase,
  type PGliteWorkerMessage,
  type PGliteWorkerRequest,
} from './protocol';

interface PGliteWorkerEvents {
  message: MessageEvent<unknown>;
  unhandledrejection: PromiseRejectionEvent;
}

interface PGliteWorkerScope {
  postMessage(message: PGliteWorkerMessage): void;
  addEventListener<K extends keyof PGliteWorkerEvents>(
    type: K,
    listener: (event: PGliteWorkerEvents[K]) => void,
  ): void;
  removeEventListener<K extends keyof PGliteWorkerEvents>(
    type: K,
    listener: (event: PGliteWorkerEvents[K]) => void,
  ): void;
}

/**
 * How far an open got, read only when it fails. `fallback` says IndexedDB is still
 * the latest copy of the library. Once the marker exists new writes live only in
 * OPFS, and falling back would hide them (docs/42 D8), so it is decided here, by
 * the branch that knows, and false until a branch proves otherwise.
 */
interface OpenProgress {
  phase: PGliteOpenPhase;
  fallback: boolean;
}

/** `pendingMarker` is left for `boot`: it must not be written while the open can still lose its race. */
interface OpenedLibrary {
  pg: PGlite;
  pendingMarker?: {
    root: FileSystemDirectoryHandle;
    migratedFrom: 'idb' | null;
  };
}

const scope = self as unknown as PGliteWorkerScope;

const PGLITE_OPTIONS = {
  extensions: { vector, uuid_ossp, pg_trgm },
  relaxedDurability: false,
};

/** Resolves once the lock is held. The lock is released only by this Worker dying (docs/42 R3). */
function holdLock(): Promise<void> {
  return new Promise<void>((acquired, rejected) => {
    navigator.locks
      .request(DB_LOCK_NAME, () => {
        acquired();
        return new Promise<never>(() => {});
      })
      .catch(rejected);
  });
}

async function openIdb(): Promise<PGlite> {
  // An `fs` instance on a library initdb never reached loses data silently (docs/42 R2).
  if (!(await isIdbDatabaseInitialized(DB_IDB_NAME))) {
    await (await PGlite.create(DB_DATA_DIR, PGLITE_OPTIONS)).close();
  }
  return PGlite.create({ ...PGLITE_OPTIONS, fs: new TrimmingIdbFs(DB_IDB_NAME) });
}

async function openAndMigrate(
  open: () => Promise<PGlite>,
  progress: OpenProgress,
): Promise<PGlite> {
  progress.phase = 'open';
  const pg = await open();
  progress.phase = 'migrate';
  await runMigrations(pg);
  return pg;
}

/** Proves the copy reads, not that it is complete. Acceptance compares the row counts. */
async function verifyLibrary(pg: PGlite): Promise<void> {
  for (const table of ['_migrations', 'items', 'item_chunks']) {
    await pg.query(`select count(*) from ${table}`);
  }
}

async function openLibrary(preferIdb: boolean, progress: OpenProgress): Promise<OpenedLibrary> {
  if (preferIdb) return { pg: await openAndMigrate(openIdb, progress) };

  progress.phase = 'storage';
  const root = await navigator.storage.getDirectory();
  if (await hasStorageMarker(root)) {
    progress.phase = 'open';
    await assertOpfsLibrary(root);
    return { pg: await openAndMigrate(() => openOpfs(PGLITE_OPTIONS), progress) };
  }

  // No marker: IndexedDB still holds the only complete library (docs/42 D8).
  progress.fallback = true;
  await removeOpfsLibrary(root);
  const hasIdbLibrary = await isIdbDatabaseInitialized(DB_IDB_NAME);
  if (hasIdbLibrary) {
    progress.phase = 'copy';
    await copyIdbToOpfs(DB_IDB_NAME, await openCopyTarget());
  }
  const pg = await openAndMigrate(() => openOpfs(PGLITE_OPTIONS), progress);
  if (hasIdbLibrary) {
    progress.phase = 'verify';
    await verifyLibrary(pg);
  }
  return { pg, pendingMarker: { root, migratedFrom: hasIdbLibrary ? 'idb' : null } };
}

/**
 * OpfsAhpFS opens its pool handles in `new Promise(async ...)`: a failure there
 * never settles the open and shows up only as an unhandled rejection. Without this
 * the Worker would hang with the lock held and never reach the fallback.
 */
async function failOnUnhandledRejection<T>(open: Promise<T>): Promise<T> {
  let listener!: (event: PromiseRejectionEvent) => void;
  const unhandled = new Promise<never>((_, reject) => {
    listener = (event) => reject(event.reason);
    scope.addEventListener('unhandledrejection', listener);
  });
  try {
    return await Promise.race([open, unhandled]);
  } finally {
    scope.removeEventListener('unhandledrejection', listener);
  }
}

async function execute(pg: PGlite, request: PGliteWorkerRequest): Promise<QueryResult | null> {
  if (request.op === 'exec') {
    await pg.exec(request.sql);
    return null;
  }
  const { rows, fields, affectedRows } = await pg.query(request.sql, request.params, {
    rowMode: request.rowMode,
  });
  return { rows, fields, affectedRows };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Never rejects: one rejection here would stall every request chained behind it. */
async function handle(pg: PGlite, request: PGliteWorkerRequest): Promise<void> {
  try {
    scope.postMessage({ id: request.id, ok: true, data: await execute(pg, request) });
  } catch (err) {
    scope.postMessage({ id: request.id, ok: false, error: errorMessage(err) });
  }
}

async function boot(preferIdb: boolean): Promise<void> {
  const progress: OpenProgress = { phase: 'lock', fallback: false };
  try {
    await holdLock();
    const { pg, pendingMarker } = await failOnUnhandledRejection(openLibrary(preferIdb, progress));

    // After the race on purpose. An open that lost it keeps running until `terminate`
    // lands, and a marker it wrote would hide this session's fallback writes (docs/42 D8).
    if (pendingMarker) {
      const { root, migratedFrom } = pendingMarker;
      progress.phase = 'marker';
      try {
        await writeStorageMarker(root, migratedFrom);
      } catch (err) {
        // A file that outlives the failure switches the next boot to OPFS, which would
        // hide anything a fallback session wrote. OPFS is complete: refuse the session.
        progress.fallback = !(await hasStorageMarker(root).catch(() => true));
        throw err;
      }
      progress.fallback = false;
    }

    let tail = Promise.resolve();
    scope.addEventListener('message', (event) => {
      const request = decodePGliteWorkerRequest(event.data);
      if (!request) return;
      tail = tail.then(() => handle(pg, request));
    });
    scope.postMessage({ type: 'ready' });
  } catch (err) {
    const { phase, fallback } = progress;
    scope.postMessage({ type: 'open-failed', phase, fallback, error: errorMessage(err) });
  }
}

function onStart(event: MessageEvent<unknown>): void {
  const start = decodePGliteWorkerStart(event.data);
  if (!start) return;
  scope.removeEventListener('message', onStart);
  void boot(start.preferIdb);
}

scope.addEventListener('message', onStart);
