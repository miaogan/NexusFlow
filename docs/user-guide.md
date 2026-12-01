# NexusFlow 用户使用指南

本指南面向使用 NexusFlow 控制台和 API 的业务与集成人员，覆盖从导入示例数据到日常使用的完整流程。

- 首次使用建议先看 [快速上手](./quickstart.md)
- 全部文档索引见 [文档中心](./README.md)
- 部署与运维细节见 [deployment.md](./deployment.md)
- 系统设计见 [architecture.md](./architecture.md)
- 开发者命令与实现边界见 [README](../README.md)

## 1. 启动与登录

### 1.1 本地 Docker Compose

```bash
cp .env.example .env          # 首次：按需填写 LLM / Embedding / MinerU 配置
make up                       # 构建并启动全部服务
```

默认端口（以 `.env` 为准）：

| 服务 | 地址 |
| --- | --- |
| 控制台 | http://127.0.0.1:8088 |
| Gateway API | http://127.0.0.1:${GATEWAY_PUBLISH_PORT:-8080}（示例 `.env` 为 18080） |
| Workflow Engine | http://127.0.0.1:8081 |
| Agent Hub | http://127.0.0.1:8001 |
| LlamaIndex 检索 | http://127.0.0.1:8000 |
| Qdrant | http://127.0.0.1:6333 |
| PostgreSQL | 127.0.0.1:${POSTGRES_PUBLISH_PORT:-5432} |

首次启动会写入种子管理员：`admin / admin123`（可用 `SEED_ADMIN_*` 覆盖）。打开控制台会自动跳转登录页，登录后可看到“概览 / 文件管理 / 任务中心 / 检索测试 / 智能问答”等菜单；管理类菜单按权限动态显示。

未登录时可点“以匿名身份浏览”（需 `ALLOW_ANONYMOUS=true`）。匿名身份仅能检索与问答，不能上传、管理或查看审计。

### 1.2 打开可选能力（示例数据与审批演示会用到）

以下开关默认关闭，写入 `.env` 后重新 `make up` 生效：

```dotenv
# 工作流：Agent 节点与人工审批
WORKFLOW_AGENT_NODE=true
HITL_ENABLED=true

# Agent Hub：工具调用、MCP、HITL、工作流工具
AGENT_HUB_TOOLS_ENABLED=true
AGENT_HUB_REASONING_ENABLED=true
AGENT_HUB_MCP_ENABLED=true
AGENT_HUB_HITL_ENABLED=true
AGENT_HUB_WORKFLOW_ENABLED=true
AGENT_HUB_MCP_SESSION_DRIVER=postgres
RAG_PII_ENABLED=true

# LightRAG 图谱增强（Embedding 维度必须与模型一致）
LLAMAINDEX_LIGHTRAG_ENABLED=true
LLAMAINDEX_LIGHTRAG_STORAGE_DRIVER=postgres
LLAMAINDEX_LIGHTRAG_GRAPH_STORAGE=PGTableGraphStorage
LLAMAINDEX_LIGHTRAG_EMBEDDING_DIM=1024
```

> LightRAG 需要 OpenAI 兼容的 `LLAMAINDEX_LLM_*`；图谱写入与查询在服务内串行执行，避免共享数据库连接池并发问题。

## 2. 导入示例数据

```bash
python scripts/seed_demo_data.py
```

脚本使用标准库，默认连接 `.env` 中的 Gateway 端口与管理员账号，执行以下操作（幂等，可重复运行）：

1. 创建知识库 **示例知识库**，并上传 `examples/demo/docs/*.md` 三篇文档（产品概览、检索链路、API 与运维）。
2. 等待解析与索引完成（文本文件走直通解析，无需 MinerU）。
3. 创建演示账号并授权该知识库：
   - `demo-viewer / Demo@12345` → 只读（`kb:viewer`）
   - `demo-editor / Demo@12345` → 可编辑（`kb:editor`）
4. 签发 API Key `demo-openai`（明文只显示一次）。
5. 执行一次混合检索与一次问答，验证链路可用。

常用参数：

```bash
python scripts/seed_demo_data.py --skip-users --skip-api-key   # 只导入文档
python scripts/seed_demo_data.py --password 'ChangeMe123' --kb-name '演示库'
```

清理示例数据：在“文件管理”中删除示例文档（会级联清理对象存储、向量与 LightRAG 状态），再删除知识库。注意：**删除知识库本身不会自动删除其历史文档**，请先删文档。

导入后可以尝试这些问题：

