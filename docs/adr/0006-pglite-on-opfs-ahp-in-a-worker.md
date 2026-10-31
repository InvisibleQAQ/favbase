# PGlite 存进 Worker 里的 OPFS AHP，现有数据逐文件复制一次，IndexedDB 旧库暂留

> 2026-10-31 部分更新：docs/42 Step 5 移除开库失败时的回退，并在 OPFS 成功重开后删除 IndexedDB 旧库。这份代码未发布。下文关于回退和旧库暂留的条目是当时的决定，现状见文末。

2026-10-30（docs/42）。`idb://` 把每个 Postgres 文件存成一条 IndexedDB 记录，每条语句之后同步改动过的文件，SELECT 也不例外。Chrome 155 限制单条记录最大 127 MiB，扩展改不了；MEMFS 的扩容空间也算进记录大小，所以实际上限是 14450 页（112.9 MiB）。当天 `item_chunks` 的 TOAST 文件撞线，同步失败，app.html 所有读库的界面都报 `Failed query`。

止血（`TrimmingIdbFs` 去掉扩容空间）把上限提回 127 MiB，这个文件只剩约 14.8 MB 余量，而用户预计收藏量很快翻倍。

记录在此的是**为什么换这个后端、为什么这样迁**。步骤、铁律和全部实测在 docs/42，本文不重复。

## Decision

- **存储后端是 `opfs-ahp://favbase`，PGlite 跑在 Offscreen 启动的 dedicated Worker 里**。`DatabaseRpcHandler` 留在 Offscreen，Worker 只暴露 `query` 与 `exec`：Worker 里没有 `chrome.*`，这样事务 owner、deadline、port 生命周期的逻辑都不用动。
- **分步发布**：先止血，再把 PGlite 搬进 Worker（仍用 `idb://`），再换存储。换线程和换存储分开，问题才能定位到单一变化。
- **现有数据逐文件复制一次**：逐条读 IndexedDB 记录，写进 `OpfsAhpFS`，再由 Postgres 按崩溃恢复打开。
- **切换点是 OPFS 根目录的标记文件 `favbase-storage.json`**，复制、开库、迁移、抽查都通过之后才写。没有标记的 OPFS 目录一律视为残留，删掉重来。
- **确认没有标记之后、写完标记之前，开库流程失败就回退 `idb://`，下次启动重试；标记写入之后不回退**。迁移中 IndexedDB 只读，回退没有数据风险。标记写入后新写入只进 OPFS，这时回退会读到旧数据，写进 IndexedDB 的内容在下次启动时全部不可见。读不了标记、Worker 崩溃这类情况同样不回退，细目在 docs/42 Step 3。
- **`health` 超时放宽到 10 分钟，用同一个 id 每秒重发；不做迁移进度界面**。迁移是一次性的，而超过 30 s 时 `initDbProxy` 会一直失败到页面重载。只放宽不重发的话，Offscreen 启动时丢掉首条消息就要白等 10 分钟。
- **不清理冗余**：不跑 VACUUM，不删 `idx_item_chunks_text_trgm`（用户决定）。
- **这次不删 IndexedDB 旧库**。`deleteDatabase` 不可逆，删除单独发版，动手前问用户（docs/42 Step 5）。

## Considered Options

- **只去掉扩容空间，留在 `idb://`** — 拒绝。上限只从 112.9 MiB 提到 127 MiB，余量约 12.5%。它作为止血留下，不是终点。
- **把大文件拆成多条 IndexedDB 记录** — 拒绝。要改 Emscripten IDBFS 内部实现；改一行仍要重写整个文件，启动仍要把全库读进内存。
- **调小 Postgres 的文件分段** — 拒绝。分段大小是编译时常量，要重新编译 PGlite。
- **`relaxedDurability: true`** — 拒绝。不解决单文件上限，还违反 `lib/database/CLAUDE.md` 的持久性约束。
- **Offscreen 主线程直接用 OPFS AHP** — 做不到。同步访问句柄只在 Worker 里可用。
- **`PGliteWorker` / `worker()`** — 拒绝。Offscreen 只有一个客户端，用不上选主；它继承 `BasePGlite`，在客户端跑 parse / describe / bind / execute，每条查询多次 BroadcastChannel 往返。所以 Worker 协议是自写的薄协议。
- **`dumpDataDir` + `loadDataDir` 迁移** — 拒绝。`createTarball` 把所有文件读成数组再拼成一个 tar。按源码估算，1.21 GB 的库峰值约 3.6 GB，这个数字没有实测。逐文件复制同一时间只持有一个文件（最大约 120 MB）；真实库副本上实测的迁移峰值是单进程 552–674 MB，全部进程 1419–1507 MB。
- **`PGlite.create` 返回之后再检查句柄失败** — 拒绝。这时 initdb 已经写在真实库上（docs/42 §4 F6）。

