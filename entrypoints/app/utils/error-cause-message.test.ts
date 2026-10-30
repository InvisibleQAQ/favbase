import { DrizzleQueryError } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import { errorCauseMessage } from './error-cause-message';

describe('errorCauseMessage', () => {
  it('reads the driver error off a Drizzle query failure', () => {
    const failure = new DrizzleQueryError('select 1', [], new Error('value too large'));

    expect(errorCauseMessage(failure)).toBe('value too large');
  });

  it('uses the message of an error without a cause', () => {
    expect(errorCauseMessage(new Error('plain failure'))).toBe('plain failure');
  });

  it('ignores a cause that is not an Error', () => {
    expect(errorCauseMessage(new Error('outer', { cause: 'inner' }))).toBe('outer');
  });

  it('stringifies a thrown non-Error', () => {
    expect(errorCauseMessage('thrown string')).toBe('thrown string');
  });
});
