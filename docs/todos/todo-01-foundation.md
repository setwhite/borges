# todo-01 基础设施与契约骨架

- [x] 已完成
- Spec: docs/specs/phase1-core.md
- 验收: AC1

## 交付物

- 初始化 `pnpm` workspace 与 `workers/parser` 的 `uv` 双栈目录骨架。创建根目录 `justfile`，提供 `just check` 统一门禁入口。
- 编写 ParadeDB Docker Compose 配置与 `drizzle-orm` 初始迁移。迁移含 7 张表：`sources`、`documents`、`ingestion_jobs`、`chunks`、`events`、`entities`、`event_entities`。迁移另含 `tenant_id` 与 `acl` 预留列，以及 `pgvector`、`pg_search` 索引。
- 编写 `schemas/evidence-ir.schema.json`。补 TypeScript 侧 `zod` 与 Python 侧 `pydantic` v2 的双端契约校验单测。
- 配置 `dependency-cruiser` 架构边界规则，跑通双端空白基线 QA。

## 前置

无
