import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { initPortBridge } from './port-bridge';

const CHANNEL_NAME = 'favbase-db';
const CONNECTION_NAME = `${CHANNEL_NAME}:connection`;
const EXTENSION_ID = 'test-extension';
const APP_URL = `chrome-extension://${EXTENSION_ID}/app.html`;
const FIRST_RECONNECT_MS = 200;

interface FakePort {
  name: string;
  sender?: { url?: string };
  posted: unknown[];
  postMessage(message: unknown): void;
  disconnect: ReturnType<typeof vi.fn>;
  onMessage: {
    addListener(listener: (message: unknown) => void): void;
    removeListener(listener: (message: unknown) => void): void;
  };
  onDisconnect: { addListener(listener: () => void): void };
  messageListenerCount(): number;
  /** A message from the other end. */
  receive(message: unknown): void;
  /** The other end went away. */
  drop(): void;
}

function fakePort(name: string, sender?: FakePort['sender']): FakePort {
  const messageListeners = new Set<(message: unknown) => void>();
  const disconnectListeners = new Set<() => void>();
  const posted: unknown[] = [];
  return {
    name,
    sender,
    posted,
    postMessage(message) {
      posted.push(message);
    },
    disconnect: vi.fn(),
    onMessage: {
      addListener(listener) {
        messageListeners.add(listener);
      },
      removeListener(listener) {
        messageListeners.delete(listener);
      },
    },
    onDisconnect: {
      addListener(listener) {
        disconnectListeners.add(listener);
      },
    },
    messageListenerCount() {
      return messageListeners.size;
    },
    receive(message) {
      for (const listener of [...messageListeners]) listener(message);
    },
    drop() {
      for (const listener of [...disconnectListeners]) listener();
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

describe('initPortBridge', () => {
  let onConnect: (port: chrome.runtime.Port) => void;
  let connect: ReturnType<typeof vi.fn>;
  let offscreenPorts: FakePort[];

  function connectCaller(
    name = CONNECTION_NAME,
    sender: FakePort['sender'] = { url: APP_URL },
  ): FakePort {
    const port = fakePort(name, sender);
    onConnect(port as unknown as chrome.runtime.Port);
    return port;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    offscreenPorts = [];
    connect = vi.fn(({ name }: { name: string }) => {
      const port = fakePort(name);
      offscreenPorts.push(port);
      return port;
    });
    vi.stubGlobal('chrome', {
      runtime: {
        id: EXTENSION_ID,
        connect,
        onConnect: {
          addListener(listener: typeof onConnect) {
            onConnect = listener;
          },
        },
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    ['another channel', 'other-channel:x', { url: APP_URL }],
    ['a channel sharing the prefix', `${CHANNEL_NAME}2:x`, { url: APP_URL }],
    ['the bare channel name', CHANNEL_NAME, { url: APP_URL }],
    ['a sender without a URL', CONNECTION_NAME, {}],
    ['another origin', CONNECTION_NAME, { url: 'https://example.com/app.html' }],
    ['another extension', CONNECTION_NAME, { url: 'chrome-extension://other/app.html' }],
  ])('leaves %s alone', async (_label, name, sender) => {
    const ensureOffscreen = vi.fn(async () => {});
    initPortBridge(CHANNEL_NAME, ensureOffscreen);

    connectCaller(name, sender);
    await vi.advanceTimersByTimeAsync(0);

    expect(ensureOffscreen).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it('forwards what arrived while Offscreen was starting, in order and once each', async () => {
    const offscreen = deferred();
    initPortBridge(CHANNEL_NAME, () => offscreen.promise);
    const caller = connectCaller();

    caller.receive('first');
    caller.receive('second');
    expect(connect).not.toHaveBeenCalled();

    offscreen.resolve();
    await vi.advanceTimersByTimeAsync(0);
    caller.receive('third');

    expect(offscreenPorts).toHaveLength(1);
    expect(offscreenPorts[0].posted).toEqual(['first', 'second', 'third']);
  });

  it('stops buffering once the relay is up: a long-lived port must not grow the SW', async () => {
    initPortBridge(CHANNEL_NAME, async () => {});
    const caller = connectCaller();
    expect(caller.messageListenerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(0);

    expect(caller.messageListenerCount()).toBe(1);
    caller.receive('relayed');
    expect(offscreenPorts[0].posted).toEqual(['relayed']);
  });

  it('relays answers back to the caller', async () => {
    initPortBridge(CHANNEL_NAME, async () => {});
    const caller = connectCaller();
    await vi.advanceTimersByTimeAsync(0);

    offscreenPorts[0].receive('answer');

    expect(caller.posted).toEqual(['answer']);
  });

  it('gives the relay the caller\'s name, also when it reconnects', async () => {
    initPortBridge(CHANNEL_NAME, async () => {});
    const caller = connectCaller();
    await vi.advanceTimersByTimeAsync(0);

    offscreenPorts[0].drop();
    await vi.advanceTimersByTimeAsync(FIRST_RECONNECT_MS);
    caller.receive('after-reconnect');

    expect(offscreenPorts.map(({ name }) => name)).toEqual([CONNECTION_NAME, CONNECTION_NAME]);
    expect(offscreenPorts[1].posted).toEqual(['after-reconnect']);
  });

  it('opens no relay for a caller that left while Offscreen was starting', async () => {
    const offscreen = deferred();
    initPortBridge(CHANNEL_NAME, () => offscreen.promise);
    const caller = connectCaller();

    caller.drop();
    offscreen.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(connect).not.toHaveBeenCalled();
  });

  it('closes the relay when the caller leaves, and does not reconnect it', async () => {
    initPortBridge(CHANNEL_NAME, async () => {});
    const caller = connectCaller();
    await vi.advanceTimersByTimeAsync(0);

    caller.drop();
    offscreenPorts[0].drop();
    await vi.advanceTimersByTimeAsync(FIRST_RECONNECT_MS);

    expect(offscreenPorts[0].disconnect).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledOnce();
  });

  it('disconnects the caller when Offscreen cannot start', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    initPortBridge(CHANNEL_NAME, () => Promise.reject(new Error('no offscreen')));
    const caller = connectCaller();

    await vi.advanceTimersByTimeAsync(0);

    expect(caller.disconnect).toHaveBeenCalledOnce();
    expect(connect).not.toHaveBeenCalled();
  });
});