- NexusFlow 的混合检索包含哪些召回路由？
- LightRAG 在什么情况下替代内置图？
- 删除文档时会清理哪些数据？
- API Key 被吊销后多久生效？

### 2.1 全流程验证（带证据）

```bash
python scripts/e2e_demo.py --output docs/e2e-evidence.md
```

脚本会新建一个验证知识库并上传带唯一标记的 PDF，依次验证：MinerU 解析与 `layout.json`、Qdrant 向量维度、vector / bm25 / graph 三路召回、Gateway 混合检索、RAG 问答引用、循环子运行、人工审批恢复与重复决策 `409`、MCP 初始化与工具列表。执行后会把真实任务 ID、召回数量与回答摘录写入 `docs/e2e-evidence.md`，可随每次发版重新生成。

## 3. 控制台使用

### 3.1 知识库与文件

- 顶部知识库切换器决定当前页面操作的命名空间；列表与检索都按当前知识库过滤。
- “文件管理”支持上传 PDF、Word、Markdown、文本、CSV 与 XLSX。表格文件由 processing-worker 本地转成 Markdown 表格（XLSX 每个 Sheet 一个二级标题），再进入统一切块与索引。上传后任务进入“任务中心”，状态为 `PENDING → PARSING → INDEXING → COMPLETED`。
- 完成解析后，任务详情可以读取 MinerU 生成的布局 JSON（`layout.json`）与抽取图片；这些产物通过 `/v1/media` 受控读取。
- “重建索引”使用已保存的 Markdown 重新切块与向量化，不需要重新解析原文件。
- 上传前可在「处理工作流」中选择一条**分类为 `ingest`**、已发布且包含 `parse`/`index` 节点的工作流，由它接管本次文件的解析与索引；不选则使用默认流水线。
- 文件列表的「处理工作流」列会记录每个任务实际使用的流水线；未使用工作流的任务显示“默认流水线”。
- “删除”会级联清理对象存储、Markdown/布局产物、向量与 LightRAG 文档状态。
- 删除工作流时，如果已有文档由它向量化，系统会返回关联任务数量并询问是否同时删除这些文件及其向量/索引数据；确认后执行级联清理，取消则保留数据且不删除工作流。

权限：平台 `viewer` 可以查看和检索；上传/删除需要 `editor` 或对应知识库的 `kb:editor` / `kb:admin`。

### 3.2 检索测试

- 展开“检索参数”可选择召回路由（向量 / BM25 / 图谱）、每路 `top_k`、最终 `TopN` 与重排模型（留空不重排）后执行检索；图谱路由来自 LightRAG。
- 结果会显示融合后的片段与元数据；`meta.retriever=lightrag` 表示该片段来自 LightRAG 图谱路由。
- 对结果点赞/点踩会写入反馈，用于后续排序惩罚与评测。
- 空知识库检索返回 `200` 与空结果，不视为故障。

### 3.3 智能问答

- 支持多轮对话，回答中的 `[n]` 标记点击后会在右侧「知识来源」面板定位并高亮对应片段；来源卡片展示文件名、标题路径、得分、正文与解析图片。
- **重新问答 / 回退本轮**：悬停任一用户消息会显示两个操作。
  - **从本轮重新问答**：先弹出选择——`新建对话重问`（把本轮之前的上下文复制到新会话，原对话保持不变）或 `覆盖本次对话`（删除本轮及之后的对话与子 Agent 产物后重新生成）。
  - **回退本轮**：删除本轮及之后的内容并把问题放回输入框；两步确认（点一次变成「确认回退？」，4 秒内再点一次才执行）。回退会同步清理对应的子 Agent 运行记录，并在摘要覆盖了被删消息时丢弃摘要。
- 页头提供「对话 / 轨迹 / 上下文」三段标签（互斥）：
  - **对话**：默认视图，关闭轨迹坞与统计侧栏。
  - **轨迹**：在页面最底部展开运行轨迹坞（横跨会话列表与对话区，默认约 30% 视口高度、150px 起，可拖动上沿调整高度、双击复原，工具栏 ⤢ 一键最大化、× 关闭）。
  - **上下文**：关闭轨迹坞，在右侧打开上下文统计侧栏。
