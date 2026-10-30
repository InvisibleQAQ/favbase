/**
 * Test support only — no runtime module imports this file (same convention as
 * tests/ingest-test-support.ts).
 *
 * Offscreen's view of a dedicated Worker. Both directions go through
 * `structuredClone`, so what cannot cross the real boundary fails here too.
 * Pair `stubWorkerGlobal` with `vi.unstubAllGlobals()`.
 */

import { vi } from 'vitest';

type Listener = (event: unknown) => void;

export class FakeWorker {
  readonly posted: unknown[] = [];
  readonly terminate = vi.fn();
  private readonly listeners = new Map<string, Listener[]>();

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  postMessage(message: unknown): void {
    this.posted.push(structuredClone(message));
  }

  /** What the Worker's own `postMessage` delivers. */
  reply(message: unknown): void {
    this.dispatch('message', { data: structuredClone(message) });
  }

  dispatch(type: string, event: unknown = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

export function stubWorkerGlobal() {
  const construct = vi.fn();
  const workers: FakeWorker[] = [];
  vi.stubGlobal(
    'Worker',
    class extends FakeWorker {
      constructor(url: URL, options: WorkerOptions) {
        super();
        construct(url, options);
        workers.push(this);
      }
    },
  );
  return { construct, workers };
}
