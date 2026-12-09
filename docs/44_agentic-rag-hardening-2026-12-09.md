# 44 Agentic RAG 加固：对照 2025–2026 的实践调研（2026-12-09）

> 状态：**§1 已落地**；§3 的提议待用户决定。范围：用户要求「用 exa 和 anysearch 查 agentic RAG 的最新进展和最佳实践，完善和优化本项目的 agentic RAG」。
>
> 没有评测集，所以下面的改动都**没有量化验证**，只能说「对齐了文献里的做法，并有单元测试守住行为」，不能说「检索/回答质量提升了 X」。建一个评测集见 §3 P4。

## §0 调研来源与结论

实际读过的（全文或大段正文）：

- Anthropic, *Writing effective tools for agents*（2025-09）。工具返回值要省 token：分页、范围、过滤和截断都要有合理的默认值，截断时告诉 agent 下一步怎么做。鼓励「多次小而准的检索」，不要一次大而泛的检索。没有评测就无从判断改动好坏。
- Anthropic, *Effective context engineering for AI agents*（2025-09）。上下文是有限的注意力预算，存在 context rot。最轻、最安全的压缩手段是 **tool result clearing**：深埋在历史里的原始工具结果没有必要再给模型看一遍。主张 just-in-time 检索，只保留轻量的标识符，需要时再按标识符取回内容。
- Doug Turnbull, *Agentic search – retrieval, harness, or model?*（2026-06）。agentic search 有三种实现：以检索为中心、以 harness 为中心、以模型为中心。内容如果写明「这段讲的是什么」（带上标题、上下文），可找性会好很多。
- Leonie Monigatti（Elastic），*The shell tool is not a silver bullet for context engineering*（2026-03）。工具宜少而专，先用一个通用检索工具，等出现重复的查询模式再加专用工具。

只读过摘要或检索高亮的：

- Cvjeticanin, *Is Agentic RAG worth it?*（arXiv 2601.07711，2026-01 提交，读到的是 2026-04 的 v2）：
  - agent 自己决定要不要改写查询，效果优于固定改写，NDCG@10 平均高 2.8。
  - agent 选择重新检索时，53% 的文档和上一次相同；在给结果重排这件事上，agent 不如一个显式的 reranker。
  - agentic 方案的成本最高可达 3.6 倍。
- Amazon Bedrock 团队，*Agent-Orchestrated Adaptive RAG*（arXiv 2606.05658，2026-06）：
  - reflection/critic 循环在两个数据集上的总分都下降了，延迟变为 2 到 6 倍。
  - 查询分解提高了覆盖面，但在多跳数据集上排序指标崩了。
- Joren et al.（Google），*Sufficient Context*（arXiv 2411.06037）：大模型在上下文不充分时，往往给出错误答案而不是拒答。按上下文是否充分来引导拒答，能提高回答中正确答案的比例。
- *Test-time Corpus Feedback*（EACL 2026 Findings）综述：CRAG 判断的是相关性而不是充分性。prompt 式的分解与改写容易出现级联错误和冗余步骤。
- GRAB-RAG（arXiv 2608.22228）：只读到检索摘要。prompt 式拒答能处理「缺证据」，处理不了「证据有误导性」。

anysearch 的两次 batch 结果超出了单次读取上限，存成了文件。两份文件都只用 grep 抽取了标题、URL 和 request_id，正文**没有通读**。上面列出的条目是另外用 exa 抓取后读的。

对照本项目现状：

- 已经做到的：混合检索 + RRF；工具只返回证据字段，不给假的相关度；空结果分三种成因（`getProcessingCoverage`）；原生 tool-calling；改写交给模型自己决定。
- 缺口有四个：
  - 步数上限截断回答（见 D1）。
  - 历史里的工具结果原样反复喂给模型（见 D2）。
  - prompt 没教查询分解、停止重查和部分充分时怎么答（见 D3）。
  - 工具层面的缺口，涉及对外契约（见 §3）。

## §1 决策（已落地）

