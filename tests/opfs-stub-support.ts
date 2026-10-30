/**
 * Test support only — no runtime module imports this file (same convention as
 * tests/ingest-test-support.ts).
 *
 * Node has no OPFS. Two fakes, for two kinds of test:
 *
 * - `fakeOpfsRoot` fakes the root directory handle `opfs-storage.ts` reads, with
 *   spies and failure injection. `names` is what exists at the root, and `events`
 *   records the writes in order. It takes the array so a test can interleave them
 *   with its own.
 * - `memoryOpfsRoot` is a working in-memory OPFS, good enough to run the real
 *   OpfsAhpFS and real Postgres on. It enforces the exclusive sync handle lock.
 */

import { vi } from 'vitest';

function notFound(): DOMException {
  return new DOMException('A requested file or directory could not be found.', 'NotFoundError');
}

/** `state.txt` as OpfsAhpFS leaves it: a checkpointed base line, then its WAL lines. */
export const INTACT_OPFS_STATE = [
  JSON.stringify({
    root: {
      type: 'directory',
      lastModified: 0,
      mode: 16384,
      children: {
        PG_VERSION: { type: 'file', lastModified: 0, mode: 33188, backingFilename: 'f0' },
      },
    },
    pool: [],
  }),
  JSON.stringify({ opp: 'createPoolFile', args: ['f1'] }),
].join('\n');

/** `stateText` is the library directory's `state.txt`; `null` means the file is gone. */
export function fakeOpfsRoot(
  entries: readonly string[] = [],
  events: string[] = [],
  stateText: string | null = INTACT_OPFS_STATE,
) {
  const names = new Set(entries);
  const written: string[] = [];
  const syncHandle = {
    write: vi.fn((data: Uint8Array) => {
      events.push('write');
      written.push(new TextDecoder().decode(data));
      return data.byteLength;
    }),
    flush: vi.fn(() => {
      events.push('flush');
    }),
    close: vi.fn(() => {
      events.push('close');
    }),
  };
  const getFileHandle = vi.fn(async (name: string, options?: { create?: boolean }) => {
    if (!names.has(name)) {
      if (!options?.create) throw notFound();
      events.push(`create ${name}`);
      names.add(name);
    }
    return { createSyncAccessHandle: async () => syncHandle };
  });
  const getDirectoryHandle = vi.fn(async (name: string) => {
    if (!names.has(name)) throw notFound();
    return {
      getFileHandle: async (fileName: string) => {
        if (fileName !== 'state.txt' || stateText === null) throw notFound();
        return { getFile: async () => ({ text: async () => stateText }) };
      },
    };
  });
  const removeEntry = vi.fn(async (name: string, _options?: { recursive?: boolean }) => {
    if (!names.delete(name)) throw notFound();
    events.push(`remove ${name}`);
  });

  return {
    root: { getFileHandle, getDirectoryHandle, removeEntry } as unknown as FileSystemDirectoryHandle,
    getFileHandle,
    getDirectoryHandle,
    removeEntry,
    syncHandle,
    names,
    events,
    written,
  };
}

function bytesOf(buffer: ArrayBuffer | ArrayBufferView): Uint8Array {
  return ArrayBuffer.isView(buffer)
    ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    : new Uint8Array(buffer);
}

class MemoryFile {
  data = new Uint8Array(0);
  size = 0;
  handle: MemorySyncHandle | null = null;

  reserve(size: number): void {
    if (size <= this.data.byteLength) return;
    const grown = new Uint8Array(Math.max(size, this.data.byteLength * 2));
    grown.set(this.data.subarray(0, this.size));
    this.data = grown;
  }
}

class MemorySyncHandle {
  constructor(
    private readonly file: MemoryFile,
    private readonly open: Set<MemorySyncHandle>,
  ) {}

  getSize(): number {
    return this.file.size;
  }

  read(buffer: ArrayBuffer | ArrayBufferView, { at = 0 }: { at?: number } = {}): number {
    const target = bytesOf(buffer);
    const available = this.file.data.subarray(at, Math.max(at, this.file.size));
    const count = Math.min(target.byteLength, available.byteLength);
    target.set(available.subarray(0, count));
    return count;
  }

  write(buffer: ArrayBuffer | ArrayBufferView, { at = 0 }: { at?: number } = {}): number {
    const source = bytesOf(buffer);
    this.file.reserve(at + source.byteLength);
    this.file.data.set(source, at);
    this.file.size = Math.max(this.file.size, at + source.byteLength);
    return source.byteLength;
  }

  truncate(size: number): void {
    this.file.reserve(size);
    this.file.data.fill(0, size);
    this.file.size = size;
  }

  flush(): void {}

  close(): void {
    this.file.handle = null;
    this.open.delete(this);
  }
}

class MemoryFileHandle {
  readonly kind = 'file';

  constructor(
    readonly name: string,
    readonly file: MemoryFile,
    private readonly open: Set<MemorySyncHandle>,
  ) {}

  async createSyncAccessHandle(): Promise<MemorySyncHandle> {
    if (this.file.handle) {
      throw new DOMException('Access Handles cannot be created', 'NoModificationAllowedError');
    }
    const handle = new MemorySyncHandle(this.file, this.open);
    this.file.handle = handle;
    this.open.add(handle);
    return handle;
  }

  async getFile(): Promise<{ text(): Promise<string> }> {
    const { data, size } = this.file;
    return { text: async () => new TextDecoder().decode(data.subarray(0, size)) };
  }
}

class MemoryDirectoryHandle {
  readonly kind = 'directory';
  private readonly entries = new Map<string, MemoryDirectoryHandle | MemoryFileHandle>();

  constructor(
    readonly name: string,
    private readonly open: Set<MemorySyncHandle>,
  ) {}

  async getDirectoryHandle(
    name: string,
    { create = false }: { create?: boolean } = {},
  ): Promise<MemoryDirectoryHandle> {
    const entry = this.entries.get(name);
    if (entry instanceof MemoryDirectoryHandle) return entry;
    if (entry) throw new DOMException('Not a directory', 'TypeMismatchError');
    if (!create) throw notFound();
    const created = new MemoryDirectoryHandle(name, this.open);
    this.entries.set(name, created);
    return created;
  }

  async getFileHandle(
    name: string,
    { create = false }: { create?: boolean } = {},
  ): Promise<MemoryFileHandle> {
    const entry = this.entries.get(name);
    if (entry instanceof MemoryFileHandle) return entry;
    if (entry) throw new DOMException('Not a file', 'TypeMismatchError');
    if (!create) throw notFound();
    const created = new MemoryFileHandle(name, new MemoryFile(), this.open);
    this.entries.set(name, created);
    return created;
  }

  async removeEntry(name: string): Promise<void> {
    if (!this.entries.delete(name)) throw notFound();
  }
}

/**
 * Stubs `navigator.storage` with an empty in-memory OPFS. `releaseHandles` is what a
 * Worker's death does to the handles it held. Pair it with `vi.unstubAllGlobals()`.
 */
export function stubMemoryOpfs() {
  const open = new Set<MemorySyncHandle>();
  const directory = new MemoryDirectoryHandle('', open);
  vi.stubGlobal('navigator', {
    ...globalThis.navigator,
    storage: { getDirectory: async () => directory },
  });
  return {
    root: directory as unknown as FileSystemDirectoryHandle,
    releaseHandles() {
      for (const handle of [...open]) handle.close();
    },
  };
}
