# 42 PGlite 存储迁移：从 idb:// 到 Worker 里的 OPFS AHP（2026-10-30）

> 状态：**Step 1 已落地并通过真实库验收；Step 2 已合入本地 `main` 并通过临时 profile 验收，还没有上真实扩展；Step 3–5 未落地**。方向由用户确认（2026-10-30）：先止血，再迁 OPFS，不清理冗余。D3–D9 是撰写时依据实测做的决定，用户可以改。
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
| D8 | **迁移失败时回退 `idb://`**：本次会话照常用 IndexedDB，下次启动重试 | 迁移失败不能把用户锁在库外。IndexedDB 在迁移中只读，回退没有数据风险 |
| D9 | **本次发布不删 IndexedDB 旧库**。删除是 Step 5，单独发版，动手前问用户 | `deleteDatabase` 不可逆。旧库是唯一的退路 |
| D10 | **`health` 超时单独放宽到 10 分钟，不做迁移进度界面** | 迁移是一次性的。超过 30 s 时现有 `initDbProxy` 会永久失败，直到页面重载 |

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

## §3 铁律

- **R1 新建 OPFS 库只用 `dataDir` 字符串**：`PGlite.create('opfs-ahp://favbase', opts)`，不传 `fs` 实例。`pglite.ts:556` 的 `pgInitDbOpts = { ...options }` 保留了 `fs`，initdb 的第二个实例会第二次打开 `state.txt`，抛 `NoModificationAllowedError`。
- **R2 `idb` 上传 `fs` 实例前，initdb 的结果必须已经落盘**。判据是 IndexedDB 里有 `PG_VERSION` 记录，不是数据库存在：PGlite 在 `initialSyncFs` 时就建好数据库，约 5 秒后才用一个事务写入 initdb 的结果，这段时间被打断会留下空库。全新库或空库上传 `fs` 实例时，写入看起来成功，重开后表不存在，属于静默丢数据（§4 F2）。原因是 initdb 分支的第二个实例会重新 `init` 同一个 `fs` 对象，`fs.pg` 指向了错误的 Module。
- **R3 开库之前先拿 Web Lock，并持有到 Worker 结束**。Worker 死后句柄约 2 秒才释放，直接重开抛 `NoModificationAllowedError`。拿到锁时句柄已全部释放（§4）。
- **R4 AHP 打开句柄失败不会抛错**：`opfs-ahp.ts` 的 `walk` 只打 `console.error`，之后读这个文件才崩。开库期间必须检测这条日志，见 Step 3 的 `openOpfs`。
- **R5 半成品 OPFS 目录不能重开**。`#init` 只有全新状态才建 1000 个池文件，否则只补到 100 个，initdb 随后抛 `No more file handles available in the pool`。没有标记文件时，先删目录。
- **R6 复制时每 50 个条目 `await fs.maintainPool()`**。`writeFile` 不补池，真实库有 1090 个文件，超过初始的 1000 个。
- **R7 复制时不用 `mkdir` 的 `recursive`**。`_mkdirState` 的这个分支有 bug（`currentPath.push(path)`）。按 key 排序后逐级创建。
- **R8 迁移期间 IndexedDB 只读**。开 PGlite 之前完成复制，同一个 Worker 在锁内不开 `idb://`。
- **R9 `relaxedDurability` 保持 `false`**。OPFS 下它决定 `syncToFs` 是否 flush WAL。
- **R10 Worker 里不用 `chrome.*`**。标记文件放 OPFS，不放 `storage.local`。
- **R11 不跨 Worker 边界传 Drizzle 的 `parsers`**。它们是函数，不能结构化克隆。边界上只传 `sql`、`params`、`rowMode`。
- **R12 主 checkout 的 `.output/chrome-mv3` 就是用户正在运行的扩展**。在主 checkout 跑 `pnpm build` 并重载，就会对真实数据生效。Step 1 与 Step 3 动真实数据之前先问用户。验证构建放在隔离副本里（`git archive HEAD | tar -x -C <目录>`）。
- **R13 `chrome.runtime.reload()` 关掉所有扩展页**，包括用户开着的。动手前告知用户。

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

三项在 `0f2be22` 上同样存在，Step 2 没有改动。

1. **页面端口上的请求执行两次。** 扩展页的 `chrome.runtime.connect` 同时触发 SW PortBridge 和 `rpc-handler.ts` 的 `onConnect`，后者不校验发送方。Offscreen 已存在且 relay 建好之后，同一条请求会到达两次。实测：长连接端口上一条不带事务的 `INSERT` 产生 2 行。带事务的请求只执行一次，relay 那一份因 owner port 不符被拒绝。
2. **新端口的首条消息可能丢失。** `port-bridge.ts` 在 `ensureOffscreen()` 之后才监听 `callerPort.onMessage`，Offscreen 也可能还没注册 `onConnect`，这是读代码得出的原因。实测：首条查询 15 s 没有响应，重发后立刻返回，两个构建都出现过。app.html 自己的 `RPC timeout (health, 30000ms)` 在 `0f2be22` 的 3 次完整运行里出现 2 次，在 Step 2 的 3 次里没有出现。样本太少，不能说明 Step 2 有改善。这个超时之后，该页面的 `initDbProxy` 一直失败，直到页面重载。
3. **FFmpeg 缩块重试必然失败。** `ffmpeg.writeFile` 把 `data.buffer` 转移给 FFmpeg Worker，`splitAudioIntoChunks` 下一轮再写同一份 `audioBytes` 时抛 `DataCloneError`，最终报 `ASR_CHUNKING_FAILED`。同一样本 `maxBytes` 为 400000 时失败，2000000 时成功。