- **D1 最后一步禁止工具调用，保证有答案。** 原来模型在第 `MAX_STEPS` 步还在调工具时，这一轮就以 tool call 结束：没有文本，没有气泡，界面看起来像什么都没发生。现在 `agent.ts` 用 `prepareStep` 在最后一步（0 起算的 `MAX_STEPS - 1`）做两件事：
  - 往 system prompt 追加 `FINAL_STEP_NOTICE`，所有 provider 都追加。
  - 只对原生 OpenAI（`openai.*`）与 Google（`google.*`）adapter 设 `toolChoice: 'none'`，用白名单而不是黑名单：
    - `@ai-sdk/anthropic` 实现 `none` 的方式是把 `tools` 整个删掉；据称 Messages API 会拒绝「历史里有 `tool_use` / `tool_result`、却没有 `tools`」的请求（未实测，见 §4）。
    - OpenAI-compatible 后端（该 SDK 类型的所有预设和 `custom`）会原样转发 `none`，但并非都接受；最后一步一旦 400，整轮的工具轮次都不会保存。
  - 停在 tool call 上的一轮（`finish` 的 `finishReason` 为 `tool-calls`）报 `errorKind: 'noAnswer'`，界面显示 `chat.errorNoAnswer`；即使模型先写了一句「我来检索一下」之类的开场白也照报，开场白不算回答。
  - 其他原因的空回复（内容过滤、长度截断等）报 `generic`。
  - 用户按 Stop 时不报错：`ai@6` 在已完成至少一步后被 abort 不会抛，`fullStream` 以 `abort` 结束，所以成功路径要先看 `controller.signal.aborted`（独立审核发现，用脚本复现过）。
- **D2 喂模型时清理早先轮次的工具结果（tool result clearing）。** 新增 `history.ts` 的 `pruneEarlierToolCalls`，在 `conversation-runtime.ts` 里先于 `trimMessages` 调用。
  - 只保留上一轮和本轮的 tool-call / tool-result，更早轮次的删掉。
  - reasoning 的去留跟着它所在的消息走：消息里还有别的部分留下（比如回答文本），reasoning 就留下；只剩 reasoning 的消息整条删掉。原因是 OpenAI Responses adapter（默认 `store` 开）把保存的部分重放成 `item_reference`，API 把 reasoning 和它后面的那个 item 配对：保留的回答文本缺了它的 reasoning 会被拒，失去了 call 的 reasoning 同样是孤立的。这一条是独立审核发现的，代码路径核实过，API 的拒绝没有实测。
  - 不用 AI SDK 的 `pruneMessages`：它按消息条数而不是按轮次计保留范围，而且它的 `reasoning` 选项无法表达「跟着所在消息走」。
  - 回答文本原样保留。回答里的引用标记带着 `item_id`，模型追问时可以拿它调 `getItemContent`，这正是 just-in-time 的做法。
  - 保留上一轮的原因：「其他几条呢」这类追问需要上一轮没被引用的结果。
  - 只在喂模型这一侧裁剪：持久化的 `modelMessages` 仍是全量，来源卡片和角标从它重建。
- **D3 system prompt 新增「检索策略」一节**，共四条，每条在 `tools.test.ts` 里有逐条守卫：
  - 多个独立子问题拆成并行的短查询。依据是 Anthropic 的「小而准」，以及分解对覆盖面的提升。只要求在问题本身含有独立部分时才拆，没有一律拆，原因是 Bedrock 那篇在多跳数据集上看到了排序崩坏。
  - 换说法重查后，如果 `item_id` 大体相同就停止重查。依据是 Cvjeticanin 那篇的 53% 重复。
  - 上下文只够回答一部分时，只答有依据的部分，并点明哪部分没找到依据。依据是 Sufficient Context。
  - 上一轮之前的工具结果不在上下文里，追问时用引用标记里的 `item_id`。这一条与 D2 配套。

改动面：`lib/chat/{agent,prompts,history,conversation-runtime}.ts`、`entrypoints/app/sections/chat/chat-view.tsx`、i18n 的 `chat.errorNoAnswer` 两份 locale。`chatTools` 的输入和输出形状都没动，SKILL.md、CLI 和 Agent Bridge 不受影响。Agent Bridge 不走 `agent.ts`，所以 D1 和 D2 只作用于 app.html 的 Chat。

## §2 否决

