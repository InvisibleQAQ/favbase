# 42 PGlite 存储迁移：从 idb:// 到 Worker 里的 OPFS AHP（2026-10-30）

> 状态：**Step 1 已落地并通过真实库验收；Step 2 已合入本地 `main` 并通过临时 profile 验收，随 Step 3 上了真实扩展；Step 3 已合入本地 `main`，在真实扩展上迁移并验收；Step 4 的文档已合入本地 `main`，1.0.8 已打包，未发布；Step 5 的代码已合入本地 `main`，隔离构建验收通过，没有上真实扩展，不得先于 1.0.8 发布；Step 6 修了 §4 的遗留缺陷，代码已合入本地 `main`，隔离构建验收通过，没有上真实扩展，不含在 1.0.8 里**。方向由用户确认（2026-10-30）：先止血，再迁 OPFS，不清理冗余。D3–D9、D11–D14 是撰写时依据实测做的决定，用户可以改。
>
> 读者：执行本手册的 agent。按 Step 顺序做，每个 Step 能单独发布。动手前读完 §0–§3。
>
> 任务目录：`.trellis/tasks/10-30-pglite-storage-move-idb-to-opfs-ahp-in-a-worker/`（`.trellis/` 不进版本库）。验证脚本在它的 `research/`，用法见 §4 末尾。

## §0 现状与根因

### 现象

2026-10-30 08:22:22（UTC）起，app.html 所有读库的界面都报 `Failed query: ...`。这是 Drizzle 的外壳，真实错误在 `err.cause` 里，界面没有显示：

```
The serialized keys and/or value are too large (size=133171370 bytes, max=133169152 bytes)
```

### 根因链

1. `idb://` 把每个 Postgres 文件存成一条 IndexedDB 记录，每条语句之后同步改动过的文件，SELECT 也不例外（`IDBFS.reconcile`）。
2. Chromium 限制单条记录最大 127 MiB（133169152 字节），扩展改不了。
3. MEMFS 的文件超过 1 MiB 后按 1.125 倍扩容。写入时 `store.put` 的结构化克隆序列化 `subarray` 背后的整个 ArrayBuffer，所以扩容空间也算进大小。
4. 因此实际上限是 14450 页（112.9 MiB）：再长一页，缓冲区变成 14450 × 8192 × 1.125 = 133171200 字节，加 170 字节开销，正好是报错里的数字。
5. 撞线的文件是 `base/5/17166`，即 `pg_toast_16931`（`item_chunks` 的 TOAST）。

### 叠加的代码缺陷

`lib/database/bridges/rpc-handler.ts:290` 的 `await pg.query('BEGIN')`：`BEGIN` 已经执行，但随后的同步抛错，`transactionOwner` 没有登记，PG session 留在无主事务块里。之后所有语句都跑在这个事务里，没有人会提交或回滚。§4 有干净环境下的复现。

### 当前数据状态

- IndexedDB 是一致的快照，最后一次成功同步是 08:22:21（UTC）。同步失败时整个 IndexedDB 事务 abort，不会写一半。
- 之后的写入只在 Offscreen 内存里，重载扩展后消失。这些操作都已报失败，同步、embedding、打标签可以重跑。
- 诊断时的一条故意报错的查询把泄漏的事务打成了 aborted，所以运行中的 Offscreen 现在报 `current transaction is aborted`。这个状态只有重载扩展才能清除，不影响已存盘的数据。

### 不清理冗余的后果

用户决定不跑 VACUUM、不删索引（D2）。后果要知道：

- `base/5/17166` 的 118.4 MB 里，有效向量 45.9 MB，废弃向量 38.9 MB，页内空闲 26.2 MB，文字 4.3 MB。废弃数据会原样带到 OPFS，只占空间，不再致命。
- Step 1 之后这个文件的上限是 127 MiB，只剩约 14.8 MB 余量。Step 3 落地之前，大批量同步或重建向量可能再次撞线。

## §1 决策

| # | 决策 | 理由 |
|---|---|---|
| D1 | **顺序**：Step 1 止血 → Step 2 PGlite 进 Worker → Step 3 OPFS 与数据迁移 → Step 4 收尾 → Step 5 删除旧库 | 用户 2026-10-30：预计收藏量很快翻倍，OPFS 提前 |
| D2 | **不清理冗余**：不跑 VACUUM，不删 `idx_item_chunks_text_trgm` | 用户 2026-10-30 |
| D3 | **存储后端**：`opfs-ahp://favbase`，PGlite 运行在 Offscreen 启动的 dedicated Worker 里 | 官方文档：OPFS AHP 只能在 Web Worker 里运行，Chrome 支持。实测越过 127 MiB 没有问题，单行写入从 385 ms 降到 3.8–5.1 ms（§4） |
| D4 | **`DatabaseRpcHandler` 留在 Offscreen**，Worker 只暴露 `query` 与 `exec` | Worker 里没有 `chrome.*`（实测 `typeof chrome === 'undefined'`）。事务 owner、deadline、port 生命周期的逻辑都不用动 |
| D5 | **自写薄 Worker 协议**，不用 `PGliteWorker` | Offscreen 只有一个客户端，用不上选主。`PGliteWorker` 继承 `BasePGlite`，在客户端跑 parse / describe / bind / execute，每条查询多次 BroadcastChannel 往返 |
| D6 | **数据迁移是逐文件复制**：逐条读 IndexedDB 记录，写进 `OpfsAhpFS`，然后由 Postgres 按崩溃恢复打开 | 库的逻辑大小是 1.21 GB，`dumpDataDir` 走 tar 的内存峰值约为库大小的三倍。逐文件复制的峰值是最大单文件（约 120 MB） |
| D7 | **切换点是 OPFS 根目录的标记文件** `favbase-storage.json`。复制完成、开库成功、迁移跑完、抽查通过之后才写。没有标记的 OPFS 目录一律视为残留，先删再做 | 半成品目录不能重开（§3 R5），标记让中断的迁移可以从头再来 |
| D8 | **迁移失败时回退 `idb://`**：本次会话照常用 IndexedDB，下次启动重试。**标记写入之后不回退** | 迁移失败不能把用户锁在库外。IndexedDB 在迁移中只读，回退没有数据风险。标记写入后新写入只进 OPFS，这时回退会读到旧数据，写进 IndexedDB 的内容在下次启动时全部不可见。Step 5 移除回退，见 D12 |
| D9 | **本次发布不删 IndexedDB 旧库**。删除是 Step 5，单独发版，动手前问用户 | `deleteDatabase` 不可逆。旧库是唯一的退路 |
| D10 | **`health` 超时单独放宽到 10 分钟，并用同一个 id 每秒重发；不做迁移进度界面** | 迁移是一次性的。超过 30 s 时现有 `initDbProxy` 会永久失败，直到页面重载。不重发的话，§4 缺陷 2 丢掉首条消息时要白等 10 分钟 |
| D11 | **删除旧库的条件**：有标记，这次启动开库和迁移都成功，抽查通过，旧库已初始化时 OPFS 里还要有 `items`。写标记的那次启动不删。删除在 `ready` 之后运行，不挡请求，失败时下次启动重试 | `deleteDatabase` 不可逆，开库失败时旧库是最后一份，所以要先证明 OPFS 能重开。抽查跑在 `runMigrations` 之后，表刚建好，空库也能通过，所以单独看 `items`。不解析标记：判断标记只看存在 |
| D12 | **Step 5 移除回退，开库失败是终态**：没有标记时迁移失败，这次会话数据库不可用，IndexedDB 不变，下次启动重新复制。`copyIdbToOpfs` 保留 | 用户要求按手册移除。商店用户可能从任何 `idb://` 版本直接升级，所以迁移路径不能删 |
| D13 | **`state.txt` 损坏不做恢复**：开库报错，不动库，不自动重建。退路是卸载重装后重新同步收藏，转录、向量、标签要重跑，Chat 历史丢失 | 这个文件是路径到池文件的唯一映射，重建不了。启动时存快照不可行：快照之后被复用的池文件会映射到错误内容，可能静默读错。`lib/sync` 只同步配置，不含知识库。关掉崩溃窗口要 patch PGlite 的 `checkpointState`，这次没有做。窗口在 `truncate` 与 `write` 之间，有写入时每分钟最多一次 |
| D14 | **一次连接只由一个端口服务**：连接名是 `<channel>:<uuid>`，SW 中继沿用它，handler 对同一个名字只服务先到的端口 | 页面的 `runtime.connect` 同时到达 Offscreen 和 SW，Offscreen 已在时一条消息走两条路（§4 缺陷 1）。两条路都要留：Offscreen 不存在时只有中继，SW 被回收后只有直连 |

## §2 否决清单（后续不得重提）

| 路线 | 否决理由 |
|---|---|
| `dumpDataDir` + `loadDataDir` 迁移 | `createTarball` 把所有文件读成数组再拼成一个 tar。按源码估算，1.21 GB 的库峰值约 3.6 GB（MEMFS + 文件副本 + tar），没有实测 |
| 用 `PGliteWorker` / `worker()` | 见 D5 |
| 把大文件拆成多条 IndexedDB 记录 | 要改 Emscripten IDBFS 内部实现。改一行仍要重写整个文件，启动仍要把全库读进内存 |
| 只靠去掉扩容空间解决 | 只把上限从 112.9 MiB 提到 127 MiB，余量约 12.5% |
| 调小 Postgres 的文件分段 | 分段大小是编译时常量，要重新编译 PGlite |
| `relaxedDurability: true` | 不解决单文件上限，还违反 `lib/database/CLAUDE.md` 的持久性约束 |
| Offscreen 主线程直接用 OPFS AHP | 同步访问句柄只在 Worker 里可用 |
| 本次顺手 VACUUM 或删 trgm 索引 | D2 |
| `PGlite.create` 返回之后再检查句柄失败 | 这时 initdb 已经写在真实库上（§4 F6） |
| Offscreen 不收页面直连，只走中继 | SW 空闲 30 s 被回收后，页面端口还有 Offscreen 这个接收端，不会断开，请求没有人转发，只能等满 30 s 超时（§4「Step 6 验收」测得直连端口不断开） |
| 接收端对多余的端口调用 `disconnect()` | 关掉的是发送方的端口（R17） |
| SW 判断 Offscreen 是否存在，决定是否中继 | `hasDocument()` 为 true 而监听还没注册时，两条路都断 |
| 按 request id 跨端口去重 | 违反 `lib/database/bridges/CLAUDE.md`：去重范围是单个 port。事务 owner 也绑定 port |

