import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChromePortTransport } from './chrome-port-rpc';
import { isConnectionPortName } from './connection-port';
import type { RpcRequest } from './types';

const CHANNEL_NAME = 'favbase-db';

interface FakePort {
  name: string;
  posted: unknown[];
  postMessage(message: unknown): void;
  disconnect: ReturnType<typeof vi.fn>;
  onMessage: { addListener(listener: (message: unknown) => void): void };
  onDisconnect: { addListener(listener: () => void): void };
  /** The other end went away. */
  drop(): void;
}

function fakePort(name: string): FakePort {
  const disconnectListeners: (() => void)[] = [];
  const posted: unknown[] = [];
  return {
    name,
    posted,
    postMessage(message) {
      posted.push(message);
    },
    disconnect: vi.fn(),
    onMessage: { addListener() {} },
    onDisconnect: {
      addListener(listener) {
        disconnectListeners.push(listener);
      },
    },
    drop() {
      for (const listener of disconnectListeners) listener();
    },
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function request(id: number): RpcRequest {
  return { id, op: 'health' };
}

describe('createChromePortTransport', () => {
  let ports: FakePort[];
  let connect: ReturnType<typeof vi.fn>;

  /** Connected, with `ensureOffscreen` left for the test to program. */
  async function connectedTransport() {
    const ensureOffscreen = vi.fn<() => Promise<void>>().mockResolvedValueOnce(undefined);
    const transport = await createChromePortTransport({
      channelName: CHANNEL_NAME,
      ensureOffscreen,
    });
    return { ensureOffscreen, transport };
  }

  function connectedNames(): string[] {
    return ports.map(({ name }) => name);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    ports = [];
    connect = vi.fn(({ name }: { name: string }) => {
      const port = fakePort(name);
      ports.push(port);
      return port;
    });
    vi.stubGlobal('chrome', { runtime: { connect } });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('opens one port for every post made while ensureOffscreen hangs, and keeps their order', async () => {
    const { ensureOffscreen, transport } = await connectedTransport();
    const offscreen = deferred();
    ensureOffscreen.mockReturnValueOnce(offscreen.promise);
    ports[0].drop();
    await vi.advanceTimersByTimeAsync(100);
    expect(ensureOffscreen).toHaveBeenCalledTimes(2);

    transport.post(request(1));
    await vi.advanceTimersByTimeAsync(1_000);
    transport.post(request(2));
    transport.post(request(3));
    await vi.advanceTimersByTimeAsync(5_000);

    expect(ensureOffscreen).toHaveBeenCalledTimes(2);
    expect(connect).toHaveBeenCalledTimes(1);

    offscreen.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(connect).toHaveBeenCalledTimes(2);
    expect(ports[1].posted).toEqual([request(1), request(2), request(3)]);
  });

  it('keeps one retry chain while ensureOffscreen fails: doubling, capped at 2 s', async () => {
    const ensureOffscreen = vi.fn<() => Promise<void>>(() =>
      Promise.reject(new Error('no offscreen')),
    );
    const transport = await createChromePortTransport({
      channelName: CHANNEL_NAME,
      ensureOffscreen,
    });
    expect(ensureOffscreen).toHaveBeenCalledTimes(1);

    const expected: RpcRequest[] = [];
    const posted = (id: number) => {
      expected.push(request(id));
      transport.post(request(id));
    };

    for (const [round, interval] of [100, 200, 400, 800, 1_600, 2_000, 2_000].entries()) {
      posted(round * 2);
      await vi.advanceTimersByTimeAsync(interval - 1);
      posted(round * 2 + 1);
      expect(ensureOffscreen).toHaveBeenCalledTimes(round + 1);

      await vi.advanceTimersByTimeAsync(1);
      expect(ensureOffscreen).toHaveBeenCalledTimes(round + 2);
    }
    expect(connect).not.toHaveBeenCalled();

    ensureOffscreen.mockImplementation(() => Promise.resolve());
    await vi.advanceTimersByTimeAsync(2_000);

    expect(connect).toHaveBeenCalledTimes(1);
    expect(ports[0].posted).toEqual(expected);
  });

  it('does not let a post skip the wait after a disconnect', async () => {
    const { ensureOffscreen, transport } = await connectedTransport();
    ensureOffscreen.mockResolvedValue(undefined);
    ports[0].drop();

    transport.post(request(1));
    await vi.advanceTimersByTimeAsync(99);
    expect(ensureOffscreen).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(ensureOffscreen).toHaveBeenCalledTimes(2);
    expect(ports[1].posted).toEqual([request(1)]);
  });

  // app.html's `initDbProxy()` passes no `ensureOffscreen`, so `openPort` runs synchronously there.
  describe('without ensureOffscreen, as app.html runs it', () => {
    it('holds what is posted during the wait, then sends it on the new port', async () => {
      const transport = await createChromePortTransport({ channelName: CHANNEL_NAME });
      transport.post(request(1));
      expect(ports[0].posted).toEqual([request(1)]);

      ports[0].drop();
      transport.post(request(2));
      transport.post(request(3));
      await vi.advanceTimersByTimeAsync(99);
      expect(connect).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(connect).toHaveBeenCalledTimes(2);
      expect(ports[1].posted).toEqual([request(2), request(3)]);
    });

    it('retries when opening the port throws, and sends what queued meanwhile', async () => {
      connect.mockImplementationOnce(() => {
        throw new Error('Extension context invalidated.');
      });
      const transport = await createChromePortTransport({ channelName: CHANNEL_NAME });
      transport.post(request(1));
      expect(ports).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(100);

      expect(ports).toHaveLength(1);
      expect(ports[0].posted).toEqual([request(1)]);
    });
  });

  it('resends a post the dying port refused once the port reports its disconnect', async () => {
    const transport = await createChromePortTransport({ channelName: CHANNEL_NAME });
    ports[0].postMessage = () => {
      throw new Error('Attempting to use a disconnected port object');
    };

    transport.post(request(1));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(connect).toHaveBeenCalledTimes(1);

    ports[0].drop();
    await vi.advanceTimersByTimeAsync(100);

    expect(connect).toHaveBeenCalledTimes(2);
    expect(ports[1].posted).toEqual([request(1)]);
  });

  it('reconnects under a new name, and resets the backoff after a stable connection', async () => {
    const { ensureOffscreen } = await connectedTransport();
    ensureOffscreen.mockResolvedValue(undefined);

    ports[0].drop();
    await vi.advanceTimersByTimeAsync(99);
    expect(connect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(connect).toHaveBeenCalledTimes(2);

    ports[1].drop();
    await vi.advanceTimersByTimeAsync(199);
    expect(connect).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(connect).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(1_001);
    ports[2].drop();
    await vi.advanceTimersByTimeAsync(99);
    expect(connect).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(connect).toHaveBeenCalledTimes(4);

    expect(new Set(connectedNames()).size).toBe(4);
    for (const name of connectedNames()) {
      expect(isConnectionPortName(name, CHANNEL_NAME)).toBe(true);
    }
  });

  it('stops reconnecting once the last subscriber leaves', async () => {
    const { ensureOffscreen, transport } = await connectedTransport();
    ensureOffscreen.mockResolvedValue(undefined);
    const unsubscribe = transport.subscribe(() => {});

    ports[0].drop();
    unsubscribe();
    await vi.advanceTimersByTimeAsync(10_000);
    transport.post(request(1));
    await vi.advanceTimersByTimeAsync(10_000);

    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('opens no port when the last subscriber leaves while ensureOffscreen hangs', async () => {
    const { ensureOffscreen, transport } = await connectedTransport();
    const offscreen = deferred();
    ensureOffscreen.mockReturnValueOnce(offscreen.promise);
    const unsubscribe = transport.subscribe(() => {});
    ports[0].drop();
    await vi.advanceTimersByTimeAsync(100);

    unsubscribe();
    offscreen.resolve();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(connect).toHaveBeenCalledTimes(1);
  });
});
