# NexusFlow Kubernetes 部署指南

面向生产集群的部署说明，配套清单：

| 文件 | 用途 |
| --- | --- |
| `deploy/k8s/nexusflow.yaml` | 命名空间、配置、Secret、PVC、工作负载、Service 与 HPA |
| `deploy/k8s/prometheus-adapter-values.yaml` | prometheus-adapter 自定义指标映射（HPA 依赖） |

## 1. 前置条件

- Kubernetes 1.25+，已安装 Metrics Server（HPA 的 CPU/内存指标来源）。
- 可用的 **ReadWriteMany** StorageClass（NFS / CephFS / EFS 等）。清单默认 `nfs-client`，请按集群实际修改两个 PVC 的 `storageClassName`。
- 外部依赖已就绪并可通过 DNS 访问：PostgreSQL、Redis、RabbitMQ、MinIO（或 S3 兼容存储）、Qdrant、MinerU API、OpenSandbox。
- 已构建并推送 `gateway` / `ingestion` / `processing-worker` / `sandbox-execution` / `query-service` / `workflow-engine` / `auth-service` / `user-service` / `llamaindex` / `agent-hub` / `web` 镜像，并按需替换清单中的 `image` 标签。

## 2. 配置

> 生产基线变量清单见仓库根目录 `.env.production.example`（默认切换 Postgres / Redis / RabbitMQ / Qdrant 等外部驱动，并标注所有敏感项）。K8s 场景可将其拆分进 ConfigMap 与 Secret。

1. 修改 ConfigMap `app-config`：
   - `REDIS_ADDR`、`QUEUE_URL`、`OBJECT_STORE_BASE`、`OPENSANDBOX_URL` 指向实际服务。
   - `IDENTITY_DRIVER=redis`、`METERING_DRIVER=redis`：身份与计量在副本间共享，必须使用同一 Redis。
   - 若改用 `IDENTITY_DRIVER=postgres`（`IDENTITY_DATABASE_URL`），服务启动时会在 advisory lock 下自动创建 `identity_users` / `identity_roles` / `knowledge_bases` / `kb_permissions`，并把旧 `identity_knowledge_bases` 幂等迁入；多副本并发启动安全。表结构与 `docs/schema_enterprise_v1_1_to_1_5.sql` 对齐。
   - `LLAMAINDEX_URL`：开启切块/索引与删除级联清理；未配置时删除只清理对象与任务记录。
   - `LLAMAINDEX_SPARSE_ENABLED=true`：`bm25` 路由使用 Qdrant 原生 sparse（每 KB 伴生集合 `<collection>__sparse`，IDF 权重）；关闭、集合缺失或调用失败时回退到 scroll + BM25。
   - `LLAMAINDEX_GRAPH_STORE_DRIVER=postgres` + `LLAMAINDEX_GRAPH_DATABASE_URL`：LightRAG 风格图快照写入 `rag_graph_snapshots`，重启/多副本直接复用；默认 `memory` 仅用进程内缓存（索引与删除会按集合前缀失效）。
   - `LLAMAINDEX_LIGHTRAG_ENABLED=true` + `LLAMAINDEX_LLM_*`：启用 `lightrag-hku`（>=1.5.8）官方图实现（按「租户 + KB」workspace；索引异步写入，失败回退自研图）。`LLAMAINDEX_LIGHTRAG_STORAGE_DRIVER=postgres` 时 KV/向量/文档状态与图都使用 LightRAG 的 PG 表（图默认 `PGTableGraphStorage`，纯表结构、不需要 Apache AGE；AGE 环境可改 `PGGraphStorage`），需 `POSTGRES_HOST/PORT/USER/PASSWORD/DATABASE` 环境变量；`LLAMAINDEX_LIGHTRAG_WORKING_DIR` 仍用于 LLM 缓存，建议挂持久卷。`LLAMAINDEX_LIGHTRAG_EMBEDDING_DIM` 必须与实际 embedding 维度一致。
   - `AGENT_HUB_ROLE=all`、`AGENT_HUB_MODE=local`：单容器内置 intent / summary / memory；拆分时同镜像用 `ROLE=intent|summary|memory` 启动 worker，并把主入口切到 `AGENT_HUB_MODE=remote|hybrid`。
   - `MEMORY_DRIVER=qdrant`、`MEMORY_DATABASE_URL`、`MEMORY_QDRANT_URL`、`MEMORY_QDRANT_COLLECTION`：记忆正文写 Postgres，向量写 Qdrant；历史 pgvector 数据用 `python -m nexusflow_agents.agents.memory.backfill` 回填。
   - `QUOTA_MAX_STORAGE_BYTES` / `QUOTA_MAX_FILES` / `QUOTA_MAX_QUERIES`：租户配额，`0` 表示不限。
2. 修改 Secret `app-secret`：`JWT_SECRET`、`OPENSANDBOX_TOKEN`、`LLAMAINDEX_EMBEDDING_API_KEY`、`RAG_LLM_BASE_URL`、`RAG_LLM_API_KEY`。生产环境建议改用 SealedSecret / ExternalSecret 管理。