## §3 铁律

- **R1 新建 OPFS 库只用 `dataDir` 字符串**：`PGlite.create('opfs-ahp://favbase', opts)`，不传 `fs` 实例。`pglite.ts:556` 的 `pgInitDbOpts = { ...options }` 保留了 `fs`，initdb 的第二个实例会第二次打开 `state.txt`，抛 `NoModificationAllowedError`。
- **R2 `idb` 上传 `fs` 实例前，initdb 的结果必须已经落盘**。判据是 IndexedDB 里有 `PG_VERSION` 记录，不是数据库存在：PGlite 在 `initialSyncFs` 时就建好数据库，约 5 秒后才用一个事务写入 initdb 的结果，这段时间被打断会留下空库。全新库或空库上传 `fs` 实例时，写入看起来成功，重开后表不存在，属于静默丢数据（§4 F2）。原因是 initdb 分支的第二个实例会重新 `init` 同一个 `fs` 对象，`fs.pg` 指向了错误的 Module。Step 5 移除了 `idb` 开库，只有这个判据还在用：它决定有没有可迁移的旧库。
- **R3 开库之前先拿 Web Lock，并持有到 Worker 结束**。Worker 死后句柄约 2 秒才释放，直接重开抛 `NoModificationAllowedError`。拿到锁只保证旧 Worker 已死，不保证句柄全部释放：开句柄实测没有失败过，`removeEntry` 却还会被拒绝约 2 秒（§4）。
- **R4 AHP 打开句柄失败不会抛错，必须在 Postgres 启动之前中止**。`opfs-ahp.ts` 的 `walk` 只打 `console.error`。`PG_VERSION` 没有句柄时 `lstat` 抛错，PGlite 判断文件不存在，走 initdb，把模板集群写在真实库上（§4 F6）。所以日志钩子要直接抛错，让 `fs.init` 失败。等 `PGlite.create` 返回再检查已经晚了。
- **R5 半成品 OPFS 目录不能重开**。`#init` 只有全新状态才建 1000 个池文件，否则只补到 100 个，initdb 随后抛 `No more file handles available in the pool`。没有标记文件时，先删目录。
- **R6 复制时每 50 个条目 `await fs.maintainPool()`**。`writeFile` 不补池，真实库有 1090 个文件，超过初始的 1000 个。
- **R7 复制时不用 `mkdir` 的 `recursive`**。`_mkdirState` 的这个分支有 bug（`currentPath.push(path)`）。按 key 排序后逐级创建。
- **R8 迁移期间 IndexedDB 只读**。开 PGlite 之前完成复制，同一个 Worker 在锁内不开 `idb://`。
- **R9 `relaxedDurability` 保持 `false`**。OPFS 下它决定 `syncToFs` 是否 flush WAL。
- **R10 Worker 里不用 `chrome.*`**。标记文件放 OPFS，不放 `storage.local`。
- **R11 不跨 Worker 边界传 Drizzle 的 `parsers`**。它们是函数，不能结构化克隆。边界上只传 `sql`、`params`、`rowMode`。
- **R12 主 checkout 的 `.output/chrome-mv3` 就是用户正在运行的扩展**。在主 checkout 跑 `pnpm build` 并重载，就会对真实数据生效。Step 1 与 Step 3 动真实数据之前先问用户。验证构建放在隔离副本里（`git archive HEAD | tar -x -C <目录>`）。
- **R13 `chrome.runtime.reload()` 关掉所有扩展页**，包括用户开着的。动手前告知用户。
- **R14 有标记时，开库之前先确认 `state.txt` 首行有 `PG_VERSION`**。`#init` 把解析不了的状态当成新库，PGlite 随后 initdb，用户看到的是一个空库。`checkpointState` 先 `truncate` 后 `write`，崩溃时可能留下空的 `state.txt`。
- **R15 AHP 打开池句柄失败时既不抛错也不返回**。`#init` 和 `maintainPool` 在 `new Promise(async ...)` 里开句柄，失败只产生一个 unhandled rejection，外层 promise 永不 settle。开库期间要监听 `unhandledrejection`，否则 Worker 持锁挂起，回退走不到。
- **R16 标记写在 R15 的 race 之外**。输掉 race 的开库流程在 `terminate` 生效之前还在运行，它写下的标记会让这次回退的写入在下次启动时不可见。Step 5 之后的理由：这个标记会让下一次启动凭一个报过失败的库删掉旧库。
- **R17 数据库端口的接收端不调用 `disconnect()` 去掉多余的连接**。一个 connect 有多个接收端时，任一接收端调用，`onDisconnect` 只在发送方触发，其他接收端收不到（Chrome 文档 Port lifetime）。多余的中继端口只能不回应。

## §4 实测数据（2026-10-30）

环境：Chrome 155.0.8315.26，Windows 10，PGlite 0.5.3，pglite-pgvector 0.0.4，wxt 0.20.26。除标明「真实库」和「真实 Offscreen」的项目外，都在临时 origin 上用合成数据测得。单行写入是 12 次的中位数。

### 真实库

| 项目 | 结果 |
|---|---|
| 文件 | 1090 个文件，26 个目录 |
| 逻辑大小 | 1212.9 MB：`base/` 457.1 MB，`pg_wal` 755.0 MB（45 个 16 MiB 段） |
| 存盘缓冲区合计 | 1316.8 MB，`idb://` 启动时全部进内存 |
| 读完全部记录 | 2.3 s |
| 最大文件 | 118.4 MB（TOAST），99.6 MB（trgm 索引），91.3 MB（HNSW） |
| 向量维度 | 1024 |

### 故障复现与止血

| 编号 | 项目 | 结果 |
|---|---|---|
| T1 | `idb://` 插到 14667 页 | 下一批报 `too large`，复现成功 |
| T1 | 泄漏复现 | `BEGIN` 报 `too large`，`select 1/0` 报 `division by zero`，`select 1` 报 `current transaction is aborted`，证明 `BEGIN` 已生效 |
| T2 | 去掉扩容空间后重开 | 行数正确，长到 16008 页成功。真实大小超过 127 MiB 时再次失败，符合预期 |
| F2 | 全新库 + `fs` 实例 | 当次 `rows: 1`，重开后 `relation "f" does not exist` |
| F3 | 全新库先用字符串建库、关闭，再用 `fs` 实例重开 | 持久化正确 |
| F4 | 首启中断留下的空库，隔离构建带三个扩展，在临时 profile 里写入后重启 | 按 `PG_VERSION` 判断：数据还在。只看数据库是否存在：`relation "step1_probe" does not exist` |
| F5 | 全新安装，同样的构建和步骤 | 数据还在 |
| T6 | 强制让 WAL 大小文件的 `slice` 抛错，模拟 trim 分配失败 | 修复前：同步报成功，提交 7 条记录（含 `pg_control`），重开报 `Aborted()`。修复后：`insert` 和 `checkpoint` 都 reject，提交 0 条，重开回到上次完整状态（2000 行） |
| T7 | `put` 超过单条上限时的事务 | 事务 abort，0 条记录改动，重开数据准确（90000 / 1 行）。IDBFS 虽然调用 `preventDefault()`，Chrome 155 仍然 abort |

### Step 1 验收（真实库）

| 项目 | 结果 |
|---|---|
| 备份 | 1116 条记录，1090 个文件，1212.9 MB，约 13 s。从磁盘重算 sha256 全部一致 |
| 重载后首条查询 | 约 4 s |
| 行数（两次重载后相同） | `items` 9655，`item_chunks` 12437，`item_chunk_terms` 12437，`tags` 5529，`item_tags` 15663，`chat_conversations` 0 |
| TOAST 跨过故障点 | `base/5/17166` 从 14450 页长到 14451 页，时间戳更新，记录的 `buffer` 与 `size` 都是 118382592 字节。再次重载后数据还在 |
| 事务泄漏 | 连续两次 `txid_current()` 的值不同，语句不在同一个事务块里 |
| 界面显示 `cause` | 临时 profile 里把 `items` 改名后，Dashboard、聚合页、知乎收藏页都显示 `relation "items" does not exist`，没有 `Failed query` |
| 构建 | `manifest.json` 与之前的构建逐字节相同，SW bundle 检查通过 |

撞线余量：TOAST 还剩 14.8 MB，trgm 索引 33.5 MB，HNSW 索引 41.8 MB。按 §0 的有效向量量估算，每条向量约占 4.1 KB，TOAST 约能再放 3600 条向量。x 平台待嵌入的 1237 条要用掉其中约三分之一。这是估算，不是实测。

### OPFS

