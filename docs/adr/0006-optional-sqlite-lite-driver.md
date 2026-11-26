# ADR-0006 可选 SQLite Lite 驱动

状态：Proposed

## 决定

在 `storage/` 引入驱动开关，`DB_DRIVER` 取值 `paradedb`（默认）或 `sqlite`；领域层、Seam 与 HTTP / MCP / CLI 契约不随驱动变化，参考 [WeKnora Lite 模式](https://weknora.weixin.qq.com/docs/02-architecture/01-overview) 与 [WeKnora 数据库与迁移](https://weknora.weixin.qq.com/docs/06-development/02-database-schema)。

- 标准版继续使用 ParadeDB：PostgreSQL + `pgvector` HNSW + `pg_search` BM25，承担并发、多租户与生产部署。
- Lite 版使用 SQLite + `sqlite-vec` 向量扩展 + FTS5 `bm25()`，承载同样 7 张核心表：`sources`、`documents`、`ingestion_jobs`、`chunks`、`events`、`entities`、`event_entities`。
- `rg` 模式不依赖数据库，两种驱动共用同一实现与沙箱。
- 迁移分目录维护：PostgreSQL 保留 `apps/server/drizzle/`；新增 `apps/server/drizzle-sqlite/` 与 `drizzle.sqlite.config.ts`。
- SQLite 连接固定启用 WAL、`busy_timeout=5000`、`foreign_keys=on`，并显式加载 `sqlite-vec` 扩展。

## 不变量边界

- Lite 仅面向个人本地、离线演示与单用户；不承诺并发写、多实例共享库文件、多租户生产 SLA，也不替代 ParadeDB 的生产定位。
- 两种驱动共用同一组 Seam 契约测试：命中必须带完整 `anchor`，`tenant_id` / `acl` 预过滤不得失效，任一召回路径失败必须显式报错。
- 不允许静默降级：SQLite 没有 `hnsw.iterative_scan` 等价能力时，必须在驱动层先按 `tenant_id` / `source_id` 过滤再做 KNN，或显式报错。
- `tenant_id` 与 `acl` 列在 Lite 中保留，允许单租户取值，但 Schema 不裁剪。
- `chunks.content` 逐字原文与 `context_header` 分列的不变量不变；Lite 不引入新的摘要或截断。

## 为什么

- 消除 Docker / WSL 前置依赖：Windows 与 macOS 用户装完 Node、`pnpm`、`uv` 与 `ripgrep` 即可启动，适合演示与个人使用。
- WeKnora 已用 `DB_DRIVER=sqlite` + `sqlite-vec` + 独立 SQLite 迁移目录验证该形态可行，可复用其边界划分。
- 现有领域层已按 Seam 切开，驱动切换只落在 `storage/`、迁移与少量 SQL 方言适配，检索、入库与智能体逻辑不需要重写。

## 代价

- 维护两套迁移与方言：`uuid` 改 `TEXT` 并由应用侧生成，`text[]` 改 JSON 文本，`jsonb` 改 `TEXT`，`timestamptz` 改 ISO 字符串或毫秒整数，`vector(1536)` 改 `BLOB`，PostgreSQL 枚举改 `TEXT + CHECK`。新增列必须同步两条路径。
- `drizzle-orm` 需要两套 `sqlite-core` / `pg-core` Schema 定义，或把列类型参数化；`drizzle-kit` 也要按 dialect 分别生成。改动表结构时要防漂移，需加跨驱动结构对照测试。
- BM25 分数不可比：FTS5 `bm25()` 与 `pg_search` 的量纲不同。RRF 按名次融合不受影响，但重排阈值与 `AGENT_REFUSAL_THRESHOLD` 必须按驱动分别标定。
- SQLite 单写者与 WAL 锁会限制入库并发，长事务阻塞写入；Lite 明确不支持多实例共享同一库文件。
- 测试矩阵翻倍：除现有 ParadeDB 套件外，至少增加一条无 Docker 的 SQLite 冒烟，否则 Lite 只会停留在文档里。

## 不做的

- 不追求与 `pg_search` 一致的中文分词效果，也不承诺两驱动返回同分同序。
- 不在 Phase 2 引入 MySQL、DuckDB 等其他驱动。