## 3. 存储

清单创建两个 PVC：

| PVC | 挂载点 | 使用方 | 说明 |
| --- | --- | --- | --- |
| `object-store` | `/data/objects` | gateway / ingestion / processing-worker | 上传落地、连接器同步、级联删除、解析回读与重建索引需共享同一份数据；解析产物落盘为 `tenant/kb/parsed/<task>.md`，版面文件为 `tenant/kb/parsed/<task>/layout.json`，图片落盘为 `tenant/kb/parsed/<task>/images/` 并由 Gateway `GET /v1/media` 鉴权读取，连接器原文落盘为 `tenant/kb/connector/<connector>/<task>/` |
| `sandbox-work` | `/data/sandboxes` | sandbox-execution | 沙箱工作目录 |

```bash
kubectl -n nexusflow get pvc -w   # 等待 STATUS=Bound
```

> 若 PVC 长期 `Pending`，通常是集群没有匹配 `accessModes: ReadWriteMany` 的 StorageClass。请安装 NFS/CephFS provisioner 或改用支持共享读写的 CSI。

## 4. 部署

```bash
kubectl apply -f deploy/k8s/nexusflow.yaml
kubectl -n nexusflow rollout status deploy/gateway
kubectl -n nexusflow get pods,svc
```

访问入口：`gateway` Service（LoadBalancer，8080）与控制台 `web`（LoadBalancer，80）。首次登录使用 `admin / admin123`，上线前务必修改 `SEED_ADMIN_PASSWORD`。

## 5. HPA 与自定义指标

`processing-worker` 的 HPA 按队列积压扩缩容（平均每 Pod 50 条待处理消息），指标 `nexusflow_queue_length` 由 Prometheus 采集、prometheus-adapter 转换后暴露给 Custom Metrics API：

```bash
helm repo add prometheus-community https://prometheus-community.github.io/helm-charts
helm upgrade --install prometheus-adapter prometheus-community/prometheus-adapter \
  -n monitoring --create-namespace -f deploy/k8s/prometheus-adapter-values.yaml
```

验证：

```bash
kubectl get --raw /apis/custom.metrics.k8s.io/v1beta1 | grep nexusflow
kubectl -n nexusflow get hpa
kubectl -n nexusflow describe hpa processing-worker
```

清单中的 HPA：

| HPA | 指标 | 目标 | 范围 |
| --- | --- | --- | --- |
| `processing-worker` | Pods `nexusflow_queue_length` | 平均 50 条 | 2–12 |
| `gateway` | CPU 利用率 | 70% | 2–8 |
| `query-service` | CPU 利用率 | 65% | 2–10 |

`prometheus-adapter-values.yaml` 同时提供 `nexusflow_processing_rps` 映射（`nexusflow_processing_latency_seconds_count` 的 5 分钟速率），需要按吞吐扩缩容时可将 `processing-worker` 的 HPA 指标替换为该值。

若 `kubectl get hpa` 显示 `unknown`，依次检查：

1. Prometheus 是否抓取到目标 Pod（`prometheus.io/scrape` 注解、`METRICS_ADDR=:9100`）。
2. Prometheus 中的原始序列是否存在：`nexusflow_queue_length{service="processing-worker"}`。
3. adapter 是否就绪：`kubectl -n monitoring logs deploy/prometheus-adapter`。

## 6. 容量与配额

`GET /v1/usage`（需 `usage:read`）返回租户存储、文件数、检索/问答次数、按知识库拆分以及配额余量；控制台概览页直接展示三张用量卡片。上传或检索超过配额时 Gateway 返回 `429` 并携带当前用量。

计量与身份一样依赖 Redis，多副本部署时请勿使用内存驱动；Redis 不可用时计量记录会退化为 fail-open（不阻断业务），但配额拦截将失效。

## 7. 删除与数据一致性

`DELETE /v1/files/{task_id}?kb_id=...` 执行级联删除：

1. 调用 LlamaIndex `/v1/delete` 删除该文档向量并失效图谱缓存；
2. 删除对象存储中的文件；
3. 删除任务记录；
4. 回退租户存储计量。

索引清理失败时接口返回 `503` 且保留任务记录，便于重试，避免「任务已删但向量残留」。未配置 `LLAMAINDEX_URL` 时跳过第 1 步。

### 7.1 重建索引（Reindex）

`POST /v1/files/{task_id}/reindex?kb_id=...` 在不重新解析的前提下原地重建该文档索引，鉴权为 `task:write` 且当前知识库角色不低于 `kb:editor`。

**前提**：任务处于 `COMPLETED`，且 metadata 中存在 `markdown_key`——解析完成后 Markdown 会持久化为 `tenant/kb/parsed/<task>.md`，因此 `processing-worker` 与 gateway 必须挂载同一 `object-store` PVC。升级前上传的历史文档没有该产物，重建会返回 `400`，需重新上传后再重建（重新上传会补齐 `markdown_key`）。

**执行过程**：

