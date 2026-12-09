# 43 Chat 页对照 minimals.cc 现代化，加论文式引用（2026-12-09）

> 状态：**已落地**，已合入 `main`。范围由用户确认（2026-12-09）：参考 minimals.cc/dashboard/chat 改造 `app.html#/chat`；回答要「像论文一样有引用」。
>
> 对照源：用户提供的 Minimal 授权源码 `minimal-vite-ts-main.zip`，解压在仓库外的 `~/refs/minimal/`，**不进版本库**。根 `CLAUDE.md` 里的 `$MIN` 是另一台 Windows 机器的路径，这台 Mac 上没有。

## §1 决策

- **D1 页面标题移出卡片。** 跟 Minimal 一样，h1 在卡片上方（共享 `SectionTitleBar`），卡片 header 只写当前会话：助手头像、会话标题、在 Minimal 显示在线状态的位置放模型名。卡片 `section` 改成 `aria-label`，因为 `SectionTitleBar` 的 h1 没有 id。
- **D2 会话栏照 Minimal 的结构。** 顶行放图标操作（折叠、新对话；Drawer 里多一个关闭），下面是搜索框，再下面是会话行。搜索在内存里按标题过滤：Minimal 的搜索是找联系人，Favbase 没有联系人。会话行第二行显示相对时间（`formatRelativeTime`），精确时间放在 `title` 上：会话摘要里没有最后一条消息的预览。
- **D3 删除按钮平时隐藏。** 悬停或行内有焦点时才显示；没有 hover 的设备（触屏，即 `< lg` 的 Drawer）一直显示。悬停底色和激活态的 8% 洗底挪到整行 `li` 上，否则在隐藏的删除按钮处会断开。
- **D4 消息照 Minimal 的 incoming / outgoing 几何。** 助手回答加 32px 头像和名字那一行，仍然不进气泡（docs/25 Step 9 的用户决定不变）。回答下方的操作行只有「复制」，悬停时显示。等待首个 token 时显示三点跳动，用纯 CSS keyframes，减弱动效时不动。
- **D5 空状态。** 按时段问候，接 `chat.emptyHint`，再加三条点了就原样发送的示例问题（找内容、看标签、按主题归纳）。插画仍用 Favbase 图标：Minimal 的 chat 插画是授权素材，仓库公开发布，不能带进来。
- **D6 未配置 LLM。** 原来是一条裸的 info Alert，现在是居中的 `EmptyContent`，带一个跳到 `settingsPath('ai/llm')` 的主按钮。
- **D7 输入栏。** 保持 Minimal 那种扁平的 56px 栏。发送和停止改成圆形图标按钮，实现上是 `Button` 而不是 `IconButton`，这样主题的 contained / soft 皮肤和对比度修正原样生效。键盘约定不变。
- **D8 论文式引用。** 模型在句末写 `[cite:<item_id>]`，UI 把它解析成编号上标 `[n]`，回答末尾附编号的「参考来源」。
  - 用 `item_id` 而不是模型自己编的序号，因为序号会和列表对不上。`searchKnowledgeBase` 的输出也不用改：它是 Agent Bridge 和已发布 CLI 共用的契约。
  - 语法只有一份，在 `lib/chat/citations.ts`：提示词插值它，UI 用它解析。
  - 解析时查找的范围是整个会话到这一轮为止的所有来源，不只是本轮。追问可能只调 `getItemContent`，不再检索。
  - 无法解析的标记一律丢弃，不渲染成链接，包括未知 id、匹配到多个来源的前缀和过短的前缀。代码里的标记保持原样。
  - 引用过的来源编号列出；检索到但没引用的，收在「另外检索到 N 条」折叠里。一条都没引用时（模型没照规则写，或旧会话），按原来的方式把检索结果全部列出，不编号。
  - RRF `score` 不再显示：它只能给一次检索的结果排序，对读者没有意义。
  - 复制回答时，标记换成 `[n]`，并在末尾附上带链接的参考列表。
  - `ConversationRuntimeSnapshot` 新增 `streamingSources`，所以上标在流式输出过程中就会出现。参考列表等回答结束后才显示，避免边流边跳。

## §2 否决

- 不加 Minimal 的通话、视频、详情面板按钮，不加账号头像菜单，不加在线状态徽标，不加附件、表情、麦克风按钮：这些都没有对应的功能，按钮不能是摆设。
- header 不加会话操作菜单（docs/25 Step 9 勘误 E-2 仍然成立）。
- 断点不改，仍是 `lg`；激活色不改，仍是 8% 主色洗底，不用 Minimal 的 `action.selected`。
- 引用编号不让模型来定，见 D8。

## §3 验证

- 根目录 `tsc --noEmit` 与 `packages/favbase` 的 `compile` 通过；根目录全量 vitest（261 个文件）与 `packages/favbase` 的 `test`（263 例）通过；`wxt build` 加 bundle contract 通过（Background 图不变：14 个模块）。
- 真实扩展：BrowserOS 里加载的就是本仓库的 `.output/chrome-mv3`（unpacked）。用 CDP 开一个自己的标签页，加载前注入 `Page.addScriptToEvaluateOnNewDocument`，只在这个标签页内改写 `chrome.storage.local.get` 返回的 settings，把 provider 指到本地一次性的 OpenAI 兼容 mock。不写用户设置，测试会话事后删除。
  - 实际看过的状态：空状态、示例问题、三点等待、工具状态、流式输出、完成后的回答、会话行悬停、复制按钮悬停、角标、角标悬停提示、参考来源、折叠项。还验证了伪造的 id 被丢弃、代码块里的标记原样保留、切走再切回后（从持久化的 `modelMessages` 重建）编号和列表与实时渲染一致。
  - 未配置状态在不注入的普通标签页里看过，这是这台机器的真实状态。
  - mock 只收到两次 chat 请求。`local:tagging-budget-ledger` 仍是 `{}`，说明注入的标签页没有触发打标签。
- **没验证**：390px 宽度和暗色模式没有截图，Drawer 的视觉只有测试覆盖；用真实模型时它是否照写引用标记，没有用真实 LLM 测过。

## §4 已知缺口

- 引用质量取决于模型是否遵守规则。不遵守时退回到不编号的来源列表，界面不会坏，但也没有角标。
- 相对时间不会自己刷新，组件重渲染时才更新。
- 主动停止的一轮只持久化草稿，不含它的 tool 结果（`conversation-runtime.ts` 的 stop 分支）。重载或切走再切回后，这一轮的角标和参考来源会消失，标记被当作解析不到的丢弃。
- 英文里紧跟 ASCII `!` 的引用会被 markdown 读成图片语法，`chat-markdown.tsx` 的 `img` 覆盖把它还原成 `!` 加角标。
