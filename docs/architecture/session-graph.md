# 会话树的分支图

会话树面板（`/tree`、命令面板「会话树」、用户消息上的回退图标）有两个视图：**列表**（默认，键盘 / 读屏走它）和**分支图**。
分支图把会话按 git 提交图的方式画出来：一列一轮，一条分支一条 lane，分叉是斜出去的直线，点节点和点列表行一样（回到那条消息之前）。
列表、标签、搜索、回溯、分叉的语义见 [session-tree.md](session-tree.md)；这里写分支图怎么算、怎么画，以及右上角 workflow 入口的显示条件。

## 数据流

```
getSessionTree(taskId)            IPC，只读会话文件（session-tree.md「设计」）
  └ SessionTreeNode[]             user / compaction / branch_summary，先序
layoutSessionBranch(nodes, collapsed)   纯函数，src/shared/session-branch-layout.ts
  └ SessionBranchLayout { nodes, edges, width, height, visible, total }
      └ <SessionBranchGraph>     React Flow（@xyflow/react，和 workflow 面板同一套）
```

布局放在 `src/shared/` 是为了单测直接 import（渲染进程的文件要进 `tsconfig.node.json` 才能被测，和 `session-tree-view.ts` 一个理由）。

**只画用户消息**。压缩点、分支摘要在列表里看：图里它们是噪声，而它们的子节点挂在"最近的上一条用户消息"下面（`userParent`，跳过中间的非用户节点，带防环），所以脉络不会断。
副作用只有一处：`summarized.jsonl` 里摘要和 BETA 是兄弟，图上 BETA 就是一条直线（不显示成两个分支）。

## 布局

- **轮次**（`turn`）：用户消息在会话文件里的序号（1 起）。收起分支也**不变**，圆圈里就是这个号。
- **x**：画出来的节点按文件先序排，`x = 14 + 序号 * 172`（`branchStepX`，比节点宽 148 多留 24 给连线）。
  收起一个分叉点后时间轴**重新排**（不留空）；被收起的节点在 `collapsed` 集合里，子孙全部不画。
- **lane（y）**：根在 0；每个分叉点里**当前分支的孩子排第一**、接父节点的 lane（主线是直线），其余孩子、另外的根各开一条新 lane
  （`lane = max + 1`，不回收：同一份数据每次画出来都一样）。lane 多了图就高，靠 React Flow 的缩放 / 平移看。
- **颜色**：`lane % 6` 取 `--chart-1…--chart-6`（和助手画的图同一组系列色）；节点圆圈、连线同一个颜色。
- **摘要**：消息文字折成一行，中文按 1 个字、其他按半个字算，超过 5 个字截断加 `…`（`sessionBranchSummary`）。只有图片的消息是空串，节点上显示本地化的"（图片）"。
- **画布大小**：`width / height` 按最后一列、最后一条 lane 加留白算（`branchPad = 14`），测试里断言。

收起：`collapsed` 里只认**有 ≥2 个用户消息子分支**的节点（单线的节点点了没用），每个收起的节点记 `hidden` = 藏了几条，节点按钮上写 `+N`。

## 交互

| 操作 | 行为 |
|---|---|
| 左键点节点 | 和列表里点一行一样：`branchTask` 回到那条消息之前（勾了"摘要被放弃的分支"就带摘要），面板关掉、文字进输入框 |
| 悬停节点 | 只更新提示行"N 轮会离开当前对话"（`discardedTurns`），**不改节点数据**（见下面"坑"） |
| 右键节点 | Studio 的 `Menu`：从这里分叉、标签（切回列表就地编辑）、回到这条消息之前、收起 / 展开（有子分支时）、复制条目 ID |
| 分叉点右侧的小按钮 | 收起 / 展开这条分支（`aria-label` 是"收起这条分支 / 展开这条分支"） |
| 搜索框 | 不匹配的节点淡化（`data-match="false"`），不隐藏：分支形状还在。列表里仍然是直接过滤行 |
| 方向键 / Home / End | 在图里按画出来的顺序移动选中（收起的分支跳过），Enter / Shift+Enter / Shift+L 同列表 |
| 滚轮 / 拖拽 | React Flow 自己的缩放 / 平移，不抢按键（`nodesFocusable={false}`，读屏走列表） |