## Consequences

- **`idb://` 的单文件上限不再适用**。TOAST 在真实库副本上长到 137486336 字节（越过 127 MiB），重启后数据都在；合成数据上长到 328 MB。单行写入从 385 ms 降到 3.8–5.1 ms（合成数据，TOAST 约 120 MB）。重启后的内存峰值（真实库副本），单进程从约 1.7 GB 降到 442 MB，全部进程从约 2.7 GB 降到 1022 MB。
- **代价：迁移是单向的**。标记写入后新写入只进 OPFS，`git revert` Step 3 之后代码重新打开 IndexedDB，这些写入全部不可见。
- **代价：升级后磁盘上有两份库，IndexedDB 旧库留到 Step 5**。它也是 `state.txt` 损坏时唯一的退路，但迁移之后的写入不在里面：`state.txt` 没有办法重建，所以删旧库之前要先想好新的退路。
- **代价：`TrimmingIdbFs` 和 `preferIdb` 回退路径也留到 Step 5**。这期间有两条开库路径，回退会话仍受 127 MiB 上限约束，迁移也可能跑在 `idb://` 上（`lib/database/migrations/CLAUDE.md`）。
- **代价：依赖 `OpfsAhpFS` 的非公开行为**。`openOpfs` 靠 `console.error` 的文案发现句柄失败，`assertOpfsLibrary` 解析 `state.txt` 的内部格式。升级 PGlite 时的守卫是 `lib/database/worker/opfs-storage.postgres.test.ts`，它跑真实 PGlite 和真实 `OpfsAhpFS`，OPFS 本身是内存替身。
- **废弃数据原样带过来**。TOAST 文件的 118.4 MB 里，废弃向量 38.9 MB，页内空闲 26.2 MB。它们只占空间，不再致命。
- **未知项还开着**（docs/42 §4「未验证」）。OPFS 写满磁盘时的错误语义：读源码的结论是开库之后的池句柄失败会让 Worker 挂起到重载扩展，没有复现。断电或系统崩溃：强杀测试只覆盖进程级中止，而 AHP 的 `write` 只把 `/pg_wal` 加入待 flush 集合。
- **`CONTEXT.md` 不变**：存储后端是实现细节，领域术语的含义一个都没改。

## 2026-10-31 更新：删除旧库（docs/42 Step 5）

- **旧库在 OPFS 成功重开之后删除**。条件是有标记，这次启动开库和迁移都成功，抽查通过，旧库已初始化时 OPFS 里还要有 `items`。写标记的那次启动不删。
- **开库失败不再回退**。`TrimmingIdbFs`、`preferIdb` 和 `fallback` 都已移除，只剩 OPFS 一条开库路径。没有标记时迁移失败，这次会话数据库不可用，IndexedDB 不变，下次启动重新复制。逐文件复制保留，商店用户可能从任何 `idb://` 版本直接升级。
- **代价：`state.txt` 损坏无法恢复**。这个文件是路径到池文件的唯一映射，`lib/sync` 只同步配置。开库一直报错，退路是卸载重装后重新同步收藏，转录、向量、标签要重跑，Chat 历史丢失。关掉崩溃窗口要 patch PGlite 的 `checkpointState`，这次没有做。
- **代价：回滚更贵**。旧库已删的用户回滚后是空库。回滚期间写进 IndexedDB 的数据，再次发布时会被已有的标记挡住，并随旧库一起删除。
- **发布约束**：必须在 1.0.8 发布并经过至少一个版本的使用之后。先发布的话，商店用户的第一次迁移就没有回退（docs/42 Step 5）。
