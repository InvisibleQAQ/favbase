import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { stubIndexedDb } from '@/tests/indexed-db-stub-support';
import { stubMemoryOpfs } from '@/tests/opfs-stub-support';

import { assertOpfsLibrary, copyIdbToOpfs, openCopyTarget, openOpfs } from './opfs-storage';

/**
 * Real PGlite and the real OpfsAhpFS on an in-memory OPFS, nothing mocked. What these
 * guard is how the two behave together, which a fake `PGlite.create` cannot show:
 * they also fail first if an upgrade changes the state file `assertOpfsLibrary` reads.
 */

const POSTGRES_TIMEOUT_MS = 60_000;
const IDB_NAME = '/pglite/favbase';
const OPTIONS = { relaxedDurability: false };

interface SyncHandle {
  close(): void;
}

async function libraryState(root: FileSystemDirectoryHandle) {
  const directory = await root.getDirectoryHandle('favbase');
  const file = await (await directory.getFileHandle('state.txt')).getFile();
  const [base] = (await file.text()).split('\n');
  return JSON.parse(base) as {
    root: { children: Record<string, { backingFilename: string }> };
  };
}

/** Holds a file's one sync handle, the way a Worker that has not died yet would. */
async function holdBackingFile(root: FileSystemDirectoryHandle, name: string): Promise<SyncHandle> {
  const directory = await root.getDirectoryHandle('favbase');
  const data = await directory.getDirectoryHandle('data');
  const file = await data.getFileHandle(name);
  return (file as unknown as { createSyncAccessHandle(): Promise<SyncHandle> }).createSyncAccessHandle();
}

/** A library's files as IDBFS stores them, directories included, by IndexedDB key. */
function idbRecordsOf(pg: PGlite) {
  const { FS, ENV } = pg.Module as unknown as {
    FS: typeof pg.Module.FS & { isDir(mode: number): boolean };
    ENV: { PGDATA: string };
  };
  const records: Record<string, { timestamp: Date; mode: number; contents?: Uint8Array }> = {};
  const visit = (directory: string): void => {
    for (const name of FS.readdir(directory)) {
      if (name === '.' || name === '..') continue;
      const path = `${directory}/${name}`;
      const { mode, mtime } = FS.stat(path);
      const key = `${IDB_NAME}${path.slice(ENV.PGDATA.length)}`;
      if (FS.isDir(mode)) {
        records[key] = { timestamp: new Date(mtime), mode };
        visit(path);
      } else {
        const contents = FS.readFile(path);
        // IDBFS hands over a view with spare capacity behind it (docs/42 §0).
        const spare = new Uint8Array(contents.byteLength * 2 + 1);
        spare.set(contents);
        records[key] = {
          timestamp: new Date(mtime),
          mode,
          contents: spare.subarray(0, contents.byteLength),
        };
      }
    }
  };
  visit(ENV.PGDATA);
  return records;
}

describe('OPFS library on real Postgres', () => {
  let logged: MockInstance<typeof console.error>;

  beforeEach(() => {
    logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    logged.mockRestore();
    vi.unstubAllGlobals();
  });

  it('passes the marked check on a fresh library, without a clean close', async () => {
    const { root, releaseHandles } = stubMemoryOpfs();

    const pg = await openOpfs(OPTIONS);
    await pg.exec('CREATE TABLE probe (v INTEGER); INSERT INTO probe VALUES (1)');
    // The app never closes PGlite: the Worker dies with its handles open.
    releaseHandles();

    await expect(assertOpfsLibrary(root)).resolves.toBeUndefined();
    const reopened = await openOpfs(OPTIONS);
    await expect(reopened.query('SELECT v FROM probe')).resolves.toMatchObject({
      rows: [{ v: 1 }],
    });
    await reopened.close();
  }, POSTGRES_TIMEOUT_MS);

  it('leaves the library intact when PG_VERSION has no handle, instead of running initdb over it', async () => {
    const { root, releaseHandles } = stubMemoryOpfs();
    const pg = await openOpfs(OPTIONS);
    await pg.exec('CREATE TABLE probe (v INTEGER); INSERT INTO probe VALUES (7)');
    await pg.close();

    const { backingFilename } = (await libraryState(root)).root.children.PG_VERSION;
    const held = await holdBackingFile(root, backingFilename);

    await expect(openOpfs(OPTIONS)).rejects.toThrow('OPFS access handle unavailable');
    expect(logged).toHaveBeenCalledWith(
      expect.stringContaining('Error opening file handle'),
      expect.anything(),
      expect.anything(),
    );

    held.close();
    releaseHandles();
    const reopened = await openOpfs(OPTIONS);
    await expect(reopened.query('SELECT v FROM probe')).resolves.toMatchObject({
      rows: [{ v: 7 }],
    });
    await reopened.close();
  }, POSTGRES_TIMEOUT_MS);

  it('copies a real data directory that Postgres then opens, and the marked check accepts', async () => {
    const source = await PGlite.create();
    await source.exec(`
      CREATE TABLE probe (v TEXT);
      INSERT INTO probe SELECT repeat('x', 5000) FROM generate_series(1, 200);
      CHECKPOINT;
    `);
    const records = idbRecordsOf(source);
    await source.close();
    expect(Object.keys(records).length).toBeGreaterThan(100);
    const { root } = stubMemoryOpfs();
    stubIndexedDb({ [IDB_NAME]: Object.keys(records) }, records);

    await copyIdbToOpfs('favbase', await openCopyTarget());

    await expect(assertOpfsLibrary(root)).resolves.toBeUndefined();
    const pg = await openOpfs(OPTIONS);
    await expect(pg.query('SELECT count(*)::int AS n, sum(length(v))::int AS bytes FROM probe'))
      .resolves.toMatchObject({ rows: [{ n: 200, bytes: 1_000_000 }] });
    await pg.close();
  }, POSTGRES_TIMEOUT_MS);
});