### 未验证

- `[UNKNOWN]` 真实 1.2 GB 库的复制耗时与内存峰值。
- `[UNKNOWN]` 真实 1.2 GB 库在 Worker 里的启动耗时与内存。
- `[UNKNOWN]` OPFS 写满磁盘时的错误语义。
- `[UNKNOWN]` 断电或系统崩溃。AHP 的 `write` 只把 `/pg_wal` 加入待 flush 集合，上面的强杀测试只覆盖进程级中止。
- `[UNKNOWN]` 文件数远超 1100 时的启动耗时。
- `[UNKNOWN]` 超长路径下的 profile：Chrome 155 的 `indexedDB.open` 失败，只改成短路径后恢复。可能是路径长度，原因没有确认。临时 profile 放在 `%LOCALAPPDATA%\Temp\fbs-*` 这样的短路径。

单条记录上限只在 Chrome 155 上复现：系统装的 Chrome 149 存入 142 MB 不可压缩的记录没有报错。验证这个上限要用 155，否则会误判通过。

### 脚本

`research/spike/` 是临时 origin 的验证环境，`node spike.mjs` 启动本地服务并经 CDP 驱动一个临时标签页。`worker.js` 里有全部任务，`spike.mjs` 的 `try` 块只保留了最后一轮（F1–F3），要跑别的任务就改这个块。

`research/ext-probe2.mjs` 在真实 Offscreen 里跑一次构建产物，它从脚本同级的 `wt/.output` 取 Worker 文件，用前要准备这个隔离构建。`research/idb-sizes.mjs` 与 `research/toast-breakdown.mjs` 只读真实库。CDP 端口的取法见 docs/31 §1。

`research/idb-backup.mjs <目录>` 把真实库逐条备份到本机并校验 sha256，只读。`research/fresh-profile-check.mjs <扩展目录>` 在临时 profile 里跑 F4、F5，结束后删除 profile，不碰真实库。

`research/step2-acceptance.mjs <扩展目录>` 跑 Step 2 验收，只用临时 profile。它读 `%TEMP%/step2-probe.m4a`，生成方式是 `ffmpeg -f lavfi -i sine=frequency=440:duration=60 -c:a aac -b:a 128k <输出>`。

写验证脚本时注意两点：

- 对 Worker target 开 CDP 会话后，`Runtime.enable` 和 `Runtime.evaluate` 不返回，不能据此判断 Worker 卡住。要看 Worker 的进度，让它经 `BroadcastChannel` 上报，由 `welcome.html` 收集。
- `/json/new?` 会丢掉 URL 的 `#` 片段，路由要在页面加载后设置 `location.hash`。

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

全部在 Worker 里，拿到 Web Lock 之后执行：

| 情况 | 动作 |
|---|---|
| 启动参数 `preferIdb: true` | 打开 `idb://`（Step 1 的方式），结束 |
| 有标记文件 | 打开 `opfs-ahp://favbase`，结束 |
| 无标记文件，`favbase` 目录存在 | 删除目录，继续下一行 |
| 无标记文件，`isIdbDatabaseInitialized` 为 true | 复制 → 打开 → `runMigrations` → 抽查 → 写标记 |
| 无标记文件，`isIdbDatabaseInitialized` 为 false | 打开（全新建库）→ `runMigrations` → 写标记 |

用 Step 1 的 `isIdbDatabaseInitialized` 判断旧库，不要只看 `indexedDB.databases()`：首启中断留下的空库没有可复制的内容，按旧库处理会把空目录当成迁移结果。也不要单独用 `indexedDB.open` 探测，它会创建空库。

复制、开库、迁移、抽查任何一步失败时：

