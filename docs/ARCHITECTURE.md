# Borges 架构

Borges 使用 TypeScript 模块化单体、Python 解析服务和 ParadeDB。本文说明三个问题：现在查到的是哪一版？用哪个模型建的索引？这次回答实际看到了哪些证据？

## 当前数据流

```mermaid
flowchart LR
    Entry["可信本机 CLI"] -->|同步| Ingest["入库与版本管理"]
    Entry -->|异步| Snapshot["本机文件快照"]
    Snapshot -->|登记任务| DB[("ParadeDB")]
    DB -->|领取或接管任务| Worker["本机执行器"]
    Snapshot -->|校验哈希| Worker
    Worker --> Ingest
    Ingest -->|文本与代码| IR["EvidenceIR"]
    Ingest -->|PDF 与音频| Parser["FastAPI 解析服务"]
    Parser --> IR
    IR --> Index["分块、向量、可选事件抽取"]
    Index -->|入库事务| DB
    Ingest -->|直读文本发布时替换| Mirror["原文镜像"]
    Client["HTTP / CLI / MCP"] -->|search| Search["检索"]
    Client -->|ask| Agent["Pi 智能体"]
    Agent -->|多轮工具调用| Search
    Search -->|可见分块、向量、BM25、事件| DB
    Search -->|rg 行号匹配| Mirror
```

检索和问答是两个独立入口。评测用独立检索计算召回率，用本题智能体各轮工具的实际命中核对引用。问答接口不向调用者返回检索轨迹。

## 目录与模块职责

[runtime.ts](../apps/server/src/runtime.ts) 组装数据库连接与按需创建的服务。[API Key](../apps/server/src/contracts/access.ts) 确定租户、标签和角色。HTTP 每次请求独立认证，CLI 和 MCP 按进程认证。[SessionServices](../apps/server/src/interfaces/dependencies.ts) 将入库、检索和问答服务绑定到当前身份。各入口只声明所需的方法：MCP 只读，HTTP 可以创建信源和删除文档，只有本机 CLI 可以提交本机文件和执行后台任务。权限仍由服务在运行时检查。

| 路径 | 职责与边界 |
| --- | --- |
| [interfaces](../apps/server/src/interfaces/) | 参数、协议、错误映射和输出。不直接访问存储或索引。 |
| [ingestion](../apps/server/src/ingestion/) | 管理信源、文档、任务、去重与版本切换。直读文本和代码，为 rg 写镜像。 |
| [parser](../workers/parser/) | 本地 FastAPI 服务调用云端引擎。[PDF](../workers/parser/src/borges_parser/engines/mineru_pdf.py) 保留页码及文本、表格等内容；[音频](../workers/parser/src/borges_parser/engines/deepseek_asr.py) 按转写片段定位。不做图像向量检索。 |
| [indexing](../apps/server/src/indexing/) | 保护代码块、表格和公式。准备分块、向量和可选的事件与实体，在入库事务中持久化。 |
| [retrieval](../apps/server/src/retrieval/) | search 统一路由到 [hybrid、hyperedge 或 rg](adr/0004-tri-mode-retrieval.md)，按信源、租户、ACL 和有效版本过滤。 |
| [agent](../apps/server/src/agent/) | Pi SDK 驱动多轮检索，校验引用，证据不足时拒答。 |
| [eval](../apps/server/src/eval/) | 按语言核对文档清单，运行检索与问答并计算指标。[评测程序](../apps/server/src/eval/runner.ts)只依赖索引配置校验、文档列表、提交和删除这四个入库方法，不直连存储。 |

业务模块通过各自的 index.ts 对外提供服务。[storage](../apps/server/src/storage/) 管理数据库连接、表结构、访问控制和镜像路径，[contracts](../apps/server/src/contracts/) 管理公共契约，不建通用工具目录。[EvidenceIR Schema](../schemas/evidence-ir.schema.json) 定义跨语言结构，[TypeScript](../apps/server/tests/evidence-ir.contract.test.ts) 和 [Python](../workers/parser/tests/test_evidence_ir_contract.py) 另验时间与行号区间。

## 核心不变量