1. 任务状态切到 `REINDEXING`，从对象存储读取已持久化的 Markdown；
2. 调用 LlamaIndex `/v1/index` 重新切块、Embedding，分片 ID 使用 `task_id + 序号 + 内容摘要` 的确定性 UUIDv5；
3. 新向量点全部写入成功后再删除旧点，检索侧无空窗；
4. 成功后回到 `COMPLETED`。

失败时状态回滚为 `COMPLETED`，旧索引保持可用，可直接重试，无需重新上传。级联删除会同时清理 `parsed/` 下的解析 Markdown、`layout.json` 与抽取图片（`media_keys`），请勿单独清理该目录，否则重建将不可用且引用图片会 404。

重建会同时刷新稠密索引与 sparse 伴生集合。启用 `LLAMAINDEX_SPARSE_ENABLED` 后，建议对升级前的历史文档执行一次 Reindex 补齐 sparse 向量；未补齐时 `bm25` 在 sparse 命中不足 `top_k` 时会混合旧 BM25 兜底，但旧文档的纯词法召回会弱于已补齐文档。

## 8. 沙箱后端（OpenSandbox）

`sandbox-execution` 支持两种后端：

| `SANDBOX_BACKEND` | 说明 |
| --- | --- |
| `local` | 进程内临时目录执行，仅用于开发，**不是安全边界** |
| `remote` | 通过官方 OpenSandbox Go SDK 调用 server，生产必须使用 |

### 8.1 运行形态与 Runtime 后端

OpenSandbox 不是一个容器，而是三层：

| 层 | 职责 |
| --- | --- |
| Lifecycle Server | `/v1` 控制面：鉴权、持久化、调度与销毁 |
| Runtime 后端 | `docker` 或 `kubernetes`，决定沙箱在哪里运行 |
| 沙箱内 execd | server 启动沙箱时注入的守护进程，负责命令执行（SSE）、文件读写与指标 |

**Docker 模式（DOOD）**：runtime 为 `docker` 时，server 必须能访问 Docker daemon。server 以容器运行时只能挂载宿主 socket：

```bash
-v /var/run/docker.sock:/var/run/docker.sock
```

此时沙箱由宿主 daemon 创建，是与 server 平级的 sibling 容器；server 容器内并没有再启动 dockerd，因此属于 **DOOD（Docker-outside-of-Docker）而非 DinD**。server 不需要 `privileged`，但它因此持有宿主 Docker 的控制权，安全权重等同于该 daemon。

**Kubernetes 模式**：server 通过 ServiceAccount 访问 apiserver，创建 `BatchSandbox` 等 CRD，由 controller 拉起沙箱 Pod；execd 通过 init container 注入，数据面流量经 ingress gateway，全程不需要 `docker.sock`。生产环境推荐该模式。

无论哪种模式，`sandbox-execution` 本身都只是 SDK 客户端，不挂 socket、不需要特权；需要 Docker 权限的只有 server。

### 8.2 客户端接入

remote 后端完全基于官方 SDK（`github.com/alibaba/OpenSandbox/sdks/sandbox/go`）实现：创建并等待沙箱就绪 → 通过 execd 上传代码/输入 → SSE 执行命令 → 下载输出 → 强制删除。鉴权使用 `OPEN-SANDBOX-API-KEY` 请求头（由 SDK 从 `OPENSANDBOX_TOKEN` 注入）。

```bash
SANDBOX_BACKEND=remote
OPENSANDBOX_URL=http://opensandbox.nexusflow.svc:8080   # 可带 /v1，SDK 会自行拼接
OPENSANDBOX_TOKEN=<server 的 api_key>
# 仅当运行时传裸 "python"/"node" 时生效；"python:3.11" 这类带版本的运行时直接作为镜像
OPENSANDBOX_PYTHON_IMAGE=python:3.12
OPENSANDBOX_NODE_IMAGE=node:18
```

注意事项：

- 运行时镜像必须包含 shell（server 需要注入 execd），并预装业务依赖；`packages` 参数不会在创建时安装。
- `egress_allow` 非空时转换为 deny-default 出网策略，空值沿用 server 默认。
- 每次执行都会创建并销毁独立沙箱，TTL 由请求超时强制约束。
- 可选的 `OPENSANDBOX_PYTHON_IMAGE` / `OPENSANDBOX_NODE_IMAGE` 用于指向内网镜像仓库。

### 8.3 数据面网络

execd 端口通常以容器 IP 或宿主随机端口的形式返回，跨主机或其他容器不一定可达。按环境选择访问方式：

| 场景 | 方式 |
| --- | --- |
| 本机 Docker / 跨网络调试 | SDK 开启 `UseServerProxy`，execd 请求经 server 反代，客户端只连 server |
| 生产 Kubernetes | ingress gateway 暴露沙箱端口，SDK 直连 gateway |
| 直连 endpoint | 依赖 `publish_host` 与端口范围可达，需保证客户端与 daemon 同网段 |