- 运行轨迹坞内容：
  - **轨迹 / 调试 二选一**：工具栏左侧分段切换。`轨迹` 是时间轴 + 事件表；`调试` 是运行拓扑 + 三条执行泳道 + 步骤回放条，首次进入会自动最大化坞高度。
  - **三泳道时间概览**（轨迹视图）：44px 高，按「输入 / 模型 / 工具」三条泳道绘制 6px 时间条；模型条区分首 token 与解码，工具条覆盖检索与工具调用，并绘制轮次分隔线。支持拖动框选区间筛选、滚轮缩放、右键重置与 Esc 清除。
  - **步骤回放**（调试视图）：底部 `STEP n / N` 显示当前步骤，`⏮` 回到第一步、`▶` 自动逐步播放、`⏭` 跳到末步，拖拽滑块可任意定位。回放到某一步时：运行图里未执行的节点变灰标「未执行」，当前节点高亮标「执行中…」，已走过的连线变绿、当前连线变琥珀色；下方泳道只绘制到游标的执行块，并带一条游标竖线。子 Agent 的内部循环也计入回放序列：游标会依次走进每轮步骤，逐格点亮内部节点并高亮循环框，子 Agent 主节点显示「子 Agent 循环中…」，底部显示如「demo.chart · 分析数据」。点击图中节点会把游标跳到该步骤并打开详情，点击泳道色块也会跳到对应步骤。
  - **右侧检查器**（调试视图）：固定显示四个区块——当前步骤（类型/状态/耗时/token）、运行状态（消息、步骤、工具调用、检索片段、子 Agent、累计 tokens，本步变化用琥珀色高亮）、节点详情（选中节点的输入输出摘要）、检查点（每轮提问/回答与每个子 Agent 的起点，点击即可跳转，相当于时间旅行）。
  - **紧凑事件表**：双列（事件列 + 内容列）、30px 行高的按轮次记录表，包含轮次行、消息/步骤/工具分组行与 U/A/S/T 类型标签，可收起轮次或收起调用（折叠为摘要行）；支持搜索过滤与时间轴联动，筛选无结果时显示空态提示。
  - **快速定位**：工具栏「跳转轮次」下拉直接跳到某一轮（多轮会话时出现），「全部类型」下拉可只看步骤 / 工具 / 失败记录。
  - **记录详情浮层**：点击记录在面板右侧浮出详情，标题栏直接给出状态、耗时、token 与请求号，减少来回切标签；按记录类型提供概述、回答/参数、结果、计时、用量、引用等标签页。
  - **子 Agent 目录**：页头显示「子 Agent N」，展开可查看本会话全部 SubAgent 调用（agent/skill、状态、耗时、token），点击定位到对应轮次的轨迹；消息卡片上也有入口。子 Agent 调用会持久化到会话，刷新或回看历史仍可见（调用失败回退检索时标记为“已回退”）。
  - **虚拟滚动**：长会话的事件表仅渲染可视窗口内的行，配合上下占位行保持滚动位置，可流畅浏览大量轮次与工具调用。
  - **运行图**：工作流编排式画布（React Flow），带圆点网格与左下角缩放控件，随坞尺寸自动 fitView；可滚轮缩放、拖动平移。
    - **布局**：每轮从左到右横向排布（用户 → 助手 → 步骤 → 工具），跨轮首尾相连，不会出现互不相连的孤岛；单轮节点较多时自动换行并反向，形成 S 形，避免全部竖向堆叠。
    - **子 Agent 循环**：子 Agent 调用以 `⟳` 徽标 + 虚线边框 + 「子 Agent 循环」文案标识，排在生成回答之前；运行窗口内派生的工具调用以虚线分支挂出，节点右上角显示「循环 N」。响应里回传 `steps`（每步可带 `round`，或直接给 `rounds: [{steps: [...]}]`）时，内部执行会包进「⟳ 内部循环」虚线框——按「第 N 轮」分行、行内步骤横排（工具步骤用 `T` 标记），轮间用「进入循环 / 下一轮」虚线串联，末轮末尾有一条「⟳ 循环」回边回到第 1 轮形成闭环；沙箱型子 Agent 未自报步骤时用「沙箱执行」补一条第 1 轮。
    - **拖动与美化**：主节点、循环框、内部步骤都可拖动微调（拖主节点带动循环框，拖循环框带动框内全部步骤，单个步骤可独立拖）；右上角「✧ 美化」清空手动位置、恢复自动布局并适配视图，整图缩放太小时（<0.62）自动聚焦循环框，此时可在「循环 / 全览」间切换；出现「已手动调整」时可随时还原。
    - **选中与检查器**：点击节点会选中该记录并把游标跳到对应步骤；右侧检查器展开「子 Agent 调用」区块（技能 / Agent / 状态 / 耗时 / tokens，按轮列出步骤、工具参数与结果，以及「调用 → ⟳ 内部执行 → 返回」示意）。
  - 工具栏为紧凑 36px：时长（实际时长/等宽）、实际时间（保留/压缩空闲）、收起轮次、收起调用、跳转轮次、类型筛选与搜索。
