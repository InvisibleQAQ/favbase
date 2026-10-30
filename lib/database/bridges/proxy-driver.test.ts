import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PGliteSharedProxy } from './proxy-driver';
import type { RpcRequest, RpcResponse, RpcTransport } from './types';

const TEN_MINUTES_MS = 600_000;
const THIRTY_SECONDS_MS = 30_000;

function fakeTransport() {
  const posted: RpcRequest[] = [];
  let subscriber: ((response: RpcResponse) => void) | undefined;
  const transport: RpcTransport = {
    post(request) {
      posted.push(request);
    },
    subscribe(handler) {
      subscriber = handler;
      return () => {
        subscriber = undefined;
      };
    },
  };
  return {
    transport,
    posted,
    answer(request: RpcRequest) {
      subscriber?.({ id: request.id, ok: true, data: null });
    },
  };
}

/** The constructor's health check posts synchronously; catch it so a test can let it fail. */
function startProxy() {
  const fake = fakeTransport();
  const proxy = new PGliteSharedProxy(fake.transport);
  const health = proxy.waitReady.then(
    () => null,
    (err: Error) => err,
  );
  return { ...fake, proxy, health };
}

async function startReadyProxy() {
  const started = startProxy();
  started.answer(started.posted[0]);
  await started.health;
  started.posted.length = 0;
  return started;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('PGliteSharedProxy health', () => {
  it('gives the handler ten minutes before the deadline expires', () => {
    const { posted } = startProxy();

    expect(posted[0]).toMatchObject({ op: 'health', deadlineAt: 1_000_000 + TEN_MINUTES_MS });
  });

  it('times out after ten minutes, and not before', async () => {
    const { health } = startProxy();
    const settled = vi.fn();
    void health.then(settled);

    await vi.advanceTimersByTimeAsync(TEN_MINUTES_MS - 1);
    expect(settled).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await expect(health).resolves.toMatchObject({
      message: 'RPC timeout (health, 600000ms)',
    });
  });

  it('resends every second with the same id and deadline', async () => {
    const { posted } = startProxy();

    await vi.advanceTimersByTimeAsync(3_000);

    expect(posted).toHaveLength(4);
    expect(new Set(posted.map(({ id }) => id)).size).toBe(1);
    expect(new Set(posted.map(({ deadlineAt }) => deadlineAt)).size).toBe(1);
  });

  it('stops resending once answered', async () => {
    const { posted, answer, health } = startProxy();
    await vi.advanceTimersByTimeAsync(1_000);

    answer(posted[0]);
    await expect(health).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(posted).toHaveLength(2);
  });

  it('stops resending once it times out', async () => {
    const { posted, health } = startProxy();

    await vi.advanceTimersByTimeAsync(TEN_MINUTES_MS);
    await health;
    const sent = posted.length;
    await vi.advanceTimersByTimeAsync(5_000);

    expect(posted).toHaveLength(sent);
  });

  it('stops resending once the proxy closes', async () => {
    const { proxy, posted, answer, health } = startProxy();

    const closed = proxy.close();
    answer(posted[1]);
    await closed;

    await expect(health).resolves.toMatchObject({ message: 'Proxy closed' });
    await vi.advanceTimersByTimeAsync(5_000);

    expect(posted).toHaveLength(2);
  });

  it('does not treat a duplicate answer as anything', async () => {
    const { posted, answer, health } = startProxy();

    answer(posted[0]);
    answer(posted[0]);

    await expect(health).resolves.toBeNull();
  });
});

describe('PGliteSharedProxy other requests', () => {
  async function postedQuery(fake: { posted: RpcRequest[] }) {
    await vi.advanceTimersByTimeAsync(0);
    return fake.posted[0];
  }

  it('keeps a query at thirty seconds, in the timer and in the deadline', async () => {
    const started = await startReadyProxy();
    const failure = started.proxy.query('SELECT 1').catch((err: Error) => err);
    const settled = vi.fn();
    void failure.then(settled);

    const request = await postedQuery(started);
    expect(request).toMatchObject({ op: 'query', deadlineAt: Date.now() + THIRTY_SECONDS_MS });

    await vi.advanceTimersByTimeAsync(THIRTY_SECONDS_MS - 1);
    expect(settled).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await expect(failure).resolves.toMatchObject({
      message: 'RPC timeout (query, 30000ms)',
    });
  });

  it('never sends a query twice: it is not idempotent', async () => {
    const started = await startReadyProxy();
    const failure = started.proxy.query('INSERT').catch((err: Error) => err);

    await postedQuery(started);
    await vi.advanceTimersByTimeAsync(THIRTY_SECONDS_MS);
    await failure;

    expect(started.posted).toHaveLength(1);
  });
});