Docker 模式每沙箱需 2–3 个宿主端口（含 egress sidecar 时为 3 个），`port_range_min` / `port_range_max` 要按并发规模预留。

### 8.4 安全边界

- 必须为 server 设置 `api_key` 并与 `OPENSANDBOX_TOKEN` 一致；验证时错误 key 返回 `401`。
- 挂载 `docker.sock` 的 server 不要暴露到公网，优先部署在专用节点或改用 Kubernetes 模式。
- 通过私有仓库或节点级镜像白名单限制可拉取的运行时镜像，避免任意镜像进入沙箱。
- 出网默认拒绝、按需放行；每次执行强制 TTL 并无条件删除，集成测试会校验沙箱无残留。
- `local` 后端与宿主共享命名空间，只允许在开发环境启用。

### 8.5 本地端到端验证

用 Docker 模式启动 server（需要挂载 docker.sock，并使用已设置 `api_key` 的配置）：

```bash
mkdir -p /tmp/opensandbox
cp deploy/opensandbox/config.example.toml /tmp/opensandbox/config.toml   # 修改 api_key
docker run -d --name opensandbox-server -p 28080:8080 \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v /tmp/opensandbox:/etc/opensandbox:ro \
  sandbox-registry.cn-zhangjiakou.cr.aliyuncs.com/opensandbox/server:latest

OPENSANDBOX_TEST_URL=http://127.0.0.1:28080 \
OPENSANDBOX_TEST_TOKEN=<api_key> \
OPENSANDBOX_TEST_IMAGE=opensandbox/code-interpreter:latest \
  go test ./backend/internal/sandbox -run Remote -v
```

集成测试会走完整链路：创建沙箱 → 上传代码与输入 → execd 执行 → 回读 `/tmp/output.json` → 删除，并校验沙箱没有残留。

### 8.4 工具 / 推理 / MCP / HITL 开关

按 `P0 → P1 → P2 → P3 → P4 → P5` 顺序灰度，任一开关关闭即回到原 `retrieve → generate` 与 `/v1/workflows/run` 路径：

| 环境变量 | 默认 | 作用 |
| --- | --- | --- |
| `AGENT_HUB_TOOLS_ENABLED` | false | 注册工具、启用 `/v1/call` 的 tool 分支、`GET /v1/tools`、`GET /v1/audit` |
| `AGENT_HUB_WORKFLOW_ENABLED` | false | 注册 `workflow.run` 工具（Hub → DAG） |
| `WORKFLOW_AGENT_NODE` | false | 注册 DAG `agent` 节点（DAG → Hub） |
| `AGENT_HUB_REASONING_ENABLED` | false | 多轮推理与工具调用循环 |
| `AGENT_HUB_MCP_ENABLED` | false | `/mcp` Server 与外部 MCP Client |
| `AGENT_HUB_MCP_SESSION_DRIVER` | memory | Streamable HTTP 会话元数据：memory / postgres（跨副本共享 `mcp_sessions`） |
| `AGENT_HUB_MCP_SESSION_TTL_SECONDS` | 86400 | 共享会话空闲过期时间（秒），仅 postgres 驱动生效 |
| `AGENT_HUB_HITL_ENABLED` | false | 工具审批与 `POST /v1/approvals/{id}/decide` |
| `HITL_ENABLED` | false | DAG `human_approval` 节点与 runs 持久化 |
| `AGENT_HUB_APPROVAL_DRIVER` | memory | 工具审批存储：memory / postgres（`agent_approvals`） |
| `AGENT_HUB_AUDIT_DRIVER` | memory | 审计存储：memory / postgres（`audit_logs`，按月分区） |
| `AGENT_HUB_AUDIT_RETENTION_DAYS` | 180 | 分区审计表保留天数，整月过期分区自动 `DROP`；0 永久保留 |
| `WORKFLOW_RUN_STORE_DRIVER` | memory | 工作流运行与审批存储：memory / postgres |
| `RAG_PII_ENABLED` | false | 提示词/上下文 PII 脱敏（邮箱、手机号、身份证、银行卡、IPv4） |
| `RAG_PII_RESTORE_OUTPUT` | false | 回复还原原始 PII；默认保持脱敏 |
| `LLM_PRIMARY_BASE_URL` / `LLM_BACKUP_BASE_URL` | 空 | OpenAI 兼容主/备上游；为空则网关返回 502 |
| `LLM_DAILY_TOKEN_LIMIT` | 0 | 每租户每日 token 上限，0 为不限 |
| `LLM_QUOTA_DRIVER` | memory | token 计数存储：memory / redis（多副本） |
| `LLM_BREAKER_THRESHOLD` / `LLM_BREAKER_COOLDOWN` | 3 / 30s | 熔断阈值与冷却时间 |

