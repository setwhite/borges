# todo-06 Agent-First CLI 契约升级审计报告

结论：通过

## 验收

证据基础：真实二进制 `apps/server/dist/interfaces/cli/bin.js`，先跑 `pnpm --filter @borges/server run build`。逐条实跑用两个脚本。`.tmp/cli-audit/run.sh` 有 90 项断言，pass=90 fail=0。`.tmp/cli-audit/xtra.sh` 有 5 项，pass=5 fail=0，另加 6 个探针。脚本按约束已删除。本机无 `jq`，stdout 的可解析性用 `JSON.parse` 等价校验。

- AC1 通过：成功命令的 stdout 是合法 JSON 信封，stderr 为空，退出码 0。
  - `node apps/server/dist/interfaces/cli/bin.js sources list` 得到 exit=0，stdout 为 `{"ok":true,"data":[...]}`，共 565B，stderr 0B。`ingest` 创建真实文档后 job 为 READY，它与 `delete --yes` 同样 exit=0、stderr 0B。
  - `--format text` 成功时 stderr 也是 0B。`sources list --format text` 与 `delete <id> -y --format text` 均如此，后者输出 `Deleted document <id>.`。
  - help/version 走成功路径：`--help`、`help`、`help sources`、`--version` 均 exit=0、stdout 有内容、stderr 0B。
- AC2 通过：非法参数或缺必填项时 stdout 为空，stderr 含 `code`、`retryable` 与 `hint`，退出码 2。
  - 12 个用例全部 exit=2 且 stdout 0B：缺 `--source-id`、`--top-k 100000`、`--mode bogus`、`--format yaml`、`nope`、裸调用、`sources`（缺子命令）、`help nope`、`--bogus`、`delete --yes`（缺 documentId）、`delete "" --yes`、`--query ""`。
  - code 分流正确。`invalid_argument` 覆盖 `--top-k`、`--mode`、`--format`、`--bogus` 与空 id。`unknown_command` 覆盖 `nope` 与 `help nope`。`missing_command` 覆盖裸调用与 `sources`，前者给出 "borges needs one of: sources, ingest, search, ask, delete"，后者给出 "borges sources needs one of: list"。
  - 上一轮质量建议里的两条已随之修好：`--top-k 100000` 直达检索，`sources` 缺子命令输出 `(outputHelp)`。实跑编号 b-bad-topk 与 b-group-no-sub。
- AC3 通过：`delete` 未带 `--yes` 时 stdout 为空，stderr 含 `confirmation_required` 与重建的 `retry_argv`，退出码 10，`deleteDocument` 零调用。
  - `delete <id>` 得到 exit=10，stdout 0B。stderr 含 `confirmation_required`、`"retryable": false` 与 `retry_argv: ["borges","delete","<id>","--yes"]`。`--format text` 同样退 10，输出 `error:`、`hint:` 与 `retry:` 三行。
  - 零删除已实跑证明。拒绝前后 `select count(*) from documents where id='<id>'` 都是 1。单测另断言 `calls.deletes === []`，见 `apps/server/tests/cli.contract.test.ts:400`。
- AC4 通过：`delete` 带 `--yes` 时调用 seam，stdout 为成功信封，退出码 0。
  - `delete <id> --yes` 得到 exit=0、stdout `{"ok":true,"data":{"documentId":"<id>","deleted":true}}`、stderr 0B，库内该文档从 1 变 0。`-y` 短选项与 `--format text` 都可用。
  - 幂等性成立，对应交付物的「文档不存在时同样成功」。同一 id 再删两次，分别用 JSON 与 text，都是 exit=0，`data` 仍是 `{"documentId":"<id>","deleted":true}`。
