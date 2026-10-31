import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';

import type { QueryResult } from '../bridges/types';
import { DB_IDB_NAME, DB_LOCK_NAME } from '../constants';
import { runMigrations } from '../migrations';
import { deleteIdbDatabase, hasIdbDatabase, isIdbDatabaseInitialized } from './legacy-idb';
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

/** How far an open got, read only when it fails. */
interface OpenProgress {
  phase: PGliteOpenPhase;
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

async function openAndMigrate(progress: OpenProgress): Promise<PGlite> {
  progress.phase = 'open';
  const pg = await openOpfs(PGLITE_OPTIONS);
  progress.phase = 'migrate';
  await runMigrations(pg);
  return pg;
}

/** Proves the library reads, not that it is complete. Acceptance compares the row counts. */
async function verifyLibrary(pg: PGlite): Promise<void> {
  for (const table of ['_migrations', 'items', 'item_chunks']) {
    await pg.query(`select count(*) from ${table}`);
  }
}

async function openLibrary(progress: OpenProgress): Promise<OpenedLibrary> {
  progress.phase = 'storage';
  const root = await navigator.storage.getDirectory();
  if (await hasStorageMarker(root)) {
    progress.phase = 'open';
    await assertOpfsLibrary(root);
    return { pg: await openAndMigrate(progress) };
  }

  // No marker: anything in OPFS is a leftover, IndexedDB holds the only library (docs/42 D7).
  await removeOpfsLibrary(root);
  const hasIdbLibrary = await isIdbDatabaseInitialized(DB_IDB_NAME);
  if (hasIdbLibrary) {
    progress.phase = 'copy';
    await copyIdbToOpfs(DB_IDB_NAME, await openCopyTarget());
  }
  const pg = await openAndMigrate(progress);
  if (hasIdbLibrary) {
    progress.phase = 'verify';
    await verifyLibrary(pg);
  }
  return { pg, pendingMarker: { root, migratedFrom: hasIdbLibrary ? 'idb' : null } };
}

async function hasItems(pg: PGlite): Promise<boolean> {
  const { rows } = await pg.query<{ found: boolean }>('select exists (select 1 from items) as found');
  return rows[0]?.found === true;
}

/**
 * Deletes the pre-OPFS copy, the only way back if the OPFS library breaks. So only
 * for a marked library this boot reopened and can read: the boot that wrote the
 * marker keeps it, and a failed open never gets here. Never rejects: a library left
 * behind costs disk space, not the session, and the next boot tries again.
 */
async function retireIdbLibrary(pg: PGlite): Promise<void> {
  try {
    if (!(await hasIdbDatabase(DB_IDB_NAME))) return;
    await verifyLibrary(pg);
    // `verifyLibrary` cannot see this: migrations just recreated those tables, so it
    // passes on an empty library, and empty beside an initialized old library may mean
    // the data never arrived. Refusing costs only disk space: someone with nothing in
    // either keeps the old copy until their first item. A database initdb never reached
    // (an interrupted first boot) still goes, it has nothing to lose.
    if ((await isIdbDatabaseInitialized(DB_IDB_NAME)) && !(await hasItems(pg))) {
      throw new Error('OPFS library has no items');
    }
    await deleteIdbDatabase(DB_IDB_NAME);
  } catch (err) {
    console.error('[database] IndexedDB library kept for the next boot:', err);
  }
}

/**
 * OpfsAhpFS opens its pool handles in `new Promise(async ...)`: a failure there
 * never settles the open and shows up only as an unhandled rejection. Without this
 * the Worker would hang with the lock held and never report the failure.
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

async function boot(): Promise<void> {
  const progress: OpenProgress = { phase: 'lock' };
  try {
    await holdLock();
    const { pg, pendingMarker } = await failOnUnhandledRejection(openLibrary(progress));

    // After the race on purpose. An open that lost it keeps running until `terminate`
    // lands, and a marker from an open reported as failed would let the next boot
    // delete the IndexedDB library on the word of a library nobody has confirmed.
    if (pendingMarker) {
      progress.phase = 'marker';
      await writeStorageMarker(pendingMarker.root, pendingMarker.migratedFrom);
    }

    let tail = Promise.resolve();
    scope.addEventListener('message', (event) => {
      const request = decodePGliteWorkerRequest(event.data);
      if (!request) return;
      tail = tail.then(() => handle(pg, request));
    });
    scope.postMessage({ type: 'ready' });

    // Not awaited and not on `tail`: a blocked `deleteDatabase` never settles, and how
    // long a large one takes is unknown. Neither may hold up a request.
    if (!pendingMarker) void retireIdbLibrary(pg);
  } catch (err) {
    scope.postMessage({ type: 'open-failed', phase: progress.phase, error: errorMessage(err) });
  }
}

void boot();
