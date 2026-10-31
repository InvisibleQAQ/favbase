import { describe, expect, it } from 'vitest';

import { createConnectionPortName, isConnectionPortName } from './connection-port';

const CHANNEL_NAME = 'favbase-db';

describe('connection port names', () => {
  it('prefixes the channel and differs on every connection', () => {
    const first = createConnectionPortName(CHANNEL_NAME);
    const second = createConnectionPortName(CHANNEL_NAME);

    expect(first.startsWith(`${CHANNEL_NAME}:`)).toBe(true);
    expect(first).not.toBe(second);
  });

  it('recognizes a name made for the channel', () => {
    expect(isConnectionPortName(createConnectionPortName(CHANNEL_NAME), CHANNEL_NAME)).toBe(true);
  });

  it.each([
    ['the bare channel name', CHANNEL_NAME],
    ['another channel', 'other-channel:x'],
    ['a channel sharing the prefix', 'favbase-db2:x'],
  ])('rejects %s', (_label, name) => {
    expect(isConnectionPortName(name, CHANNEL_NAME)).toBe(false);
  });
});