- AC5 通过：退出码矩阵与 `retryable` 按 ADR-0005 逐格对齐，用真实 CLI 复现。
  - 4 `source_not_found` / retryable false：`ingest --source-id 00000000-... --file ...`，stderr 无 `retry_argv`。
  - 5 `rg_invalid_pattern` / retryable false：`search --mode rg --query '('`。
  - 7 `embedding_failed` / retryable true：`EMBEDDING_BASE_URL=http://127.0.0.1:9/v1 search --mode hybrid`，含 `retry_argv`。
  - 124 `rg_timeout` / retryable true：`RG_TIMEOUT_MS=1 search --mode rg`，含 `retry_argv`。
  - 1 `internal_error` / retryable false：`DATABASE_URL=...does_not_exist_audit sources list`。
  - 130：`DATABASE_URL` 指向不可达地址后 `kill -INT`，得到 exit=130 与 stdout 0B。`rg -n 'SIGINT|process\.on\(' apps/server/src` 只命中 http 与 mcp 的 bin，CLI 没装信号处理器。
  - 边界披露，不计未通过：畸形 `--source-id not-a-uuid` 在 hybrid 下由检索层包成 `bm25_failed`，退 7 且 retryable true。同输入在 rg 模式返回空列表，exit 0。CLI 对领域码的映射本身与 ADR 一致，根因在 retrieval 的输入校验，本次未改，见质量建议 8。
- AC6 通过：门禁全绿，knip 零新增。
  - `just check` exit=0。biome、`tsc --noEmit`、vitest 9 files 与 92 tests、ruff check、ruff format --check、basedpyright 0/0/0、pytest 25 passed 全通过。depcruise 扫 60 modules 与 106 dependencies，无违规。
  - `pnpm --filter @borges/server run build` exit=0。
  - `pnpm exec knip` 只有 3 条未用导出与 2 条配置提示，没有新增告警。3 条未用导出是 `contracts/evidence-ir.ts` 的 `PageAnchorSchema`、`TimeAnchorSchema` 与 `LineAnchorSchema`，HEAD 是同一份代码，文件本次未改。2 条配置提示涉及 `knip.json`，该文件也未改。
- 交付物核对通过，属非 AC 项。没有新增依赖。`apps/server/tests/cli.contract.test.ts` 新增 18 例。`tests/interfaces.seam.test.ts` 的 CLI 段改为校验 stdout 与 stderr 分流，18 例全绿。HTTP 与 MCP 段断言未改，同样全绿，行为无变化。
- 范围蔓延：无。`git diff --name-only` 只有 `apps/server/src/interfaces/cli/index.ts`、`apps/server/src/interfaces/cli/text.ts`、`apps/server/tests/interfaces.seam.test.ts` 与 `docs/adr/0005-agent-first-cli-contract.md`，其中 ADR 只改了 `Proposed` 到 `Accepted` 一行。未改 retrieval、ingestion、storage，未加依赖，未触碰 `docs/todos/`。

## 实跑缺陷与安全前提

- 缺陷：无。19 个失败路径的 stdout 全部 0B，其中包括 help 相关的 `sources` 缺子命令与 `help nope`。退出码与 `retryable` 无越界。`delete` 未确认时库内数据不变。
- 安全前提 1：失败路径的 stdout 绝对为空。核心事实是 commander 的 `configureOutput({ writeErr: () => {} })` 吞掉了内建错误输出，错误信封只走 `writeErr`，成功只走 `writeOut`。已实跑证明：19 个失败用例 stdout 都是 0B，`--format text` 失败时同样 0B。
- 安全前提 2：破坏性命令零变更。核心事实是 `delete` 在未确认前只构造 `retry_argv`，随即抛 `CliConfirmationRequired`，未触达 seam，见 `apps/server/src/interfaces/cli/index.ts:241-243`。已实跑证明：拒绝前后 documents 行数都是 1，带 `--yes` 后从 1 变 0。CLI 不自己查 storage 判存在性，`rg -n 'storage|indexing' apps/server/src/interfaces` 无命中，depcruise 无违规。
- 安全前提 3：`retry_argv` 从已校验参数重建，可直接执行，不含敏感路径。已实跑证明：输入顺序 `--top-k 5 --mode rg --source-id ... --query line` 打印为规范化顺序 `--query … --source-id … --mode rg --top-k 5`。把打印出的 argv 原样重跑，得到 exit=0 的 ok 信封。`ingest` 代码路径从不赋值 `retryArgv`，见 `index.ts:166-171`，成功与失败的 ingest 都没有该字段，`--file` 绝对路径未出现在任何错误体。
- 未证明：
  - `rerank_timeout` 到 124 的真实链路未跑通。只能靠单测注入，见 `tests/cli.contract.test.ts:320`。真实 reranker 超时要改远端或等网络，未实跑。124 的映射本身已用 `rg_timeout` 真跑证明。
  - 非 SIGINT 的取消路径未测，SIGTERM 也在其中。ADR 只承诺 SIGINT 沿用 Node 默认行为。
  - ADR 里 `3` 认证失败与 `6` 限流的空位未实现，不在本次范围。