- 自定义 SubAgent 注册表：`AGENT_HUB_REGISTRY_DRIVER=memory|postgres`；Postgres 模式需 `AGENT_HUB_REGISTRY_DATABASE_URL`，启动时幂等创建 `custom_agents` 并加载该租户的自定义 Agent。写接口仍受 `AGENT_HUB_DYNAMIC_REGISTRATION` 控制。
- 审批与审计持久化：`AGENT_HUB_APPROVAL_DRIVER` / `AGENT_HUB_AUDIT_DRIVER=postgres` 时需 `AGENT_HUB_STATE_DATABASE_URL`，启动幂等创建 `agent_approvals` / `audit_logs`；数据库不可用时记录告警并回退内存，不影响 Hub 启动。
- 工作流运行持久化：`WORKFLOW_RUN_STORE_DRIVER=postgres` 时需 `WORKFLOW_RUN_DATABASE_URL`，启动幂等创建 `workflow_executions` / `workflow_approvals`；连接失败回退 `MemoryRunStore` 并告警。
- 生产必须设置 `WORKFLOW_SERVICE_TOKEN`（gateway / workflow / processing-worker 三侧一致），agent-hub 通过 `AGENT_HUB_WORKFLOW_SERVICE_TOKEN` 使用同一值；文件上传选择工作流时，workflow-engine 需要 `PROCESSING_TARGET`（默认 `http://processing-worker:9099`）调用解析/索引接口，processing-worker 需开启 `PROCESSING_HTTP_ADDR`。为空表示不做直连校验，仅限本机开发。
- `/v1/call` 的 agent 分支始终可用（DAG `agent` 节点、自定义 SubAgent 依赖它）；tool 分支与 `GET /v1/tools` 需 `AGENT_HUB_TOOLS_ENABLED`。
- 工具审批：Hub 返回 `202 + approval_id`，批准后带 `approval_id` 重试；DAG 审批经网关 `POST /v1/workflows/runs/{id}/approve|resume`（需 `workflow:run`），重复审批返回 409。
- 审计查询：`GET /v1/audit?action=tool.call&decision=denied`（按 `x-tenant-id` 过滤）。
- 生产环境（`APP_ENV=prod`）的 `SANDBOX_BACKEND=local` 会拒绝启动，除非显式设置 `SANDBOX_ALLOW_LOCAL=true`；网关侧 `/v1/sandbox/execute` 仍要求 `sandbox:execute` 权限。
- Postgres 模式下 `RunStore` 为共享存储：挂起的 run 对所有副本可见，审批通过行锁 + 状态 CAS 只允许一次决策生效；内存模式多副本仍需对同一 run 做粘性路由。

### 8.5 自定义 SubAgent、审批、MCP 与审计运维

**自定义 SubAgent（含 Sandbox）**

- `POST /v1/agents` 支持 `kind=http|sandbox`；sandbox 需提供 `sandbox.code`、`runtime`（python/node）、`timeout_seconds`，代码上限 64KB、超时上限 60s。
- 调用入口为 Gateway `POST /v1/agents/{name}/call`（需 `search:use`）；sandbox agent 在 Hub 内再调用 Gateway `/v1/sandbox/execute`，仍要求 `sandbox:execute`，viewer 会被拒绝。
- `GET /v1/agents` 只返回 sandbox 脱敏元数据（runtime / timeout / code_bytes），不返回代码正文。
- 自定义 Agent 可声明 `skills`（最多 16 个，格式同 Agent 名）；`GET /v1/skills` 返回当前租户可见技能。Chat 的 Intent 节点会携带该列表，命中时直接调用 SubAgent，失败自动回退 RAG。
- 启用 `AGENT_HUB_ADMIN_TOKEN` 时，Gateway / Workflow 需通过 `AGENT_HUB_TOKEN` 配置同一值；否则经 Gateway 的 `/v1/call`、审批与审计请求会被 Hub 拒绝。
- 控制台 `/subagents` 的写操作需 `AGENT_HUB_DYNAMIC_REGISTRATION=true` 且调用者具备 `user:write`；Compose 默认开启并使用本地演示 token，生产应按 Secret 覆盖。

**外部数据连接器**

- `GET/POST /v1/connectors`、`GET/DELETE /v1/connectors/{id}`、`POST /v1/connectors/{id}/sync` 需要 `kb:write`（连接器可持有 S3/DB 凭据，按租户管理员授权）。
- 定义与游标：`CONNECTOR_DRIVER=memory|postgres`；Postgres 需 `CONNECTOR_DATABASE_URL`，启动幂等创建 `data_connectors`。数据库不可用时回退内存并告警。
- 配置加密：生产必须设置 `CONNECTOR_ENCRYPTION_KEY`（AES-256-GCM）；为空时以 `plain:` 前缀存明文，仅限本地开发。
- 三类连接器：`web_crawler`（urls / max_depth / max_pages / allow_private）、`s3_bucket`（endpoint / bucket / prefix / region / access_key / secret_key / use_ssl / max_objects）、`db_query`（dsn / sql / id_column / batch_size）。`db_query` 只允许单条 SELECT，建议使用 SELECT-only 角色并提供稳定 `ORDER BY`。
- 同步：手动触发 `POST .../sync`；`schedule_cron` 使用 5 字段标准 cron（分 时 日 月 周），由 ingestion 内置调度器按 `CONNECTOR_SCHEDULER_INTERVAL`（默认 30s）评估，单个 run 超时由 `CONNECTOR_SYNC_TIMEOUT` 控制（默认 10m）。`CONNECTOR_SCHEDULER_ENABLED=false` 可关闭。多副本通过 `connector_schedule_claims` 按「连接器 + 分钟」抢占，只有第一个副本执行；旧 claim 自动清理。同步通过 ingestion 创建普通任务，可在“任务中心”查看解析与索引进度。

