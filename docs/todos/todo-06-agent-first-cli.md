# todo-06 Agent-First CLI 契约升级

- [x] 已完成
- Spec: docs/specs/phase2-roadmap.md
- ADR: docs/adr/0005-agent-first-cli-contract.md

## 交付物

- 在 `apps/server/src/interfaces/cli/` 严格分流两条流。成功只写 stdout，默认是 `{ ok: true, data }` 信封，`--format text` 输出可读文本。错误只写 stderr，默认是 `{ ok: false, error: { code, message, retryable, hint?, retry_argv? } }`，`--format text` 输出可读错误行。
- 落实 ADR-0005 退出码矩阵：`0` 成功、`1` 内部错误、`2` 参数解析错误、`4` 资源不存在、`5` 输入值非法、`7` 上游依赖失败、`10` 待人类确认、`124` 操作超时。`130` 沿用 Node 对 SIGINT 的默认退出行为，不额外安装信号处理器。
- 参数解析错误拆成 `unknown_command`、`missing_command` 与 `invalid_argument`，统一退出码 `2`，并给出修复提示。
- 新增 `borges delete <documentId>`，接入 `IngestionSeam.deleteDocument`。实现不读 TTY，任何场景都必须显式传 `-y/--yes`。未传时不调用删除，以退出码 `10` 返回 `confirmation_required`、`retryable: false` 与含 `--yes` 的 `retry_argv`。
- 删除沿用 Seam 的幂等语义：文档不存在时同样返回成功信封，与 HTTP `DELETE /documents/:documentId` 的 204 一致。CLI 不直接查 storage 判存在性。
- `retry_argv` 只从已校验参数重建，只在可重试失败或待确认时出现。可重试失败指上游失败与超时。`ingest` 的 `--file` 携带绝对路径，因此不返回 `retry_argv`。
- 新增 `apps/server/tests/cli.contract.test.ts`。`apps/server/tests/interfaces.seam.test.ts` 的 CLI 断言同步改为校验 stdout 与 stderr 分流。

## 验收标准

- 成功命令：stdout 为合法 JSON 信封，stderr 为空，退出码 `0`。
- 非法参数或缺必填项：stdout 为空，stderr 含 `code`、`retryable` 与 `hint`，退出码 `2`。
- `delete` 未带 `--yes`：stdout 为空，stderr 含 `confirmation_required` 与重建的 `retry_argv`，退出码 `10`，且 `deleteDocument` 零调用。
- `delete` 带 `--yes`：调用 `deleteDocument`，stdout 为成功信封，退出码 `0`。
- 退出码与 `retryable` 对应如下。资源不存在返 `4`，`retryable: false`。输入值非法返 `5`，`retryable: false`。上游失败返 `7`，`retryable: true`。超时返 `124`，`retryable: true`。
- `just check` 与 `pnpm --filter @borges/server run build` 全绿，`pnpm exec knip` 零新增告警。

## 范围外

- 流式命令与 NDJSON 事件：后端尚未提供流式接口，留待后续按 ADR-0005 实现。本次不伪造 `--stream`。
- HTTP 与 MCP 行为、业务内核与存储层不改。

## 前置

- `docs/todos/todo-05-pi-agent-interfaces.md`
