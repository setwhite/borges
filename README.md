# borges

Borges 是面向企业知识库的多模态 RAG 工程原型。它把文本、代码、PDF 和音频转成带定位信息的证据。用户可以直接检索，也可以让智能体多轮查找证据，返回带出处的回答或拒答。

[核心流程](docs/specs/phase1-core.md)、[CLI 契约](docs/adr/0005-agent-first-cli-contract.md)和双语评测工具已实现。先看[架构与实测边界](docs/ARCHITECTURE.md)，再按[路线图](docs/specs/phase2-roadmap.md)验证版本更新和引用是否可靠。

当前只适合可信本地环境。接口没有用户鉴权，租户与 ACL 字段只是过滤条件。解析、向量化、精排和问答可能向外部服务发送文件或原文。演示请用公开或合成数据。

## 快速开始

在仓库根目录用 Bash 执行。需要 Node ≥ 22.19、pnpm ≥ 9、uv、Python ≥ 3.12、just、ripgrep 和 Docker Compose。

首次安装或缺少依赖时：

```bash
pnpm install --frozen-lockfile
(cd workers/parser && uv sync --locked)
test -f .env || cp .env.example .env
```

恢复已有环境时从这里开始。确认 `DATABASE_URL` 指向本地开发库，测试会写入并清理测试数据。

**升级旧库前请备份。** 新版需要[索引配置迁移](apps/server/drizzle/0001_index_profile.sql)。迁移不会猜测历史向量的模型。已有文档但缺少配置的信源将拒绝入库和语义检索，仍可使用 rg。优先在隔离库按原文[重建并验证](docs/specs/index-compatibility.md)。

```bash
just db-up                     # Docker 只在 WSL 时，改用 wsl.exe -e bash -lc 'docker compose up -d db'
docker compose ps db           # WSL: wsl.exe -e bash -lc 'docker compose ps db'
# 等 db 显示 healthy。新库或有未应用的迁移时运行 just db-migrate
just check
pnpm --filter @borges/server run build
```

## 接口

just 会加载根目录的 .env（[配置模板](.env.example)），直接运行 Node 时要显式加载。保持相同的工作目录，避免入库和检索把相对路径 `MIRROR_ROOT` 解析到不同位置。

```bash
borges() { (cd apps/server && node --env-file=../../.env dist/interfaces/cli/bin.js "$@"); }
borges sources list                     # 只读，不需要模型密钥
# 空库可先执行 borges sources create --name handbook
read -rp '填入返回的 sourceId: ' id
borges documents list --source-id "$id"
```

要试一次真实入库，选用非评测信源。以下命令会写库并调用外部模型。先在 .env 配置 `EMBEDDING_*`（1536 维）和 `RERANK_*`。问答和超边抽取还需要 `OPENAI_*` 与 `LLM_MODEL`。

```bash
borges ingest --source-id "$id" --file ../../README.md  # 确认 data.status 为 READY
borges search --source-id "$id" --query ParadeDB --mode rg --format text
borges ask --source-id "$id" --query 'Borges 把文档写入什么数据库？'
```

文本和代码由主服务直读。PDF 和音频需配置相应的 MinerU 或 DeepSeek 凭据，另开终端运行 `just parser-serve`，入库时传绝对路径。

其他入口在 `apps/server` 下运行：

- HTTP：`node --env-file=../../.env dist/interfaces/http/bin.js`，默认 [OpenAPI](http://127.0.0.1:3000/openapi.json)。
- MCP：`node --env-file=../../.env dist/interfaces/mcp/bin.js`，只读，使用 stdio。

## 文档

[术语表](docs/GLOSSARY.md) · [架构决策](docs/adr/) · [历史审计](docs/audit/)

## 许可证

[AGPL-3.0](LICENSE)。可以自用、修改、分发。如果把修改后的版本作为网络服务对外提供，必须同样以 AGPL-3.0 公开源码。商业授权可另行洽谈。