- **reflection/critic 循环**（回答后再让模型自评一轮）：Bedrock 那篇的结果是总分下降、延迟变为 2 到 6 倍。用户自带 key，每一轮多出来的 LLM 调用都由用户付费。
- **强制 HyDE / 每次都改写**：自适应改写优于强制改写（Cvjeticanin）。现在 `searchKnowledgeBase` 的 description 已经教模型在没找到时换 2 到 3 种说法。
- **LLM 路由 / 多索引选择**（LlamaIndex 的 auto_routed 那一类）：本项目只有一个索引，按平台和标签缩小范围已经是工具参数。
- **摘要式 compaction**：Chat 会话短，tool result clearing 加 `trimMessages` 就够用了。摘要还要多一次 LLM 调用。
- **shell / 文件系统式检索工具、fine-tune 检索模型**：不适用于浏览器扩展，也不适用于用户自带 key 的场景。

## §3 提议（触及对外契约或需要迁移，待用户决定）

- **P1 给 `getItemContent` 加边界。** 一小时的转录稿可能有几万字，现在全文直接进上下文。建议加 `offset` / `max_chars` 两个输入，输出追加 `total_chars`、`truncated`、`next_offset`，截断时附一句 `hint`（`listTags` 已有先例）。
  - 输出加字段就要改 SKILL.md 和 npm README，相当于一次 CLI 发版。
  - 默认截不截断也要用户定：一旦默认截断，已发布 CLI 的 `content` 命令也会拿到截断后的正文。
- **P2 给 chunk 加上下文头，并补上标题臂。** 写入索引前，在 chunk 前面拼上「标题 / 作者 / 平台」，嵌入和分词两侧都要拼（对应 Turnbull 说的「内容要写明自己讲什么」）。没有正文的收藏项另建标题索引。
  - 两者都要迁移加回填，或者全量重嵌，会消耗用户的 embedding 额度。
  - 也会动到 `lib/embedding` 的索引侧，按 `lib/chat/CLAUDE.md`，索引侧和查询侧必须走同一个分词函数。
- **P3 reranker。** Cvjeticanin 那篇（只读过摘要和高亮）的结果是，显式重排在「挑出最该看的几条」这件事上优于让 agent 自己多轮重查。可选方案：
  - 方案 a：在 `searchKnowledgeBase` 里对融合后的 top-N 做一次 LLM listwise 重排。这条路径也会跑进 Agent Bridge 的 SW，而且每次检索都多一次 LLM 调用。
  - 方案 b：新增一个 rerank provider 设置（如 Cohere / Jina / Voyage 的 rerank 接口）。这要新加一个设置，按 `config.ts` 的原则先问用户。
- **P4 评测集。** 用一个真实的收藏库，写 30 到 50 条有标准答案的问题，标出期望命中的 `item_id`。按 Anthropic 的建议，同时记录工具调用次数和 token 数。没有它，上面每一条改动都无法量化。
- **P5 语义臂因维度漂移降级时，把原因告诉模型。** 这是 `lib/chat/CLAUDE.md` 已知缺口里的那一条，需要给 `searchKnowledgeBase` 追加字段，同样是一次 CLI 发版。

## §4 验证

- `tsc --noEmit` 通过；`pnpm -r compile`（`packages/favbase`）通过。
- vitest 全量 262 个文件、2614 条用例全部通过。新增的用例：
  - `lib/chat/agent.test.ts`：用 `MockLanguageModelV3` 模拟一个一直想检索的模型。OpenAI、Google 在第 8 步被强制作答；Anthropic、DeepSeek（OpenAI-compatible）和 custom 在最后一步仍保留 tools，只收到提示。
  - `history.test.ts`：`pruneEarlierToolCalls` 成对删除更早轮次的工具调用及其 reasoning，保留上一轮的，保留所有回答文本，不修改输入。
  - `conversation-runtime.test.ts`：停在 tool call 上的空回复报 `noAnswer`，其他空回复报 `generic`；喂给模型的消息被裁剪，持久化的仍是全量。
  - `tools.test.ts`：四条检索策略逐条守卫。
- `pnpm build` 加 bundle contract 通过：Background 图不变，仍是 14 个模块。
- 一个独立审核子代理审过 diff，发现两个高危问题和两个中等问题（Stop 被误报成错误；裁剪会破坏 OpenAI Responses 的 reasoning 配对；带开场白的截断不报错；`none` 发给不支持的 compatible 后端），都已按上文修复并补了测试。
- **没验证**：
  - 没有用真实 LLM 跑过，模型是否照新规则拆分查询、停止重查，没有测量。
  - Anthropic 拒绝「历史含 tool_use 却没有 tools」的请求，这一点来自对该 API 的已知行为，本次没有实际发请求复现。
