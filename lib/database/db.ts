import { DB_CHANNEL_NAME } from './constants';
import { DatabaseRpcHandler } from './bridges/rpc-handler';
import {
  getDb,
  getWorkerClient,
  initializeWorker,
  resetDbState,
  setWorkerClient,
} from './db-state';
import { startPGliteWorker, type PGliteWorkerClient } from './worker/client';

export type { FavbaseDb } from './db-types';

async function startWorker(): Promise<PGliteWorkerClient> {
  const client = startPGliteWorker();
  setWorkerClient(client);
  await client.ready;
  return client;
}

export function initDbMain(): Promise<void> {
  return initializeWorker(async () => {
    const handler = DatabaseRpcHandler.getInstance();
    handler.startListening(DB_CHANNEL_NAME);
    try {
      handler.setPGlite(await startWorker());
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
