# Database Bridges

PGlite 的 RPC 桥：调用端 `PGliteSharedProxy` 经 Chrome Port 把执行请求发给 Offscreen 的 `DatabaseRpcHandler`，后者是 PGlite session 的事务 owner，再经 `../worker/client.ts` 把语句发进 Worker。handler 持有的是只有 `query` / `exec` 的 `DatabaseExecutor`，不是 PGlite 实例。

## 事务约束

- 禁止从 SQL 文本识别 BEGIN / COMMIT / ROLLBACK，事务生命周期只能走显式 RPC op。
- request id 只做响应关联；transaction identity 独立于它，并且同时绑定 owning port。
- request id 的去重范围是单个 port：不同 proxy 可以合法复用同一个数值，绝不能互相吞请求。
- 调用端的 mutex 只保证同一个 proxy 内串行，不是跨 app context 的正确性边界。全局隔离只能在 Offscreen handler 做。
- 事务进行中：owner 的请求执行，其他 port 的请求排队，identity 不对的请求拒绝。
- commit、rollback、owning port 断开都必须释放 owner；port 断开时先在 server 侧 rollback。
- `BEGIN` 可能已经生效却 reject：PGlite 每条语句后都同步，失败的是同步。`beginTransaction` 的任何失败都要补 `ROLLBACK`，否则 session 留在无主事务块里，之后所有语句都跑在里面（docs/42 §0）。
- client 超时后请求仍可能留在 server 队列。handler 必须在触碰 PGlite 之前校验 `deadlineAt`，迟到的 BEGIN 或写请求不得执行。
- 过期或非法 deadline 的 commit / rollback 请求，先 server 侧 rollback 再拒绝。
- ready gate 等待期间断开的 port，恢复后必须拒绝，不能执行迟到的 `transaction-begin`。
- `stop()` 拒绝队列里的请求，并等 owner 的 rollback 完成。
- `stop()` 之后到达的请求立即回 `DatabaseRpcHandler stopped`，不碰 PGlite，也不能静默丢弃：`health` 的超时是 10 分钟。

## 坑

- Chrome Port 传不了 `Date`：进出 Port 的数据一律经 `serialization.ts` 的标记序列化。
- `health` 是唯一会重发的 op：同一个 id、同一个 `deadlineAt`，每秒一次。`port-bridge.ts` 在 `ensureOffscreen()` 之后才挂 `onMessage`，Offscreen 还不存在时首条消息会丢（docs/42 §4），不重发就要白等完 10 分钟超时。其他 op 不幂等（见下面的已知缺口），不能照搬。
- `health` 的副本可能被答两次：in-flight 检查只挡住等待中的副本，回复之后才到的会再答一次，proxy 的 `onResponse` 找不到 waiter 就丢掉。
- 已知缺口：页面端口上不带 `transactionId` 的请求可能执行两次。扩展页的 `chrome.runtime.connect` 同时到达 SW 中继和这里的 `onConnect`（docs/42 §4）。新写操作要放进事务或写成幂等，别依赖「只执行一次」。

守卫：`rpc-handler.test.ts`。
