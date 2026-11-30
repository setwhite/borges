# todo-03 入库状态机与索引管线

- [x] 已完成
- Spec: docs/specs/phase1-core.md
- 验收: AC3、AC4

## 交付物

- 实现 `apps/server/src/ingestion/`，内容包括 SHA-256 幂等判重、同名文档原子版本替换、显式 `IngestionJob` 状态机、纯文本与代码直读、只读沙箱镜像同步。还要调用本地 FastAPI 解析服务，带超时与 `x-request-id` 透传。
- 实现 `apps/server/src/indexing/`，内容包括受保护区间识别、Markdown 跨块表格表头自动补齐、`context_header` 独立生成并落库、向量与 BM25 写入，以及可选的 `Event` 与 `Entity` 抽取入库。
- 在 `IngestionSeam` 补齐幂等、版本替换与单文件故障隔离测试。

## 前置

- `docs/todos/todo-02-parser-worker.md`