| 编号 | 项目 | 结果 |
|---|---|---|
| T3 | 逐文件复制 275 MB、985 个文件 | 共 10 s，其中池初始化 3.7 s。开库 3.4 s，行数和页数一致 |
| T4 | TOAST 长到 40016 页（328 MB） | 成功 |
| T4 | 单行 INSERT | OPFS 3.8–5.1 ms，`idb://` 385 ms（TOAST 约 120 MB） |
| T4 | 三个扩展 | `vector`（含 HNSW）、`uuid-ossp`、`pg_trgm` 都可用 |
| — | 重开（约 1100 个文件） | 3.0–3.4 s，主要花在打开句柄 |
| F1 | 全新库（`dataDir` 字符串） | 4.9 s，重开数据在 |
| T5.1, P1–P4, D1 | 强杀 Worker（5 次）或重载页面（1 次） | 共 6 次，已确认的写入都在 |
| P1–P4, D1 | 拿到 Web Lock 的耗时 | 约 2.0–2.1 s，拿到后全部句柄可开（5/5） |
| T5 | 不等锁立刻重开 | `NoModificationAllowedError` |
| F6 | 有标记的库，占住 `PG_VERSION` 底层文件的句柄后开库 | 按初稿的 `openOpfs`：报 `reading 'getSize'`，释放句柄重开后 `relation "step3_probe" does not exist`，库被 initdb 覆盖。修复后：报 `OPFS access handle unavailable`，数据都在。Node 里用真实 PGlite 和 `OpfsAhpFS` 复现了相同症状，现在是 `opfs-storage.postgres.test.ts` 的用例 |

### 真实 Offscreen

用 `pnpm build` 的产物，在已加载的扩展里启动 Worker，OPFS 用独立目录：

- 默认配置就能构建，产物是 `assets/pglite-worker-<hash>.js`。它是 IIFE，不需要改 `worker.format`。
- `new Worker(new URL('…/pglite-worker.ts', import.meta.url), { type: 'module' })` 被改写成站点绝对路径。
- CSP `script-src 'self' 'wasm-unsafe-eval'` 下 WASM 能运行，三个扩展能加载。
- Worker 里 `typeof chrome === 'undefined'`，`navigator.locks` 可用，`indexedDB.databases()` 能看到 `/pglite/favbase`。
- `tsc --noEmit` 通过，不用改 `tsconfig`。

### Step 2 验收（临时 profile）

构建从工作区拷到隔离副本，不含 `.env.local`，装进临时 profile。库里只有探针数据，不是真实库。对照组是用同样方法构建的 `0f2be22`。

| 项目 | `0f2be22` | Step 2 |
|---|---|---|
| Worker target | 0 个 | 1 个，Web Lock `favbase-pglite` 被持有，Offscreen 没有请求 PGlite 资源 |
| 12–14 s 慢查询期间 Offscreen 主线程的最大间隔 | 13861 ms | 31–37 ms |
| FFmpeg 切块（60 s AAC 样本，单轮） | 成功 | 慢查询期间成功 |
| 关闭 Offscreen 后恢复查询 | 792 ms | 767–798 ms，日志没有 `NoModificationAllowedError` |
| 重启浏览器 | 数据还在 | 数据还在 |
| 书签同步（app.html 的真实同步） | 3 条入库 | 3 条入库 |
| 事务 | commit 保留，rollback 丢弃 | commit 保留，rollback 丢弃 |
| `/`、`/collections`、`/chat`、`/settings`、`/collections/bilibili`、`/collections/github` | 没有数据库错误 | 没有数据库错误 |

`0f2be22` 的切块在慢查询占住主线程之前就结束了（126 ms），所以切块这一行不能说明它被阻塞，差异要看主线程间隔。

其余结果：

- 首启：5 个全新 profile，打开 app.html 1.2 s 后发首条查询，1.8–2.9 s 返回。这一组用的是带阶段上报的副本。
- F4、F5：`fresh-profile-check.mjs` 通过。
- 产物：`manifest.json` 与运行中的构建逐字节相同，SW bundle 检查通过。Offscreen 图上的 8 个 chunk 没有 PGlite 标记。Worker 产物是 `assets/pglite-worker-<hash>.js`（694 kB）。app.html 的公共 chunk 仍带 PGlite 运行时（486 kB），来源是 `proxy-db.ts` 的 `drizzle-orm/pglite`。
- `pnpm compile` 通过，`pnpm test` 全绿：扩展 2415 个用例，`packages/favbase` 263 个。

没有覆盖的部分：

- 真实转录：临时 profile 没有 ASR key，所以「同时跑转录」只验收到 FFmpeg 切块。
- `chrome.runtime.reload()`：`--load-extension` 的临时 profile 里，重载后扩展不再出现，`0f2be22` 也一样。验收第 4 步改用关闭 Offscreen 和重启浏览器。
- 真实库：1.2 GB 的库没有在 Worker 里打开过。

`pnpm dev` 下数据库不可用，这不是 Step 2 引入的：`0f2be22` 报 `Invalid FS bundle size: 837 !== 6293225`。Step 2 的 4 次查询（每次等 25 s）都没有响应，Offscreen 也没有初始化失败的日志，挂起原因没有查。两边各跑了一次。

### Step 2 验收发现的已有缺陷

三项在 `0f2be22` 上同样存在，Step 2 没有改动。三项都已在 Step 6 修复，下面保留发现时的记录。

1. **页面端口上的请求执行两次。** 扩展页的 `chrome.runtime.connect` 同时触发 SW PortBridge 和 `rpc-handler.ts` 的 `onConnect`，后者不校验发送方。Offscreen 已存在且 relay 建好之后，同一条请求会到达两次。实测：长连接端口上一条不带事务的 `INSERT` 产生 2 行。带事务的请求只执行一次，relay 那一份因 owner port 不符被拒绝。
2. **新端口的首条消息可能丢失。** `port-bridge.ts` 在 `ensureOffscreen()` 之后才监听 `callerPort.onMessage`，Offscreen 也可能还没注册 `onConnect`，这是读代码得出的原因。实测：首条查询 15 s 没有响应，重发后立刻返回，两个构建都出现过。app.html 自己的 `RPC timeout (health, 30000ms)` 在 `0f2be22` 的 3 次完整运行里出现 2 次，在 Step 2 的 3 次里没有出现。样本太少，不能说明 Step 2 有改善。这个超时之后，该页面的 `initDbProxy` 一直失败，直到页面重载。
3. **FFmpeg 缩块重试必然失败。** `ffmpeg.writeFile` 把 `data.buffer` 转移给 FFmpeg Worker，`splitAudioIntoChunks` 下一轮再写同一份 `audioBytes` 时抛 `DataCloneError`，最终报 `ASR_CHUNKING_FAILED`。同一样本 `maxBytes` 为 400000 时失败，2000000 时成功。

### Step 3 验收（真实库副本）

`research/step3-real-copy.mjs` 把 Step 1 的备份（1116 条记录，1.2 GB）还原进临时 profile，用 Step 2 的构建打开取基线，再换成 Step 3 的构建迁移。真实库没有参与。下表的数字来自 5 次运行，最后一次用最终代码，12 项全部通过。

| 项目 | 结果 |
|---|---|
| 迁移耗时 | 浏览器启动后 22–25 s 写完标记，复制在第 6–7 s 开始 |
| 迁移内存峰值 | 单进程 552–674 MB，全部进程 1419–1507 MB |
| 数据 | 9 张表的行数和逐行 md5 都与基线相同：`items` 9655，`item_chunks` 12437，`item_chunk_terms` 12437，`item_contents` 5044，`tags` 5529，`item_tags` 15663，`sources` 210，`authors` 5332，`chat_conversations` 0 |
| IndexedDB | 全部记录的 key、时间戳、大小的摘要在迁移前后相同 |
| 迁移中打开 app.html | 等待后正常加载，没有 `RPC timeout` |
| 检索 | HNSW 的执行计划与基线相同，向量、trigram、tsvector、标签查询都有结果 |
| 页面 | `/`、`/collections`、`/chat`、`/settings`、`/collections/bilibili`、`/collections/x`、`/collections/zhihu` 没有数据库错误 |
| TOAST 越过 127 MiB | 插入 3500 条向量后长到 137486336 字节，重启后都在 |
| 重启 | 首条查询 4.7–4.8 s，单进程峰值 442 MB，全部进程 1022 MB。同一个库在 `idb://` 上打开时约 1.7 GB、2.7 GB |
| Offscreen 不存在时打开 app.html | 10 轮都在 5.0–5.4 s 加载，没有 `RPC timeout` |
| 旧 Worker 死后立刻重开有标记的库 | 16 轮全部成功，4.1–9.7 s |
| 写入中强杀浏览器 | 2 次，已确认的 1055、1190 条都在 |
| 停止条件的恢复流程 | 2 次，`removeEntry` 在拿到锁后 2.2–2.7 s 才成功。之后从 IndexedDB 重新复制，9 张表与基线相同 |
| 复制中强杀浏览器（验收第 9 步） | 下次启动删除半成品，重新复制成功 |
| 复制中只关 Offscreen | 2 次。一次 `removeEntry` 被拒绝，回退 IndexedDB，下一次启动迁移成功；一次直接重新复制成功 |

`research/step3-acceptance.mjs` 的小库场景，全部通过：

| 项目 | 结果 |
|---|---|
| 全新安装（验收第 8 步） | 能建库，重启后数据还在，标记是 `migratedFrom: null`，没有创建 `/pglite/favbase` |
| 迁移 | 行数相同，IndexedDB 摘要不变，标记是 `migratedFrom: 'idb'` |
| 回退 | 删掉标记并占住 `state.txt`，`removeEntry` 失败，第二个 Worker 打开 IndexedDB，约 5.3 s 恢复 |
| 重试 | 释放句柄后重新迁移，回退期间写入的行在 OPFS 里 |
| 有标记，占住 `state.txt` | `open-failed`，`fallback: false`，不起第二个 Worker，IndexedDB 摘要不变，恢复后数据都在 |
| 有标记，占住数据文件（F6） | 同上，报 `OPFS access handle unavailable` |
| 有标记，占住池文件（R15） | 同上。`unhandledrejection` 在真实 Worker 里接住了挂起 |
| 有标记，清空 `state.txt`（R14） | 同上，报 `Unexpected end of JSON input`，恢复文件后数据都在 |
| 开库失败之后的新请求 | 3 ms 收到 `DatabaseRpcHandler stopped` |

