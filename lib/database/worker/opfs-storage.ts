import { PGlite, type PGliteOptions } from '@electric-sql/pglite';
import { OpfsAhpFS } from '@electric-sql/pglite/opfs-ahp';

import { sleep } from '@/lib/http/backoff';

import { DB_OPFS_DATA_DIR, DB_OPFS_MARKER_FILE, DB_OPFS_NAME } from '../constants';
import { forEachIdbRecord } from './legacy-idb';

/** `writeFile` never refills the pool, and a real library has more files than the pool starts with. */
const POOL_REFILL_ENTRIES = 50;

/** Handles outlive the old Worker by about 2 s after its lock frees (docs/42 R3). */
const REMOVE_RETRY_MS = 200;
const REMOVE_ATTEMPTS = 50;

/** OpfsAhpFS keeps its tree here, under the library directory. Line 1 is the checkpointed base. */
const OPFS_STATE_FILE = 'state.txt';

type CopyTarget = Pick<
  OpfsAhpFS,
  'writeFile' | 'mkdir' | 'lstat' | 'utimes' | 'maintainPool' | 'checkpointState' | 'closeFs'
>;

/** `createSyncAccessHandle` is declared only in lib.webworker, which cannot join a DOM program. */
interface SyncAccessFile {
  createSyncAccessHandle(): Promise<{
    write(data: Uint8Array): number;
    flush(): void;
    close(): void;
  }>;
}

function isNotFound(err: unknown): boolean {
  return err instanceof Error && err.name === 'NotFoundError';
}

function isInUse(err: unknown): boolean {
  return err instanceof Error && err.name === 'NoModificationAllowedError';
}

/** Only existence counts: a Worker killed while writing it had passed every check already. */
export async function hasStorageMarker(root: FileSystemDirectoryHandle): Promise<boolean> {
  try {
    await root.getFileHandle(DB_OPFS_MARKER_FILE);
    return true;
  } catch (err) {
    if (isNotFound(err)) return false;
    throw err;
  }
}

export async function writeStorageMarker(
  root: FileSystemDirectoryHandle,
  migratedFrom: 'idb' | null,
): Promise<void> {
  const marker = { version: 1, migratedFrom, at: new Date().toISOString() };
  const file = await root.getFileHandle(DB_OPFS_MARKER_FILE, { create: true });
  const handle = await (file as unknown as SyncAccessFile).createSyncAccessHandle();
  try {
    handle.write(new TextEncoder().encode(JSON.stringify(marker)));
    handle.flush();
  } finally {
    handle.close();
  }
}

/**
 * A half-built directory cannot be reopened (docs/42 R5). The retries are what gets
 * an interrupted migration past the handles its dead Worker still holds: without
 * them a restart inside that window would fail the open.
 */
export async function removeOpfsLibrary(root: FileSystemDirectoryHandle): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await root.removeEntry(DB_OPFS_NAME, { recursive: true });
      return;
    } catch (err) {
      if (isNotFound(err)) return;
      if (!isInUse(err) || attempt === REMOVE_ATTEMPTS) throw err;
      await sleep(REMOVE_RETRY_MS);
    }
  }
}

/**
 * Guards a marked library before anything opens it. PGlite runs initdb on whatever
 * has no PG_VERSION, and OpfsAhpFS reads a missing or unparsable state as a new one,
 * so a lost `state.txt` would silently become an empty library. `checkpointState`
 * truncates before it writes, so that state is reachable. Every failure here must
 * reach the caller: none of them means the library is safe to build.
 */
export async function assertOpfsLibrary(root: FileSystemDirectoryHandle): Promise<void> {
  const directory = await root.getDirectoryHandle(DB_OPFS_NAME);
  const stateFile = await directory.getFileHandle(OPFS_STATE_FILE);
  const [base] = (await (await stateFile.getFile()).text()).split('\n');
  const state = JSON.parse(base) as { root?: { children?: Record<string, unknown> } } | null;
  if (!state?.root?.children?.PG_VERSION) throw new Error('OPFS library state has no PG_VERSION');
}

/** Takes the `dataDir` string, never an `fs` instance (docs/42 R1). */
export async function openOpfs(options: PGliteOptions): Promise<PGlite> {
  const realError = console.error;
  // OpfsAhpFS only logs a handle it could not open, so this has to throw from inside
  // that log. Checking once `PGlite.create` returns is too late: a failed handle on
  // PG_VERSION reads as a missing file, PGlite runs initdb, and a fresh cluster
  // overwrites the live library. The throw rejects `fs.init` before Postgres loads.
  console.error = (...args: unknown[]) => {
    realError(...args);
    if (String(args[0]).startsWith('Error opening file handle')) {
      throw new Error('OPFS access handle unavailable');
    }
  };
  try {
    return await PGlite.create(DB_OPFS_DATA_DIR, options);
  } finally {
    console.error = realError;
  }
}

export async function openCopyTarget(): Promise<CopyTarget> {
  const fs = new OpfsAhpFS(DB_OPFS_NAME);
  // No PGlite exists yet, and `closeFs` quits the Module of the one `init` was given.
  await fs.init({ Module: { FS: { quit() {} } } } as unknown as PGlite, {});
  return fs;
}

/**
 * File by file, so the memory peak is the largest file, not the library (docs/42 D6).
 * `forEachIdbRecord` visits parents first, so `mkdir` never needs its broken
 * `recursive` branch (docs/42 R7).
 */
export async function copyIdbToOpfs(dataDir: string, fs: CopyTarget): Promise<void> {
  let copied = 0;
  await forEachIdbRecord(dataDir, async (path, { contents, mode, timestamp }) => {
    if (contents) {
      fs.writeFile(path, contents, { mode });
      if (fs.lstat(path).size !== contents.byteLength) throw new Error(`Size mismatch: ${path}`);
    } else {
      fs.mkdir(path, { mode });
    }
    fs.utimes(path, timestamp.getTime(), timestamp.getTime());

    copied += 1;
    if (copied % POOL_REFILL_ENTRIES === 0) await fs.maintainPool();
  });
  await fs.checkpointState();
  await fs.closeFs();
}
