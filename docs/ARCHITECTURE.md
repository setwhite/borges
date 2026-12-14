# Borges 架构

保留 TypeScript 模块化单体、Python 解析服务和 ParadeDB。最值得改的是版本、索引和引用的对应关系，不是进程数量。判断系统是否可靠，可以问三个问题：现在查到的是哪一版？用哪个模型建的索引？这次回答实际看到了哪些证据？

## 当前数据流

```mermaid
flowchart LR
    Entry["HTTP / CLI"] --> Ingest["入库与版本管理"]
    Ingest -->|文本与代码| IR["EvidenceIR"]
    Ingest -->|PDF 与音频| Parser["FastAPI 解析服务"]
    Parser --> IR
    IR --> Index["分块、向量、可选事件抽取"]
    Index -->|入库事务| DB[("ParadeDB")]
    Ingest -->|文本与代码，提交后写入| Mirror["原文镜像"]
    Client["HTTP / CLI / MCP"] -->|search| Search["检索"]
    Client -->|ask| Agent["Pi 智能体"]
    Agent -->|多轮工具调用| Search
    Search -->|可见分块、向量、BM25、事件| DB
    Search -->|rg 行号匹配| Mirror
```

检索和问答是两个独立入口。评测用独立检索计算召回率，用本题智能体各轮工具的实际命中核对引用。问答接口不向调用者返回检索轨迹。

## 目录与模块职责

[runtime.ts](../apps/server/src/runtime.ts) 组装数据库连接与按需创建的服务。HTTP、MCP 和 CLI 通过 `InterfaceDependencies` 调用同一组公开接口。MCP 只读。

| 路径 | 职责与边界 |
| --- | --- |
| [interfaces](../apps/server/src/interfaces/) | 参数、协议、错误映射和输出。不直接访问存储或索引。 |
| [ingestion](../apps/server/src/ingestion/) | 管理信源、文档、任务、去重与版本切换。直读文本和代码，为 rg 写镜像。 |
| [parser](../workers/parser/) | 本地 FastAPI 服务调用云端引擎。[PDF](../workers/parser/src/borges_parser/engines/mineru_pdf.py) 保留页码及文本、表格等内容；[音频](../workers/parser/src/borges_parser/engines/deepseek_asr.py) 按转写片段定位。不做图像向量检索。 |
| [indexing](../apps/server/src/indexing/) | 保护代码块、表格和公式。准备分块、向量和可选的事件与实体，在入库事务中持久化。 |
| [retrieval](../apps/server/src/retrieval/) | search 统一路由到 [hybrid、hyperedge 或 rg](adr/0004-tri-mode-retrieval.md)，按信源、租户、ACL 和有效版本过滤。 |
| [agent](../apps/server/src/agent/) | Pi SDK 驱动多轮检索，校验引用，证据不足时拒答。 |
| [eval](../apps/server/src/eval/) | 通过入库、检索、问答接口运行评测。按语言核对文档清单并计算指标，不直连存储。 |

跨业务模块走各自的 index.ts。[storage](../apps/server/src/storage/) 管理连接与表结构，[contracts](../apps/server/src/contracts/) 管理公共契约，不建通用工具目录。[EvidenceIR Schema](../schemas/evidence-ir.schema.json) 定义跨语言结构，[TypeScript](../apps/server/tests/evidence-ir.contract.test.ts) 和 [Python](../workers/parser/tests/test_evidence_ir_contract.py) 另验时间与行号区间。

## 核心不变量

- 原文与定位：保留 EvidenceIR 的原文和锚点，不用摘要替代。分块原文与上下文头分列，索引时拼接，引用只依赖原文和锚点。
- 版本切换：同一信源按内容哈希去重。零分块时不发布版本。同名更新时，在同一事务中停用旧版本、分块和事件并写入新版本。镜像在提交后写入，失败时由入库模块补偿。删除时依据 `DELETE … RETURNING` 返回的版本状态，只为有效的直读文档清理镜像。
- 过滤与召回：向量查询在事务内启用 `hnsw.iterative_scan = strict_order`。[prefilter.ts](../apps/server/src/retrieval/prefilter.ts) 计算候选池和 ef_search。任一路召回或精排失败都要报错，不得伪装成空结果。
- 镜像边界：rg 通过 execFile 传参，用 realpath 限定信源目录。数据库负责筛选可见的分块，镜像不能单独作为权限依据。

## 重启时复现的四个反例

第 1、2 项已有[入库修复与回归测试](../apps/server/tests/ingestion.seam.test.ts)，第 4 项已在 [v3 评测](../apps/server/tests/eval.test.ts)修复。第 3 项由[信源索引配置校验](specs/index-compatibility.md)拦截，不回填旧向量的模型。下表记录修复前的行为，基于 bba5538 和清单复用修复。前三项经公开接口使用本地 ParadeDB、临时目录和测试向量提供方，事务已回滚。第四项只验证评测程序。均未调用真实模型。

