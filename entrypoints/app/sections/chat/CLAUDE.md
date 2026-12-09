# sections/chat

app.html 一级 Chat 页面：对话式知识库助手（Agentic RAG）。外壳是 Minimal 的 chat 卡片（会话 rail + header + 消息区）；agent 循环、检索与会话持久化在 `lib/chat/`（见 `lib/chat/CLAUDE.md`）。

## 约束

- 只读纪律：检索工具对知识库表只 SELECT；chat 唯一的写入是 `lib/chat/history.ts` 落自有表 `chat_conversations`，不碰任何知识库表。
- header 没有会话操作菜单：runtime 没有重命名能力，删除已在每个会话行上。别照 Minimal 补一个 `CustomPopover` 菜单。
- 不照 Minimal 补通话 / 视频 / 详情面板按钮、账号头像菜单、在线徽标、附件 / 表情 / 麦克风：都没有对应功能（docs/43 §2）。header 第二行放模型名，占的是 Minimal 在线状态的位置。
- 卡片高度由 `chat-view.tsx` 显式给（`100dvh` 减 header），不能照 Minimal 只写 `flex: 1 1 0`：dashboard main 不是受限高度的 flex 列。
- 上面那两档 header 高度必须按 `DASHBOARD_LAYOUT_QUERY` 切换，不写字面量断点：它与 dashboard Header 是同一个常量，写字面量会在两者之间漏出一段宽度。
- 会话 rail 保持 `minHeight: 0` + `flex: '1 1 auto'` 且无底色（同 Minimal）：缺了 flex，rail 只有内容那么高，会话多了也不滚。
- `< lg` 的历史 Drawer 持有退出焦点契约（`.trellis/spec/frontend/ui-design-system.md` §12）：显式 refs + `disableRestoreFocus` + 退出时 blur 后代 + transition `onExited` 归还 trigger；禁止手改 `aria-hidden` / `inert`。
- Drawer 的 paper 不加 `left` 偏移：它存在的宽度里没有 dashboard rail。
- 会话行的删除 `IconButton` 与 `ListItemButton` 是同级，不得嵌套；头像首字按码点切，不按 UTF-16 单元。
- 激活会话行用 8% 主色洗底而不是 Minimal 的 `action.selected`，是刻意偏离（docs/25 Step 9）。洗底和 hover 底色画在 `li` 上：画在 `ListItemButton` 上，会在隐藏的删除按钮处断开。
- 会话行的删除和回答的复制平时 `opacity: 0`，hover / `focus-within` 时显示，`(hover: none)` 下一直显示：只写 opacity 0，触屏的 Drawer 就删不了会话。
- 会话搜索只在内存里按标题过滤；栏折叠时搜索框隐藏，列表不过滤。
- composer 是 `minHeight` 不是固定 `height`（多行输入会撑高），发送/停止按钮留在行内。它们是圆形 `Button` 而不是 `IconButton`，好继承主题 contained / soft 皮肤的对比度修正；名字只靠 `aria-label`。
- composer 键盘契约：Enter 发送 / Shift+Enter 换行 / Ctrl·⌘+Enter 插入换行 / IME composing 期间的 Enter 不发送。
- `chat-markdown.tsx` 不启用 `rehype-raw`：模型输出里的原始 HTML 一律转义，这是 XSS 防线。
- 子组件各自 `useTranslation()`，不从父组件透传 `t`；文案在 `chat.*` 命名空间。
- 页面 h1 是卡片上方的共享 `SectionTitleBar`（同 Minimal），全页唯一；卡片 `section` 用 `aria-label` 命名。`chat-view.tsx` 从叶文件 `components/collection/section-title-bar` import：走 barrel 会把 library-gate 的 storage 拖进来，`chat-view.test.tsx` 直接红。
- 空状态与未配置状态的插画是 Favbase 图标：Minimal 的 chat 插画是授权素材，不进公开仓库。
- 等待首个 token 的三点跳动用 CSS keyframes（app.html 不许 import `motion`），减弱动效时静止。
- `chat-view.test.tsx` 锁结构契约（单 h1、nav / log / composer 三分及各自的 `data-slot`、Drawer 焦点、键盘/IME、rail 折叠）：改选择器要连着改断言，不许删用例。
- `data-slot="chat-header"` 还被 `docs/ui-baseline/app-runtime-check.mjs` 用来找历史触发按钮，改它要同步那处选择器。

### 气泡规则

- 用户提问吃 Minimal 气泡（`maxWidth 320` + 16% 主色洗底），永远是 plain text。
- 助手回答吃 Minimal incoming 的头像与名字行，但不进气泡：铺满 `CHAT_READING_WIDTH` 阅读轨道，无底色无边框（用户决定，docs/25 Step 9）。别改回 Minimal 的 320px + `background.neutral`：markdown 表格与代码块放不进 320px，且 `chat-markdown` 的 `code` / `pre` 本来就画在 `background.neutral` 上，再铺一层会把代码块吃掉。
- 流式草稿与已完成回答走同一条渲染路径，都经 `ChatMarkdown`。

### 工具四态

- `ToolActivity.phase` 四态是 `input-streaming` / `input-available` / `output-available` / `output-error`，由 `lib/chat/conversation-runtime.ts` 从 `fullStream` 事件映射。
- 选文案只在 `chat-message-item.tsx` 的 `activityLabel` 一处（`chat.tool*` 键）；渲染必须是 `role="status"` 的 live region（`data-slot="tool-activity"`）。

### 引用（docs/43 D8）

- 标记语法与解析器只在 `lib/chat/citations.ts` 一处；编号由解析器按首次引用定，不让模型定。
- 解析池是会话到本轮为止的全部来源（`chat-message-list.tsx` 的 `pools`），不是本轮的：只调 `getItemContent` 的追问也要能引用。
- 解析不到的标记丢弃，绝不渲染成链接；`#fb-cite-<n>` 只是解析器交给 markdown `a` 覆盖的暗号，任何元素都不得把它当 `href`（hash router 下片段链接就是路由）。
- `ChatMarkdown` 的 components 保持模块级，引用经 `ChatCitationContext` 传入：每个回答各建一套 components，流式时每个 token 都会把整段回答重挂载。
- 参考来源：引用到的编号列出，没引用的收进折叠；一条都没引用时退回不编号的全量列表。不显示 RRF `score`。
- 复制回答复制的是解析后的文本加参考列表，不是带 `[cite:uuid]` 的原文。

### 来源跳转策略

- 参考来源的行与行内角标一律在新标签打开条目的原始 `url`：没有任何平台有条目级内部路由（`/collections/bilibili/:mediaId`、`/collections/bookmarks/:folderId` 是夹路由），检索工具也只给出 `url`。

## 坑

- happy-dom 的 `Node.contains()` 对 `<form>` 的后代一律返回 `false`；composer 的包含关系只能用后代选择器断言。