`pnpm compile` 通过，`pnpm test` 全绿：扩展 2544 个用例，`packages/favbase` 263 个。`manifest.json` 与运行中的构建逐字节相同，SW bundle 检查通过。

### Step 3 验收（真实库）

用户 2026-10-30 同意迁移，并说明库里都是测试数据，全部清理也没事。所以没有重新备份。运行的是主 checkout 的构建，`manifest.json` 与之前逐字节相同。

| 项目 | 结果 |
|---|---|
| 迁移耗时 | 重载后 20 s 写完标记，复制在第 5 s 开始 |
| 数据 | 9 张表的行数和逐行 md5 与迁移前相同：`items` 9655，`item_chunks` 12437，`item_chunk_terms` 12437，`item_contents` 5044，`tags` 5529，`item_tags` 15663，`sources` 210，`authors` 5332，`chat_conversations` 0 |
| IndexedDB | 1114 条记录，摘要在迁移前后相同 |
| 检索与页面 | HNSW 走索引，向量、trigram、tsvector、标签查询都有结果，7 个路由没有数据库错误 |
| 写入中 `chrome.runtime.reload()` | 已确认的 1087 条都在，5.8 s 恢复，日志没有 `NoModificationAllowedError`，其余 9 张表的 md5 不变 |
| 书签同步 | `last_attempt_at`、`last_success_at` 更新，用时 0.6 s，页面没有数据库错误 |

第 5 步的 embedding 没有在真实库上跑：待嵌入的只有 x 的 1237 条，约 5 MB，撑不过 127 MiB，还要花用户的 API 额度。TOAST 文件现在是 118382592 字节，越过 127 MiB 的验证在真实库副本上。

### Step 5 验收（临时 profile）

环境：系统 Chrome 149.0.7827.104，临时 profile，隔离构建，不含 `.env.local`。这组数据没有在 Chrome 155 上跑，原因见「脚本」的 BrowserClaw 一条。1.0.7 用的是 GitHub Release 的附件，1.0.8 用的是已打包的 zip。真实库没有参与。

构建：`manifest.json` 与 1.0.8 逐字节相同，SW bundle 检查通过，Worker 产物是 `assets/pglite-worker-MiQ4018d.js`，`@/lib/http/backoff` 在 Worker 图上能解析。

`research/step5-acceptance.mjs` 的小库场景，全部通过。`empty-refuses` 第一次运行失败，原因是断言要求看到 Worker 里的日志，而脚本只能捕获 Offscreen 页面的 console。拆开断言后摘要相等，日志由 `pglite-worker.test.ts` 断言。

| 项目 | 结果 |
|---|---|
| 全新安装 | 首条查询 5.3 s，标记是 `migratedFrom: null`，两次启动都没有 `/pglite/favbase` |
| 1.0.7 → 1.0.8 → Step 5 | 1.0.8 迁移后 IndexedDB 摘要不变（1061 条记录）。Step 5 首次启动，首条查询 2.9 s，返回后 124 ms 内旧库消失。501 行都在，包括只写进 OPFS 的一行，标记的 `at` 不变 |
| 页面 | `/`、`/collections`、`/chat`、`/settings`、`/collections/bilibili`、`/collections/x`、`/collections/zhihu` 没有数据库错误 |
| 重启 | 行数不变，旧库没有重新出现 |
| 1.0.7 直接升到 Step 5 | 写标记的那次启动保留旧库，摘要不变。下一次启动删除，501 行都在 |
| 有标记，清空 `state.txt` | 开库失败，日志是 `[open] Unexpected end of JSON input`，新请求 2 ms 收到 `DatabaseRpcHandler stopped`，IndexedDB 摘要不变。写回 `state.txt` 之后恢复，旧库随后删除 |
| 无标记，占住 `state.txt` 约 3.5 s | 重试生效，没有开库失败，重新迁移成功。这也确认了 Chrome 的错误名是 `NoModificationAllowedError` |
| 无标记，占住超过重试预算 | 开库失败，日志带 `[storage]`，新请求 1 ms 被拒绝，IndexedDB 摘要不变。释放后下一次启动迁移成功 |
| 旧库已初始化，OPFS 没有 `items` | 旧库摘要不变。写入第一条 item 之后，下一次启动删除 |

真实库副本：把 Step 1 的备份（1116 条记录）还原进临时 profile，由 Step 5 的构建迁移。下表是 2 次运行的范围，第一次运行时还没有 `items` 检查。

| 项目 | 结果 |
|---|---|
| 迁移 | 16–17 s，9 张表的行数与「Step 3 验收」相同 |
| 写标记的那次启动 | 旧库保留 |
| 第二次启动 | 首条查询 3.5–4.4 s，返回后 142–204 ms 内旧库消失。删除可能在首条查询返回之前就开始了，这个数字不是删除的总耗时 |
| 删除期间的查询 | 最慢 31–46 ms |
| 存储用量 | `navigator.storage.estimate()` 从 1902 MB 降到 1183 MB |
| 内存峰值 | 单进程 391–401 MB，全部进程 970–1014 MB |
| 数据 | 删除后和再次重启后，9 张表的行数和逐行 md5 都与删除前相同 |

`pnpm compile` 通过，`pnpm test` 全绿：扩展 2539 个用例，`packages/favbase` 263 个。

没有覆盖的部分：

- 真实扩展：删除不可逆，这一步要用户确认（R12、R13）。
- `items` 检查只挡得住空库。库里有一条 item 就会放行，丢了部分行的库能通过。

### Step 6 验收（临时 profile）

环境：系统 Chrome 149.0.7827.104，临时 profile，隔离构建，不含 `.env.local`。对照组是用同样方法构建的 `37a8c7a`，跑同一份脚本。真实库没有参与。

| 项目 | `37a8c7a` | Step 6 |
|---|---|---|
| 长连接页面端口上一条 `INSERT` | 2 行 | 1 行 |
| 两个页面各一条 `INSERT` | 共 4 行 | 共 2 行 |
| Offscreen 不存在时，新端口的首条 `query`，不重发 | 15 s 没有回复 | 3.8–4.5 s 回复 |
| 只有中继的连接：`INSERT`、commit、rollback | 1 行，事务正确 | 1 行，事务正确 |
| 直连端口持有事务 101 s，每 5 s 一次查询，SW 保持存活 | 没有测 | 全部返回，提交成功，端口没有断开，SW 没有 `[port-bridge]` 日志 |
| SW 空闲约 30.3 s 被回收 | 只有中继的端口断开，直连端口不断开，查询 6 ms 返回，新端口 61 ms 返回 | 同左，5–11 ms 和 50–55 ms |
| 连接后立刻停掉 SW，连接时 SW 醒着和睡着各 6 轮 | 没有测 | 12 轮都能继续查询，端口没有断开，最慢 7 ms。这说明直连端口都先到：中继先到的话，这条连接不会断开，也不会有人转发 |
| app.html 经中继启动，随后 SW 被回收 | 列表能重新加载，没有数据库错误 | 同左 |
| FFmpeg 缩块，码率前高后低的 10 分钟样本，`maxBytes` 3500000 | `ASR_CHUNKING_FAILED` | 成功 |
| FFmpeg 到达 45 s 下限（`MIN_CHUNK_SECONDS`），`maxBytes` 400000 | `ASR_CHUNKING_FAILED` | `ASR_CHUNKING_UNSUPPORTED`，走完全部轮次 |
| 书签同步 | 3 条入库 | 3 条入库 |
| `/`、`/collections`、`/chat`、`/settings` | 没有数据库错误 | 没有数据库错误 |
| 重启浏览器 | 数据还在 | 数据还在 |

「app.html 经中继启动」这一项里，SW 有时 60 s 内不会空闲回收，这时脚本改用 `ServiceWorker.stopAllWorkers`。Step 6 的 3 次运行里 1 次空闲回收（约 30.4 s），2 次走 `stopAllWorkers`，对照组的 1 次走 `stopAllWorkers`。这不是两个构建的差异，都走到了 SW 被回收之后的路径。

Step 2 记录的「同一样本 `maxBytes` 为 400000 时失败」混了两件事：缺陷是重试崩溃，而这个样本 45 s 约 729 kB，本来就放不下。所以 400000 的正确结果是走完全部轮次后报 `ASR_CHUNKING_UNSUPPORTED`，缩块成功要用码率不均匀的样本验证。

构建：`manifest.json` 与 `37a8c7a` 的构建逐字节相同，SW bundle 检查通过。

`pnpm compile` 通过，`pnpm test` 全绿：扩展 2575 个用例，`packages/favbase` 263 个。逐项撤掉修复做了变异测试，24 个变异都被测试抓到。

没有覆盖的部分：

- 真实扩展：没有运行。
- `connect()` 的 single-flight 只有单测。这个缺口只在 `ensureOffscreen` 挂起或持续失败时出现，浏览器里造不出来。
- ffprobe 兜底路径只有单测：`<audio>` 在这两个样本上都读得出时长。
- 中继端口在 Offscreen 监听注册之前打开的窗口（SW 恰好在 Offscreen 加载期间重启）没有复现，`health` 的重发是它唯一的兜底，其他 op 会丢。

### 未验证