**LLM 网关**

- 服务入口：`POST /v1/chat/completions`（支持 `stream=true` 的 SSE 透传）与 `/v1/embeddings`，健康检查 `GET /healthz`。
- 接入方式：把 `RAG_LLM_BASE_URL`、`INTENT_LLM_BASE_URL`、`SUMMARY_LLM_BASE_URL`、`MEMORY_LLM_BASE_URL` 指向 `http://llm-gateway:8082/v1`；RAG 生成与 Intent / Summary / Memory 的独立 Agent 都会携带 `x-tenant-id`，网关据此做租户计量。
- 主备与熔断：`LLM_PRIMARY_*` 与 `LLM_BACKUP_*` 可只配一个；网络错误、429、5xx 自动切换，连续失败达到 `LLM_BREAKER_THRESHOLD` 后冷却 `LLM_BREAKER_COOLDOWN`。
- 配额：`LLM_DAILY_TOKEN_LIMIT > 0` 时按租户 + UTC 日预扣 token，超限前置返回 `429 quota_exceeded`；多副本部署使用 `LLM_QUOTA_DRIVER=redis`。
- 客户端若未设置 `max_tokens`，按 512 预留额度，响应后按实际 `usage.total_tokens` 修正。

**LLM 内容门禁**

- 默认本地规则，不新增服务或模型：`GUARDRAIL_MODE=off|observe|enforce`（默认 `observe`），全局策略来自 `GUARDRAIL_POLICY_FILE`。
- 租户策略与事件需要 `GUARDRAIL_DATABASE_URL`；Compose 默认指向平台 PostgreSQL，启动幂等建表 `guardrail_policies` / `guardrail_events`。未配置时策略页返回 503，但文件策略与规则引擎照常工作。
- RAG 输入检查：`RAG_GUARDRAIL_URL` 指向 `http://llm-gateway:8082`，`RAG_GUARDRAIL_TOKEN` 与 `GUARDRAIL_SERVICE_TOKEN` 保持一致；`RAG_GUARDRAIL_FAIL_MODE=open|closed` 控制检查服务不可用时的行为。
- 输出检查与流式窗口在 `llm-gateway` 完成，命中返回 `finish_reason=content_filter`；控制台 `/guardrail` 需要 `guardrail:read`，保存策略需要 `guardrail:write`。
- 回滚：设 `GUARDRAIL_MODE=off` 立即停止扫描；删除租户策略即恢复继承全局。
- LLM Guard 侧车、中文内容安全 API 与告警属于 P3+ 增强，需要额外资源，本地档位不启用。

**API Key 与 OpenAI 兼容端点**

- 存储：`API_KEY_DRIVER=memory|postgres`；Postgres 需 `API_KEY_DATABASE_URL`，启动幂等创建 `api_keys`，多副本必须使用 Postgres（或共享库）。
- 签发：`POST /v1/api-keys`（需 `apikey:write`），body 支持 `name`、`allowed_kb_ids`、`scopes`（`chat:completions` / `search:use`）、`rate_limit_rpm`（默认 60）、`expires_in_days`（0 表示不过期）。响应中的 `key`（`nf-sk-...`）只返回一次，请立即保存。
- 吊销：`DELETE /v1/api-keys/{id}` 将状态置为 `REVOKED`，已吊销或过期的密钥立即返回 401。
- 调用：把 OpenAI SDK 的 `base_url` 指向 `http://gateway:8080/v1/openai`，`api_key` 填 `nf-sk-...`，模型名任意；`kb_id` 可放在请求体、`metadata.kb_id` 或 `X-KB-ID` 头。未指定时使用 Key 白名单中的第一个知识库，白名单为空则使用 `default`。
- 流式响应为标准 SSE（`chat.completion.chunk` + `data: [DONE]`）；引用位于最终 chunk 的 `citations` 字段，非流式同时在 `choices[0].message.citations` 与顶层 `citations`。
- 生成参数：`system` / `developer` 消息拼接为 `system_prompt`（上限 8000 字符）注入；`temperature` 取值 0–2，`max_tokens`（兼容 `max_completion_tokens`）取值 1–32768，越界返回 400。`usage` 优先使用上游真实 token 用量，未配置模型时回退字符估算；流式需设置 `stream_options.include_usage=true` 才会在 `[DONE]` 前收到 usage chunk。
- 每个 Key 按 `rate_limit_rpm` 独立限流，超限返回 429（`rate_limit_exceeded`）；Key 的使用量为只读作用域，不会获得 `kb:write` / `user:write` 等管理权限。`chat:completions` 会隐含 `search:use`，因为 RAG 问答需要回调网关检索。

