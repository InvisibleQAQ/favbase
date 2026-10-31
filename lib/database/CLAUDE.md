# PGlite + Drizzle 数据库层

唯一的 PGlite 跑在 Offscreen 启动的 dedicated Worker 里；app.html 经 Chrome Port 使用 Drizzle：Offscreen 已在时端口直连 RPC handler，否则经 Background SW 的 PortBridge 中继（`bridges/CLAUDE.md`）。handler 再经 `worker/client.ts` 把语句发进 Worker。SQL 在调用端本地构建，只有执行走 RPC。

## 约束

- `worker/pglite-worker.ts` 是 PGlite 的唯一持有者（单连接模型）。`relaxedDurability` 必须为 `false`：RPC 成功不得早于 strict filesystem flush，别为了性能放宽。OPFS 下它决定 `syncToFs` 是否 flush WAL（docs/42 R9）。守卫：`worker/pglite-worker.test.ts`。
- `initDbMain()` 先同步 `startListening()`、再启动 Worker、等到 `ready` 才 `setPGlite()` 放行排队请求。顺序反了，调用方 connect 时 listener 还没注册。
- 拿锁、选存储、建库、跑迁移都在 Worker 里：它在模块求值时启动，开库后先注册请求监听再发 `ready`。
- Offscreen 的模块图上不得有 PGlite：从 `lib/offscreen/main.ts` 可达的模块（含 `@/` 别名与 barrel）不 value-import `@electric-sql/pglite`、`drizzle-orm/pglite`、`proxy-db.ts`、`worker/legacy-idb.ts`、`migrations/`。`initDbProxy` 因此从 barrel 导出，不经 `db.ts`。守卫：`db.test.ts`。
- Offscreen 里没有 Drizzle 实例：`initDbMain()` 不产出 `db`，`getDb()` 只在 proxy 端可用。
- 开库之前先拿 Web Lock（`DB_LOCK_NAME`），持有到 Worker 结束：新 Worker 因此不会和旧 Worker 同时开库。拿到锁不等于句柄全部释放，`removeEntry` 还会被拒绝约 2 秒（docs/42 R3）。
- Worker 里没有 `chrome.*`，它的模块图上不得出现，也不得 import `db.ts` 或 barrel（docs/42 R10）。守卫：`db.test.ts`。
- Worker 边界只传 `sql` / `params` / `rowMode`：Drizzle 的 `parsers` 是函数，不能结构化克隆（docs/42 R11）。`rows` 里的 `Date` 能原样过这一跳，到 Chrome Port 才要标记序列化。
- `PGliteWorkerClient` 的失败是终态，不自动重启：Worker 崩溃、`open-failed`、非法消息之后所有调用立即 reject，只能重载扩展。失败时必须 `terminate`：没死的 Worker 一直占着 Web Lock。
- 开库失败没有回退：`idb://` 这条开库路径已移除（docs/42 D12）。没有标记时迁移失败，这次会话数据库不可用，IndexedDB 旧库不变，下次启动重新复制。
- 逐文件复制（`copyIdbToOpfs`、`legacy-idb.ts`）不是死代码，不能跟着清理：商店用户可能从任何 `idb://` 版本直接升上来。
- IndexedDB 旧库只由 `retireIdbLibrary` 删除，它是唯一调用 `deleteIdbDatabase` 的地方。条件：有标记、这次启动开库和迁移都成功、抽查通过，旧库已初始化时 OPFS 里还要有 `items`。写标记的那次启动不删，旧库要留到 OPFS 成功重开一次（docs/42 D11）。守卫：`worker/pglite-worker.test.ts`。
- 上面的 `items` 检查不能省：抽查跑在 `runMigrations` 之后，表刚建好，空库也能通过。
- `retireIdbLibrary` 跑在 `ready` 之后，不能挂在请求的 `tail` 上：`deleteDatabase` 被 `blocked` 时永不 settle，挂上去全部请求都会排队。它永不 reject，删除失败下次启动重试。
- 解码失败的 Worker 消息要让 client 失败，不能丢弃；请求发出前要过 encoder：两种情况都会留下永远等不到响应的请求，而 `rpc-handler` 的 drain loop 在 `await query` 上没有超时，全部数据库请求都会排在它后面。
- 有没有可迁移的旧库看 `isIdbDatabaseInitialized`（`PG_VERSION` 记录），不看数据库是否存在：首启中断留下的空库没有可复制的内容，按旧库处理会把空目录当成迁移结果（docs/42 R2）。
- OPFS 库只用 `dataDir` 字符串打开（`openOpfs`），不传 `fs` 实例：initdb 分支用 `{ ...options }` 起第二个实例，`fs` 跟着过去，第二次打开 `state.txt` 抛 `NoModificationAllowedError`（docs/42 R1）。守卫：`worker/opfs-storage.test.ts`、`worker/pglite-worker.test.ts`。
- `openOpfs` 的 `console.error` 钩子不能删，也不能改成 `PGlite.create` 返回后再检查：`OpfsAhpFS` 打开文件句柄失败只打日志，`PG_VERSION` 没有句柄时 PGlite 判断库不存在，把 initdb 写在真实库上。钩子抛错让 `fs.init` 在 Postgres 启动之前失败（docs/42 R4）。日志文案是唯一的信号，升级 PGlite 时的守卫是 `worker/opfs-storage.postgres.test.ts`。
- 有标记时必须先过 `assertOpfsLibrary` 再开库：`OpfsAhpFS` 把解析不了的 `state.txt` 当成新库，PGlite 随后 initdb，用户看到一个空库（docs/42 R14）。守卫：`worker/pglite-worker.test.ts`。`state.txt` 是内部格式，升级 PGlite 后变了时 `worker/opfs-storage.postgres.test.ts` 先失败。
- 没有标记的 `favbase` 目录不能重开，要先 `removeOpfsLibrary`：`OpfsAhpFS` 只有全新状态才建满初始池，半成品目录上的 initdb 会抛 `No more file handles available in the pool`（docs/42 R5）。守卫：`worker/pglite-worker.test.ts`。
- `removeOpfsLibrary` 对 `NoModificationAllowedError` 重试约 10 秒，别删：拿到 Web Lock 之后 `removeEntry` 还会被拒绝约 2 秒（docs/42 R3），开库失败又没有回退，不重试的话中断的迁移一重启就失败。守卫：`worker/opfs-storage.test.ts`。
- 开库要包在 `failOnUnhandledRejection` 里：`OpfsAhpFS` 打开池句柄失败既不抛错也不返回，只产生一个 unhandled rejection，外层 promise 永不 settle，Worker 持锁挂起，失败报不出来（docs/42 R15）。守卫：`worker/pglite-worker.test.ts`，事件由测试手动派发，只覆盖开库，`ready` 之后见下面的已知缺口。
- 标记由 `boot` 写在上面那个 race 之外：输掉 race 的开库流程在 `terminate` 生效之前还在运行，它写下的标记会让下一次启动凭一个报过失败的库删掉 IndexedDB 旧库（docs/42 R16）。守卫：`worker/pglite-worker.test.ts`。
- Background SW 禁止 value-import `db.ts` / `proxy-db.ts` / `index.ts`：前者带进 `DatabaseRpcHandler` 与 Worker 产物，后两者带进完整 PGlite。SW 只用 `read-proxy-db.ts`。
- SW 可达的 lib 模块取 schema 走 `@/lib/database/schema`、取 `getDb` 走 `db-state`，对 barrel 只许 `import type`。守卫：`tests/agent-bridge-background-bundle-contract.test.ts`、`scripts/check-background-bundle.mjs`。
- `read-proxy-db.ts`（`drizzle-orm/pg-proxy`）只读、不支持事务，禁止给 app 写路径用。它刻意保留 PGlite 的 `db.execute().rows` 形状（pg-proxy 默认会解包），因为共享的 Chat 检索读 `.rows`。
- 初始化状态只在 `db-state.ts` 持有，main / proxy 两端不得各存一份。它在 SW 图上，所以对 Worker client 只能 `import type`。守卫：`tests/agent-bridge-background-bundle-contract.test.ts`。
- `schema.ts` / `types.ts` 保持零 PGlite 运行时依赖，任何 context 都能安全 import。
- 共享 helper（`collection-queries.ts`、`platform-sync-record.ts`、`sql-utils.ts`）显式吃 `db`，只 import entity leaf 与 drizzle，不调 `getDb()`、不 value-import barrel。三个都经 `lib/tagging/tag-queries.ts` → `collection-queries.ts` 在 Background SW 图上，违反这条就是 `pnpm build` 失败。
- 跨 app context 的事务隔离只在 Offscreen handler 成立，调用端的 mutex 不算。规则见 `bridges/CLAUDE.md`。
- 批量 INSERT 用 `sql-utils.ts` 的 `chunk()` 分批：Postgres 一条语句的 bind-param 上限是 65535。
- `text-search.ts` 是关键词索引分词的唯一事实源（`segmentWords` 与 `TEXT_SEARCH_CONFIG`）。索引侧（`replaceItemChunks`、v008 回填）和查询侧（Chat 关键词臂）都必须走它，两边切出的词才对得上。它零 import，因为 SW、Offscreen、Node 测试都会加载它。守卫：`tests/agent-bridge-background-bundle-contract.test.ts`。
- `escapeLike` 是 ILIKE 注入的唯一防线，只保留这一份。收藏页搜索一律经 `collection-queries.ts` 的 `searchCondition`，不要各自拼 `ilike`。
- `collection-queries.ts` 的查询片段 builder 平台参数刻意是 `string` 而不是 `CollectionPlatform`：新平台的 lib 层要能先于判别符翻转建成并测绿。
- 可选筛选片段在无筛选时返回 `undefined`，调用方无条件 push，由 `and()` 丢掉。
- `pagedItemsQuery` LEFT JOIN `item_contents` 只为带出 `subtitleSource`（`item_id` 是主键，不乘行；count 查询不 join）。`PagedItemRow.subtitleSource` 三值：`undefined` = 这一行不是经分页查询来的（tagged card 从 tagging 行重建，没有这列），`null` = 正文不是转录或还没有正文，否则是转录方法。卡片画 CC / ASR 角标只认后者，别把 `undefined` 当「没有字幕」。
- 「上次同步」读 Platform Sync Record 的 `last_success_at`，不是 `max(sources.lastFetchedAt)`：失败与空库同步从不写 source 行，旧读法会把它们读成「从未同步」。
- Platform Sync Record 的读写只在 `platform-sync-record.ts`，唯一写入方是 app 侧 funnel `entrypoints/app/hooks/platform-sync.ts`。它是设备本地状态，见 `entities/CLAUDE.md`。

