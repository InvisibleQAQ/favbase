import { readFileSync } from 'node:fs';
import path from 'node:path';

import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..');

function source(relativePath: string): string {
  return readFileSync(path.join(ROOT, relativePath), 'utf8');
}

/** Source with block and line comments removed (so prose may name `import()`). */
function code(relativePath: string): string {
  return source(relativePath)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

/** Every import / re-export specifier of a module, by AST, with whether it is type-only (erased at build). */
function moduleSpecifiers(relativePath: string): Array<{ specifier: string; typeOnly: boolean }> {
  const ast = ts.createSourceFile(relativePath, source(relativePath), ts.ScriptTarget.Latest, true);
  const found: Array<{ specifier: string; typeOnly: boolean }> = [];
  for (const node of ast.statements) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      found.push({ specifier: node.moduleSpecifier.text, typeOnly: node.importClause?.isTypeOnly === true });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      found.push({ specifier: node.moduleSpecifier.text, typeOnly: node.isTypeOnly });
    }
  }
  return found;
}

describe('Agent Bridge background bundle contract', () => {
  it('builds the Background Service Worker as an ES module', () => {
    const background = source('entrypoints/background.ts');

    expect(background).toMatch(
      /defineBackground\(\{\s*type: 'module',\s*main\(\)/,
    );
  });

  it('imports only the PGlite proxy leaf', () => {
    const background = source('entrypoints/background.ts');

    expect(background).toContain("from '@/lib/database/read-proxy-db'");
    expect(background).not.toContain("from '@/lib/database/proxy-db'");
    expect(background).not.toMatch(/^import\s+.*from ['"]@\/lib\/database['"];?$/m);
  });

  it.each(['lib/chat/tools.ts', 'lib/chat/retrieval.ts', 'lib/embedding/vector-store.ts'])(
    '%s imports schema from the leaf instead of executing the database barrel',
    (file) => {
      const content = source(file);

      expect(content).toContain("import * as schema from '@/lib/database/schema'");
      expect(content).not.toContain("import { schema } from '@/lib/database'");
    },
  );

  it('keeps the Background read proxy free of the PGlite runtime', () => {
    const proxy = source('lib/database/read-proxy-db.ts');

    expect(proxy).toContain("from 'drizzle-orm/pg-proxy'");
    expect(proxy).not.toContain('drizzle-orm/pglite');
    expect(proxy).not.toContain('@electric-sql/pglite');
    expect(proxy).not.toContain("from './db'");
  });

  // Every `getDb` reader on this graph lands here, so one value import is one
  // hop toward the Worker client (`new Worker(...)`) and the handler.
  it('keeps db-state, the state owner on this graph, free of value imports', () => {
    expect(moduleSpecifiers('lib/database/db-state.ts').filter(({ typeOnly }) => !typeOnly)).toEqual([]);
  });

  it('reaches the tag query leaf statically, without the tagging or database barrels', () => {
    const tools = source('lib/chat/tools.ts');
    const tagQueries = source('lib/tagging/tag-queries.ts');

    expect(tools).toContain("import { searchUsedTags } from '@/lib/tagging/tag-queries'");
    expect(tagQueries).not.toMatch(/^import\s+.*from ['"]@\/lib\/tagging['"];?$/m);
    expect(tagQueries).not.toMatch(/^import\s+.*from ['"]@\/lib\/database['"];?$/m);
    expect(tagQueries).toContain("import { searchCondition } from '@/lib/database/collection-queries'");
  });

  // `listTags`' name filter (2026-10-14) reuses `searchCondition`, which put
  // `collection-queries.ts` on this graph through `tag-queries.ts`, and with it
  // `platform-sync-record.ts` and `sql-utils.ts`. The first two name the
  // database barrel in an `import type`: deleting that one keyword re-admits
  // PGlite, and only a full `pnpm build` would say so, naming none of these
  // files. `sql-utils.ts` imports nothing today; the same rule holds it there.
  it.each([
    'lib/database/collection-queries.ts',
    'lib/database/platform-sync-record.ts',
    'lib/database/sql-utils.ts',
  ])(
    '%s, reached through tag-queries, keeps the database barrel type-only',
    (file) => {
      const content = code(file);

      expect(content).not.toMatch(/^import\s+(?!type\s)[^;]*from ['"]@\/lib\/database['"];?$/m);
      expect(content).not.toContain('@electric-sql/pglite');
    },
  );

  // The keyword arm's word segmentation is on this graph twice: the query side
  // through `retrieval.ts`, the chunk writer through `vector-store.ts` (which
  // `retrieval.ts` imports for the semantic arm). It lives in a leaf with zero
  // imports; one value import there is one hop toward the database barrel.
  it('reaches the segmentation leaf, which imports nothing', () => {
    expect(moduleSpecifiers('lib/database/text-search.ts')).toEqual([]);
    for (const file of ['lib/chat/retrieval.ts', 'lib/embedding/vector-store.ts']) {
      expect(source(file), file).toContain("from '@/lib/database/text-search'");
    }
  });

  // The port-name helpers are on this graph twice: the bridge's channel filter
  // and the read proxy's transport. Offscreen and the page load them too, so
  // the bridge takes the leaf rather than `rpc-handler.ts`, whose class name is
  // one of the markers `scripts/check-background-bundle.mjs` rejects.
  it('reaches the connection-name leaf, which imports nothing', () => {
    expect(moduleSpecifiers('lib/database/bridges/connection-port.ts')).toEqual([]);
    expect(source('lib/background/port-bridge.ts')).toContain(
      "from '@/lib/database/bridges/connection-port'",
    );
  });

  // The `getProcessingCoverage` Knowledge Tool (2026-09-08) put the Collection
  // coverage readers on this graph, and it landed importing the
  // `@/lib/collections` barrel — which goes through `collections-query` and so
  // pulls drizzle plus `@/lib/database` (PGlite, `DatabaseRpcHandler`) into
  // `background.js`. `pnpm build` caught it, but only after a full 54 MB build:
  // `Background module graph contains PGlite markers: pglite.wasm, Postgres
  // tried to execute, DatabaseRpcHandler`. This asserts the same rule in
  // `pnpm test`, where the feedback is seconds rather than minutes.
  it('reaches the coverage readers through leaves, not the collections barrel', () => {
    const tools = source('lib/chat/tools.ts');
    const coverage = source('lib/collections/processing-coverage.ts');

    expect(tools).toContain("from '@/lib/collections/processing-coverage'");
    expect(tools).toContain("from '@/lib/collections/configuration-blockers'");
    expect(tools).not.toMatch(/^import\s+[^;]*from ['"]@\/lib\/collections['"];?$/m);
    // The readers themselves are the other half: a `getDb` value import from
    // the database barrel re-exports `./proxy-db`, which value-imports PGlite.
    expect(coverage).toContain("import { getDb } from '@/lib/database/db-state'");
    expect(coverage).not.toMatch(/^import\s+(?!type\s)[^;]*from ['"]@\/lib\/database['"];?$/m);
  });

  // Everything the coverage readers pull in is on the graph too, and each of
  // these files already names the database barrel in an `import type` — one
  // keyword away from re-admitting PGlite. A type import is erased; deleting
  // that one keyword is not, and the only signal today would be a 54 MB build
  // failing with a message that names none of these files.
  it.each([
    'lib/collections/configuration-blockers.ts',
    'lib/collections/collection-processing-policy.ts',
    'lib/collections/platform-eligibility.ts',
    'lib/bilibili/video-eligibility.ts',
  ])('%s keeps the database barrel type-only', (file) => {
    const content = code(file);

    expect(content).not.toMatch(/^import\s+(?!type\s)[^;]*from ['"]@\/lib\/database['"];?$/m);
    expect(content).not.toMatch(/^import\s+(?!type\s)[^;]*from ['"]@\/lib\/collections['"];?$/m);
    expect(content).not.toContain('@electric-sql/pglite');
  });

  // A Service Worker may not call dynamic `import()` — the HTML specification
  // disallows it on `ServiceWorkerGlobalScope`, and Chrome rejects the call.
  // Vite wraps every dynamic import in `__vitePreload`, whose
  // `vite:preloadError` reporter turns that rejection into a misleading
  // `window is not defined` / `document is not defined`. Both Chat modules are
  // reachable from the Background Agent Bridge tool registry, so their imports
  // must stay static. `scripts/check-background-bundle.mjs` enforces the same
  // invariant on the built artifact (where the real module graph is known).
  it.each(['lib/chat/tools.ts', 'lib/chat/retrieval.ts', 'lib/agent-bridge/tool-registry.ts'])(
    '%s uses no dynamic import (Service Workers forbid it)',
    (file) => {
      expect(code(file)).not.toMatch(/\bimport\s*\(/);
    },
  );

  // The Douyin transcription handler (docs/37 Step 2) put `lib/douyin/` on
  // this graph — but only its request layer, the pure media module and the
  // tab leaf. `douyin-sync-service.ts` value-imports `@/lib/database` and
  // `@/lib/ingest` (PGlite); one import of it from any of these four files,
  // or one `@/lib/database` / `@/lib/ingest` / barrel import inside them, is
  // the 54 MB build failing again (docs/37 iron rule 2 — this is the
  // source-level half, `scripts/check-background-bundle.mjs` the artifact).
  describe('Douyin transcription handler stays off the PGlite graph (docs/37 Step 2)', () => {
    it.each([
      'lib/douyin/douyin-transcription-handler.ts',
      'lib/douyin/douyin-media.ts',
      'lib/douyin/douyin-api.ts',
      'lib/douyin/douyin-tab.ts',
    ])('%s imports neither the sync service, the database / ingest, the two barrels nor a dynamic import', (file) => {
      const content = code(file);

      expect(content).not.toContain("from './douyin-sync-service'");
      expect(content).not.toMatch(/^import\s+(?!type\s)[^;]*from ['"]@\/lib\/(?:database|ingest)(?:\/[^'"]*)?['"];?$/m);
      // Barrels only: the handler's `@/lib/storage/settings` leaf is the sanctioned SW path.
      expect(content).not.toMatch(/^import\s+(?!type\s)[^;]*from ['"]@\/lib\/(?:collections|storage)['"];?$/m);
      expect(content).not.toMatch(/\bimport\s*\(/);
    });

    it('douyin-tab.ts imports only the browser API, the descriptor leaf, backoff and the API types', () => {
      const allowed = ['wxt/browser', '@/lib/collections/platform-descriptor', '@/lib/http/backoff', './douyin-api'];
      const found = moduleSpecifiers('lib/douyin/douyin-tab.ts');

      expect(found.length).toBeGreaterThan(0);
      expect(found.map(({ specifier }) => specifier).filter((specifier) => !allowed.includes(specifier))).toEqual([]);
      // The API layer is a value module (envNumber, the error classes); the leaf may only take its types.
      expect(found.filter(({ specifier, typeOnly }) => specifier === './douyin-api' && !typeOnly)).toEqual([]);
    });

    it('transcription-handlers.ts registers the Douyin handler statically', () => {
      expect(source('lib/background/transcription-handlers.ts')).toContain(
        "from '@/lib/douyin/douyin-transcription-handler'",
      );
    });
  });
});
