import { describe, expect, it } from 'vitest';

import {
  decodePGliteWorkerMessage,
  decodePGliteWorkerRequest,
  decodePGliteWorkerStart,
  encodePGliteWorkerRequest,
  type PGliteWorkerRequest,
} from './protocol';

describe('PGlite Worker start', () => {
  it.each([true, false])('decodes a start with preferIdb %s', (preferIdb) => {
    expect(decodePGliteWorkerStart({ type: 'start', preferIdb })).toEqual({
      type: 'start',
      preferIdb,
    });
  });

  it.each([
    ['a missing preferIdb', { type: 'start' }],
    ['a non-boolean preferIdb', { type: 'start', preferIdb: 'true' }],
    ['another message type', { type: 'ready' }],
    ['a request', { id: 1, op: 'exec', sql: 'SELECT 1' }],
    ['a non-object', 'start'],
    ['null', null],
  ])('rejects %s', (_, input) => {
    expect(decodePGliteWorkerStart(input)).toBeNull();
  });
});

describe('PGlite Worker requests', () => {
  it('decodes a query with params and a row mode', () => {
    const request = {
      id: 1,
      op: 'query',
      sql: 'SELECT $1',
      params: ['a', 2, null],
      rowMode: 'array',
    };

    expect(decodePGliteWorkerRequest(request)).toEqual(request);
  });

  it('decodes a bare query and an exec', () => {
    expect(decodePGliteWorkerRequest({ id: 1, op: 'query', sql: 'SELECT 1' })).toEqual({
      id: 1,
      op: 'query',
      sql: 'SELECT 1',
    });
    expect(decodePGliteWorkerRequest({ id: 2, op: 'exec', sql: 'SELECT 1' })).toEqual({
      id: 2,
      op: 'exec',
      sql: 'SELECT 1',
    });
  });

  it('keeps a Date param as a Date', () => {
    const at = new Date(0);

    const decoded = decodePGliteWorkerRequest({ id: 1, op: 'query', sql: 'SELECT $1', params: [at] });

    expect(decoded).toMatchObject({ params: [at] });
    expect((decoded as { params: unknown[] }).params[0]).toBeInstanceOf(Date);
  });

  it('accepts statements far longer than a runtime text field', () => {
    const sql = 'x'.repeat(1_000_000);

    expect(decodePGliteWorkerRequest({ id: 1, op: 'exec', sql })).toMatchObject({ sql });
  });

  it('does not carry Drizzle parsers across the boundary (docs/42 R11)', () => {
    const decoded = decodePGliteWorkerRequest({
      id: 1,
      op: 'query',
      sql: 'SELECT 1',
      parsers: { 1082: (value: string) => value },
    });

    expect(decoded).toEqual({ id: 1, op: 'query', sql: 'SELECT 1' });
    expect(() => structuredClone(decoded)).not.toThrow();
  });

  it.each([
    ['an unknown op', { id: 1, op: 'close', sql: 'SELECT 1' }],
    ['a transaction op', { id: 1, op: 'transaction-begin' }],
    ['a missing id', { op: 'query', sql: 'SELECT 1' }],
    ['a non-numeric id', { id: '1', op: 'query', sql: 'SELECT 1' }],
    ['a zero id', { id: 0, op: 'query', sql: 'SELECT 1' }],
    ['a missing statement', { id: 1, op: 'exec' }],
    ['a non-string statement', { id: 1, op: 'query', sql: 42 }],
    ['params that are not an array', { id: 1, op: 'query', sql: 'SELECT 1', params: 'a' }],
    ['null params', { id: 1, op: 'query', sql: 'SELECT 1', params: null }],
    ['an unknown row mode', { id: 1, op: 'query', sql: 'SELECT 1', rowMode: 'table' }],
    ['a non-object', 'SELECT 1'],
    ['null', null],
  ])('rejects %s', (_, input) => {
    expect(decodePGliteWorkerRequest(input)).toBeNull();
  });

  it('encodes a valid request and refuses an invalid one', () => {
    const valid: PGliteWorkerRequest = { id: 1, op: 'exec', sql: 'SELECT 1' };

    expect(encodePGliteWorkerRequest(valid)).toEqual(valid);
    expect(
      encodePGliteWorkerRequest({ id: 1, op: 'exec', sql: 42 } as unknown as PGliteWorkerRequest),
    ).toBeNull();
  });
});

describe('PGlite Worker messages', () => {
  it('decodes ready', () => {
    expect(decodePGliteWorkerMessage({ type: 'ready' })).toEqual({ type: 'ready' });
  });

  it.each(['lock', 'storage', 'copy', 'open', 'migrate', 'verify', 'marker'])(
    'decodes open-failed in the %s phase',
    (phase) => {
      const message = { type: 'open-failed', phase, fallback: true, error: 'boom' };

      expect(decodePGliteWorkerMessage(message)).toEqual(message);
    },
  );

  it('decodes a query result and keeps Date cells', () => {
    const at = new Date(0);
    const message = {
      id: 1,
      ok: true,
      data: {
        rows: [[at, 'a']],
        fields: [{ name: 'at', dataTypeID: 1114 }],
        affectedRows: 0,
      },
    };

    expect(decodePGliteWorkerMessage(message)).toEqual(message);
  });

  it('decodes the null result of an exec', () => {
    expect(decodePGliteWorkerMessage({ id: 1, ok: true, data: null })).toEqual({
      id: 1,
      ok: true,
      data: null,
    });
  });

  it('decodes a failure response', () => {
    expect(decodePGliteWorkerMessage({ id: 1, ok: false, error: 'boom' })).toEqual({
      id: 1,
      ok: false,
      error: 'boom',
    });
  });

  it.each([
    ['an unknown type', { type: 'closed' }],
    ['open-failed without an error', { type: 'open-failed', phase: 'open', fallback: false }],
    ['open-failed without a phase', { type: 'open-failed', fallback: false, error: 'boom' }],
    ['open-failed without fallback', { type: 'open-failed', phase: 'open', error: 'boom' }],
    [
      'open-failed in an unknown phase',
      { type: 'open-failed', phase: 'vacuum', fallback: false, error: 'boom' },
    ],
    [
      'open-failed with a non-boolean fallback',
      { type: 'open-failed', phase: 'open', fallback: 'yes', error: 'boom' },
    ],
    ['a response without an id', { ok: true, data: null }],
    ['a success without data', { id: 1, ok: true }],
    ['a failure without an error', { id: 1, ok: false }],
    ['a failure with a non-string error', { id: 1, ok: false, error: { message: 'boom' } }],
    ['a result without rows', { id: 1, ok: true, data: {} }],
    ['rows that are not an array', { id: 1, ok: true, data: { rows: 'a' } }],
    ['a malformed field', { id: 1, ok: true, data: { rows: [], fields: [{ name: 1 }] } }],
    ['a non-object', 'ready'],
    ['undefined', undefined],
  ])('rejects %s', (_, input) => {
    expect(decodePGliteWorkerMessage(input)).toBeNull();
  });
});