- 原文与定位：保留 EvidenceIR 的原文和锚点，不用摘要替代。分块原文与上下文头分列，索引时拼接，引用只依赖原文和锚点。
- 版本切换：同一信源按内容哈希去重。零分块时不发布版本。同名更新时，在同一事务中切换文档、分块和事件的有效状态，并标记任务 READY。PDF 或音频替换同名直读文本时，发布前清理旧镜像，清理失败则回滚版本切换。删除时依据 `DELETE … RETURNING` 返回的版本状态，只为有效的直读文档清理镜像。
- 过滤与召回：向量查询在事务内启用 `hnsw.iterative_scan = strict_order`。[prefilter.ts](../apps/server/src/retrieval/prefilter.ts) 计算候选池和 ef_search。任一路召回或精排失败都要报错，不得伪装成空结果。
- 镜像边界：rg 通过 execFile 传参，用 realpath 限定信源目录。数据库负责筛选可见的分块，镜像不能单独作为权限依据。

## 修复前的四个反例

第 1、2 项已有[入库修复与回归测试](../apps/server/tests/ingestion.seam.test.ts)，第 4 项已在 [v3 评测](../apps/server/tests/eval.test.ts)修复。第 3 项由[信源索引配置校验](specs/index-compatibility.md)拦截，不回填旧向量的模型。下表记录修复前的行为，基于 bba5538 和清单复用修复。前三项经公开接口使用本地 ParadeDB、临时目录和测试向量提供方，事务已回滚。第四项只验证评测程序。均未调用真实模型。

| 场景 | 观察 | 原因 |
| --- | --- | --- |
| 用测试解析器提交同名 PDF。v1 返回一段有效文本，v2 返回空 segments。用测试精排器查同一个词。 | v2 显示 READY 并取代 v1，hybrid 命中从 1 变 0。 | [契约](../apps/server/src/contracts/evidence-ir.ts)允许空数组，[索引写入](../apps/server/src/indexing/index.ts)在零分块时直接返回，入库仍发布新版。 |
| 同名文本先后写入 v1、v2。用 rg 查新版独有词，再删除 v1，重复查询。 | 命中从 1 变 0，文档列表仍只有有效的 v2。 | [deleteDocument](../apps/server/src/ingestion/versions.ts) 按信源和标题删[镜像](../apps/server/src/ingestion/mirror.ts)，未判断被删版本是否仍拥有该文件。 |
| 换成另一向量提供方，在原信源重交相同内容。 | 返回原 documentId，新提供方调用 0 次。 | [入库去重](../apps/server/src/ingestion/versions.ts)和[评测清单](../apps/server/src/eval/runner.ts)都没有判断向量空间。相同维数不代表向量可比较。 |
| 单题模拟：固定正确回答和同一条引用，只把独立检索的命中从 1 改成 0。 | 引用命中率从 1 变 0，归因从 pass 变成 retrieval_miss。 | [评测程序](../apps/server/src/eval/runner.ts)用独立检索结果反查智能体引用。智能体改写问题或换工具后，真实命中可能不在这个集合里。 |

## 设计取舍与限制

### 写入：同步提交与后台恢复

[ParadeDB](adr/0002-paradedb-unified-storage.md) 负责版本、索引和任务状态。本机文件系统保存异步输入快照和 rg 镜像。两者不能原子提交。

