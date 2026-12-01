# NexusFlow 检索与 Agent 能力增强计划

> 范围：查询理解、融合去重、上下文扩展、自适应参数、检索缓存、工具并行、工作流节点、增量索引、记忆治理、多模态。
> 本文件记录现状盘点、实施顺序与验收口径；完成后在文末更新状态。

## 1. 现状盘点

| # | 能力 | 现状 | 主要落点 |
| --- | --- | --- | --- |
| 1 | 查询理解（多查询、HyDE、约束抽取、意图路由） | 意图路由已有（knowledge_qa / chitchat / skill / clarify），无 NL2SQL 分流；多查询与 HyDE 缺失；filters 可透传 Qdrant，无 LLM 约束抽取 | `services/agent-hub/.../rag/services/retrieval.py`、`intent/rules.py` |
| 2 | 融合去重 | chunk_id + 内容 SHA1 去重已有；文件哈希只做上传幂等；融合保留“先遇到”而非最高排名来源 | `backend/internal/query/query.go`、`services/llamaindex/app/retrieval/fusion.py` |
| 3 | 父文档回溯 | 仅枚举 `parent` 路由，无实现；切块未写 parent_id | `services/llamaindex/app/services/chunking.py`、`retrieval/recall.py` |
| 4 | 自适应参数与阈值 | top_k 可配但放大系数固定；无分数阈值；RRF 无各路权重；空结果不放宽重试 | `retrieval.py`、`retrieval/pipeline.py`、`query/engine.go` |
| 5 | 检索缓存 | 无；Redis 仅用于撤销/配额/会话 | `backend/internal/gateway`、`state/redis.go` |
| 6 | 并行工具调用 | 工作流 DAG 并行已有；Agent 工具循环串行 | `core/executor.py`、`rag/services/reasoning.py` |
| 7 | 通用 HTTP / LLM 工作流节点 | 以 SubAgent 形式存在，工作流节点类型缺失 | `workflow/agent_node.go`、`cmd/workflow-engine/main.go` |
| 8 | 增量索引 | 稳定 chunk id + upsert + 差集删除已有；每次整篇重嵌 | `services/llamaindex/app/services/indexing.py` |
| 9 | 记忆 CRUD + TTL | 仅 search / extract / list；无删除、更新、过期 | `agents/memory/api/routes.py`、`agents/memory/store.py` |
| 10 | 多模态 | 图片仅作为 URL 文本进提示；表格转 Markdown；无视觉向量 | `chunking.py`、`rag/services/llm.py` |

## 2. 实施顺序

### P0 检索质量与复用现有链路

1. **多查询扩展 + HyDE**（agent-hub 层）
   - 一次问题拆 2–4 个互补子查询，并行调用现有 `/v1/search`，本地 RRF 合并后交给 rerank。
   - 首轮召回为空或低于阈值时，用 LLM 生成假设文档（HyDE）再检索一次。
   - 开关：`RAG_MULTI_QUERY_ENABLED`、`RAG_MULTI_QUERY_MAX`、`RAG_HYDE_ENABLED`、`RAG_HYDE_MIN_RESULTS`。

2. **自适应参数与阈值**
   - 按 query 长度与类型调整 recall top_k / 放大系数。
   - 新增 `RAG_SCORE_THRESHOLD` 过滤低质片段；RRF 支持各路权重（Go 与 Python 同步）。
   - 空结果自动放宽（降阈值、扩路由、放大 top_k）重试一次。

3. **检索结果缓存**
   - Redis 缓存 `/v1/search` 结果，key 含 tenant、kb、query、参数与 KB 版本；短 TTL（默认 30s）。
   - 上传、删除、重建索引、删除 KB 时按 KB 递增版本号使缓存失效。

4. **融合去重保留最高来源**
   - 重复 chunk 合并时保留分数最高的来源与 meta，而不是先遇到者。

5. **记忆 CRUD + TTL**
   - 新增更新、删除接口；记忆支持 `expires_at`，检索/list 过滤过期项。
   - 默认 TTL 可配置（`MEMORY_TTL_DAYS`），显式传 0 表示永不过期。

### P1 上下文与 Agent 效率

6. **父文档回溯 / 上下文扩展**
   - 切块写入 `parent_id`、块序号与父块内容定位信息；新增 `parent` 召回分支回捞相邻块。
   - 表格与长文档按标题层级回溯，避免上下文被切碎。

7. **意图路由增加 NL2SQL 分流**
   - 在现有意图规则与 LLM 分类中增加 `nl2sql`，命中后转工作流 NL2SQL 节点。

8. **Agent 工具并行调用**
   - 对同一轮中互不依赖的工具调用使用 `asyncio.gather` 并发执行，保持事件顺序稳定。

### P2 工程能力

9. **通用 HTTP / LLM 模板工作流节点**
   - 工作流注册 `http` 与 `llm` 节点；LLM 节点支持 prompt 模板与变量注入，复用 llmgateway。

10. **增量索引**
    - 按 chunk 内容哈希跳过未变化节点的 embedding，仅重建新增/变更 chunk。

11. **多模态模型集成**
    - 图片/表格抽取为结构化块，接入视觉 embedding 或 VLM 生成描述后入索引；需单独选型与容量评估。

## 3. 验收口径

- P0：
  - 子查询/HyDE 可通过开关关闭，开启后问答引用不下降；单元测试覆盖拆分、合并、空结果重试。
  - 阈值与自适应参数有单测；空结果放宽只重试一次。
  - 缓存命中返回一致结果；上传/删除/重建后同 query 不再命中旧结果。
  - 去重合并保留最高分来源有单测。
  - 记忆更新/删除/过期过滤有 API 与存储层测试。
