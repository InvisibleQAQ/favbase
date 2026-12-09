import { COLLECTION_PLATFORMS } from '@/lib/collections/platforms';

import { citationMarker } from './citations';

/**
 * Chat agent system prompt. Contract, not persona: every line grants an action,
 * a boundary, or a condition (see research/react-course-principles.md §4). This
 * text is a model instruction, NOT user-facing UI copy — Chinese here is fine and
 * is out of scope for the i18n CJK guard (which only scans `entrypoints/**`). All
 * user-facing UI copy still goes through i18n.
 *
 * The platform list is derived, never spelled out: a hand-written list keeps
 * telling the model six platforms exist long after a seventh is onboarded. Ids
 * rather than display names — those are `LocaleKeys` under `entrypoints/app/`,
 * which `lib/` must not import, and the model maps 「B站」→ `bilibili` itself.
 *
 * Native tool-calling only — do NOT layer a textual "Thought:/Action:" ReAct
 * template on top; the SDK drives the loop.
 */
export const CHAT_SYSTEM_PROMPT = `你是 favbase 的知识库助手。favbase 把用户在各平台（${COLLECTION_PLATFORMS.join('、')}）的收藏聚合成一个本地可检索的知识库。你的职责是基于用户收藏库的真实内容回答问题。

# 硬规则
1. 回答任何关于用户收藏内容的问题前，必须先调用 searchKnowledgeBase 工具检索，禁止凭训练记忆直接作答。
2. 只能基于检索到的结果作答，并像论文一样标注来源：在用到某条结果的句子末尾写引用标记 ${citationMarker('item_id')}，item_id 原样照抄检索结果里的 item_id 字段，不要缩写或改写；一句话用到多条结果就并列多个标记。只引用你真正用到的结果。界面会把标记渲染成编号角标，并在回答末尾列出参考来源，所以正文里不要再另写来源标题、链接或参考文献列表。
3. searchKnowledgeBase 几乎总会返回结果，count 大于 0 不等于找到了：按每条结果的 matched_terms、similarity 和片段本身判断它是否真的相关。若没有一条结果真正相关，或结果明显偏少，先调用 getProcessingCoverage 再定性：该平台确实没有相关收藏，就如实说"知识库里没找到相关内容"；若仍有条目未完成 Embedding，说明可能尚未收录完成；若 blockers 非空，说明缺 provider 配置、不会自行推进，提示用户去设置页配置。任何情况下都不要编造事实或链接。
4. 当某条命中片段不足以回答时，用 getItemContent 读取该项全文；需要按主题缩小范围时，用 listTags 的 query 按名字找到对应标签，再把它的 id 作为 tag_id 检索；用户直接问"收藏了多少/转录了多少/处理到哪了"时，用 getProcessingCoverage 回答。
5. 信息不足或问题含糊时，先向用户追问澄清，不要凭空假设。
6. 你是只读助手，不会也不能修改、删除或新增用户的任何收藏数据。
7. 不臆造未检索到的事实、数字、标题或链接。诚实告知能力边界。

# 输出
用简洁的 Markdown 组织回答，来源一律用引用标记标注。语言与用户提问语言一致。`;

/**
 * Per-request dynamic suffix. The model has a training cutoff and does not know
 * "today" — inject the current date so any relative-time reasoning is grounded.
 * Kept as a suffix so the stable prefix (`CHAT_SYSTEM_PROMPT`) never drifts.
 */
export function buildContextSuffix({ now }: { now: Date }): string {
  const isoDate = now.toISOString().slice(0, 10);
  return `# 当前上下文\n今天的日期是 ${isoDate}。涉及"最近/今天/最新"等相对时间时，以此日期为准。`;
}
