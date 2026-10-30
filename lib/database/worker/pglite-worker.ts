import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';

import type { QueryResult } from '../bridges/types';
import { DB_DATA_DIR, DB_IDB_NAME, DB_LOCK_NAME } from '../constants';
import { runMigrations } from '../migrations';
import { isIdbDatabaseInitialized, TrimmingIdbFs } from '../trimming-idb-fs';
import {
  decodePGliteWorkerRequest,
  type PGliteWorkerMessage,
  type PGliteWorkerRequest,
} from './protocol';

interface PGliteWorkerScope {
  postMessage(message: PGliteWorkerMessage): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<unknown>) => void): void;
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

async function openDatabase(): Promise<PGlite> {
  // An `fs` instance on a library initdb never reached loses data silently (docs/42 R2).
  if (!(await isIdbDatabaseInitialized(DB_IDB_NAME))) {
    await (await PGlite.create(DB_DATA_DIR, PGLITE_OPTIONS)).close();
  }
  return PGlite.create({ ...PGLITE_OPTIONS, fs: new TrimmingIdbFs(DB_IDB_NAME) });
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

async function start(): Promise<void> {
  try {
    await holdLock();
    const pg = await openDatabase();
    await runMigrations(pg);

    let tail = Promise.resolve();
    scope.addEventListener('message', (event) => {
      const request = decodePGliteWorkerRequest(event.data);
      if (!request) return;
      tail = tail.then(() => handle(pg, request));
    });
    scope.postMessage({ type: 'ready' });
  } catch (err) {
    scope.postMessage({ type: 'open-failed', error: errorMessage(err) });
  }
}

void start();