## 已知缺口

- Step 5 的代码不得先于 1.0.8 发布，发布顺序见 docs/42 Step 5：先发布的话，商店用户的第一次迁移就没有回退。
- `state.txt` 损坏无法恢复（docs/42 D13）。旧库删除之后，`checkpointState` 在 `truncate` 与 `write` 之间崩溃留下的空文件没有退路：开库一直报错（R14 保证它不会变成空库），只能卸载重装后重新同步。这个文件是路径到池文件的唯一映射，重建不了；`lib/sync` 只同步配置，不含知识库。
- `pnpm dev` 下数据库不可用（docs/42 §4）：动 Worker 或开库流程要用构建产物验证。
- `ready` 之后没有人接 unhandled rejection。`syncToFs` 也调 `maintainPool`，读源码的结论是池句柄失败（比如磁盘写满）会让它永不 settle，Worker 的 `tail` 和 `rpc-handler` 的 drain loop 一起挂起，直到重载扩展。这一条没有复现，实际语义未知（docs/42 §4「未验证」）。

## 测试

- DB 测试用内存 `PGlite.create`（带 `vector` / `uuid_ossp` / `pg_trgm` 三个扩展）加真实 `runMigrations`，不 mock proxy。样板：`platform-sync-record.test.ts`。

## 指针

- RPC 协议、事务 owner、deadline：`bridges/CLAUDE.md`。
- 新增表的步骤、表上从列定义看不出来的语义：`entities/CLAUDE.md`。迁移与约束具名规则：`migrations/CLAUDE.md`。
- pgvector 相似度检索、embedding 列维度切换、HNSW 维度上限：`lib/embedding/CLAUDE.md`。
- insert-only 收录事务与正文写入不变量：`lib/ingest/CLAUDE.md`。
- SW 侧 Port 中继（必须在 module load time 同步初始化）：`lib/background/CLAUDE.md`。Offscreen 生命周期：`lib/offscreen/CLAUDE.md`。