- P1：
  - 父块回捞在长文档与表格场景有可复现用例。
  - NL2SQL 意图有单测与审计记录。
  - 并行工具调用不改变最终事件序列与审批行为。
- P2：
  - http/llm 节点可在工作流画布注册并通过校验。
  - 增量索引对未变 chunk 不重复 embedding（可通过日志/调用次数断言）。
  - 多模态方案单独出设计文档后再实施。

## 4. 状态

- [x] P0-1 多查询扩展 + HyDE
  - `rag/services/query_plan.py`（LLM 子查询与 HyDE）、`rag/graph.py`（并行检索 + 本地 RRF）
  - 开关：`RAG_MULTI_QUERY_ENABLED`、`RAG_MULTI_QUERY_MAX`、`RAG_HYDE_ENABLED`、`RAG_HYDE_MIN_RESULTS`
- [x] P0-2 自适应参数与阈值
  - 短 query 扩 top_k、长 query 收敛；`RAG_SCORE_THRESHOLD` 过滤；空结果放宽重试一次
- [x] P0-3 检索结果缓存
  - `gateway/search_cache.go`：Redis 缓存 + KB 版本号失效；上传/删除/重建/删库触发 `Invalidate`
  - 配置：`SEARCH_CACHE_TTL`（默认 30s）
- [x] P0-4 融合去重保留最高来源
  - Go `query.Fuse` 与 Python `rrf_fuse` 均保留最高分来源；单测覆盖
- [x] P0-5 记忆 CRUD + TTL
  - `PUT/DELETE /v1/memories/{id}`；`expires_at` + `MEMORY_TTL_DAYS`；过期项在检索/list 中过滤
- [x] P1-6 父文档回溯
  - 切块写入 `parent_id` / `chunk_index` / `chunk_count`；检索后按 `task_id` 回捞相邻块并按窗口合并
  - `recall.expand_parent_context` + `pipeline` 调用；开关：`LLAMAINDEX_PARENT_EXPAND_ENABLED`、`_WINDOW`、`_MAX_CHUNKS`、`_MAX_CHARS`
  - 旧数据无 `chunk_index` 时原样返回；结果按分数排序并截断
- [x] P1-7 NL2SQL 意图分流
  - 意图标签新增 `nl2sql`（LLM 提示 + 规则兜底）；`rag/services/nl2sql.py` 提交单节点 DAG 到工作流引擎
  - 只读 SQL 校验、行数上限与超时由工作流引擎 `NL2SQL_*` 配置；执行失败自动降级为知识库问答
  - 审计动作 `nl2sql.query`；开关：`RAG_NL2SQL_ENABLED`、`RAG_NL2SQL_TIMEOUT_SECONDS`、`RAG_NL2SQL_MAX_DISPLAY_ROWS`
- [x] P1-8 工具并行调用
  - 同步路径 `ThreadPoolExecutor`，流式路径 `asyncio.gather`；结果按模型调用顺序回放，重复/超预算调用补发失败结果
  - 单测断言两个 0.3s 工具并发总耗时 < 0.5s
- [x] P2-9 HTTP / LLM 工作流节点
  - `workflow.NewHTTPNode`：`method`/`url`/`headers`/`body`，支持 `${node.field}` 插值，仅允许 http/https，响应含 `status`/`headers`/`text`/`json`
  - `workflow.NewLLMNode`：`prompt`/`prompt_from`/`system`/`model`/`max_tokens`，复用 OpenAI 兼容接口
  - 配置：`WORKFLOW_HTTP_TIMEOUT`、`WORKFLOW_LLM_BASE_URL`、`WORKFLOW_LLM_API_KEY`、`WORKFLOW_LLM_MODEL`、`WORKFLOW_LLM_TIMEOUT`
- [x] P2-10 增量索引
  - 稳定 chunk id（内容哈希）与新 chunk 集合取交集，未变化块跳过 embedding 与 Qdrant 写入；响应新增 `skipped_count`
  - 开关：`LLAMAINDEX_INCREMENTAL_INDEX_ENABLED`；切换 embedding 模型需全量重建
- [ ] P2-11 多模态
  - 待视觉 embedding / VLM 选型与容量评估，按验收口径先出设计文档再实施

## 5. 第二轮加固

- [x] 检索缓存失效补齐
  - 读路径返回版本号，写缓存使用查询前的版本，避免失效与回填竞态写出“新版本旧结果”
  - 索引完成/失败事件（`task.completed` / `index.completed` / `task.failed`）按 `kb_id` 失效缓存
  - 反馈提交（携带 `kb_id` 或 `meta.kb_id`）后失效缓存，避免旧排序继续命中
- [x] http 节点 SSRF 护栏
  - 复用 webhook 的 `TargetPolicy`：默认拒绝回环/私网/链路本地地址，支持 `WORKFLOW_HTTP_ALLOWED_HOSTS` 白名单
  - 每次拨号重新校验解析结果，阻断 DNS rebinding；本地 compose 默认允许私网，生产示例默认关闭
- [x] multi-query 默认关闭 + 按需触发
  - `RAG_MULTI_QUERY_ENABLED` 默认 `false`；开启后仅当首轮结果少于 `RAG_MULTI_QUERY_MIN_RESULTS` 才调用 LLM 扩展
- [x] 工作流 cancel + 节点 retry
  - `POST /v1/workflows/runs/{id}/cancel`（网关同路径）：本地执行通过 per-run context 中断并落库 `CANCELED`；审批等待中的运行直接标记取消
  - `/v1/workflows/run` 支持调用方传入 `run_id`；节点 `config.retry` / `retry_backoff_ms` 控制失败重试（上限 5 次）
- [x] 增量索引模型指纹
  - 每个切块写入 `embedding_model` payload；仅指纹一致才复用已有点，切换模型或旧数据自动重嵌