- `[UNKNOWN]` OPFS 写满磁盘时的错误语义。读源码的结论：开库之后池句柄失败会让 `syncToFs` 永不 settle（R15），Worker 的 `tail` 和 `rpc-handler` 的 drain loop 一起挂起，直到重载扩展。没有复现。
- `[UNKNOWN]` 断电或系统崩溃。AHP 的 `write` 只把 `/pg_wal` 加入待 flush 集合，上面的强杀测试只覆盖进程级中止。复制时 `writeFile` 同样如此，所以标记落盘时数据文件可能还在系统缓存里。
- `[UNKNOWN]` 新 Worker 开句柄时撞上未释放的句柄。16 轮没有出现，但 `removeEntry` 说明窗口存在。撞上时开库报错（`fallback: false`），重载扩展后恢复，不丢数据。
- `[UNKNOWN]` `checkpointState` 在 `truncate` 与 `write` 之间崩溃。R14 让它报错而不是变成空库，但 `state.txt` 没有办法重建。IndexedDB 旧库删除之后没有退路（D13）。
- `[UNKNOWN]` 文件数远超 1100 时的启动耗时。
- `[UNKNOWN]` 超长路径下的 profile：Chrome 155 的 `indexedDB.open` 失败，只改成短路径后恢复。可能是路径长度，原因没有确认。临时 profile 放在 `%LOCALAPPDATA%\Temp\fbs-*` 这样的短路径。

单条记录上限只在 Chrome 155 上复现：系统装的 Chrome 149 存入 142 MB 不可压缩的记录没有报错。验证这个上限要用 155，否则会误判通过。

Step 3 留下的缺口：`chrome-port-rpc.ts` 的 `connect()` 没有 single-flight，`ensureOffscreen` 持续失败时，`health` 的每次重发都会多起一条重试链。已在 Step 6 修复。

### 脚本

`research/spike/` 是临时 origin 的验证环境，`node spike.mjs` 启动本地服务并经 CDP 驱动一个临时标签页。`worker.js` 里有全部任务，`spike.mjs` 的 `try` 块只保留了最后一轮（F1–F3），要跑别的任务就改这个块。

`research/ext-probe2.mjs` 在真实 Offscreen 里跑一次构建产物，它从脚本同级的 `wt/.output` 取 Worker 文件，用前要准备这个隔离构建。`research/idb-sizes.mjs` 与 `research/toast-breakdown.mjs` 只读真实库。CDP 端口的取法见 docs/31 §1。

`research/idb-backup.mjs <目录>` 把真实库逐条备份到本机并校验 sha256，只读。`research/fresh-profile-check.mjs <扩展目录>` 在临时 profile 里跑 F4、F5，结束后删除 profile，不碰真实库。

`research/step2-acceptance.mjs <扩展目录>` 跑 Step 2 验收，只用临时 profile。它读 `%TEMP%/step2-probe.m4a`，生成方式是 `ffmpeg -f lavfi -i sine=frequency=440:duration=60 -c:a aac -b:a 128k <输出>`。

`research/step3-acceptance.mjs <Step 2 构建> <Step 3 构建>` 跑小库场景。`research/step3-real-copy.mjs <备份目录> <Step 2 构建> <Step 3 构建>` 在临时 profile 里还原备份后跑真实库副本的全部项目。两者共用 `research/step3-lib.mjs`，都不碰真实库，结束后删除临时 profile。

`research/step5-acceptance.mjs <1.0.7 构建> <1.0.8 构建> <Step 5 构建> <备份目录> [场景…]` 跑 Step 5 的全部场景，不碰真实库，结束后删除临时 profile。它的 `research/step5-lib.mjs` 改用系统 Chrome：品牌版 Chrome 不认 `--load-extension`，所以经 `--remote-debugging-pipe` 调 `Extensions.loadUnpacked`，其余都走调试端口。这条路不会带起 `browseros-claw-server.exe`，`research/step5-probe.mjs` 跑完前后服务数量相同。代价是版本停在系统 Chrome 149，不是 155。

`.trellis/tasks/10-31-db-rpc-residual-defects/research/defects-acceptance.mjs <构建> <base|fixed> <音频> [CDP 端口] [场景…]` 跑 Step 6 验收，同样走系统 Chrome，不碰真实库。`ffmpeg` 场景要码率不均匀的音频，并用环境变量 `SHRINK_BYTES` 指定缩块成功的 `maxBytes`。`base` 用裸端口名，`fixed` 用带后缀的名字。

写验证脚本时注意：

- Step 6 之后裸端口名得不到回应。`step3-lib.mjs` 的 `rpcBatch`、`wakeOffscreen` 用的是裸端口名，只能配 Step 6 之前的构建。
- 消息的 `id` 要是数字，否则 handler 静默丢弃，看起来像库卡住了。
- 只有 `health` 可以重发。给重发的 `health` 设短 deadline 时，等过开库的请求会收到 `expired` 回复，这不是失败：真实代码的 deadline 是 10 分钟。

- 对 Worker target 开 CDP 会话后，`Runtime.enable` 和 `Runtime.evaluate` 不返回，不能据此判断 Worker 卡住。要看 Worker 的进度，让它经 `BroadcastChannel` 上报，由 `welcome.html` 收集。
- `/json/new?` 会丢掉 URL 的 `#` 片段，路由要在页面加载后设置 `location.hash`。
- `--load-extension` 的临时 profile 里，`onInstalled` 和 `onStartup` 没有带起 Offscreen，要由页面的 `connect` 触发。
- IndexedDB 的摘要要最后取。库开在 `idb://` 上时，只读查询也可能触发一次同步。
- 隔离构建的命令开头写 `set -euo pipefail`，`cd` 之后校验 `pwd`，再跑 `pnpm build`。Git Bash 里 `$LOCALAPPDATA` 是 `C:\…`，`tar -C` 把 `C:` 当成远程主机，要写 `/c/…`。§6 的 Step 5 记录了这样造成的一次事故。
- Worker 里的 `console.error` 进不了页面的 CDP 会话，脚本只能断言它的效果，不能断言日志。
- `BrowserClaw\Application\chrome.exe` 配临时 `--user-data-dir` 启动时，会另起一个 `browseros-claw-server.exe`。`fresh-profile-check.mjs`、`step2-acceptance.mjs`、`step3-lib.mjs` 的 `taskkill /T` 停不掉它，浏览器退出后它继续运行，原因没有查。它和主实例共用 `~/.browserclaw`，约每分钟把自己记录的地址写进各 agent 的 MCP 配置。2026-10-30 的验证留下 10 个这样的进程，`~/.claude.json` 等配置里的 `browseros-neo` 被反复改成 `127.0.0.1:9012`，其他会话连不上 BrowserOS neo，停掉这 10 个进程后恢复。重跑这些脚本之前，先让收尾停掉 `--config` 指向本次 profile 的服务，并确认它不写共享的 `~/.browserclaw`。这两点都还没有实现和验证。

## Step 1 — 止血（仍用 `idb://`）

目标：恢复持久化，修事务泄漏，让界面显示真实错误。不迁移数据。

前置条件：Git 工作区干净。

### 改动

**1. 新增 `lib/database/trimming-idb-fs.ts`。** 写入 IndexedDB 前去掉扩容空间。`trimFileEntry` 导出，单独测试：

```ts
export function trimFileEntry<T extends { contents?: Uint8Array }>(entry: T): T {
  const { contents } = entry;
  if (!contents || contents.buffer.byteLength === contents.byteLength) return entry;
  return { ...entry, contents: contents.slice() };
}

export class TrimmingIdbFs extends IdbFs {
  async init(...args: Parameters<IdbFs['init']>): ReturnType<IdbFs['init']> {
    const { emscriptenOpts } = await super.init(...args);
    return {
      emscriptenOpts: {
        ...emscriptenOpts,
        preRun: [
          ...(emscriptenOpts.preRun ?? []),
          (mod) => {
            const idbfs = mod.FS.filesystems.IDBFS as unknown as IdbfsInternals;
            const storeRemoteEntry = idbfs.storeRemoteEntry;
            idbfs.storeRemoteEntry = (store, path, entry, callback) => {
              let trimmed: IdbfsEntry;
              try {
                trimmed = trimFileEntry(entry);
              } catch (err) {
                failSync(store, err, callback);
                return;
              }
              storeRemoteEntry(store, path, trimmed, callback);
            };
          },
        ],
      },
    };
  }
}
```

`failSync` 中止当前事务，再把错误交给 `callback`。`trimFileEntry` 在 `put` 之前运行，抛错会逃出 IDBFS 的 `reconcile`：排在后面的文件被丢弃，事务照常提交，同步报告成功（§4 T6）。

同一个文件导出 `isIdbDatabaseInitialized`，按 R2 的判据判断库是否可以用 `fs` 实例打开。先用 `indexedDB.databases()` 判断数据库是否存在，因为单独调用 `indexedDB.open` 会建出空库：

```ts
export async function isIdbDatabaseInitialized(dataDir: string): Promise<boolean> {
  const name = `/pglite/${dataDir}`;
  const databases = await indexedDB.databases();
  if (!databases.some((db) => db.name === name)) return false;

  const db = await request(indexedDB.open(name));
  try {
    const store = db.transaction('FILE_DATA').objectStore('FILE_DATA');
    return (await request(store.getKey(`${name}/PG_VERSION`))) !== undefined;
  } finally {
    db.close();
  }
}
```

**2. 改 `lib/database/db.ts` 的开库。** 库没有初始化时先用字符串建库并关闭（R2）：

```ts
if (!(await isIdbDatabaseInitialized(DB_IDB_NAME))) {
  await (await PGlite.create(DB_DATA_DIR, PGLITE_OPTIONS)).close();
}
const pg = await PGlite.create({ ...PGLITE_OPTIONS, fs: new TrimmingIdbFs(DB_IDB_NAME) });
```

**3. 改 `rpc-handler.ts` 的 `beginTransaction`。** `BEGIN` 失败时补 `ROLLBACK`。它和原有的生命周期校验共用一个 `try`：

```ts
try {
  await pg.query('BEGIN');
  this.assertRequestContext(port, generation);
} catch (error) {
  // PGlite syncs after every statement: BEGIN can take effect and still reject.
  try {
    await pg.query('ROLLBACK');
  } catch { /* preserve the original error */ }
  throw error;
}
```