- 页头「上下文统计」在右侧打开统计侧栏（与「知识来源」共用同一侧栏的两个标签，可用 × 关闭；宽屏下常驻）：
  - **KPI**：轮次、步骤、模型调用、工具调用、子 Agent、最近一次请求的 token。
  - **Token 统计**：累计输入/输出 tokens 的环形图，以及按字符估算的内容构成（用户消息 / 检索注入 / 工具参数 / 工具结果 / 助手消息），带 token 数与占比。
  - **耗时统计**：首 token 等待、模型输出、工具执行、知识检索、子 Agent、输入等待与其他开销的分布。
  - **当前上下文**：按最近一次请求的输入 tokens 对 128K 窗口估算占用比例，并给出最近一轮明细。
  - 历史会话缺少用量或计时时给出明确提示。
- 输入框下方常驻会话状态条：轮次 · 步骤 · 累计 tokens · 本次 tokens · 子 Agent 数 · 模型耗时，右侧「上下文统计 ↗」可直接打开统计侧栏。
- 仅本次会话中发起的问答记录详细耗时；历史会话会显示“无计时数据”，并依据回答数据重建阶段记录。回答的 token 用量会随消息持久化，重新打开历史会话后仍可在上下文统计中查看。
- 左侧历史会话按当前知识库过滤，超过一页时可“加载更多”。
- 输入框上方「执行方式」支持两种模式：
  - **自动（默认）**：先做意图判断，再由推理循环按需检索、调用工具（`search.query`、`sandbox.execute`、`workflow.run`）或技能/SubAgent；每一步都会记录在「运行轨迹」中。
  - **手动编排**：选择一条**分类为 `chat`** 的已发布工作流，严格按该 DAG 执行；发送后固定到当前会话，新建对话可更换。执行结果会注入上下文，会话历史会保存该选择。选择其他分类的工作流会被拒绝。
- 若配置了纠错历史，相似问题会参考人工修正后的答案。
- 回答不满意时可在消息上提交评分或“纠正答案”，纠正内容会进入纠错池。
- 开启 `RAG_PII_ENABLED=true` 后，邮箱、手机号等会在提示词与上下文中脱敏，审计中记录 `pii.mask`。

### 3.4 工作流编排

“工作流编排”页面提供节点库、画布、校验与运行，并可导出 DAG JSON。可用节点：

| 类型 | 说明 | 关键配置 |
| --- | --- | --- |
| `noop` / `set` | 占位与变量赋值 | `set`: `key`、`value` |
| `ingest` / `parse` / `index` | 文件上传选择该工作流时由引擎调用 processing-worker 执行；手动试运行且无 `task_id` 时保持声明式 | 无 |
| `query` | 真实检索：调用 query-service 做多路召回 | `query` 或 `query_from`、`kb_id`、`top_k`、`final_top_n`、`rerank_model` |
| `sandbox` | 真实执行：调用 OpenSandbox 运行代码 | `code`、`runtime`、`timeout_seconds`、`packages`、`input` |
| `condition` | 条件分支 | `field`、`equals`/`contains`/`in`、`then`、`else` |
| `loop` | 按列表并发执行子 DAG | `items`、`max_concurrency`、`sub_dag` |
| `human_approval` | 挂起等待人工审批 | 需 `HITL_ENABLED=true` |
| `agent` | 调用 Agent Hub 的能力或工具 | `agent` 或 `capability`、`input`；需 `WORKFLOW_AGENT_NODE=true` |
| `nl2sql` | 只读结构化查询 | `sql` / `sql_from` 等 |
| `http` | 通用 HTTP 请求节点 | `method`、`url`、`headers`、`body`；URL/请求头/请求体支持 `${node.field}` 变量；默认拒绝回环/私网目标，可用 `WORKFLOW_HTTP_ALLOW_PRIVATE`、`WORKFLOW_HTTP_ALLOWED_HOSTS` 调整 |
| `llm` | Prompt 模板推理节点 | `prompt` / `prompt_from`、`system`、`model`、`max_tokens`；凭据取 `WORKFLOW_LLM_*` |

节点可通过 `config.retry`（重试次数，上限 5）与 `config.retry_backoff_ms`（基础退避）配置失败重试。运行中的执行可调用 `POST /v1/workflows/runs/{id}/cancel`（网关同路径）取消，状态落库为 `CANCELED`；调用 `/v1/workflows/run` 时可传 `run_id` 以便提前持有可取消的运行 ID。

