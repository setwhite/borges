结论：复审通过（P0/P1/P2 已修复；full 模式未跑）。初审结论为「退回规划」，历史问题清单保留在下方，修复证据见文末「复审（修复后）」。

## 验收

AC 只按 [todo-07-eval-harness.md](file:///C:/Users/Charles%20Liu/Desktop/borges/docs/todos/todo-07-eval-harness.md) 的「验收标准」四条判定；交付物逐条单列。

- AC1 通过：`just check` 全绿（biome 70 文件、tsc --noEmit、depcruise 65 模块 121 依赖 0 违规、vitest 132 通过，其中 eval.test.ts 26 通过；ruff、basedpyright、pytest 25 通过）。
- AC2 通过：`pnpm --filter @borges/server run build` 退出 0；`pnpm --filter @borges/server exec tsc -p tsconfig.smoke.json` 退出 0。
- AC3 通过：`pnpm exec knip` 只报 3 条既有 unused exports（evidence-ir.ts:3 / :11 / :23）与 2 条既有配置提示；这三条涉及的文件在 `git status` 中均未改动，无新增告警。
- AC4 通过（有保留）：真实入库与检索链路已由上轮真实报告 `.tmp/evals/latest-final.json`（mode=retrieval-only、ingest.reused=137）与本次实跑证明；本次重跑 `just eval-retrieval --lang zh` 因 rerank 额度 403 中止，未做完整复跑，见下「实跑缺陷」中的缺额度记录。

交付物逐条：

- 通过：`apps/server/src/eval/` 纯逻辑切片，对外只经 index.ts 暴露；schema.ts 用 zod 定义 `EvalDataset`/`EvalQuestion`/`EvalReport`；metrics.ts 有 recall@k、MRR、引用命中率、库外拒答率、库内误拒率、P50/P95 与五类归因；transform.ts 转 RGB 与 MultiHop-RAG；runner.ts 只经三道 Seam。
- 通过：`apps/server/scripts/eval-fetch.ts` 按种子 42 抽样，实跑复现（把已有 raw 复制到 `.tmp/evals/audit-fetch/raw` 后 `node dist/smoke/scripts/eval-fetch.js --out .tmp/evals/audit-fetch`）→ `dataset bilingual-v1 seed=42 questions=60 documents=137`，dataset.json 与 corpus 与仓库内缓存逐字节一致（`identical: true`、`CORPUS_IDENTICAL`）。抽样分布与规格一致：zh 30（fact 15 / multi_hop 5 / out_of_corpus 10），en 30（multi_hop 20 / out_of_corpus 10），en 题型 inference 7 / comparison 7 / temporal 6。
- 通过：`apps/server/scripts/eval.ts` 七个参数齐备，终端汇总表输出，报告含 gitCommit、models、agentRefusalThreshold 与逐题明细。
- 通过：justfile 新增 `eval-fetch`/`eval-retrieval`/`eval` 三个 recipe 且复用 tsconfig.smoke.json；.gitignore 忽略 `evals/cache/`（`git check-ignore` 命中 .gitignore:12）。
- 通过：`apps/server/tests/eval.test.ts` 无 DB/drizzle/pg 导入，纯离线；26 测试通过。
- 未通过：报告默认落盘 `docs/evals/latest.json`，见「实跑缺陷」缺陷 1，与「数据集不提交、仓库只保留生成脚本与报告目录」的隔离意图冲突。

范围蔓延（不计入结论）：

- [biome.json:5](file:///C:/Users/Charles%20Liu/Desktop/borges/biome.json) 新增 `.tmp` 忽略项，超出 todo 只提到 `.gitignore` 的改动范围。`evals/cache` 忽略项本身合理。

## 实跑缺陷与安全前提

缺陷 1（第三方语料随报告进可跟踪路径）：

- 复现：`git check-ignore -v docs/evals/latest.json; echo exit=$?` → 无输出，`exit=1`，即未被忽略；.gitignore 只有 `evals/cache/`，`git status --porcelain docs/evals` → `?? docs/evals/`。
- 复现：`node -e` 读 `.tmp/evals/latest-final.json` 统计 → `report bytes 210537 contentPrefix chars 42516 query chars 9255 expectedSubstring chars 245 agentAnswerChars 0`。报告 210KB，其中 42,516 字符是被检索 chunk 的原文前缀（每条 160 字符 × 300 条），9,255 字符是第三方 query 原文。
- 复现：取报告首条 hit 的 contentPrefix，回查 `evals/cache/bilingual-v1/corpus` 对应文件 → `contentPrefix verbatim in third-party corpus file: true`。
- 期望：默认落盘不把 RGB / MultiHop-RAG 原文与答案写进 git 跟踪路径，或报告脱敏。实际：默认路径可被提交，且 biome 对 docs 整体忽略，不会在 `just check` 阶段暴露。
- 修复方案（二选一，均需改 todo 的默认路径约定）：把 `DEFAULT_OUT` 移到 `.gitignore` 覆盖的目录（如 `evals/cache/reports/latest.json`），或报告只保留 `id`、`lang`、`category`、指标、`documentId`、分数与归因，去掉 `query`、`expectedDocTitles`、`expectedSubstrings`、`contentPrefix`、`agent.answer`。前者改动最小；后者同时满足「可复算」与「不转述语料」。

缺陷 2（单语言运行仍检索另一语言文档，且被标成 null 标题）：

- 代码路径：`runner.ts:286` 用 `titlesByDocumentId.get(hit.documentId) ?? null` 反查标题，而该 map 只由 `--lang` 过滤后的 documents 构建（runner.ts:112-119、:177-241）；检索侧固定 `sourceIds: [EVAL_SOURCE_ID]`（runner.ts:275-280），信源里另一语言文档不参与过滤，继续占 top-k 名额。
- 复现：`node --env-file=.env .tmp/audit-lang.mjs`（注入恒等 reranker 走真实 DB 与真实 runner，绕过 rerank 额度 403）→
  `ALL(no-rerank) {"hits":300,"nullTitleHits":0,"crossLangHits":9,"questionsWithCrossLangHits":5,"recall":0.9042,"mrr":0.8896}`
  `EN(no-rerank) {"hits":150,"nullTitleHits":9,"questionsWithNullTitleHits":5,"recall":0.8333,"mrr":0.9042}`
  `ZH(no-rerank) {"hits":150,"nullTitleHits":0,"crossLangHits":0,"recall":0.975,"mrr":0.875}`
- 量化：真实报告（rerank）里 cross-lang hit 33/300，覆盖 17 题（zh 3 题、en 14 题），`zh-refine-fact-65` 的单证据 top-5 被 1 篇 en 文档占位；`--lang en` 下这 9 条 hits 的 `documentTitle` 全是 null，报告无法区分「跨语言占位」与「文档已失效」。
- 影响：本语料内召回未被拉低（zh 1.0、en 0.9208 与全量一致），但单语言报告会把 6% 的 en top-5 名额算作 null 命中，指标可解释性受损；换成同题材中英文混库会直接压 recall。
- 修复方案：按语言拆独立 eval source（如 `borges-eval-zh` / `borges-eval-en`），sourceId 由 language 派生，manifest 记录 sourceId→language；或检索请求增加 lang 过滤（需改 retrieval 契约，属范围外）。前者不动业务内核，但改变 todo 的「固定 eval 信源 id」设计，需先定规划。

缺陷 3（重跑受阻，非实现缺陷，记录以备复跑）：

- 复现：`just eval-retrieval --lang zh --out .tmp/evals/audit-zh.json` → `eval failed: rerank request failed with status 403: {"code":"AllocationQuota.FreeTierOnly","message":"Free quota exhausted..."}`。rerank 在 retrieval 链路里是强制的（retrieval/index.ts → rerankCandidates），因此真实 top-k 排序无法在本次审计复跑；上面的单语言结论用注入恒等 reranker 复现，排序口径与真实报告不同（MRR 0.8896 vs 1.0），只用于验证参与与 null 标题，不用于替代 AC4 指标。

安全前提：评测报告写盘路径必须只包含可公开的派生信息，不得写入第三方语料原文。实跑证明该前提被破坏：`git check-ignore` 未覆盖默认输出路径，且报告含逐字节原文前缀与 query（见缺陷 1）。

## 指标口径核查

- 公式符合标准定义：`metrics.ts:222` 的 recall 是「命中期望文档标题数 / 期望文档数」；`metrics.ts:230` 的 MRR 取首个期望文档的 1/rank；两者只统计 answerable（`metrics.ts:110-111`），库外题不计入。多证据题语义正确：`zh-int-multi-hop-22` 等 4 个案各 2 篇、1 个案 4 篇，需分别命中。
- 数字可复算：从 `.tmp/evals/latest-final.json` 独立重算 → overall recall 0.9604 / MRR 1.0000，zh 1.0000 / 1.0000，en 0.9208 / 1.0000，fact 1.0000，multi_hop 0.9367，与报告完全一致。
- 匹配不过宽：检索侧只按 `documentId → title` 精确比对（`metrics.ts:240-249`），不做子串；本次 DB 中 137 篇文档标题 137 个互不相同，无重名误命中；真实报告 300 条 hits 的 null 标题数为 0。全量 query 不是任何期望文档的子串（0/40）。
- 底库小而偏向简单（量化）：
  - 137 篇 = zh 86 + en 51；正文档 68（zh 27 + en 41），干扰文档 69（zh 59 + en 10）；干扰比 50.4% 整体、zh 68.6%、en 19.6%。
  - 每题材证据数：zh fact 每题 1 篇；zh multi_hop 2/2/2/2/4；en multi_hop 2 篇 11 题、3 篇 4 题、4 篇 5 题。
  - en 证据条目 56 条压成 54 个标题，2 题（en-multi-hop-1159、:1875）出现同文章多 fact 合并，期望集合被缩小。
  - top-5 精度：zh 0.270、en 0.520；命中纯干扰文档 zh 61/100、en 17/100。en 侧 10 篇干扰文是随机新闻（如 mh-557-fly-with-delta、mh-360-jada-pinkett-smith），不是同题硬负例。
  - 检索池只有 51 篇 en 文档，随机基线约 5/51;top-5 覆盖语料的 10%，MRR 1.0 与 recall 96% 高于真实新闻库的可迁移预期。
- 其他口径问题（不影响本次结论，full 模式需注意）：
  - `matchesExpectedSubstrings` 是字面包含，期望子串 51 条中 12 条长度 ≤2 字。实跑探针：`matchesExpectedSubstrings('该活动为期7日内完成', ['7日'])` → true，`matchesExpectedSubstrings('陈巍并不是冠军，王晓晨才是', ['陈巍','王晓晨'])` → true，否定句也会判对。
  - recall@k 以 chunk 槽位计，同一文档多 chunk 会重复占位：真实报告 6/40 题 top-5 内出现同一 documentId 两次（如 en-multi-hop-905、:2534），文档级去重后指标会变。
  - retrieval-only 下 40/40 题归因为 pass，但 4 题 recall 只有 0.5-0.75（`metrics.ts:79-81` 只要有 1 篇命中就 pass）；汇总表 pass=40 与 recall=96.0% 并列时容易误读为 40 题全中。

## 质量建议

- [apps/server/scripts/eval.ts:22](file:///C:/Users/Charles%20Liu/Desktop/borges/apps/server/scripts/eval.ts) | 默认输出落 `docs/evals/latest.json`，该目录已由 `.gitkeep` 建为跟踪目录 | 第三方语料许可要求署名，报告未带 sources/许可字段，提交即失去归属信息
- [apps/server/src/eval/runner.ts:286](file:///C:/Users/Charles%20Liu/Desktop/borges/apps/server/src/eval/runner.ts) | `?? null` 把「跨语言文档」与「文档失效」压成同一状态 | 单语言报告无法自查串库，指标可解释性下降
- [apps/server/src/eval/metrics.ts:240](file:///C:/Users/Charles%20Liu/Desktop/borges/apps/server/src/eval/metrics.ts) | recall/MRR 按 chunk 序列计算，未先按 documentId 去重 | 与常见文档级 recall@k 口径不同，重复 chunk 会压低指标
- [apps/server/src/eval/metrics.ts:91](file:///C:/Users/Charles%20Liu/Desktop/borges/apps/server/src/eval/metrics.ts) | 字面包含匹配对 ≤2 字 CJK 子串与否定句无免疫力 | 探针 `['7日']`、`['陈巍','王晓晨']` 均返回 true
- [apps/server/src/eval/transform.ts:17](file:///C:/Users/Charles%20Liu/Desktop/borges/apps/server/src/eval/transform.ts) | en 干扰文档固定 10 篇且随机选题材 | en 池 51 篇、精度 0.52，测得指标偏乐观
- [apps/server/src/eval/transform.ts:823](file:///C:/Users/Charles%20Liu/Desktop/borges/apps/server/src/eval/transform.ts) | `pickPassage` 取包含答案的最短段落，zh 正文档均值 540 字节 | 单 chunk 短文降低检索难度，zh MRR=1.0 的可迁移性弱
- [apps/server/tests/eval.test.ts](file:///C:/Users/Charles%20Liu/Desktop/borges/apps/server/tests/eval.test.ts) | 覆盖归因与指标边界，但没有「单语言 + 双语言信源共存」用例 | 缺陷 2 属于测试未覆盖的路径，建议补 fake Seam 用例

## 复跑提示

- 未跑 `just eval`（full），未调用 AgentSeam，未消耗问答额度。
- `--lang zh` 复跑前需恢复 rerank 额度，命令：`just eval-retrieval --lang zh --out .tmp/evals/audit-zh.json`。
- 临时脚本已删除；证据留在 `.tmp/evals/audit-norerank-all.json`。

## 复审（修复后）

结论：通过。P0/P1/P2 均已完成代码与测试闭环。修复后 `just check` 全绿，真实 retrieval-only 在 rerank 额度耗尽前完成 zh、en、all 三次运行；最终的报告计数口径改动通过离线重建验证。未跑 full 模式。

### P0 核验

- 报告隔离已修复。默认输出改为 `.data/evals/latest.json`；`.gitignore` 同时忽略 `.data/`、`evals/cache/` 与 `docs/evals/*.json`；`biome.json` 忽略 `.data`。`git check-ignore` 对三者均命中。`--sanitize` 实跑生成的 zh 报告经检查不含 `query`、`contentPrefix`、`expectedSubstrings`、`agent.answer`，仅保留 `documentId` 与分数等派生字段。
- 报告头部已带 `datasetSources` 与 `licenses`，RGB 标注 CC BY-NC-SA 4.0，MultiHop-RAG 标注 ODC-BY 1.0。
- 按语言拆信源已完成。`--lang zh` 使用 `borges-eval-zh`，`--lang en` 使用 `borges-eval-en`，`--lang all` 使用两个信源并合并汇总；两套 manifest 分别记录 `sourceId` 与 `lang`。
- 真实隔离验证：zh 报告 150 条 hits、0 条 null 标题、0 条跨语言标题；en 报告同样 150 条、0 条 null、0 条跨语言；all 报告 300 条、0 条 null、0 条跨语言。
- 历史残留已清理。zh 首次运行从旧单信源 manifest 迁移，复用 86 篇中文文档并删除 51 篇旧英文文档（`deleted=51`），随后 en 信源重新入库 81 篇。

### P1 核验

- 新增 `allEvidenceHit` 与 `topKPrecision`；`metricNotes` 明确 MRR 只统计首个相关文档，recall/MRR 先按 `documentId` 去重，topKPrecision 只统计可答题。
- 新增 `retrieval_partial`。真实 en 运行出现 7 道部分命中题，all 运行同样为 7 道，不再把部分命中计为 pass。
- `citationHitRate` 现在要求未拒答且至少一条引用的 `chunkId` 经检索结果映射后落在期望文档集合内，不再把“引用了干扰文档”算作命中；runner fake Seam 测试覆盖该边界。
- 短子串匹配已收紧。`['7日']` 不再命中“为期7日内完成”；`['陈巍','王晓晨']` 不再命中“陈巍并不是冠军，王晓晨才是”；ASCII `no` 不再命中 `not`。
- 文档级去重与新指标均有单测；runner 测试覆盖单语言、双语言、引用文档校验、旧 manifest 清理与按语言 reingest。

### P2 核验

- 英文干扰文档从 10 篇增至 40 篇，优先选证据文档同类别的新闻。真实数据集为 167 篇：zh 86（正 27、干扰 59），en 81（正 41、干扰 40）。
- 报告中的文档与题量按本次运行语言范围统计：zh 86 篇/30 题，en 81 篇/30 题，all 167 篇/60 题。该口径在真实结果上通过重建 `buildEvalReport` 验证。

### 实跑指标（retrieval-only）

| run | documents | positive/distractor | recall@5 | MRR | allEvidenceHit | topKPrecision | attribution |
| --- | --- | --- | --- | --- | --- | --- | --- |
| zh | 86 | 27/59 | 100.0% | 100.0% | 100.0% | 27.0% | pass 20 |
| en | 81 | 41/40 | 86.7% | 97.5% | 65.0% | 47.4% | pass 13 / partial 7 |
| all | 167 | 68/99 | 93.3% | 98.8% | 82.5% | 36.9% | pass 33 / partial 7 |

- 入库：zh `reused=86, deleted=51`；en `submitted=81`；all `reused=167`。
- 最终代码的 CLI 复跑在 zh 阶段被 rerank `403 AllocationQuota.FreeTierOnly` 阻断；上表指标来自额度耗尽前的真实运行，报告计数用最终代码对同一批真实结果离线重建，没有用恒等 reranker 或伪造结果替代。

### 修复后 QA

- `just check` 通过：biome 70 文件、tsc --noEmit、depcruise 65 模块/121 依赖 0 违规、vitest 10 文件/138 测试（eval 32 条）、Python 25 测试。
- `pnpm --filter @borges/server run build` 与 `tsc -p tsconfig.smoke.json` 退出 0。
- `pnpm exec knip` 仍只有 3 条既有 unused exports 与 2 条既有配置提示，eval 新增代码 0 新增告警。

### 未覆盖与保留

- 未跑 full 模式，未调用 `AgentSeam`；因此 citationHitRate、库外拒答率与库内误拒率没有真实数据，只有 fake Seam 测试覆盖。
- `--top-k` 只控制 harness 的检索，`AgentSeam.ask` 仍使用内部默认 top-k；full 模式使用非默认 top-k 时，归因口径会不一致。该项不在本轮修复范围。
- 短子串匹配是确定性启发式，不是语义判分；它能挡住已列出的日期后缀、否定上下文和 ASCII 词边界，但不能覆盖所有自然语言否定。
- rerank 免费额度已耗尽；恢复额度前不能重新生成真实 full 指标。
