import { afterEach, describe, expect, it, vi } from 'vitest';

import { failedIdbRequest, stubIndexedDb } from '@/tests/indexed-db-stub-support';

import {
  deleteIdbDatabase,
  forEachIdbRecord,
  hasIdbDatabase,
  isIdbDatabaseInitialized,
} from './legacy-idb';

describe('hasIdbDatabase', () => {
  const name = '/pglite/favbase';

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('finds the database, even one that holds nothing yet', async () => {
    stubIndexedDb({ [name]: [] });

    await expect(hasIdbDatabase('favbase')).resolves.toBe(true);
  });

  it('is false for any other database', async () => {
    stubIndexedDb({ '/pglite/other': [] });

    await expect(hasIdbDatabase('favbase')).resolves.toBe(false);
  });

  it('never opens it: that alone would create the database', async () => {
    const { open } = stubIndexedDb({ [name]: [`${name}/PG_VERSION`] });

    await hasIdbDatabase('favbase');
    await hasIdbDatabase('other');

    expect(open).not.toHaveBeenCalled();
  });
});

describe('deleteIdbDatabase', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('deletes the library database and nothing else', async () => {
    const { deleteDatabase } = stubIndexedDb({ '/pglite/favbase': [], '/pglite/other': [] });

    await expect(deleteIdbDatabase('favbase')).resolves.toBeUndefined();

    expect(deleteDatabase).toHaveBeenCalledExactlyOnceWith('/pglite/favbase');
  });

  it('passes on the failure', async () => {
    const { deleteDatabase } = stubIndexedDb({ '/pglite/favbase': [] });
    const failure = new Error('delete failed');
    deleteDatabase.mockImplementation(() => failedIdbRequest(failure));

    await expect(deleteIdbDatabase('favbase')).rejects.toBe(failure);
  });
});

describe('isIdbDatabaseInitialized', () => {
  const name = '/pglite/favbase';

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is false without opening anything when the database does not exist', async () => {
    const { open } = stubIndexedDb({ '/pglite/other': ['/pglite/other/PG_VERSION'] });

    await expect(isIdbDatabaseInitialized('favbase')).resolves.toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it('is true once the PG_VERSION record has landed', async () => {
    const { close } = stubIndexedDb({ [name]: [`${name}/PG_VERSION`] });

    await expect(isIdbDatabaseInitialized('favbase')).resolves.toBe(true);
    expect(close).toHaveBeenCalledOnce();
  });

  it('is false for the empty database an interrupted first boot leaves behind', async () => {
    const { close } = stubIndexedDb({ [name]: [] });

    await expect(isIdbDatabaseInitialized('favbase')).resolves.toBe(false);
    expect(close).toHaveBeenCalledOnce();
  });
});

describe('forEachIdbRecord', () => {
  const name = '/pglite/favbase';
  const directory = { timestamp: new Date(0), mode: 16877 };
  const file = { timestamp: new Date(1), mode: 33188, contents: new Uint8Array([1]) };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('visits each record by its path under the data directory, parents first', async () => {
    const childKey = `${name}/base/1`;
    const parentKey = `${name}/base`;
    stubIndexedDb({ [name]: [childKey, parentKey] }, { [childKey]: file, [parentKey]: directory });
    const visited: [string, unknown][] = [];

    await forEachIdbRecord('favbase', async (path, record) => {
      visited.push([path, record]);
    });

    expect(visited).toEqual([
      ['/base', directory],
      ['/base/1', file],
    ]);
  });

  it('opens a fresh transaction for each read, because the visitor awaits in between', async () => {
    const keys = [`${name}/a`, `${name}/b`, `${name}/c`];
    const { transaction } = stubIndexedDb(
      { [name]: keys },
      Object.fromEntries(keys.map((key) => [key, file])),
    );

    await forEachIdbRecord('favbase', async () => {});

    expect(transaction).toHaveBeenCalledTimes(keys.length + 1);
  });

  it('waits for each visit before it reads the next record', async () => {
    const keys = [`${name}/a`, `${name}/b`];
    stubIndexedDb({ [name]: keys }, Object.fromEntries(keys.map((key) => [key, file])));
    const order: string[] = [];

    await forEachIdbRecord('favbase', async (path) => {
      order.push(`start ${path}`);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      order.push(`end ${path}`);
    });

    expect(order).toEqual(['start /a', 'end /a', 'start /b', 'end /b']);
  });

  it('closes the database, and passes on the failure, when a visit fails', async () => {
    const key = `${name}/a`;
    const { close } = stubIndexedDb({ [name]: [key] }, { [key]: file });
    const failure = new Error('copy failed');

    await expect(
      forEachIdbRecord('favbase', () => Promise.reject(failure)),
    ).rejects.toBe(failure);

    expect(close).toHaveBeenCalledOnce();
  });
});