画布节点库会按引擎实际注册的类型动态显示；选中节点后可在右侧「节点详情」中编辑配置，`condition` / `loop` / `human_approval` 还提供表单化字段（判断字段、运算符、then/else 目标、并发数、审批提示与角色），其余节点使用 JSON 编辑。条件节点的出边会按 `then` / `else` 自动显示绿色/红色标签。`query` 与 `sandbox` 会真实调用后端服务。右侧「运行历史」可点击任一次运行展开节点结果、耗时、错误与输出摘要。

#### 在问答与向量化中使用

工作流的选择发生在**使用层**，不需要在创建时绑定知识库：

| 场景 | 选择位置 | 允许的工作流 | 生效范围 | 运行时输入 |
| --- | --- | --- | --- | --- |
| 问答 | 智能问答输入框上方的「会话工作流」 | 已发布、分类为 `chat` | 固定到当前会话，新建对话可更换 | `query`、`kb_id` |
| 向量化 | 文件管理上传区的「处理工作流」 | 已发布、分类为 `ingest`，且含 `parse`/`index` | 仅本次上传的文件 | `task_id`、`kb_id`、`file_name`、`file_type` |

知识库管理员可在「知识库管理」中设置**默认上传工作流**与**默认问答工作流**：上传或新建会话未显式选择时自动继承（标注「知识库默认」），用户仍可单次覆盖；默认工作流被取消发布或删除时自动回退系统默认行为。

**问答**：选择工作流后，每次提问会先执行该工作流，把 `query` 节点的 `chunks`、SubAgent 节点的 `data` 以及 `context/answer/summary/text` 注入 RAG 的 system prompt。`query` 节点优先使用本次问题与知识库；单个工作流超过 8 秒或执行失败会自动跳过，不影响问答本身。回答中的 `[n]` 引用角标仍来自常规检索。会话记录会保存所选 `workflow_id`，重新打开历史会话时自动恢复；当前不支持包含 `human_approval` 的问答工作流。

**向量化**：上传前选择的工作流必须已发布，且同时包含 `parse` 与 `index` 节点。选择后该系统跳过默认队列流水线，由工作流引擎依次调用 processing-worker 的解析与索引接口：

- `ingest` 节点：校验任务并返回文件元数据；
- `parse` 节点：执行 MinerU 解析与产物落盘，任务进入 `PARSED`；
- `index` 节点：读取已持久化的 Markdown 切块、向量化并推进到 `COMPLETED`；
- 解析/索引失败会把任务置为 `FAILED`；未选择工作流时仍走默认上传流水线。
- `ingest/parse/index` 在**手动试运行且没有 `task_id`** 时保持声明式，仅用于编排示意。

SubAgent 数据节点：在画布中添加「SubAgent 调用」节点，右侧面板可选择已注册的 SubAgent 与 capability，快速填入 `agent/capability/input` 配置；输入默认使用 `${query}`，返回的 `data` 会写入运行输出，并可用于下游节点或问答上下文。

示例文件（请求体可直接用于 `/v1/workflows/run`）：

- `examples/demo/workflows/conditional-routing.json`：条件分流，运行后未选中的分支会被标记为 skipped。
- `examples/demo/workflows/loop-batch.json`：并行批处理，子运行会以 `parent_run_id` 关联到父运行。
- `examples/demo/workflows/approval-gate.json`：人工审批后继续（需 `HITL_ENABLED=true`）。
- `examples/demo/workflows/agent-intent-loop.json`：循环调用 `intent.classify`（需 Agent 节点与意图 LLM）。

命令行运行示例：

```bash
GATEWAY=http://127.0.0.1:18080
TOKEN=$(curl -s $GATEWAY/v1/auth/login -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"admin123"}' | python -c 'import sys,json;print(json.load(sys.stdin)["access_token"])')

curl -s $GATEWAY/v1/workflows/run -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d @examples/demo/workflows/loop-batch.json
```

### 3.5 审批中心

以下动作会生成审批单：

- 工作流执行到 `human_approval` 节点；
- 工作流通过 `workflow.run` 工具触发（高风险工具）；
- 其他被标记为 `requires_approval` 的工具调用。

在“审批中心”可以批准或拒绝；批准后工作流从挂起点恢复。运行详情会列出节点结果、跳过节点，以及 `loop` 节点产生的循环子运行，可点击进入子运行继续查看或审批。对已完成或已拒绝的运行再次决策会返回 `409`。审批记录与审计持久化在 PostgreSQL，重启后仍可查询。