**4. 让界面显示 `cause`。** 新增 `entrypoints/app/utils/error-cause-message.ts` 的 `errorCauseMessage`，优先取 `err.cause.message`，替换下面五处的 `err.message`。原来没有 `console.error` 的 catch 要补上，SQL 留在 `console.error`。

- `entrypoints/app/hooks/use-collection-library.ts`
- `entrypoints/app/hooks/use-processing-coverage.ts`
- `entrypoints/app/sections/bookmarks/use-bookmark-extraction.ts`
- `entrypoints/app/sections/collections/use-collections.ts`
- `entrypoints/app/sections/overview/use-collection-analytics.ts`

### 测试

- `trimFileEntry`：带扩容空间的 view 返回紧凑副本，没有扩容空间时返回原对象，目录条目原样返回。
- `TrimmingIdbFs`：`preRun` 包住 `storeRemoteEntry` 后，交给原函数的是紧凑条目。
- `isIdbDatabaseInitialized`：数据库不存在时不调用 `open`；有 `PG_VERSION` 返回 true；数据库存在但为空返回 false。
- `rpc-handler.test.ts`：`query('BEGIN')` 生效后 reject 时，断言发了 `ROLLBACK`，`pg.isInTransaction()` 为 false，`transactionOwner` 仍为空，错误原样抛出。
- `lib/database/db.test.ts`：覆盖已初始化、数据库不存在、数据库存在但为空三条路径。
- 跑 `pnpm compile` 与 `pnpm test`。

### 验收

警告：下面的步骤会写入用户唯一的数据副本。先问用户（R12、R13）。

1. 用只读脚本把 `/pglite/favbase` 的全部记录备份到本机目录（`research/idb-sizes.mjs` 的遍历方式，每条记录保存 key、`mode`、`timestamp`、`contents`）。
2. 在主 checkout 运行 `pnpm build`。
3. 在 Service Worker 目标里运行 `chrome.runtime.reload()`，再用 Offscreen 目标的 `performance.now()` 确认进程已换新。不要在后台标签页里用 `setTimeout` 延迟调用：定时器被节流后，重载会晚于后续查询，查询打到的是旧进程。
4. 打开收藏页。预期：列表正常加载，没有 `too large`。
5. 触发一次 bilibili embedding。预期：任务成功，`base/5/17166` 的 `timestamp` 更新。入口用 `startCollectionProcessingBacklog({ jobPlatform: 'bilibili', itemPlatform: 'bilibili', capability: 'embedding' })`。设置页的「重建向量」不分平台，会把 x 的积压一起嵌入。
6. 再次重载扩展。预期：第 5 步写入的数据还在。
7. 在临时 profile 里装一份全新的，写入一条数据后重载。预期：数据还在。这一项验证 R2，F3 没有带扩展跑过。

停止条件：第 4 步仍然报错时，不要重试写入。保留备份，读 `err.cause`，按 §5 取证。

## Step 2 — PGlite 搬进 Worker（仍用 `idb://`）

目标：拆开「换线程」和「换存储」，让问题能定位到单一变化。这一步行为不变。

### 改动

- 新增 `lib/database/worker/protocol.ts`：请求 `{ id, op: 'query' | 'exec', sql, params?, rowMode? }`，响应 `{ id, ok, data | error }`，加启动消息 `ready` 与 `open-failed`。runtime 边界上的 `unknown` 必须先过 decoder，并配 contract test（根 `CLAUDE.md`「跨 runtime 协议」）。
- 新增 `lib/database/worker/pglite-worker.ts`：Worker 入口。依次拿 Web Lock（R3）、开库、`runMigrations`、发 `ready`，然后串行处理请求。
- 新增 `lib/database/worker/client.ts`：Offscreen 侧的 `query` / `exec` 适配器。
- 改 `rpc-handler.ts`：`pglite` 字段的类型从 `PGlite` 改成只含 `query`、`exec` 的接口。其余逻辑不动。
- 改 `lib/database/db.ts`：`initDbMain` 保持「先同步 `startListening`，再异步启动 Worker，最后 `setPGlite`」的顺序（`lib/database/CLAUDE.md`）。Offscreen 不再静态 import PGlite。
- `initDbProxy` 的再导出从 `db.ts` 移到 `lib/database/index.ts`。`proxy-db.ts` value-import 的 `drizzle-orm/pglite` 会带上完整 PGlite，只删 `db.ts` 里的 import 不够。
- `initDbMain` 改为返回 `Promise<void>`，Drizzle 实例和 `getPGlite()` 已删除。去重状态留在 `db-state.ts`，它在 SW 图上，对 client 只能 `import type`。

Worker 的启动写法（`client.ts` 的 `startPGliteWorker`）：

```ts
const worker = new Worker(new URL('./pglite-worker.ts', import.meta.url), { type: 'module' });
```

Web Lock 的写法（名字定义成常量）：

```ts
await new Promise<void>((acquired, rejected) => {
  navigator.locks
    .request('favbase-pglite', () => {
      acquired();
      return new Promise<never>(() => {}); // held until this Worker dies
    })
    .catch(rejected);
});
```

`.catch(rejected)` 不能省：`request` 被拒绝时要走 `open-failed`，否则 Worker 永远挂起。

### 错误语义

- Worker 的 `error` / `messageerror` 事件：reject 所有等待中的请求，之后的调用立即 reject。这一步不做自动重启。
- 解码失败的 Worker 消息按同样方式处理。`rpc-handler.ts` 的 drain loop 在 `await query` 上没有超时，丢掉响应会让全部数据库请求永远排队。
- 进入失败状态时终止 Worker：未捕获错误不一定杀死 Worker，活着的 Worker 一直占着 Web Lock。
- 请求先过 encoder，非法时在 client 本地 reject。`rpc-handler.ts` 对 payload 只做类型断言，而 Worker 静默丢弃非法请求，发出去就等不到响应。
- 错误只传 `message` 字符串。`rpc-handler.ts` 只读 `err.message`。
- Drizzle 的 `parsers` 不过边界（R11）。`PGliteSharedProxy` 已经只发 `rowMode`。

### 测试

- 协议 contract test。
- `client.ts`：用假 Worker 覆盖请求关联、错误透传、Worker 崩溃后的 reject。
- `rpc-handler.test.ts`：`setPGlite` 传只暴露 `query`、`exec` 的包装对象，底下仍是真实 Postgres，事务逻辑的用例全部保持绿色。
- `lib/database/db.test.ts`：改成断言 Worker 启动与 `setPGlite` 的时序。
- 跑 `pnpm compile`、`pnpm test`、`pnpm build`（含 SW bundle 检查）。`pnpm build` 在隔离副本里跑（R12）。

### 验收

在隔离副本里构建并装进临时 profile，或经用户同意后在真实扩展上验证：

1. 打开收藏页、Chat、设置页。预期：读写正常。
2. 跑一次平台同步。预期：事务写入成功。
3. 同时跑转录。预期：FFmpeg 不受数据库操作阻塞。
4. 重载扩展。预期：约 2 秒的锁等待之后恢复，没有 `NoModificationAllowedError`。

临时 profile 的结果见 §4「Step 2 验收」。第 3 步没有真实转录，第 4 步用关闭 Offscreen 和重启浏览器代替，`idb://` 下约 0.8 秒恢复。

## Step 3 — OPFS 与数据迁移

目标：切到 OPFS，把现有数据一次性迁过去。

### 启动流程

全部在 Worker 里，拿到 Web Lock 之后执行。启动参数经 `start` 消息传入：`new Worker` 的 URL 必须静态，带不了查询参数。Worker 在模块顶层同步注册一次性的 `message` 监听。

| 情况 | 动作 | 失败时回退 |
|---|---|---|
| 启动参数 `preferIdb: true` | 打开 `idb://`（Step 1 的方式）→ `runMigrations` | 否 |
| 有标记文件 | 校验 `state.txt`（R14）→ 打开 `opfs-ahp://favbase` → `runMigrations` | 否 |
| 无标记文件，`favbase` 目录存在 | 删除目录，继续下一行 | 是 |
| 无标记文件，`isIdbDatabaseInitialized` 为 true | 复制 → 打开 → `runMigrations` → 抽查 → 写标记 | 是 |
| 无标记文件，`isIdbDatabaseInitialized` 为 false | 打开（全新建库）→ `runMigrations` → 写标记 | 是 |

用 Step 1 的 `isIdbDatabaseInitialized` 判断旧库，不要只看 `indexedDB.databases()`：首启中断留下的空库没有可复制的内容，按旧库处理会把空目录当成迁移结果。也不要单独用 `indexedDB.open` 探测，它会创建空库。

确认没有标记之后，到写完标记之前，任何一步失败时：

1. Worker 发 `open-failed`，带上 `phase`、`fallback: true` 和错误信息。
2. Offscreen 终止这个 Worker，用 `preferIdb: true` 启动新 Worker。新 Worker 要等约 2 秒的锁。
3. 下次启动时，没有标记文件，自动重试。

其余失败的 `fallback` 都是 `false`，Offscreen 不起第二个 Worker：

- 读不了标记：不知道库在哪。
- 有标记时开库或迁移失败：D8。
- 写标记失败且文件可能还在：下次启动会切到 OPFS，这次回退的写入就不可见了。
- Worker 崩溃（`error`、`messageerror`）：Offscreen 不知道它走到了哪一步。

`fallback` 由 Worker 决定，client 不做 phase 表。

### 复制

```ts
const fs = new OpfsAhpFS('favbase');
await fs.init({ Module: { FS: { quit() {} } } } as unknown as PGlite, {});

const keys = (await request(store().getAllKeys())).sort();
const prefix = '/pglite/favbase';
let count = 0;
for (const key of keys) {
  const value = await request(store().get(key));
  const path = key.slice(prefix.length);
  if (value.contents) {
    fs.writeFile(path, value.contents, { mode: value.mode });
    if (fs.lstat(path).size !== value.contents.byteLength) throw new Error(`Size mismatch: ${path}`);
  } else {
    fs.mkdir(path, { mode: value.mode });
  }
  fs.utimes(path, value.timestamp.getTime(), value.timestamp.getTime());
  if (++count % 50 === 0) await fs.maintainPool();
}
await fs.checkpointState();
await fs.closeFs();
```

