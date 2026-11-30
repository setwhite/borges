# todo-07 离线定量评测集（Eval Harness）

- [x] 已完成
- Spec: docs/specs/phase2-roadmap.md
- 验收: P0 离线定量评测集（复审通过）

## 交付物

- 新增 `apps/server/src/eval/` 纯逻辑切片，对外只经 `index.ts` 暴露。
  - `schema.ts` 用 zod 定义 `EvalDataset`、`EvalQuestion`、`EvalReport` 与脱敏报告契约。报告 schemaVersion 为 2，包含 `datasetSources`、`licenses`、`metricNotes`、正文档与干扰文档计数，以及每次运行实际使用的 `sourceIds`。文档与题量计数按本次运行的语言范围统计。
  - `metrics.ts` 计算总体与按 `lang`、`category` 分组的 recall@k、MRR、allEvidenceHit、topKPrecision、引用命中率、库外拒答率、库内误拒率与 P50/P95 耗时，并给出 `pass`、`retrieval_miss`、`retrieval_partial`、`agent_citation_miss`、`false_refusal`、`false_answer` 六类单题归因。MRR 只统计首个相关文档，报告用 `metricNotes` 明确注明。
  - `transform.ts` 把 RGB 与 MultiHop-RAG 原始记录转成统一数据集。英文干扰文档优先选同类别新闻。
  - `runner.ts` 只经 `IngestionSeam`、`RetrievalSeam`、`AgentSeam` 运行，按语言使用独立 eval 信源，并按语言写入独立 manifest。
- 新增 `apps/server/scripts/eval-fetch.ts`。按固定随机种子（默认 42）从中英双语开源数据集抽样：中文 15 道 fact、5 道 multi_hop、10 道 out_of_corpus，取自 RGB 的 `zh_refine.json` 与 `zh_int.json`；英文 20 道 multi_hop（覆盖 inference、comparison、temporal 三类）与 10 道原生 out_of_corpus，取自 MultiHop-RAG 的 `corpus.json` 与 `MultiHopRAG.json`。英文抽取所选题目关联的证据文档，并加入 40 篇优先同类别、同题材的干扰文档。中文拒答题只把当题干扰文档入库，不把对应正文档入库。脚本写入 `evals/cache/bilingual-v1/dataset.json` 与 `corpus/` 文本语料，并打印正文档与干扰文档计数。
- 新增 `apps/server/scripts/eval.ts`。支持 `--dataset`、`--mode full|retrieval-only`、`--lang all|zh|en`、`--top-k`（默认 5）、`--reingest`、`--out`（默认 `.data/evals/latest.json`）、`--sanitize` 与 `--no-write`。终端输出简洁汇总表，报告 JSON 附 git commit、模型名、`AGENT_REFUSAL_THRESHOLD`、数据源与许可证、逐题明细。`--sanitize` 去掉 query、expectedSubstrings、contentPrefix、agent.answer 等第三方原文与生成文本，只保留题 ID、lang、category、mode、documentId、分数、延迟、指标与归因。
- `justfile` 新增 `eval-fetch`、`eval-retrieval` 与 `eval` 三个 recipe，复用 `apps/server/tsconfig.smoke.json` 编译运行。`.gitignore` 忽略 `evals/cache/` 与 `docs/evals/*.json`，默认报告落在已忽略的 `.data/`。
- 新增 `apps/server/tests/eval.test.ts`。纯离线运行，覆盖两套数据的转换与抽样、Schema 校验、metrics 全部指标与六类归因边界、脱敏报告、单语言与双语言信源隔离、引用文档校验、文档级去重与短子串收敛，以及 runner 在内存 fake Seam 上的 full、retrieval-only 与幂等复用路径。

## 设计要点

- 报告隔离。默认报告写入 `.data/evals/latest.json`，该目录已被 gitignore；`docs/evals/*.json` 作为第二道兜底忽略。需要归档到仓库时使用 `--sanitize`，只保留可公开的派生信息。
- 按语言拆信源。固定信源拆为 `borges-eval-zh` 与 `borges-eval-en`。`--lang zh` 只检索中文信源，`--lang en` 只检索英文信源；`--lang all` 分别在两个信源执行后合并汇总报告。`--reingest` 只重建当前涉及的信源。
- 入库与评测解耦。每个语言信源使用独立 manifest，记录 `sourceId` 与 `lang`，按文档 SHA-256 与标题复用已入库文档。新数据集不再包含的旧文档会从当前语言信源删除，避免历史抽样残留污染 top-k；旧版单信源 manifest 会在首次运行时迁移并清理。只有 `--reingest` 才强制删除并重新提交当前信源的全部文档。现有 Seam 没有创建信源的入口，CLI 启动时用 `onConflictDoNothing` 创建两个固定 eval 信源；runner 本身仍只经 Seam。
- 评测只有两种模式。`retrieval-only` 只调 `RetrievalSeam.search`，零问答 LLM 调用。`full` 同时调 `RetrievalSeam.search` 与 `AgentSeam.ask`，用两道 Seam 的独立结果做归因。
- 证据匹配保持确定性。检索侧按 `documentId` 映射到文档标题，文档级指标先按 `documentId` 去重，再做标题命中。回答侧把 `expectedSubstrings` 与答案做 NFKC、大小写与空白归一后的字面包含校验；长度不超过 2 的子串增加否定上下文、数字边界或 ASCII 词边界校验，不引入 LLM 打分。
- 归因边界。库内题先看 top-k 是否命中期望文档：零命中为 `retrieval_miss`，命中部分但未全部命中为 `retrieval_partial`。全部命中后再看智能体是否误拒，最后看是否带引用、引用是否命中期望文档且答案包含全部期望子串。库外题只看是否拒答。`retrieval-only` 没有问答信号，库外题归因记为 `null`，拒答率与误拒率记为 `null`，不伪造 0。
- 数据集不提交。第三方原始语料与抽样结果都落在 `evals/cache/`。仓库只保留生成脚本、测试与脱敏报告。

## 验收标准

- `just check` 全绿。
- `pnpm --filter @borges/server run build` 与 `pnpm --filter @borges/server exec tsc -p tsconfig.smoke.json` 全绿。
- `pnpm exec knip` 零新增告警。
- 网络可用时实跑 `just eval-fetch`，确认写出 `dataset.json` 与语料；英文干扰文档为 40 篇，数据集中同时输出正文档与干扰文档计数。
- ParadeDB 与 `.env` 就绪时再跑 `just eval-retrieval`，至少覆盖 `--lang zh` 与 `--lang en`，确认每个单语言运行只检索本语言信源，且 top-k 中没有跨语言 null 标题。遇到上游额度问题时如实记录，不伪造结果。
- `docs/audit/todo-07-eval-harness.md` 完成复审并记录修复后的结论。

## 范围外

- 不改 ingestion、indexing、retrieval、agent、storage、interfaces 的业务逻辑与 DB schema。
- 不新增第三方依赖。
- 不引入 LLM 判分、评测看板或 CI 定时任务。
- 不在 `apps/server/src/` 下新建 utils、common、helpers、misc 目录。

## 前置

- 无。可与 [todo-06](todo-06-agent-first-cli.md) 并行。