命令行示例：

```bash
# 运行会挂起的工作流（approval-gate.json）
curl -s $GATEWAY/v1/workflows/run -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d @examples/demo/workflows/approval-gate.json

curl -s $GATEWAY/v1/workflows/runs/<run_id>/approve -X POST \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"decision":"approve","reason":"demo"}'
```

### 3.6 SubAgent 与 MCP

“SubAgent 管理”页面提供三形态向导，选择后按形态填写字段；右侧 Playground 可直接调试（写操作需 `user:write`，Hub 需开启动态注册）：

- **领域专家（零代码）**：填写专属 Prompt、知识库隔离（可多选，留空不检索）与工具白名单（`search.query` / `sandbox.execute` / `workflow.run`）。平台用内置模型执行，不会运行用户代码；白名单外的工具不会被模型看到。
- **代码沙箱**：填写运行时、依赖包与代码；执行前平台会自动注入会话摘要与检索片段（脚本从 `/tmp/input.json` 的 `context` 读取），并把 `stdout` / `stderr` 逐行展示为调试步骤。脚本可 `import nexusflow_sdk`，用 `nexusflow_sdk.search(...)` / `call_tool(...)` 回调当前知识库（使用短时效作用域令牌，不会拿到用户 token）。
- **远程服务**：填写 HTTP(S) Endpoint，平台转发 `message` / `history` 与租户、用户、trace 头。

子 Agent 返回 `need_clarification: true` 与 `question` 时，会话会锁定该技能；下一轮用户补充信息会直接回到同一个 SubAgent，回答完成后自动释放。连续反问最多两轮，超限自动解锁；回复「取消 / 算了 / 换个话题」等短句也会立即释放。推理模式下，每个自定义 SubAgent 还会以 `subagent.<name>` 工具暴露给 Supervisor，可被自主串联调用；SubAgent 内部不能再调用 `subagent.*`，保持单层星型拓扑。沙箱脚本可用 `nexusflow_sdk.step()` 上报结构化调试步骤，优先于普通日志展示。

开启 `AGENT_HUB_MCP_ENABLED=true` 后，Agent Hub 在 `http://127.0.0.1:8001/mcp` 暴露 MCP（Streamable HTTP）。客户端配置示例：

```json
{
  "mcpServers": {
    "nexusflow": {
      "type": "http",
      "url": "http://127.0.0.1:8001/mcp",
      "headers": { "x-admin-token": "<AGENT_HUB_ADMIN_TOKEN>" }
    }
  }
}
```

可用工具：`search.query`（知识库检索）、`workflow.run`（需审批）。设置 `AGENT_HUB_MCP_ALLOW_SANDBOX=true` 后会额外暴露 `sandbox.execute`。会话保存在 PostgreSQL，服务重启后仍可继续使用；关闭事件流不会使会话失效，只有显式 `DELETE /mcp` 才会终止。

### 3.7 API Key 与 OpenAI 兼容调用

在“API Key”页面签发 Key，选择作用域（`chat:completions`、`search:use`）、允许访问的知识库与每分钟上限。明文只在创建时显示。

```bash
GATEWAY=http://127.0.0.1:18080

curl -s $GATEWAY/v1/openai/chat/completions \
  -H "Authorization: Bearer nf-sk-..." -H 'Content-Type: application/json' \
  -d '{"model":"nexusflow","kb_id":"<kb_id>","messages":[{"role":"user","content":"NexusFlow 的召回路由有哪些？"}]}'
```

Python（OpenAI SDK）：

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:18080/v1/openai",
    api_key="nf-sk-...",
)
resp = client.chat.completions.create(
    model="nexusflow",
    messages=[{"role": "user", "content": "NexusFlow 的召回路由有哪些？"}],
)
print(resp.choices[0].message.content)
```

Key 被吊销后立即返回 `401`；超过 `rate_limit_rpm` 返回 `429`。

### 3.8 Webhook

在“Webhook”页面订阅事件并保存密钥（只显示一次），也可在列表中暂停或重新启用投递。支持的事件：

`task.completed`、`task.failed`、`index.completed`、`workflow.completed`、`workflow.failed`、`workflow.node.started`、`workflow.node.completed`、`workflow.node.failed`、`workflow.node.waiting_approval`、`workflow.node.skipped`、`approval.decided`、`webhook.test`、`*`。

签名校验（Python）：

```python
import hashlib, hmac