- `store()` 每次新开一个只读事务。循环里有 `await`，一个 IndexedDB 事务活不过去。
- 记录的 `contents` 可能带扩容空间，`byteLength` 才是文件大小。
- `lstat` 的大小校验是撰写时加的，spike 没有跑过这一行。

### 开库

```ts
async function openOpfs(options: PGliteOptions): Promise<PGlite> {
  const realError = console.error;
  console.error = (...args: unknown[]) => {
    realError(...args);
    if (String(args[0]).startsWith('Error opening file handle')) {
      throw new Error('OPFS access handle unavailable');
    }
  };
  try {
    return await PGlite.create('opfs-ahp://favbase', options);
  } finally {
    console.error = realError;
  }
}
```

钩子里抛错会从 `walk` 的 `catch` 传出去，`fs.init` 随之失败，这时 Postgres 还没有启动（R4、§4 F6）。

有标记时，`assertOpfsLibrary` 先用 `getFile()` 读 `state.txt`，解析首行，确认 `root.children.PG_VERSION` 存在（R14）。目录或文件不存在、内容为空、解析失败都抛错，不吞掉 `NotFoundError`。复制和全新建库的分支不做这项校验，目录是它们自己建的。

### 抽查与标记

抽查：`select count(*)` 查 `_migrations`、`items`、`item_chunks`，确认都能返回。这一步只证明库能读，不证明数据完整，完整性由验收第 2 步对比。

标记：写到 OPFS 根目录的 `favbase-storage.json`，内容 `{ version: 1, migratedFrom: 'idb' | null, at }`。用同步句柄写，`flush` 后 `close`。判断标记只看文件是否存在，不解析内容：进程在建文件和写内容之间被杀时，前面的检查都已通过。

标记由 `boot` 在开库的 race 之后写（R16）。写入失败时删掉文件；文件还在或查不清时，`fallback` 改为 `false`。

### `health` 超时

改 `lib/database/bridges/proxy-driver.ts`：`call` 对 `health` 用 `HEALTH_TIMEOUT_MS = 10 * 60_000`。计时器和 `deadlineAt` 都用这个值，否则 handler 会以过期拒绝。其他操作保持 30 s。

`health` 用同一个 id、同一个 `deadlineAt` 每秒重发一次。`port-bridge.ts` 在 `ensureOffscreen()` 之后才挂 `onMessage`，Offscreen 还不存在时首条消息会丢（§4 缺陷 2）。第一条在途时，副本被 in-flight 检查忽略；回复之后才到的副本会再答一次，调用端丢弃这个回答。其他操作不幂等，不能重发（§4 缺陷 1）。

改 `lib/database/bridges/rpc-handler.ts`：`stop()` 之后到达的请求回 `DatabaseRpcHandler stopped`，不再静默丢弃。否则开库失败之后才打开的页面要等满 10 分钟。

### 测试

用纯函数加假对象覆盖，Node 环境没有 OPFS：

- 启动流程表的每一行。
- 复制：目录与文件顺序、每 50 个条目补池、大小不符时抛错。
- 失败回退：`open-failed` 后用 `preferIdb` 重启。
- `health` 用长超时并重发，`query` 仍是 30 s 且不重发。
- `opfs-storage.postgres.test.ts`：真实 PGlite 加真实 `OpfsAhpFS`，跑在内存 OPFS 上，覆盖 R14 的判据和 §4 F6。升级 PGlite 后 `state.txt` 的格式变了，这里会先失败。

### 验收

警告：这一步对真实数据不可自动撤销。标记写入后，新写入只进 OPFS。先问用户（R12、R13）。

状态：真实库上完成了第 1–4、6、7 步和第 5 步的同步，真实库副本上完成了第 2–7 步，临时 profile 上完成了第 8、9 步，结果见 §4。第 5 步的 embedding 没有在真实库上跑，原因见 §4。

1. 记录迁移前的行数：`items`、`item_chunks`、`item_chunk_terms`、`tags`、`item_tags`、`chat_conversations`。
2. 构建并重载扩展。迁移完成后比较这些行数。预期：完全相同。
3. 记录迁移耗时，填回 §4 的 `[UNKNOWN]`。
4. 验证收藏页、语义检索、关键词检索、标签筛选、Chat 历史。
5. 跑一次平台同步和 embedding。预期：TOAST 文件越过 127 MiB 之后仍然正常。
6. 重载扩展。预期：约 2 秒后恢复，数据都在。
7. 同步进行中重载扩展。预期：恢复后已确认的写入都在。
8. 在临时 profile 里装一份全新的。预期：能建库；重载后数据还在；OPFS 根目录有标记文件。
9. 在临时 profile 里迁移进行中重载。预期：下次启动删除半成品，重新复制成功。

停止条件：第 2 步行数不一致时，不要继续写入：

1. 关掉所有扩展页。
2. 经 CDP 在 Service Worker 目标里运行下面的脚本。
3. 重载扩展。系统从未改动的 IndexedDB 重新复制。

```js
await chrome.offscreen.closeDocument();
await navigator.locks.request('favbase-pglite', async () => {
  const root = await navigator.storage.getDirectory();
  await root.removeEntry('favbase-storage.json');
  for (let i = 0; i < 300; i += 1) {
    try {
      return await root.removeEntry('favbase', { recursive: true });
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  throw new Error('favbase directory never became removable');
});
```

只关扩展页不够：Worker 跟着 Offscreen 活着，一直持有句柄。目录要在锁内删除，并且要重试：拿到锁之后约 2 秒内 `removeEntry` 仍被拒绝（§4）。这段脚本在扩展页上验证过，没有在 Service Worker 目标上运行过。

这个恢复方式只在标记写入后没有新写入时成立。后续写入只存在于 OPFS。

警告：IndexedDB 旧库删除之后，这段脚本是破坏性的。没有标记时 Worker 会删除 OPFS 目录，然后建一个空库。

### 回滚

`git revert` Step 3 之后，代码重新打开 IndexedDB，迁移后的写入全部不可见。发布后需要回滚时，先告诉用户这一点。Step 5 发布之后还有两个问题：旧库已删的用户回滚后是空库；回滚期间写进 IndexedDB 的数据，再次发布时会被已有的标记挡住，并随旧库一起删除。

## Step 4 — 收尾

状态：前四项已完成，落地记录见 §6。发版：版本号已递增到 1.0.8，隔离副本构建通过，两个附件已备好；push、tag、GitHub Release 和 Chrome Web Store 上传都还没做。商店发布后，迁移会在用户机器上自动执行，标记写入后不能回退（D8）。

- 更新 `lib/database/migrations/CLAUDE.md` 的 `idb://` 批量回填说明。30 s 已随 Step 3 改成 10 分钟，持有者、启动顺序、Worker 这一跳已随 Step 2 更新。
- 把 §3 里长期有效的约束写进 `lib/database/CLAUDE.md`：R1、R4、R5、R9、R14、R15、R16。R2、R3 已写入，R2 在 Step 5 移除 `preferIdb` 之前都成立。
- 新增 `docs/adr/0006`：记录存储后端决定和被否决的方案。
- 在本文档 §6 写落地记录。
- 发版按根 `CLAUDE.md`「发布」执行，版本号先递增再打包。

## Step 5 — 删除 IndexedDB 旧库

状态：代码已合入本地 `main`，隔离构建验收通过（§4），没有上真实扩展。代码写完不等于可以发布，发布门槛见下表。

警告：这份代码在主 checkout 构建并重载之后，会删除真实库的 IndexedDB 副本（R12、R13）。

2026-10-31 08:32:30（UTC）起，真实扩展上已经没有这个副本：扩展被卸载后重装（`Secure Preferences` 的 `first_install_time` 是这一秒），OPFS 库和 IndexedDB 旧库一起被清空，新库的标记是 `migratedFrom: null`。原因没有确认：代码里没有卸载调用，`.output/chrome-mv3` 的构建文件没有变化。上面的警告只对还留着旧库的安装成立。备份位置见 §6 第 1 行。

### 前置条件

| 条件 | 2026-10-31 的状态 |
|---|---|
| Step 3 已发布，经过至少一个版本的使用，没有回退需求 | **未满足**。商店和 GitHub Release 最新的是 1.0.7，`main` 含 Step 5 比 origin 超前 12 个 commit |
| 用户明确同意。`deleteDatabase` 不可逆，删除后回滚只能丢失迁移以来的数据 | 用户要求在 `main` 上完成 Step 5 的代码。这不等于同意发布，也不等于同意在真实扩展上运行 |
| 想好 `state.txt` 损坏时的退路。IndexedDB 旧库是目前唯一的退路，删除后这种损坏无法恢复（§4「未验证」） | D13：不做恢复。这是撰写时的决定，用户可以改 |

### 发布顺序

1. 发布 1.0.8：从 `66552b2` 打包，不能从 `main` 的最新 commit 打包，后者已带上 Step 5。`.output/favbase-1.0.8-chrome-extension.zip` 就是这份构建。
2. 经过至少一个版本的使用，没有回退需求。
3. 递增版本号，发布 Step 5。

Step 5 抢在 1.0.8 之前发布时，商店用户的第一次迁移就没有回退。迁移失败后这次会话数据库不可用，页面只看到 `DatabaseRpcHandler stopped`，真实原因只在 Offscreen 的 console 里，要到 Offscreen 重建才会重试。

### 改动