**事件 Webhook**

- 存储：`WEBHOOK_DRIVER=memory|postgres`；Postgres 需 `WEBHOOK_DATABASE_URL`，启动幂等创建 `webhooks` / `webhook_deliveries`。多副本必须使用 Postgres。
- 密钥加密：`WEBHOOK_ENCRYPTION_KEY`（未设置时回退 `CONNECTOR_ENCRYPTION_KEY`）用于 AES-256-GCM 加密签名密钥；为空时以 `plain:` 前缀存明文，仅限本地开发。
- 订阅：`POST /v1/webhooks`（需 `webhook:write`），body 支持 `name`、`target_url`、`events`（默认 `task.completed` / `task.failed`，可用 `*`）、`secret`（≥16 位，未提供则自动生成）、`is_active`。响应中的 `secret` 只返回一次；列表与详情不会回显。
- 事件类型：`task.completed`、`task.failed`、`index.completed`、`workflow.completed`、`workflow.failed`、`workflow.node.started`、`workflow.node.completed`、`workflow.node.failed`、`workflow.node.waiting_approval`、`workflow.node.skipped`、`approval.decided`。节点级事件由工作流引擎的 `EventSink` 产生，循环子运行不会重复上报。
- 签名：请求头 `X-NexusFlow-Signature: sha256=<hex>`，对原始 body 计算 HMAC-SHA256；同时携带 `X-NexusFlow-Event`、`X-NexusFlow-Delivery`、`X-NexusFlow-Timestamp`。校验示例：

```python
expected = "sha256=" + hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()
if not hmac.compare_digest(expected, request.headers["X-NexusFlow-Signature"]):
    return 401
```

- 重试：非 2xx 或网络错误按指数退避（`WEBHOOK_MAX_ATTEMPTS` 默认 5，`WEBHOOK_RETRY_BASE` 默认 1s，上限 60s）；每次尝试更新 `webhook_deliveries`，`GET /v1/webhooks/{id}/deliveries` 查看状态、HTTP 码与响应体（截断 2KB），`?status=FAILED` 只看死信。
- 运维操作：`POST /v1/webhooks/{id}/test` 发送 `webhook.test` 测试投递；`POST /v1/webhooks/{id}/rotate-secret` 轮换 HMAC 密钥（新密钥仅返回一次，旧密钥立即失效）；`POST /v1/webhooks/{id}/deliveries/{deliveryId}/replay` 以保存的载荷重投单条；`POST /v1/webhooks/{id}/dead-letters/replay?limit=50` 批量重放 FAILED 投递。重放会新建投递记录，并把原 FAILED 记录标记为 `REPLAYED`，重复扫描不会再次发送。均为异步调度，结果写入投递日志。
- 事件接入：processing-worker / workflow-engine 使用 `GATEWAY_URL` + `WEBHOOK_EVENTS_TOKEN` 调用 `POST /v1/internal/events`；`WEBHOOK_EVENTS_TOKEN` 为空时该端点禁用（返回 503），审批事件仍由网关本地产生。
- 目标策略：`WEBHOOK_ALLOW_PRIVATE` 默认在 `APP_ENV=prod` 时为 `false`，拒绝回环、私网、链路本地与组播地址；`WEBHOOK_ALLOWED_HOSTS` 可配置精确域名或 `*.suffix` 通配白名单（逗号分隔）。创建订阅与每次投递都会重新校验主机，防止 DNS rebinding。本地联调需要指向 `127.0.0.1` 时显式设置 `WEBHOOK_ALLOW_PRIVATE=true`。
- 边界：投放目标仅支持 `http(s)`；仍为 HTTP 即时分发，未引入独立消息队列（死信通过 `FAILED` 记录 + 批量重放处理）。

**审批**

- 工具审批（Hub）：`GET /v1/approvals?status=pending` 查看待办，`POST /v1/approvals/{id}/decide` 提交 `{"decision":"approve|reject","reason":"..."}`；两条路径经 Gateway 时均要求 `workflow:run`。
- 审批有效期默认 600 秒（`ApprovalService` TTL），过期记录自动清理；仅第一次决策生效，重复决策返回 409。Postgres 模式通过 `UPDATE ... WHERE status='pending' ... RETURNING` 保证原子性。
- 审批通过后需重放调用：Chat 请求带 `approval_id`，`/v1/call` 通过 `envelope.approval_id`；DAG 使用 `POST /v1/workflows/runs/{id}/approve|resume`。
- `WORKFLOW_RUN_STORE_DRIVER=postgres` 时，run 快照与审批单（`workflow_executions` / `workflow_approvals`）跨重启与副本保留；loop 节点的每次迭代也作为子运行写入（`parent_run_id` / `parent_node_id` / `parent_index`，索引 `idx_wf_exec_parent`），顶层列表自动排除子运行，可用 `GET /v1/workflows/runs/{id}/children` 查看。未配置时仍为进程内状态，滚动重启会丢失挂起的 run。

