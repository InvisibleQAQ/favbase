/**
 * Test support only — no runtime module imports this file (same convention as
 * tests/ingest-test-support.ts).
 *
 * The repo has no `fake-indexeddb`: this stubs only the `indexedDB` surface
 * `isIdbDatabaseInitialized` reads. Pair it with `vi.unstubAllGlobals()`.
 */

import { vi } from 'vitest';

const IDBFS_STORE = 'FILE_DATA';

function fakeRequest<T>(result: T): IDBRequest<T> {
  const request = { result, onsuccess: null as (() => void) | null };
  queueMicrotask(() => request.onsuccess?.());
  return request as unknown as IDBRequest<T>;
}

function assertIdbfsStore(storeName: string): void {
  if (storeName !== IDBFS_STORE) throw new Error(`Unexpected object store: ${storeName}`);
}

/** `databases` maps each existing database's name to the keys in its IDBFS store. */
export function stubIndexedDb(databases: Record<string, readonly string[]>) {
  const close = vi.fn();
  const open = vi.fn((name: string) =>
    fakeRequest({
      transaction(storeName: string) {
        assertIdbfsStore(storeName);
        return {
          objectStore(objectStoreName: string) {
            assertIdbfsStore(objectStoreName);
            return {
              getKey: (key: string) =>
                fakeRequest(databases[name]?.includes(key) ? key : undefined),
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
  return { open, close };
}