标签是在列表行里就地编辑的，所以从分支图点"标签"会先切回列表、选中那一条（搜索把它过滤掉时先清搜索）。

右键菜单也挂在列表行上（同一条路径），列表里的压缩点 / 摘要节点：分叉和回溯灰显并写明原因，标签照常。

## React Flow 的坑（都在这条路上踩过）

- **节点里的按钮要 `nodrag nopan`**：不加的话按下被当成拖拽 / 平移，`click` 不触发（收起按钮点了没反应）。
- **悬停不能重建节点**：`onNodeMouseEnter` 如果改的是节点数据（比如把 `active` 写进 node.data），React Flow 会在 mousedown 和
  mouseup 之间换掉节点元素，`click` 的 target 变成 pane，节点点不动。所以悬停状态只喂提示行，节点数据里只有方向键 / 点击的选中；
  `toggleCollapse` 也 `useCallback` 了（回调身份变了整张图的节点数组会重建）。
- **`data-clip`**：`.tree-graph` 上标了 `data-clip`（`test/e2e/clip-watch.ts` 的豁免）。React Flow 的 viewport 按平移 / 缩放裁掉画面外的内容，
  那是它的语义，不是内容被吃掉。
- `fitView` 在节点成员或 lane 变化时重跑（`AutoFit` 的 signature 是 `entryId:lane` 列表），搜索、选中不挪镜头。

## 右上角的 workflow 入口

`src/main/workflows/plugin-status.ts`：读 omp 自己的插件登记文件（只读，[omp-boundaries.md](omp-boundaries.md)「和终端版共用，只读可以」），
装了**并启用** `omp-dynamic-workflows` 才让 `WorkflowsToggle` 出现（没装时面板永远是空的）：

- 用户范围 `<home>/<PI_CONFIG_DIR 或 .omp>/plugins/`，项目范围 `<任务 cwd>/<同名目录>/plugins/`；
- 两个文件：`omp-plugins.lock.json`（npm / link 装的，`plugins.<包名>`）和 `installed_plugins.json`（市场装的，键是 `name@marketplace`）；
- 名字归一：`@scope/name`、`name@marketplace`、`name` 都认；`enabled: false` 不算；文件不存在、坏 JSON、格式变了都当没装，不抛错、不拦启动。

IPC `workflowsAvailable(taskId)`（`ipc/plugin-handlers.ts`，只读文件、不拉起进程、不调 CLI），渲染进程按任务缓存一次（`workflows-store.ts` 的
`useWorkflowsAvailable`）。e2e 里靠 `PI_CONFIG_DIR` 指到临时目录来装 / 不装（`test/e2e/tsp.e2e.ts` 的 `workflowPluginEnv`，
`test/e2e/session-tree.e2e.ts` 的分支图用例反过来断言按钮不出现）。

## 测试

- 单测 `test/session-branch-layout.test.ts`：直线 / 分叉的 lane 和坐标、当前分支占主线、跳过压缩点和摘要、收起 / 展开、单子分支收起无效、
  多分叉和第二个根、父链成环不死循环、空树、画布大小、摘要截断（中英文、空白、空消息）。树用真实会话文件（`fixtures/omp-session`）加合成节点。
- 单测 `test/workflow-plugin-status.test.ts`：两种登记文件的形状、`enabled: false`、scoped / 市场键、坏 JSON、用户范围和项目范围、`PI_CONFIG_DIR`。
- e2e `test/e2e/session-tree.e2e.ts`「分支图：…」：列表默认、切分支图、3 个节点 2 条线、轮次、收起后只剩 1 个节点且按钮写 `+2`、展开、
  搜索淡化、滚轮缩放、右键菜单的项、点节点回溯且文字进输入框；同一用例顺带断言没装插件时 `topbar-workflows` 不存在。
- e2e `test/e2e/tsp.e2e.ts` 的两条 "dynamic workflow 面板" 用例自己写插件登记（`workflowPluginEnv`），所以任何机器上按钮都在。
