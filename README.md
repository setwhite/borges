# borges

Borges 是面向企业知识库的多模态 RAG 工程原型。它把文本、代码、PDF 和音频转成带定位信息的证据。用户可以直接检索，也可以让智能体多轮查找证据，返回带出处的回答或拒答。

## 继续开发

[Phase 2 的五项工程改动](docs/specs/phase2-roadmap.md)已完成，包括权限隔离和可恢复的后台入库。上次完整检查在临时库通过，未迁移原开发库，也未调用付费模型。

- **只想确认代码能跑**：依赖已安装时，在仓库根目录执行下面两条命令。不需要数据库、解析服务或模型密钥。
- **要运行服务**：先按[快速开始](#快速开始)准备隔离库，再[配置身份](#配置身份)。旧向量的模型不明，不能用当前模型名回填。
- **演示引用与版本更新**：用[本地演示](#本地演示)核对旧引用失效、后台接管和越权拒绝。不需要模型密钥。
- **继续双语评测**：在 bilingual-v1 上，BGE 限制 12 条候选与默认精排的 Recall@5 均为 94.79%，精排 Token 减少 62.1%。问答拒答阈值从 0.2 降至 0.02 未减少误拒。[英文 30 题对照](docs/specs/phase2-roadmap.md#英文-30-题对照)中，补齐媒体名和发布时间后，库内误拒从 6/20 降至 1/20，库外拒答仍为 10/10。默认语料和阈值不变。

```bash
pnpm --filter @borges/server run build
pnpm --filter @borges/server exec vitest run tests/cli.contract.test.ts tests/interfaces.seam.test.ts tests/snapshot.test.ts
```

业务接口默认要求 API Key，按租户、角色和 ACL 限制访问。当前是应用层隔离，不提供数据库行级安全或单点登录。数据库、镜像目录和解析服务只应对可信进程开放。解析、向量化、精排和问答可能向外部服务发送文件或原文。演示请用公开或合成数据。

## 快速开始

在仓库根目录用 Bash 执行。需要 Node ≥ 22.19、pnpm ≥ 9、uv、Python ≥ 3.12、just、ripgrep 和 Docker Compose。

首次安装或缺少依赖时：

```bash
pnpm install --frozen-lockfile
(cd workers/parser && uv sync --locked)
test -f .env || cp .env.example .env
```

### 准备数据库

先核对根目录 `.env` 和当前终端的 `DATABASE_URL`。下面的迁移会修改目标库，`just check` 也会写入并清理测试数据。优先使用单独创建的空库，不要直接沿用旧开发库的连接。

**升级旧库前请备份。** 新版需要[索引配置迁移](apps/server/drizzle/0001_index_profile.sql)和[入库队列迁移](apps/server/drizzle/0002_ingestion_queue.sql)。旧任务没有输入副本，不会被后台执行器领取。迁移不会猜测历史向量的模型。已有文档但缺少配置的信源将拒绝入库和语义检索，仍可使用 rg。优先在隔离库按原文[重建并验证](docs/specs/index-compatibility.md)。

```bash
just db-up                     # Docker 只在 WSL 时，改用 wsl.exe -e bash -lc 'docker compose up -d db'
docker compose ps db           # WSL: wsl.exe -e bash -lc 'docker compose ps db'
# 等 db 显示 healthy。确认目标是已创建的隔离库后再继续。
just db-migrate
just check
pnpm --filter @borges/server run build
```

### 本地演示

使用已迁移的本机隔离库。连接地址只接受 `localhost`、`127.0.0.1` 或 `[::1]`，不带 URL 参数。库名以 `borges_demo_` 或 `borges_eval_` 开头，后缀只用小写字母、数字和下划线。演示不会建库、执行迁移或回退到开发库。

```bash
(
  read -rsp '隔离库 PostgreSQL 连接地址: ' demo_db || exit 1
  echo
  BORGES_DEMO_DATABASE_URL="$demo_db" just --no-dotenv demo
)
```

演示使用真实数据库、CLI 和 HTTP 处理程序，向量服务用本机替身。终端会自动核对《差旅制度》的修订过程：

| 任务状态 | 预期结果 |
| --- | --- |
| PENDING | 新版已入队，移除原文件。 |
| INDEXING | 模拟租约过期，旧版仍显示 30 天。 |
| READY | 另一个执行器从快照接管，新版显示 15 天。旧引用和无权读取的新版都返回 404。 |

演示结束后清理临时信源和文件，不启动常驻服务。手动查阅已有文档时，先[配置身份](#配置身份)，再[启动 HTTP 服务](#其他入口)并打开[引用查看页](#查看引用原文)。

## 配置身份

在 Bash 中为本次本机演示生成一个 default 租户管理员。下面的命令不会打印密钥或修改 .env。在同一终端启动服务和 CLI。

```bash
export BORGES_API_KEY="$(node -p 'require("node:crypto").randomBytes(32).toString("base64url")')"
export BORGES_API_KEYS="$(node -p 'JSON.stringify([{sha256:require("node:crypto").createHash("sha256").update(process.env.BORGES_API_KEY).digest("hex"),tenantId:"default",role:"admin",aclTags:[]}])')"
```

长期使用时，为每个身份单独生成随机密钥。服务端只配置 BORGES_API_KEYS，值为单行 JSON 数组，每项包含密钥的 SHA-256 小写十六进制摘要、租户、角色和标签。轮换或撤销后重启进程。不要提交密钥，不要用人类密码代替随机密钥。

- HTTP：请求头使用 `Authorization: Bearer <key>`。仅健康检查 `GET /health` 和不含数据的查看页 `GET /viewer` 允许匿名访问。远程访问需要 TLS。已移除接受本机文件路径的 `POST /documents`。
- CLI 和 MCP：本机进程从 BORGES_API_KEY 读取当前凭证，也需要摘要列表。它们直连数据库，只能在可信机器运行。MCP 工具参数不能切换身份。
- reader 可列出可见信源和文档、检索、问答及查看引用原文。editor 还可在本机入库、查询可见任务。admin 还可创建信源、删除可见文档。角色不绕过租户和 ACL。评测和端到端冒烟脚本需要 default 租户的 admin。

读请求省略租户和标签时使用密钥绑定的范围。显式指定时只能缩小范围。空 ACL 表示租户内可见；非空 ACL 至少匹配一个标签。信源和文档要分别满足条件。新文档默认继承信源 ACL；更新受限文档时须保留原 ACL。详见[权限规则与验证](docs/specs/phase2-roadmap.md)。

## 接口

### CLI

just 会加载根目录的 .env（[配置模板](.env.example)），直接运行 Node 时要显式加载。保持相同的工作目录，避免入库和检索把相对路径 `MIRROR_ROOT` 解析到不同位置。

```bash
borges() { (cd apps/server && node --env-file=../../.env dist/interfaces/cli/bin.js "$@"); }
borges sources list                     # 只读，不需要模型密钥
# 空库可先执行 borges sources create --name handbook
read -rp '填入返回的 sourceId: ' id
borges documents list --source-id "$id"
```

要试一次真实入库，选用非评测信源。以下命令可能产生费用。入库需要配置 `EMBEDDING_*`（1536 维）。检索默认需要精排凭据，可用 `RERANK_MODE=off` 关闭。问答和超边抽取需要 `OPENAI_*` 与 `LLM_MODEL`。

```bash
borges ingest --source-id "$id" --file ../../README.md  # 确认 data.status 为 READY
borges search --source-id "$id" --query ParadeDB --mode rg --format text
borges ask --source-id "$id" --query 'Borges 把文档写入什么数据库？'
```

文本和代码由主服务直读。PDF 和音频需配置相应的 MinerU 或 DeepSeek 凭据，另开终端运行 `just parser-serve`，入库时传绝对路径。

### 查看引用原文

从问答的 `citations` 或检索命中中取出 `chunkId`。以下方式都直接读取分块，不重新检索，不调用模型。

- 浏览器：[启动 HTTP 服务](#其他入口)后，打开[引用查看页](http://127.0.0.1:3000/viewer)。粘贴分块 ID 和 API Key，不加 `Bearer` 前缀。点击“查看原文”后密钥自动清空。点击“清空”可移除原文并取消未完成的请求。
- CLI：`borges chunks get --chunk-id "$chunkId" --format text`。去掉 `--format text` 返回 JSON。
- HTTP：`GET /chunks/{chunkId}`，使用 Bearer 凭证。
- MCP：调用 `get_chunk`，参数为 `{"chunkId":"<分块 UUID>"}`。

页面展示文档标题、版本、原文和定位信息。接口还返回信源、文档和分块 ID。每次读取都按当前身份校验权限。文档被替换或删除后，旧引用与无权读取、不存在的分块一样返回 `resource_not_found`。页面统一提示引用不可用，不会跳转到新版。

### 控制精排用量

默认 `RERANK_MODE=always`，不截断候选、不限制请求次数、不缓存。下列示例沿用上面的 Bash 函数和信源。关闭精排只省去 Rerank，语义检索仍会调用向量模型。

```bash
# 无精排凭据也能检索。仅影响这次调用。
RERANK_MODE=off borges search --source-id "$id" --query ParadeDB --mode hybrid

# 已有精排额度时才使用。最多一次远程精排，相同请求可跨进程复用。
RERANK_MAX_CANDIDATES=12 RERANK_MAX_REQUESTS=1 RERANK_CACHE_DIR=.data/rerank-v1 \
  borges search --source-id "$id" --query ParadeDB --mode hybrid
```

- **关闭精排**：hybrid 返回 RRF 融合分数，hyperedge 返回共享实体计数，rg 不变。前两者不是相关性概率，不能套用问答阈值。此时只支持检索和 retrieval-only 评测，ask 与 full 评测会在模型调用前报错。
- **限制候选**：`RERANK_MAX_CANDIDATES` 为正整数。只截断融合或超边扩展后的队列，不缩小初始召回池。若请求的 topK 更大，则保留到 topK。Agent 对 rg 证据的最终校验不截断。
- **限制请求**：`RERANK_MAX_REQUESTS` 为非负整数。设为 0 时只允许命中缓存，不是关闭精排。预算在单个应用实例内共享，包含所有租户、Agent 工具检索和 rg 校验，失败请求也计数。每次 CLI 调用、每次评测或服务重启都会重新计数。这不是 Token 或金额上限。耗尽后返回 `rerank_budget_exhausted`（HTTP 429、CLI 退出码 6），不降级、不自动重试。
- **复用分数**：`RERANK_CACHE_DIR` 留空禁用。相对路径从进程工作目录解析。仅复用同租户、同端点、同模型且查询和有序候选文本完全一致的整批请求。文件名为摘要，内容只有位置和分数。使用可信的本地私有目录，不跨部署共用。缓存不会自动过期，模型同名更新时更换目录。并发首次请求可能各自计费。
- **查看用量**：评测摘要和报告的 `run.rerank` 记录策略及用量，关闭时 usage 为 null。其他入口可用 `LOG_LEVEL=debug` 查看累计值。requests 和 documents 是发往上游的请求数和分块数，cacheHits 是命中的批次数。reportedTokens 优先累计服务返回的 `usage.total_tokens`，硅基流动则取 `meta.tokens` 中输入与输出 Token 之和。unreportedRequests 是缺少用量的请求数，不要把缺报当成免费。

### 本机后台入库

默认的 `ingest` 仍等待完成。加 `--async` 时，CLI 先保存输入副本并写入任务，再返回 `PENDING`。此时可以移动原文件。提交和执行都需 editor 或 admin。建议在同一终端、同一配置下试跑：

```bash
borges ingest --async --source-id "$id" --file ../../README.md
read -rp '填入返回的 jobId: ' job
borges worker --once                    # 领取最早可执行的一项，空队列返回 data: null
borges jobs get --job-id "$job"         # 以 data.status 为准，READY 才表示成功
```

持续处理队列时运行 `borges worker`。按 Ctrl+C 会等当前任务结束再退出。执行器可能调用付费服务。进程意外退出后，重启执行器接管租约已到期的任务，不要重复提交。

命令退出码为 0 不代表入库成功。看 `data.status`：`PENDING` 等待领取，`PARSING` 和 `INDEXING` 表示处理中，`READY` 表示成功，`FAILED` 时查看 `data.errorCode`。`worker --once` 不指定任务，返回的 jobId 可能不是刚提交的那一个。

快照包含原文。使用受限、持久的本机目录。提交端和执行器必须共用数据库、`INGEST_SNAPSHOT_ROOT` 与 `MIRROR_ROOT`，解析服务必须能读取快照。详见[故障恢复与限制](docs/specs/phase2-roadmap.md)。

### 其他入口

在 `apps/server` 下运行：

- HTTP：`node --env-file=../../.env dist/interfaces/http/bin.js`，用 Bearer 凭证读取 [OpenAPI](http://127.0.0.1:3000/openapi.json)。
- MCP：`node --env-file=../../.env dist/interfaces/mcp/bin.js`，只读，使用 stdio。

## 文档

- 了解实现：[架构与实测边界](docs/ARCHITECTURE.md) · [术语表](docs/GLOSSARY.md) · [架构决策](docs/adr/)
- 核对行为：[CLI 契约](docs/adr/0005-agent-first-cli-contract.md) · [索引兼容与重建](docs/specs/index-compatibility.md) · [Phase 2 验收记录](docs/specs/phase2-roadmap.md)
- 查历史：[Phase 1 原始规格](docs/specs/phase1-core.md) · [历史审计](docs/audit/)

## 许可证

[AGPL-3.0](LICENSE)。可以自用、修改、分发。如果把修改后的版本作为网络服务对外提供，必须同样以 AGPL-3.0 公开源码。商业授权可另行洽谈。
