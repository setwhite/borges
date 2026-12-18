# ADR-0005 Agent-First CLI 契约

状态：Accepted

## 决定

把 `borges` CLI 从「默认 JSON 信封 + 非零退出码」升级为完整的 Agent-First 契约。参考 [WeKnora CLI](https://weknora.weixin.qq.com/docs/05-clients/02-cli)。

- stdout 只写成功结果，stderr 只写结构化错误。成功信封保持 `{ "ok": true, "data": ... }`。错误信封统一为 `{ "ok": false, "error": { "code", "message", "retryable", "hint", "retry_argv" } }`，`hint` 与 `retry_argv` 按需出现。`--format text` 同样遵守流分离。
- 退出码按错误类别划分，不再一律用 `1`：

  | 退出码 | 含义 | 对应错误码 |
  | --- | --- | --- |
  | `0` | 成功 | 无 |
  | `1` | 内部或未分类错误 | 未捕获异常、`internal_error` |
  | `2` | 参数解析错误 | 未知命令、缺必填参数、非法 `--format` / `--mode` / `--top-k` |
  | `4` | 资源不存在 | `source_not_found` |
  | `5` | 输入值非法 | `invalid_request`、`rg_invalid_pattern`、`rg_sandbox_escape` |
  | `6` | 精排请求预算耗尽，不自动重试 | `rerank_budget_exhausted` |
  | `7` | 上游依赖失败 | `embedding_failed`、`bm25_failed`、`dense_failed`、`hyperedge_failed`、`rerank_failed`、`rg_failed`、`rg_unavailable`、`model_failed` |
  | `10` | 待人类确认 | 新增 `confirmation_required` |
  | `124` | 操作超时 | `rg_timeout`、`rerank_timeout` |
  | `130` | 被信号取消 | 用户中断 |

  `3` 认证失败暂留空位。
- 破坏性命令在 JSON 或非 TTY 场景下未带 `-y/--yes` 时，不执行任何变更，直接以 `10` 返回 `confirmation_required`。当前破坏性命令只有 `delete`。
- 错误体提供机器可读的 `retry_argv: string[]` 与人类可读的 `hint`。`retry_argv` 从已校验的参数重建，不拷贝原始 argv。破坏性命令的 `retry_argv` 只供人类确认，调用方不得自动执行。
- 未来的流式命令采用裸 NDJSON，例如 `borges ask --stream`。每行一个自描述事件 `{ "type": "...", ... }`，不包外层信封。首行事件携带会话与查询标识。

## 为什么

- Agent 把 stdout 当数据源，把退出码与 stderr 当控制流。Phase 1 把错误信封也写到 stdout，`borges search ... | jq '.data[]'` 会因错误 JSON 进入管道而失败。
- 退出码比匹配错误文本稳定。调用方不必理解领域错误码，就能区分改参数、重试、超时与询问人类。
- `retry_argv` 消除调用方猜参数的成本。它只从已校验字段重建，可避免把注入内容、越权作用域或密钥带回请求。
- 裸 NDJSON 支持逐行增量消费，不必等完整回答缓冲成一个大信封。

## 代价

- 这会破坏 Phase 1 已交付的 CLI 契约：错误从 stdout 移到 stderr，退出码从 `1`、`2` 扩展成矩阵。现有脚本、冒烟与单测必须同步改，发布说明要显式标注。
- 要维护「领域错误码 → 退出码」唯一映射，并为每个分支补契约测试。新增错误码漏映射时，测试必须失败。
- `retry_argv` 要按命令单独构造与测试，且不得包含密钥、绝对路径等敏感字段。
- 退出码矩阵是长期兼容承诺，新增类别需修订本 ADR，不能随手占用空位。
