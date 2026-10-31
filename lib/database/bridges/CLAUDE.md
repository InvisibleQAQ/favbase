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
- 页面的 `chrome.runtime.connect` 同时到达这里的 `onConnect` 和 SW 的 PortBridge，PortBridge 再开一个端口连过来，Offscreen 已在时一条消息走两条路。连接名 `<channel>:<uuid>`（`connection-port.ts`）把这两个端口认作一次连接，handler 只服务先到的端口（docs/42 D14）。守卫：`rpc-handler.test.ts`。
- 去重不能砍掉任何一条路：Offscreen 不存在时只有中继；SW 空闲 30 s 被回收后只有直连，这时页面端口还有 Offscreen 这个接收端，不会断开。只走中继的话，请求没有人转发，只能等满超时（docs/42 §2）。
- 多余的端口只能不回应，不能 `disconnect()`：一个 connect 有多个接收端时，任一接收端调用，`onDisconnect` 只在发送方触发，其他接收端收不到（docs/42 R17）。
- 裸 channel 名的端口得不到任何回应，消息的 `id` 不是数字时也一样。手写探针的写法见 docs/42 §5。
- `health` 是唯一会重发的 op：同一个 id、同一个 `deadlineAt`，每秒一次。中继端口在 Offscreen 的监听注册之前打开时没有接收端，经它转发的消息会丢，不重发就要白等完 10 分钟超时。这个窗口要 SW 恰好在 Offscreen 加载期间重启。其他 op 不幂等，不能照搬。
- `health` 的副本可能被答两次：in-flight 检查只挡住等待中的副本，回复之后才到的会再答一次，proxy 的 `onResponse` 找不到 waiter 就丢掉。
- `createChromePortTransport` 同一时间只有一条连接流程和一个重试定时器：`ensureOffscreen` 挂起时 `port` 还是 `null`，多起的流程会多开端口，被覆盖的端口断开时又把活着的 `port` 清空。退避期间 `post` 只入队。守卫：`chrome-port-rpc.test.ts`。