def verify(secret: str, body: bytes, signature: str) -> bool:
    expected = "sha256=" + hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(signature, expected)
```

本机回环地址默认被拒绝；演示环境可设置 `WEBHOOK_ALLOW_PRIVATE=true`。

### 3.9 数据连接器

“数据连接器”页面（`kb:write`）可以在当前知识库下创建、同步与删除连接器；`access_key`、`secret_key`、`dsn` 在服务端加密存储，列表只返回掩码。支持三种类型：

| 类型 | 用途 | 主要配置 |
| --- | --- | --- |
| `web_crawler` | 抓取站点页面 | `urls`、`max_depth`、`max_pages`、`allow_private` |
| `s3_bucket` | 同步 S3/MinIO 对象 | `endpoint`、`bucket`、`prefix`、`access_key`、`secret_key` |
| `db_query` | 只读 SQL 按行生成文档 | `dsn`、`sql`、`id_column`、`max_rows` |

示例（容器内访问宿主机页面）：

```bash
curl -s $GATEWAY/v1/connectors -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{
    "name": "demo-web", "kb_id": "<kb_id>", "type": "web_crawler",
    "config": {"urls": ["http://host.docker.internal:8080/demo.html"],
               "max_depth": 1, "max_pages": 5, "allow_private": true}
  }'

