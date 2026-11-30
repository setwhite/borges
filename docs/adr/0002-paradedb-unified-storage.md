# ADR-0002 采用 ParadeDB 作为一体化存储底座

## 决定

持久化与检索只用 ParadeDB 官方 Docker 镜像，镜像内置 PostgreSQL、`pgvector` 与 `pg_search` BM25 扩展。所有核心表从首期起预留 `tenant_id` 与 `acl` 字段。Schema 与迁移由 `drizzle-orm` 管理。

## 为什么

- 单一 PostgreSQL 实例同时承载信源元数据、`IngestionJob` 状态机、向量索引、原生 BM25 词法索引与 `Event`、`Entity` 关系表。文档版本替换与索引更新可在同一事务内保证强一致。
- 不必额外部署独立向量库或搜索引擎，如 Qdrant、Elasticsearch。也不必自研中文分词与倒排索引。该组合已有 [WeKnora 默认检索存储](https://weknora.weixin.qq.com/docs/03-features/05-retrieval-engines.html) 的生产验证。
- 预留 `tenant_id` 与 `acl` 字段后，未来的多租户与 RBAC 预过滤可在单库内完成，不必迁移存储架构。

## 代价

- 部署强依赖 ParadeDB 镜像，或依赖支持 `pgvector` 与 `pg_search` 的 PostgreSQL 环境。未装扩展的普通托管库跑不起来。
- 带选择性过滤条件执行 HNSW 向量查询时，必须显式开启 `pgvector >= 0.8` 的 `iterative_scan` 参数，并严格对齐索引类型转换表达式。否则会漏召回，或退化成全表扫描。