- Worker 在有标记时删除旧库，条件和时机见 D11，入口是 `retireIdbLibrary`。
- 移除 `TrimmingIdbFs`、`preferIdb`、`open-failed` 的 `fallback`、`DB_DATA_DIR`。
- 保留逐文件复制（D12）。`isIdbDatabaseInitialized`、`forEachIdbRecord` 随 `lib/database/trimming-idb-fs.ts` 改名成 `lib/database/worker/legacy-idb.ts`。

与初稿的差异：

- 初稿只写「有标记时」删除。实际要等这次启动开库、迁移、抽查都通过，写标记的那次启动不删，空库不删（D11）。
- 初稿没有提 `removeOpfsLibrary`。§4 测得拿到锁后 `removeEntry` 还会被拒绝 2.2–2.7 s，这个窗口以前靠回退兜着，所以加了重试：`NoModificationAllowedError` 时每 200 ms 重试一次，最多 50 次。
- 没有启动参数之后，`start` 消息也删除，Worker 在模块求值时启动。
- `writeStorageMarker` 不再清理残留文件：它只为保护回退会话的写入，残留文件也安全，判断标记只看存在。
- `db.ts` 里带 `phase` 的日志随回退删除，所以 `PGliteWorkerOpenError` 的 `message` 改成 `[phase] 原文`，否则 console 里看不到失败阶段。

### 剩余风险

- 旧库删除之后 `state.txt` 损坏：D13。
- 标记丢失：没有标记的分支会删除 OPFS 目录。代码里没有删标记的路径，但 Step 3 停止条件的脚本会删，旧库删除之后不能再用。没有标记的库和首启中断的残留长得一样（R5），所以这里没有做拒绝。
- 断电：标记可能先于数据文件落盘（§4「未验证」），`items` 检查只挡得住空库。
- 发布回滚：见 Step 3 的「回滚」。

## Step 6 — 修复遗留缺陷

状态：代码已合入本地 `main`，隔离构建验收通过（§4），没有上真实扩展，未发布，版本号没有递增。

这一步修 §4 记录的三个已有缺陷和 `connect()` 的缺口，用户 2026-10-31 要求。它落在 Step 5 之后，所以不含在 1.0.8 里（1.0.8 从 `66552b2` 打包），发布顺序不变，见 Step 5。

### 改动

- **请求执行两次**（缺陷 1）：见 D14。新增 `lib/database/bridges/connection-port.ts`，`chrome-port-rpc.ts` 每次连接用新名字，`port-bridge.ts` 的中继沿用页面端口的名字，`rpc-handler.ts` 对同一个名字只服务先到的端口，名字随这个端口断开而释放。事务逻辑不动：owner 绑定的是被服务的端口。
- **首条消息丢失**（缺陷 2）：`port-bridge.ts` 在 `onConnect` 里同步接住消息，中继建好后按序转发。原来的 `if (!callerPort.name)` 不起作用，端口断开后 `name` 还在，换成断开标记。
- **FFmpeg 缩块重试**（缺陷 3）：两处 `writeFile` 都经 `writeCopy` 写副本。
- **`connect()` 的缺口**：同一时间只有一条连接流程和一个重试定时器。退避期间 `post` 只入队，不绕过退避。失败路径的退避现在也会增长，上限仍是 2 s。

与缺陷记录的差异：

- ffprobe 兜底路径有同样的问题，§4 没有记录。`resolveAudioDuration` 传的是 `sourceBytes` 的视图，写入后 `sourceBytes` 被 detach，`doPrepare` 随后抛 `TypeError`，所以 `<audio>` 读不出时长的音频以前一定失败。
- `health` 的重发保留，理由改了：PortBridge 不再丢首条消息，留下的窗口是中继端口在 Offscreen 的监听注册之前打开。
- 手写探针要改：裸端口名得不到回应，写法见 §5。

### 剩余风险

- 中继端口没有接收端的窗口：见 §4「Step 6 验收」的没有覆盖部分。
- 首次连接时 `ensureOffscreen` 挂起：`createChromePortTransport` 等待首次 `connect()`，这里没有超时。这是已有行为，这次没有改。
- 孤立的直连端口：`port-bridge.ts` 在失败路径上调用 `callerPort.disconnect()`，Offscreen 的直连端口收不到 `onDisconnect`（R17）。这个端口持有事务时，其他请求会一直排队。读代码走不到这条路径：这些失败路径都要 Offscreen 起不来或已经不在，这是已有隐患。
- 极窄的重复执行窗口：直连端口断开并释放名字之后，中继才带着缓冲的消息到达，这条消息会再执行一次。这要页面在新端口上发出写请求后，约一次 IPC 的时间内卸载。释放的名字要能重新使用，所以没有处理。

## §5 故障取证

现象是 `Failed query` 时，按这个顺序取证，全程只读：

1. 读 `err.cause`。Step 1 之前界面看不到，要从 app.html 的 console 看。
2. 经 CDP（docs/31 §1）在 app.html 目标里 `chrome.runtime.connect({ name: 'favbase-db:' + crypto.randomUUID() })`，发 `{ id, op: 'query', deadlineAt, payload: { sql, params, rowMode } }`，直接读响应的 `error`。这样绕过 Drizzle 外壳。`id` 要是数字。Step 6 之前的构建用裸名字 `favbase-db`，带后缀的名字在那些构建上得不到回应。
3. 同一条错误、同样的大小出现在所有查询上时，是存储层问题，不是 SQL 问题。
4. 需要读结果而同步坏了时，用 `select cast((...) as int)` 把结果放进报错带出来。PGlite 遇 `DatabaseError` 时不走同步。

警告：第 4 步在 session 处于事务块时，会把事务打成 aborted，之后所有查询都失败，直到重载扩展。先确认没有无主事务再用。

## §6 落地记录

| Step | 日期 | commit | 备注 |
|---|---|---|---|
| 1 | 2026-10-30 | `4976569`、`edc19a7` | 真实库验收 7 项全部通过（§4）。与初稿的差异已写回 Step 1：R2 的判据改为 `PG_VERSION`，trim 失败时中止事务（T6），`errorCauseMessage` 从三处扩到五处。真实库备份在 `C:\Users\18368\Desktop\00_myCode\24_cyberSquirrel\favbase-idb-backup-2026-10-30`，至少保留到 Step 3 验收通过 |
| 2 | 2026-10-30 | `48c9241`、`51c8248` | 隔离构建在临时 profile 验收通过（§4），没有上真实扩展。与初稿的差异已写回 Step 2：`initDbProxy` 的再导出移到 barrel，`initDbMain` 改为 `Promise<void>`，非法 Worker 消息按崩溃处理，请求先过 encoder，`holdLock` 接住 `request` 的 rejection。因 Step 2 失效的 `CLAUDE.md` 行随代码更新，没有留到 Step 4。验收发现三项已有缺陷，见 §4 |
| 3 | 2026-10-30 | `8f40faa` | 真实库已迁移并验收（§4），用户运行的扩展是这一版，IndexedDB 旧库和备份都保留。与初稿的差异已写回 Step 3：回退只属于没有标记的分支，启动参数走 `start` 消息，`health` 重发，`openOpfs` 在日志钩子里抛错（§4 F6），有标记时先校验 `state.txt`，`stop()` 之后回错误，标记写在 race 之外。因 Step 3 失效的 `CLAUDE.md` 行和 `v008` 注释随代码更新 |
| 4 | 2026-10-30 | `82be754`、`f9e4a36` | `lib/database/migrations/CLAUDE.md` 保留大批量回填的建议，理由改成迁移也在 `preferIdb` 会话的 `idb://` 上跑，并注明耗时数字没有在 OPFS 上重测；`lib/database/CLAUDE.md` 写入 R1、R4、R5、R9、R14、R15、R16，新增 `docs/adr/0006-pglite-on-opfs-ahp-in-a-worker.md`。手册清单之外补了：`README.md`、`README_zh_CN.md`、`docs/03_favbase-prd.md` 的存储后端改成 OPFS；根 `CLAUDE.md` 的文档地图指向 ADR 0006；`migrations/CLAUDE.md` 写明 10 分钟预算也要覆盖一次性复制；`lib/database/CLAUDE.md` 的已知缺口记下 `ready` 之后的池句柄失败（§4「未验证」）。审查发现 R5 的守卫只覆盖有 IndexedDB 旧库的分支，已写进 `lib/database/CLAUDE.md`，测试没有补。Step 2、3 的验证脚本留下的残留服务改写过各 agent 的 MCP 配置，见 §4「脚本」 |
| 5 | 2026-10-31 | `37a8c7a` | 代码已合入本地 `main`，隔离构建验收通过（§4），没有上真实扩展，未发布，版本号没有递增。与初稿的差异见 Step 5。审查后加了 `items` 检查：抽查跑在 `runMigrations` 之后，空库也能通过（D11）。事故：验收时一条隔离构建命令的 `tar` 失败，`cd` 没有执行，`pnpm build` 跑在了主 checkout，`.output/chrome-mv3` 被换成 Step 5 的代码，从 04:30:59 到约 04:31:54（UTC）。没有造成数据损失：真实扩展的 Offscreen 没有重建（`timeOrigin` 仍是 10-30 15:35 UTC），`/pglite/favbase` 还在。恢复方式是隔离重建 `8f40faa`（带 `.env.local`，版本 1.0.7）后换回。原目录没有副本，不能逐字节比较；运行中 Offscreen 加载的 8 个 chunk 在恢复后的目录里都有同名文件，文件名带内容哈希。 |
| 6 | 2026-10-31 | `fix(database): serve one port per connection` | 代码已合入本地 `main`，隔离构建验收通过（§4），没有上真实扩展，未发布，版本号没有递增。与缺陷记录的差异见 Step 6。验收标准改过一次：最初写的是 `maxBytes` 400000 时切块成功，这个样本到不了，见 §4「Step 6 验收」。 |
