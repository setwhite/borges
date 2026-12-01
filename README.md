# borges

> Phase 1 开发中。接口、表结构与契约随时可能变动。

Borges 是本地优先的多模态知识库。它把 PDF 与音频解析成统一的 EvidenceIR，写入 Postgres，索引由 pgvector 与 ParadeDB pg_search 承担。查询经三种检索模式与智能体接口返回结果，每条结果带页码、时间或行号锚点。

## 进度

- [x] [todo-01 双栈骨架](docs/todos/todo-01-foundation.md)：ParadeDB 迁移、7 张核心表含 tenant_id 与 acl
- [x] [todo-02 解析服务](docs/todos/todo-02-parser-worker.md)：本地 FastAPI 解析服务，MinerU PDF 与 DeepSeek ASR 两个插件
- [x] [todo-03 入库与索引](docs/todos/todo-03-ingestion-indexing.md)：状态机、版本替换、分块与索引
- [x] [todo-04 三模式检索](docs/todos/todo-04-tri-mode-retrieval.md)：hybrid / hyperedge / rg
- [x] [todo-05 Pi Agent 接口](docs/todos/todo-05-pi-agent-interfaces.md)：HTTP、MCP、CLI
- [x] [todo-06 Agent-First CLI 契约](docs/todos/todo-06-agent-first-cli.md)：JSON 信封、退出码矩阵与可执行 retry_argv
- [x] [todo-07 离线定量评测](docs/todos/todo-07-eval-harness.md)：RGB 与 MultiHop-RAG 转译、recall@k / MRR 与归因报告

验收标准见 [Phase 1 核心闭环规格](docs/specs/phase1-core.md)，共 AC1 到 AC7。

## 组成

| 路径 | 说明 |
| --- | --- |
| `apps/server` | TypeScript 服务端，按 ingestion / indexing / retrieval / agent / eval / interfaces 切片 |
| `apps/server/scripts` | 评测入口。`just eval-fetch` 抽样语料，`just eval-retrieval` 只跑检索，`just eval` 跑完整问答 |
| `workers/parser` | Python + FastAPI 无状态解析服务，只产出 EvidenceIR |
| `schemas/evidence-ir.schema.json` | 双端共享的契约，Pydantic 与 zod 都按它校验 |
| `docs/` | 规格、架构、ADR、术语、todo 与审计报告 |

## 快速开始

前置：Node 22、pnpm 9、uv、Docker、ripgrep。

```bash
pnpm install
(cd workers/parser && uv sync)
cp .env.example .env      # 填密钥，见「配置」
just db-up                # 启动 ParadeDB 容器
just db-migrate
just check                # 双端 QA 门禁
```

单独起解析服务：

```bash
just parser-serve         # 只监听 127.0.0.1:8001
curl -s -X POST http://127.0.0.1:8001/parse \
  -H 'content-type: application/json' \
  -d '{"filePath":"C:/path/to/sample.pdf"}'
```

## 接口

构建后可分别启动 HTTP、MCP stdio 与 CLI，三者都只调用领域 Seam：

```bash
pnpm --filter @borges/server build
node apps/server/dist/interfaces/http/bin.js              # 默认 127.0.0.1:3000，OpenAPI 见 /openapi.json
node apps/server/dist/interfaces/mcp/bin.js               # MCP stdio
node apps/server/dist/interfaces/cli/bin.js sources list  # 默认 JSON 信封
node apps/server/dist/interfaces/cli/bin.js sources create --name handbook
node apps/server/dist/interfaces/cli/bin.js documents list --source-id <uuid>
node apps/server/dist/interfaces/cli/bin.js search --query revenue --source-id <uuid> --format text
```

## 配置

`cp .env.example .env` 后按文件内注释填写。最小可运行需要：

- `DATABASE_URL`：ParadeDB 连接串，默认指向 `just db-up` 起的容器。
- `EMBEDDING_API_KEY` / `EMBEDDING_BASE_URL` / `EMBEDDING_MODEL`：入库与检索共用。三项必填，缺项在构造时抛错。
- `RERANK_API_KEY` / `RERANK_BASE_URL` / `RERANK_MODEL`：`hybrid` 与 `hyperedge` 精排必填，智能体复核 `rg` 证据也必填。构造检索服务与智能体服务时统一校验。
- `MINERU_API_TOKEN`、`DEEPSEEK_API_KEY`：解析服务的两个上游凭据。
- `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `LLM_MODEL`：智能体对话必填。信源开启 `extract_hyperedge` 时，超边抽取共用同一模型。
- `AGENT_REFUSAL_THRESHOLD`：可选，最高相关性低于该值时智能体强制拒答，默认 `0.2`。

## 文档

- [架构与不变量](docs/ARCHITECTURE.md)：模块边界、测试 seam、质量门禁
- [领域术语表](docs/GLOSSARY.md)：信源、分块、上下文头等术语与代码标识
- [ADR](docs/adr/)：六条决策，覆盖双栈分工、ParadeDB、EvidenceIR、三模式检索、Agent-First CLI 与 SQLite Lite
- [Phase 2 候选路线图](docs/specs/phase2-roadmap.md)：评测、CLI 契约、解析插件与 Lite 模式的建议优先级

## 许可证

[AGPL-3.0](LICENSE)。可以自用、修改、分发。如果把修改后的版本作为网络服务对外提供，必须同样以 AGPL-3.0 公开源码。商业授权可另行洽谈。