**MCP**

- Server 传输：Streamable HTTP `POST /mcp`（JSON 或 `Accept: text/event-stream` 单次 SSE）、`GET /mcp`（服务端通知流）、`DELETE /mcp`（结束会话，`Mcp-Session-Id` 标识）；旧版 HTTP+SSE `GET /mcp/sse` + `POST /mcp/messages?session_id=...`；本地 stdio `python -m nexusflow_agents.mcp.stdio`。网关不代理，建议仅在内网暴露并设置 `AGENT_HUB_ADMIN_TOKEN` 保护。`AGENT_HUB_MCP_SESSION_DRIVER=postgres` 时会话存在性、租户与订阅写入共享 `mcp_sessions`，POST/GET/DELETE 可落在任意副本；SSE 响应流本身仍绑定当前副本。
- `AGENT_HUB_MCP_SERVERS=name=url,...` 在启动时连接外部 MCP；不可达只记录告警并跳过，不影响 Hub 启动。
- 外部工具注册为 `mcp.<server>.<tool>`，默认 `risk=external` 且需审批；`sandbox.execute` 默认不暴露，确需开放时设置 `AGENT_HUB_MCP_ALLOW_SANDBOX=true`。
- 所有传输均支持 `initialize`、`tools/list|call`、`resources/list|templates/list|read|subscribe|unsubscribe`、`prompts/list|get`。资源为只读：`nexusflow://agents` / `nexusflow://skills` / `nexusflow://tools`（支持 `nexusflow://agents/{name}`、`nexusflow://tools/{name}`）；`resources/subscribe` 后 `GET /mcp` 会在快照变化时推送 `notifications/resources/updated`，资源目录（agents / skills / tools）变化时推送 `notifications/resources/list_changed`（`initialize` 声明 `resources.listChanged=true`）。提示词为 `rag_answer` / `summarize` / `intent_classify`。

**审计**

- `GET /v1/audit?limit=100&action=tool.call&decision=denied&since=2026-11-01T00:00:00Z&until=2026-11-30T23:59:59Z`，按 `x-tenant-id` 过滤；`since` / `until` 支持 RFC3339 或 unix 秒；经 Gateway 时要求 `trace:read`。
- PII 命中记录为 `pii.mask` 事件，`detail.types` 给出各类型数量；默认仅发送脱敏后的内容给模型，回复默认保持脱敏（`RAG_PII_RESTORE_OUTPUT=true` 可还原）。
- `AGENT_HUB_AUDIT_DRIVER=postgres` 时事件写入 `audit_logs`（按租户、动作、时间可查）；未配置时退化为进程内环形缓冲（默认 2000 条），仅用于近期排障。
- 合规留存：新建的 `audit_logs` 按 `created_at` 月分区（`audit_logs_pYYYYMM`），启动时与每小时维护自动预建当月 + 次月分区，并按 `AGENT_HUB_AUDIT_RETENTION_DAYS`（默认 180，`0` 永久保留）整月 `DROP` 过期分区。已存在的非分区表不会自动改写，在手工迁移前退化为 `DELETE` 过期行；写入失败只记录告警，不阻断被审计的请求。
- 审计不保存工具入参全文，仅记录参数键、风险、决策、租户与 trace，避免凭据/代码泄漏。

## 9. 回滚与升级

- 滚动升级：逐个更新 `image` 标签后 `kubectl apply`，Deployment 默认使用 RollingUpdate。
- 数据库/模式：身份表（含 `knowledge_bases` / `kb_permissions` 与旧表迁移）在服务启动时以 advisory lock 自动迁移；多副本并发启动是安全的。
- 从 v1.1.0 之前升级：历史任务没有 `markdown_key`，重建索引会返回 `400`，需重新上传文件；既有向量与检索不受影响。
- 长期记忆存储迁移：先设置 `MEMORY_DRIVER=qdrant` + `MEMORY_QDRANT_URL` 并运行 `python -m nexusflow_agents.agents.memory.backfill` 回填旧 pgvector 向量，再切换流量；回滚 `MEMORY_DRIVER=postgres` 后，qdrant 模式期间新增的记忆需要重新抽取才能恢复语义召回。
- Agent Hub 迁移：K8s Deployment 已改为 `agent-hub`，旧 `rag-agent` Service 仍指向同一 selector，Gateway 的 `RAG_AGENT_URL` 无需修改；回滚可把镜像切回旧 `rag-agent` 版本。
- 能力回滚：关闭 `AGENT_HUB_TOOLS_ENABLED` / `AGENT_HUB_REASONING_ENABLED` / `AGENT_HUB_WORKFLOW_ENABLED` / `AGENT_HUB_MCP_ENABLED` / `AGENT_HUB_HITL_ENABLED` / `WORKFLOW_AGENT_NODE` / `HITL_ENABLED` 后滚动重启即可回到旧路径，无需回滚镜像。
- 回滚：`kubectl -n nexusflow rollout undo deploy/<name>`。PVC 中的数据不会随回滚删除。
