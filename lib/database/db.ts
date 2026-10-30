import { DB_CHANNEL_NAME } from './constants';
import { DatabaseRpcHandler } from './bridges/rpc-handler';
import {
  getDb,
  getWorkerClient,
  initializeWorker,
  resetDbState,
  setWorkerClient,
} from './db-state';
import {
  PGliteWorkerOpenError,
  startPGliteWorker,
  type PGliteWorkerClient,
  type PGliteWorkerOptions,
} from './worker/client';

export type { FavbaseDb } from './db-types';

async function startWorker(options: PGliteWorkerOptions): Promise<PGliteWorkerClient> {
  const client = startPGliteWorker(options);
  setWorkerClient(client);
  await client.ready;
  return client;
}

async function openLibrary(): Promise<PGliteWorkerClient> {
  try {
    return await startWorker({ preferIdb: false });
  } catch (err) {
    if (!(err instanceof PGliteWorkerOpenError) || !err.fallback) throw err;
    console.error(`[database] OPFS ${err.phase} failed, staying on IndexedDB:`, err);
    return startWorker({ preferIdb: true });
  }
}

export function initDbMain(): Promise<void> {
  return initializeWorker(async () => {
    const handler = DatabaseRpcHandler.getInstance();
    handler.startListening(DB_CHANNEL_NAME);
    try {
      handler.setPGlite(await openLibrary());
    } catch (err) {
      await handler.stop();
      throw err;
    }
  });
}

export async function closeDb(): Promise<void> {
  const client = getWorkerClient();
  if (client) {
    await DatabaseRpcHandler.getInstance().stop();
    client.terminate();
  }
  resetDbState();
}

export { getDb };
