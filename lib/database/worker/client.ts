import type { DatabaseExecutor, QueryOptions, QueryResult } from '../bridges/types';
import {
  decodePGliteWorkerMessage,
  encodePGliteWorkerRequest,
  type PGliteOpenPhase,
  type PGliteWorkerRequest,
  type PGliteWorkerStart,
} from './protocol';

export class PGliteWorkerProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PGliteWorkerProtocolError';
  }
}

export class PGliteWorkerOpenError extends Error {
  readonly phase: PGliteOpenPhase;
  /** Whether IndexedDB can still serve this session. Only the Worker knows (docs/42 D8). */
  readonly fallback: boolean;

  constructor(message: string, phase: PGliteOpenPhase, fallback: boolean) {
    super(message);
    this.name = 'PGliteWorkerOpenError';
    this.phase = phase;
    this.fallback = fallback;
  }
}

export interface PGliteWorkerOptions {
  preferIdb: boolean;
}

interface PendingRequest {
  resolve: (data: QueryResult | null) => void;
  reject: (reason: unknown) => void;
}

/** Offscreen's end of the Worker that owns PGlite. A failure here is final. */
export class PGliteWorkerClient implements DatabaseExecutor {
  readonly ready: Promise<void>;
  private readonly worker: Worker;
  private readonly pending = new Map<number, PendingRequest>();
  private resolveReady!: () => void;
  private rejectReady!: (error: Error) => void;
  private failure: Error | null = null;
  private lastId = 0;

  constructor(worker: Worker, { preferIdb }: PGliteWorkerOptions) {
    this.worker = worker;
    this.ready = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.ready.catch(() => {}); // prevent unhandled rejection before anyone awaits it

    worker.addEventListener('message', (event) => this.onMessage(event.data));
    worker.addEventListener('error', (event) => {
      this.fail(new Error(event.message || 'PGlite Worker crashed'));
    });
    worker.addEventListener('messageerror', () => {
      this.fail(new PGliteWorkerProtocolError('Undecodable message from the PGlite Worker'));
    });

    const start: PGliteWorkerStart = { type: 'start', preferIdb };
    worker.postMessage(start);
  }

  async query(sql: string, params?: unknown[], options?: QueryOptions): Promise<QueryResult> {
    const data = await this.send({
      id: this.nextId(),
      op: 'query',
      sql,
      params,
      rowMode: options?.rowMode,
    });
    if (!data) throw new PGliteWorkerProtocolError('PGlite Worker returned no query result');
    return data;
  }

  async exec(sql: string): Promise<void> {
    await this.send({ id: this.nextId(), op: 'exec', sql });
  }

  terminate(): void {
    this.fail(new Error('PGlite Worker terminated'));
  }

  private nextId(): number {
    this.lastId += 1;
    return this.lastId;
  }

  private async send(request: PGliteWorkerRequest): Promise<QueryResult | null> {
    await this.ready;
    if (this.failure) throw this.failure;

    // The Worker silently drops an invalid request, which would then never settle.
    const encoded = encodePGliteWorkerRequest(request);
    if (!encoded) {
      throw new PGliteWorkerProtocolError(`Invalid PGlite Worker request: ${request.op}`);
    }

    return new Promise((resolve, reject) => {
      this.pending.set(request.id, { resolve, reject });
      try {
        this.worker.postMessage(encoded);
      } catch (err) {
        this.pending.delete(request.id);
        reject(err);
      }
    });
  }

  private onMessage(raw: unknown): void {
    const message = decodePGliteWorkerMessage(raw);
    if (!message) {
      // Dropping it could strand a response, and DatabaseRpcHandler's drain loop
      // has no timeout: every database request would queue behind it forever.
      this.fail(new PGliteWorkerProtocolError('Invalid message from the PGlite Worker'));
      return;
    }

    if ('type' in message) {
      if (message.type === 'ready') this.resolveReady();
      else this.fail(new PGliteWorkerOpenError(message.error, message.phase, message.fallback));
      return;
    }

    const waiter = this.pending.get(message.id);
    if (!waiter) return;
    this.pending.delete(message.id);
    if (message.ok) waiter.resolve(message.data);
    else waiter.reject(new Error(message.error));
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    this.rejectReady(error);
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
    // An uncaught error does not always kill a Worker, and a live one keeps the Web Lock.
    this.worker.terminate();
  }
}

export function startPGliteWorker(options: PGliteWorkerOptions): PGliteWorkerClient {
  return new PGliteWorkerClient(
    new Worker(new URL('./pglite-worker.ts', import.meta.url), { type: 'module' }),
    options,
  );
}
