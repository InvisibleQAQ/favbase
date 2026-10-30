/**
 * Test support only — no runtime module imports this file (same convention as
 * tests/ingest-test-support.ts).
 *
 * The repo has no `fake-indexeddb`: this stubs only the `indexedDB` surface
 * `trimming-idb-fs.ts` reads. Pair it with `vi.unstubAllGlobals()`.
 */

import { vi } from 'vitest';

const IDBFS_STORE = 'FILE_DATA';

interface StoredRecord {
  timestamp: Date;
  mode: number;
  contents?: Uint8Array;
}

function fakeRequest<T>(result: T): IDBRequest<T> {
  const request = { result, onsuccess: null as (() => void) | null };
  queueMicrotask(() => request.onsuccess?.());
  return request as unknown as IDBRequest<T>;
}

function assertIdbfsStore(storeName: string): void {
  if (storeName !== IDBFS_STORE) throw new Error(`Unexpected object store: ${storeName}`);
}

/**
 * `databases` maps each existing database's name to the keys in its IDBFS store,
 * in the order `getAllKeys` returns them. `records` is what `get` finds, by key.
 */
export function stubIndexedDb(
  databases: Record<string, readonly string[]>,
  records: Record<string, StoredRecord> = {},
) {
  const close = vi.fn();
  const transaction = vi.fn();
  const open = vi.fn((name: string) =>
    fakeRequest({
      transaction(storeName: string) {
        assertIdbfsStore(storeName);
        transaction();
        return {
          objectStore(objectStoreName: string) {
            assertIdbfsStore(objectStoreName);
            return {
              getKey: (key: string) =>
                fakeRequest(databases[name]?.includes(key) ? key : undefined),
              getAllKeys: () => fakeRequest([...(databases[name] ?? [])]),
              get: (key: string) => fakeRequest(records[key]),
            };
          },
        };
      },
      close,
    }),
  );

  vi.stubGlobal('indexedDB', {
    databases: async () => Object.keys(databases).map((name) => ({ name, version: 21 })),
    open,
  });
  return { open, close, transaction };
}
