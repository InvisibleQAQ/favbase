export { initDbMain, getDb, closeDb } from './db';
export { initDbProxy } from './proxy-db';
export type { FavbaseDb } from './db';
export { DB_CHANNEL_NAME, DB_DATA_DIR } from './constants';
export type { DatabaseMode } from './constants';
export * as schema from './schema';
export * from './types';
