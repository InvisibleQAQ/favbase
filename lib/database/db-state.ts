import type { FavbaseDb } from './db-types';
import type { PGliteWorkerClient } from './worker/client';

let dbInstance: FavbaseDb | null = null;
let initPromise: Promise<FavbaseDb> | null = null;
let workerClient: PGliteWorkerClient | null = null;
let workerInitPromise: Promise<void> | null = null;

/** Deduplicate proxy initialization behind one state owner. */
export function initializeDb(factory: () => Promise<FavbaseDb>): Promise<FavbaseDb> {
  if (dbInstance) return Promise.resolve(dbInstance);
  if (initPromise) return initPromise;

  initPromise = factory().then((db) => {
    dbInstance = db;
    return db;
  });
  return initPromise;
}

export function getDb(): FavbaseDb {
  if (!dbInstance) {
    throw new Error('Database not initialized. Call initDbProxy() or initReadDbProxy() first.');
  }
  return dbInstance;
}

/** Deduplicate Offscreen's Worker start-up, the main-side counterpart of `initializeDb`. */
export function initializeWorker(factory: () => Promise<void>): Promise<void> {
  workerInitPromise ??= factory();
  return workerInitPromise;
}

export function setWorkerClient(client: PGliteWorkerClient): void {
  workerClient = client;
}

export function getWorkerClient(): PGliteWorkerClient | null {
  return workerClient;
}

export function resetDbState(): void {
  dbInstance = null;
  initPromise = null;
  workerClient = null;
  workerInitPromise = null;
}