curl -s -X POST $GATEWAY/v1/connectors/<connector_id>/sync -H "Authorization: Bearer $TOKEN"
```

手动同步接口只负责投递 `connector.sync` 队列并立即返回 `202 QUEUED`，实际拉取由 processing-worker 消费执行；定时任务也走同一条队列。同步会为抓取到的每个文档创建上传任务，随后与普通文件一样进入解析与索引流程，可在连接器状态（IDLE / SYNCING / ERROR）与任务中心查看结果。

### 3.10 沙箱

“沙箱 Playground”可以执行 Python / Node 代码，输入通过 `input_json` 传入，输出写入 `output_json`；页面支持填写依赖包与环境变量（每行 `KEY=VALUE`）。平台角色需要 `sandbox:execute`（`editor` 及以上）。超时、包安装与网络策略由 `SANDBOX_*` 配置控制。

### 3.11 用户与知识库权限

- 平台角色：`admin`（全部权限）、`editor`（内容 + 检索 + 沙箱 + 工作流）、`viewer`（只读检索）。
- 知识库角色：`kb:admin`、`kb:editor`、`kb:viewer`，在知识库“管理”弹窗中授权给用户或角色。
- 自定义角色可在“用户管理”中创建并勾选权限点。
- 跨租户访问统一返回 `404`；无该知识库授权返回 `403`。

### 3.12 用量、审计与指标

- “概览”展示任务数、存储/文件/问答配额使用情况；顶部「系统运行模式与健康自检」会列出解析、索引、对话模型、状态存储、队列与沙箱当前是真实驱动还是演示降级，存在降级项时以琥珀色提示。有 `workflow:run` 时还会显示最近工作流运行与待审批数量。
- “反馈审阅”（`user:read`）按正/负反馈筛选评分记录，或只看含人工纠错的记录，展示问题、回答、纠错与引用片段，便于持续改进检索与生成。
- “审计日志”可按 `tool.call`、`approval.*`、`pii.mask` 等动作与时间范围查询，支持 100/200/500 条、10 秒自动刷新与 CSV 导出。
- “内容门禁”页可查看与编辑当前租户的策略、切换 `observe/enforce`、干跑一段文本并查看最近事件与分类统计。未配置 `GUARDRAIL_DATABASE_URL` 时策略页不可用，但规则仍按 `GUARDRAIL_POLICY_FILE` 执行。
- Gateway `GET /metrics` 提供 Prometheus 指标；`extras` profile 可启动 Prometheus 与 Grafana：

```bash
docker compose --env-file .env -f deploy/docker-compose.yml --profile extras up -d prometheus grafana
```

## 4. API 速查

所有受保护接口都需要 `Authorization: Bearer <token>`；权限列表示平台权限或知识库角色。

| 方法 | 路径 | 说明 | 权限 |
| --- | --- | --- | --- |
| POST | `/v1/auth/login` | 登录，返回 access/refresh token | 公开 |
| GET | `/v1/me` | 当前身份与权限 | 登录 |
| GET/POST | `/v1/knowledge-bases` | 知识库列表 / 创建 | `kb:read` / `kb:write` |
| POST | `/v1/files` | 上传文件（multipart 或元数据登记） | `file:write` + `kb:editor` |
| DELETE | `/v1/files/{id}` | 级联删除文档 | `file:delete` + `kb:editor` |
| POST | `/v1/files/{id}/reindex` | 使用已存 Markdown 重建索引 | `task:write` |
| GET | `/v1/tasks`、`/v1/tasks/{id}` | 任务列表 / 状态与 metadata | `task:read` |
| GET | `/v1/media?key=` | 读取解析图片或 layout.json | `search:use` |
| POST | `/v1/search` | 多路召回 + 融合检索 | `search:use` |
| POST | `/v1/chat` | RAG 问答（返回 citations） | `search:use` |
| GET | `/v1/conversations` | 会话列表 / 详情 | `search:use` |
| DELETE | `/v1/conversations/{id}/messages/{message_id}` | 回退到该消息之前（删除该消息及之后的消息、子 Agent 产物） | `search:use` |
| POST | `/v1/conversations/{id}/fork` | 新建对话重问（复制该消息之前的对话到新会话，原会话不变） | `search:use` |
| POST/GET | `/v1/feedback` | 提交评分或纠错 / 列表（`?corrected=true` 仅看纠错） | 登录 / `user:read` |
| GET | `/v1/corrected-answers?query=` | 相似问题的人工纠正 | `search:use` |
| POST | `/v1/workflows/validate`、`/run` | DAG 校验 / 运行 | `workflow:run` |
| GET | `/v1/workflows/runs`、`/{id}`、`/{id}/children` | 运行列表 / 详情 / 循环子运行 | `workflow:run` |
| POST | `/v1/workflows/runs/{id}/approve` | 批准或拒绝并恢复 | `workflow:run` |
| GET/POST | `/v1/approvals`、`/{id}/decide` | 工具审批箱 | `workflow:run` |
| GET | `/v1/audit` | 审计查询 | `trace:read` |
| GET/POST/DELETE | `/v1/agents`、`/v1/agents/{name}/call` | SubAgent 管理与调用 | `user:read` / `search:use` |
| GET/POST/DELETE | `/v1/api-keys` | 签发 / 列表 / 吊销 | `apikey:write` |
| POST | `/v1/openai/chat/completions` | OpenAI 兼容端点 | `chat:completions` |
| GET/POST/PATCH | `/v1/webhooks` | 订阅管理、启停与测试 | `webhook:write` |
| GET/POST | `/v1/connectors` | 数据连接器 | `kb:write` |
| POST | `/v1/sandbox/execute` | 执行代码 | `sandbox:execute` |
| GET/POST | `/v1/users`、`/v1/roles` | 用户与角色管理 | `user:read` / `role:read` |

## 5. 常见问题

**控制台打不开或 API 连不上**
确认 `make up` 后所有服务为 healthy；端口以 `.env` 的 `GATEWAY_PUBLISH_PORT` / `POSTGRES_PUBLISH_PORT` 为准，若与本机其他项目冲突请修改后重启。

**上传后一直 PARSING / 任务失败**
检查 `MINERU_TARGET` 是否指向可用的 MinerU 服务；没有 MinerU 时可改用 Markdown/文本文件验证链路。任务详情里的 `error_msg` 会给出具体原因。

**检索返回 502**
通常是检索服务（LlamaIndex/query-service）未启动或正在重启；空知识库应返回 `200` 空结果，若出现 502 请查看 `query-service` 日志中的 `recall route failed`。

**菜单看不到审批中心 / 审计 / API Key**
这些页面按权限显示：审批需 `workflow:run`，审计需 `trace:read`，API Key 需 `apikey:write`。另外审批依赖 `HITL_ENABLED=true` 与 `AGENT_HUB_HITL_ENABLED=true`。

**MCP 客户端连接 401**
Agent Hub 配置了管理员令牌时，请求必须带 `x-admin-token`（或 `x-service-token`），值与 `AGENT_HUB_ADMIN_TOKEN` 一致。

**LightRAG 没有生效**
确认 `LLAMAINDEX_LIGHTRAG_ENABLED=true`、`LLAMAINDEX_LLM_*` 可用，且 `LLAMAINDEX_LIGHTRAG_EMBEDDING_DIM` 与 Embedding 模型实际维度一致。图谱写入耗时较长，可在检索结果的 `meta.retriever` 中确认是否命中。

**示例账号无法登录**
`demo-viewer` / `demo-editor` 由种子脚本创建，密码默认 `Demo@12345`；若已存在则不会重置密码，可用管理员在“用户管理”中更新。