1. Worker 发 `open-failed`，带上阶段和错误信息。
2. Offscreen 终止这个 Worker，用 `preferIdb: true` 启动新 Worker。新 Worker 要等约 2 秒的锁。
3. 下次启动时，没有标记文件，自动重试。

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
  let handleFailed = false;
  const realError = console.error;
  console.error = (...args: unknown[]) => {
    if (String(args[0]).startsWith('Error opening file handle')) handleFailed = true;
    realError(...args);
  };
  try {
    const pg = await PGlite.create('opfs-ahp://favbase', options);
    if (handleFailed) throw new Error('OPFS access handle unavailable');
    return pg;
  } finally {
    console.error = realError;
  }
}
```

检测逻辑来自读源码（R4），实测里这条日志没有出现过。

### 抽查与标记

抽查：`select count(*)` 查 `_migrations`、`items`、`item_chunks`，确认都能返回。这一步只证明库能读，不证明数据完整，完整性由验收第 2 步对比。

标记：写到 OPFS 根目录的 `favbase-storage.json`，内容 `{ version: 1, migratedFrom: 'idb' | null, at }`。用同步句柄写，`flush` 后 `close`。

### `health` 超时

改 `lib/database/bridges/proxy-driver.ts`：`call` 增加超时参数，`healthCheck` 传 `HEALTH_TIMEOUT_MS = 10 * 60_000`。计时器和 `deadlineAt` 都用这个值，否则 handler 会以过期拒绝。其他操作保持 30 s。

### 测试

用纯函数加假对象覆盖，Node 环境没有 OPFS：

- 启动流程表的每一行。
- 复制：目录与文件顺序、每 50 个条目补池、大小不符时抛错。
- 失败回退：`open-failed` 后用 `preferIdb` 重启。
- `health` 用长超时，`query` 仍是 30 s。

### 验收

警告：这一步对真实数据不可自动撤销。标记写入后，新写入只进 OPFS。先问用户（R12、R13）。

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
2. 删除 `favbase-storage.json` 和 `favbase` 目录。
3. 重载扩展。系统从未改动的 IndexedDB 重新复制。

这个恢复方式只在标记写入后没有新写入时成立。后续写入只存在于 OPFS。

### 回滚

`git revert` Step 3 之后，代码重新打开 IndexedDB，迁移后的写入全部不可见。发布后需要回滚时，先告诉用户这一点。

## Step 4 — 收尾

- 更新 `lib/database/migrations/CLAUDE.md` 第 11、12 行的 30 s 约束和 `idb://` 批量回填说明。持有者、启动顺序、Worker 这一跳已随 Step 2 更新。
- 把 §3 里长期有效的约束写进 `lib/database/CLAUDE.md`：R1、R4、R5、R9。R2、R3 已写入，R2 在 Step 5 移除 `preferIdb` 之前都成立。
- 新增 `docs/adr/0006`：记录存储后端决定和被否决的方案。
- 在本文档 §6 写落地记录。
- 发版按根 `CLAUDE.md`「发布」执行，版本号先递增再打包。

## Step 5 — 删除 IndexedDB 旧库

前置条件：

- Step 3 已发布，经过至少一个版本的使用，没有回退需求。
- 用户明确同意。`deleteDatabase` 不可逆，删除后回滚只能丢失迁移以来的数据。

改动：Worker 在有标记文件时调用 `indexedDB.deleteDatabase('/pglite/favbase')`，然后移除 `TrimmingIdbFs` 和 `preferIdb` 回退路径。

## §5 故障取证

现象是 `Failed query` 时，按这个顺序取证，全程只读：

1. 读 `err.cause`。Step 1 之前界面看不到，要从 app.html 的 console 看。
2. 经 CDP（docs/31 §1）在 app.html 目标里 `chrome.runtime.connect({ name: 'favbase-db' })`，发 `{ id, op: 'query', deadlineAt, payload: { sql, params, rowMode } }`，直接读响应的 `error`。这样绕过 Drizzle 外壳。
3. 同一条错误、同样的大小出现在所有查询上时，是存储层问题，不是 SQL 问题。
4. 需要读结果而同步坏了时，用 `select cast((...) as int)` 把结果放进报错带出来。PGlite 遇 `DatabaseError` 时不走同步。

警告：第 4 步在 session 处于事务块时，会把事务打成 aborted，之后所有查询都失败，直到重载扩展。先确认没有无主事务再用。

## §6 落地记录

| Step | 日期 | commit | 备注 |
|---|---|---|---|
| 1 | 2026-10-30 | `4976569`、`edc19a7` | 真实库验收 7 项全部通过（§4）。与初稿的差异已写回 Step 1：R2 的判据改为 `PG_VERSION`，trim 失败时中止事务（T6），`errorCauseMessage` 从三处扩到五处。真实库备份在 `C:\Users\18368\Desktop\00_myCode\24_cyberSquirrel\favbase-idb-backup-2026-10-30`，至少保留到 Step 3 验收通过 |
| 2 | 2026-10-30 | `48c9241`、`51c8248` | 隔离构建在临时 profile 验收通过（§4），没有上真实扩展。与初稿的差异已写回 Step 2：`initDbProxy` 的再导出移到 barrel，`initDbMain` 改为 `Promise<void>`，非法 Worker 消息按崩溃处理，请求先过 encoder，`holdLock` 接住 `request` 的 rejection。因 Step 2 失效的 `CLAUDE.md` 行随代码更新，没有留到 Step 4。验收发现三项已有缺陷，见 §4 |