| 场景 | 观察 | 原因 |
| --- | --- | --- |
| 用测试解析器提交同名 PDF。v1 返回一段有效文本，v2 返回空 segments。用测试精排器查同一个词。 | v2 显示 READY 并取代 v1，hybrid 命中从 1 变 0。 | [契约](../apps/server/src/contracts/evidence-ir.ts)允许空数组，[索引写入](../apps/server/src/indexing/index.ts)在零分块时直接返回，入库仍发布新版。 |
| 同名文本先后写入 v1、v2。用 rg 查新版独有词，再删除 v1，重复查询。 | 命中从 1 变 0，文档列表仍只有有效的 v2。 | [deleteDocument](../apps/server/src/ingestion/index.ts) 按信源和标题删[镜像](../apps/server/src/ingestion/mirror.ts)，未判断被删版本是否仍拥有该文件。 |
| 换成另一向量提供方，在原信源重交相同内容。 | 返回原 documentId，新提供方调用 0 次。 | [入库去重](../apps/server/src/ingestion/index.ts)和[评测清单](../apps/server/src/eval/runner.ts)都没有判断向量空间。相同维数不代表向量可比较。 |
| 单题模拟：固定正确回答和同一条引用，只把独立检索的命中从 1 改成 0。 | 引用命中率从 1 变 0，归因从 pass 变成 retrieval_miss。 | [评测程序](../apps/server/src/eval/runner.ts)用独立检索结果反查智能体引用。智能体改写问题或换工具后，真实命中可能不在这个集合里。 |

## 设计取舍与目标边界

以下是建议，不是已实现的保证。落地次序见[路线图](specs/phase2-roadmap.md)。

### 写入：先解决版本归属，再后台执行

保留 [ParadeDB](adr/0002-paradedb-unified-storage.md)。文档、分块与事件可在单库事务中切换，新建独立向量库会多出跨库同步问题。数据库与文件系统没有共同事务。进程在提交和写镜像之间退出时，异常补偿不会运行。直接重交相同文件会走哈希复用路径，跳过镜像写入。

- 验证同名版本并发发布时镜像写入乱序的风险。考虑让镜像按版本寻址，读取时只认数据库的有效版本。失配可检测、可重建，不把镜像当事实来源。
- [HTTP 提交](../apps/server/src/interfaces/http/index.ts)会等入库执行完成。[入库任务表](../apps/server/drizzle/0000_init.sql)记录状态，但没有可重放输入和领取租约。目标是先持久化可重读的输入及哈希，再由执行器限时领取。允许重复执行，只允许当前持有者发布结果。外部解析和向量化不放进长事务。
- 保留 [Python 边界](adr/0001-ts-core-python-fastapi-worker.md)，不把版本管理移进解析服务。当前收益是封装云端格式适配，并非本地模型常驻。[主服务](../apps/server/src/ingestion/parserWorker.ts)默认等 180 秒，[MinerU 轮询](../workers/parser/src/borges_parser/app.py)默认可达 600 秒。需要统一截止时间，区分本地超时与上游取消。解析请求会新建请求 ID，需把它与入口请求和入库任务关联。

### 读取：区分身份、检索和证据

- **权限**：[接口](../apps/server/src/interfaces/http/index.ts)接收调用者传入的租户与标签，查入库任务和删除文档只传 ID。[SQL 预过滤](../apps/server/src/retrieval/prefilter.ts)不等于鉴权。共享部署前，由可信身份推导可见信源与操作权限。所有入口执行同一策略，模型和请求参数都不能扩大范围。
- **检索**：保留显式的三条路径，不先造插件框架。[混合检索](../apps/server/src/retrieval/hybrid.ts)用 RRF 合并两路排名；[超边](../apps/server/src/retrieval/hyperedge.ts)沿共享实体扩展关联事件，不是任意深度的图遍历。[rg](../apps/server/src/retrieval/rg.ts)先加载范围内全部可见行锚分块，topK 不限制这一步的内存成本。对固定 topK 增加分块数和并发，记录峰值内存、P95 与查询计划，再决定是否只回查命中行。未压测前不承诺容量。
- **问答**：保留 Pi 作为工具循环的实现，检索不依赖 Pi。[工具](../apps/server/src/agent/tools.ts)继承请求范围，[回答校验](../apps/server/src/agent/service.ts)从本轮命中回填引用。能追溯到分块，不代表分块支持回答中的每个断言。当前拒答检查全局最高分，只有 rg 引用另做逐条分数检查。应测试“高分命中未被引用，只引用低分语义结果”，再决定是否调整阈值策略。

### 代码组织：按变化原因拆分

[入库入口](../apps/server/src/ingestion/index.ts)同时处理目录查询、状态流转和版本发布。先用回归测试固定行为。扩展查询时只拆出信源和文档查询；引入执行器时再分离调度与执行。版本切换、补偿和镜像归属由同一模块负责。

[默认检索服务](../apps/server/src/retrieval/index.ts)从入库取镜像目录、从索引取向量提供方。runtime.ts 固定环境配置，读写双方使用同一套[模型标识规则](../apps/server/src/contracts/index-profile.ts)。暂不拆包，不引入消息中间件或第二套数据库。

## 验证边界

- 经公开接口验行为：解析服务的 /health 和 /parse、IngestionSeam、RetrievalSeam、AgentSeam、三种协议入口和 eval/index.ts。不要 mock 内部协作者或绕过接口查库断言。
- [just check](../justfile) 跑双端静态检查与测试，含共享契约样例。[依赖规则](../.dependency-cruiser.cjs) 禁止循环依赖、跨模块深层导入和接口层直连存储或索引。
- `just check-deadcode` 单独运行 Knip 和 Vulture。`just smoke-e2e` 需启动解析服务，会调用真实上游。