## 质量建议

- `apps/server/tests/cli.contract.test.ts:261`：`maps invalid input to exit code 5` 是唯一没有 `expect(result.stdout).toBe("")` 的失败用例，其余 7 个失败用例都断言了。依据：AC 要求失败路径 stdout 为空，缺一条断言就留一处回归缺口。
- `apps/server/src/interfaces/cli/index.ts:96` 与 `:144`：`context.format` 只在 action 内赋值，解析阶段错误一律回落 JSON。实跑 `sources list --format text --bogus` 与 `search --format text --top-k 100000`，stderr 是 JSON 信封，不是 `error:` 文本行。依据：ADR 只要求 `--format text` 遵守流分离，未要求解析错误也用文本，故记为不一致而非违约。
- `apps/server/src/interfaces/cli/index.ts:396-457`：`sourcesRetryArgv`、`searchRetryArgv`、`askRetryArgv` 与 `deleteRetryArgv` 四段近似重复的可选参数展开。依据：Duplicated Code，同类逻辑第 4 次出现，可抽 `pushOption(argv, flag, value)`。
- `apps/server/src/interfaces/cli/failures.ts:15`：`interrupted: 130` 只定义无引用，130 实际由 Node 默认 SIGINT 产生。依据：`rg -n interrupted apps/server/src` 只有这一行，AGENTS.md 要求发现死代码就提醒删除。
- `apps/server/src/interfaces/cli/failures.ts:49`：映射完备性由 `Record<CliDomainErrorCode, CliExitCode>` 的类型检查兜底。16 个领域码里，单元契约测试只断言 4 个：`source_not_found`、`invalid_request`、`rg_unavailable` 与 `rerank_timeout`。本次审计用真实 CLI 另补 4 个：`rg_invalid_pattern`、`embedding_failed`、`rg_timeout` 与 `internal_error`。剩下 8 个没有运行时断言：`rg_sandbox_escape`、`dense_failed`、`hyperedge_failed`、`rerank_failed`、`rg_failed`、`model_failed`、`model_config_invalid` 与 `bm25_failed`。依据：ADR-0005 的「代价」要求为每个分支补契约测试，建议表驱动参数化补齐。
- `apps/server/tests/cli.contract.test.ts:59`：手写了一份 `CliErrorBody` 形状，与 `apps/server/src/interfaces/cli/failures.ts:20` 同形，但没有引用关系。依据：Duplicated Code，契约漂移时测试不会失败。
- `docs/adr/0005-agent-first-cli-contract.md:25`：曾写「破坏性命令（未来新增的 `delete` 等）」，而 `delete` 本次已落地。依据：docs-rules 要求文档与代码一致。本条已消解，该行现写「破坏性命令在 JSON 或非 TTY 场景下未带 `-y/--yes`」，并说明当前破坏性命令只有 `delete`。
- 改动范围外的观察：畸形 id 的分类不一致。`search --source-id not-a-uuid` 在 hybrid 下返回 7 `bm25_failed`，retryable true，并给重试提示。`delete not-a-uuid --yes` 返回 1 `internal_error`，并把 Postgres 原文写进 message。`--mode rg` 同输入返回空列表，exit 0。依据：实跑编号 i-bad-uuid-hybrid、i-bad-uuid-rg 与 k2。根因是 retrieval 与 ingestion 未做 UUID 校验，本次未改。CLI 只是忠实映射 ADR 表，长期会让智能体对永久性输入错误反复重试。

下一步：提交本切片。质量建议留给后续 `/skill:plan` 拆前置重构。
