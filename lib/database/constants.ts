export const DB_CHANNEL_NAME = 'favbase-db';
export const DB_IDB_NAME = 'favbase';
export const DB_DATA_DIR = `idb://${DB_IDB_NAME}`;
export const DB_LOCK_NAME = 'favbase-pglite';

export type DatabaseMode = 'main' | 'proxy';