- 异步直读文本先提交未启用的索引，再在发布事务提交前替换镜像。替换失败会回滚版本切换，随后清除暂存版本。若替换成功后进程在提交前退出，镜像可能暂时领先于数据库。执行器可以从暂存索引和快照恢复，见[三次中断实验](specs/phase2-roadmap.md#5-本机后台入库与故障恢复)。同步提交没有可接管的快照。
- CLI 默认等待入库完成，`--async` 改为[快照](../apps/server/src/ingestion/snapshot.ts)和[任务](../apps/server/drizzle/0002_ingestion_queue.sql)都落地后返回。HTTP 不接受服务器本机路径。[执行器](../apps/server/src/ingestion/queue.ts)限时领取，按数据库时间续租。发布前锁定信源和任务，核对领取次数、租约与提交时的有效版本。外部解析和向量化不放进长事务。
- 保留 [Python 边界](adr/0001-ts-core-python-fastapi-worker.md)，不把版本管理移进解析服务。当前收益是封装云端格式适配，并非本地模型常驻。[主服务](../apps/server/src/ingestion/parserWorker.ts)默认等 180 秒，[MinerU 轮询](../workers/parser/src/borges_parser/app.py)默认可达 600 秒。需要统一截止时间，区分本地超时与上游取消。后台任务每次领取生成请求 ID，使用同一 ID 记录阶段耗时并传给解析服务。

### 读取：区分身份、检索和证据

- **权限**：[信源授权](../apps/server/src/storage/access.ts)在启动智能体或检索前检查整个信源集合。[工具](../apps/server/src/agent/tools.ts)只接受查询和条数，不能改写身份或信源。[SQL 预过滤](../apps/server/src/retrieval/prefilter.ts)继续限制分块、事件和实体。任务查询和删除也检查所属信源及资源本身的可见性。
- **检索**：保留显式的三条路径，不先造插件框架。[混合检索](../apps/server/src/retrieval/hybrid.ts)用 RRF 合并两路排名；[超边](../apps/server/src/retrieval/hyperedge.ts)沿共享实体扩展关联事件，不是任意深度的图遍历。[rg](../apps/server/src/retrieval/rg.ts)先加载范围内全部可见行锚分块，topK 不限制这一步的内存成本。对固定 topK 增加分块数和并发，记录峰值内存、P95 与查询计划，再决定是否只回查命中行。未压测前不承诺容量。
- **问答**：[智能体](../apps/server/src/agent/service.ts)驱动 Pi 工具循环，[工具](../apps/server/src/agent/tools.ts)继承请求范围。检索和[证据校验](../apps/server/src/agent/evidence.ts)都不依赖 Pi。每次问答独立记录命中，按分块 ID 回填引用。只有最终引用中至少一条达到拒答阈值，才允许作答。未引用的高分命中不能替代证据。检索工具或 rg 引用校验遇到精排超时时，问答返回 `rerank_timeout`，不计为证据不足的拒答。
- **多轮引用**：同一分块在任一轮语义检索中达标即可，允许同时保留低分辅助引用。rg 的字面匹配分数不能衡量相关性，所有 rg 命中都要按原问题重新精排。未达标的 rg 引用一律剔除，即使其他工具也命中过该分块。相关性达标不代表原文支持每个断言。

### 代码组织：按变化原因拆分

[入库入口](../apps/server/src/ingestion/index.ts)让同步提交和后台任务共用解析、索引准备与[任务状态管理](../apps/server/src/ingestion/jobs.ts)。只有后台任务需要[租约](../apps/server/src/ingestion/queue.ts)和快照。

[信源与文档目录](../apps/server/src/ingestion/catalog.ts)按调用者权限列出可见内容。[版本管理](../apps/server/src/ingestion/versions.ts)检查写入冲突时必须看到整个信源，否则可能误用或覆盖调用者无权访问的文档。复用、写入和发布都先锁信源，后台任务再锁任务行。

入库和检索互不导入。两者共用[镜像路径规则](../apps/server/src/storage/mirror-paths.ts)，入库负责写入和清理，rg 读取前还要校验符号链接的实际目标。[默认检索服务](../apps/server/src/retrieval/index.ts)从索引模块获取向量提供方。runtime.ts 固定环境配置，读写双方使用同一套[模型标识规则](../apps/server/src/contracts/index-profile.ts)。暂不拆包，不引入消息中间件或第二套数据库。

[CLI](../apps/server/src/interfaces/cli/index.ts) 从[已校验的选项](../apps/server/src/interfaces/cli/options.ts)构造请求。[重试命令](../apps/server/src/interfaces/cli/retry.ts)只从请求字段重建，不复制原始参数，不回传本机文件路径。[后台轮询](../apps/server/src/interfaces/cli/worker.ts)收到停止信号后等当前任务返回，不再领取下一个任务。

[RGB](../apps/server/src/eval/rgb.ts) 和 [MultiHop-RAG](../apps/server/src/eval/multiHopRag.ts) 分别选择题目和证据，共用[固定种子采样](../apps/server/src/eval/sampling.ts)。[合并语料](../apps/server/src/eval/transform.ts)时按标题排列文档和对应文件，保留题目顺序。

## 验证边界

- 业务行为从公开接口验证。故障恢复测试另用数据库控制租约到期，检查暂存版本、有效分块和清理结果。模型替身只验证调用与数据流，不代表真实模型质量。
- [just check](../justfile) 跑双端静态检查与测试，含共享契约样例。[依赖规则](../.dependency-cruiser.cjs) 禁止循环依赖、跨模块深层导入、入库与检索相互导入，以及接口层直连存储或索引。
- `just check-deadcode` 单独运行 Knip 和 Vulture。`just smoke-e2e` 需启动解析服务，会调用真实上游。
