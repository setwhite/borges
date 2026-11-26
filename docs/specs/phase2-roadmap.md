# Phase 2 候选路线图

## 问题

Phase 1 已交付 Evidence IR、ParadeDB 入库、三模式检索与 HTTP / MCP / CLI 三入口。Phase 2 需要在不动 Phase 1 契约的前提下，按可验证的顺序补齐 Agent 可用性、检索质量度量、部署门槛与格式覆盖。

## 候选方向

| 优先级 | 方向 | 关联 | 价值 | 主要成本 |
| --- | --- | --- | --- | --- |
| P0 | 离线定量评测集（Eval Harness） | 本规格 | 给召回率与误拒率建立基线 | 维护语料与问题集 |
| P0 | CLI Agent-First 契约升级 | ADR-0005 | Agent 可直接把 CLI 当工具 | 破坏性契约变更 |
| P1 | 解析服务新插件挂载 | 本规格 | 扩大可入库格式 | 上游引擎与媒体处理成本 |
| P2 | 可选 SQLite Lite 无容器模式 | ADR-0006 | 免 Docker 本地与演示 | 双套迁移与方言 |

### P0 离线定量评测集

- 范围：固定语料 + 固定问题集，覆盖库内事实、同义改写、库外应拒答、代码符号四类；记录 `recall@k`、MRR、拒答率、误拒率与耗时。
- 入口：新增 `just eval`，输出 JSON 报告；报告归档到 `docs/evals/` 或 CI artifact。
- 验收建议：同一语料重复运行结果稳定；检索、Rerank 或拒答阈值变更前后可用同一报告对比；报告必须能区分「检索没召回」与「智能体没引用」。
- 先做理由：`AGENT_REFUSAL_THRESHOLD` 当前默认 `0.2`，缺少语料基线；后续 Lite、插件与阈值调整都会改变召回分布，没有基线无法判断回退。

### P0 CLI Agent-First 契约升级

- 范围与决定见 [ADR-0005](../adr/0005-agent-first-cli-contract.md)。
- 验收建议：成功路径 stdout 可被 `jq -e '.data'` 解析；失败路径 stdout 为空且 stderr 可解析；新增的 `delete` 未带 `-y` 返回 `10` 且库内数据不变；每个领域错误码都有退出码映射测试。
- 依赖：无，可与 Eval Harness 并行。

### P1 解析服务新插件挂载

- 范围：Office 走 Docling 或 MarkItDown；视频用 `ffmpeg` 抽帧 + PySceneDetect 分段，关键帧用 `imagehash` 去重；同一扩展名可注册多个引擎，`POST /parse` 显式传 `engine` 时按名选择，未传时按注册顺序取默认，`GET /health` 返回每个引擎的可用性与不可用原因。
- 验收建议：新增格式经 `ParserWorkerSeam` 返回合法 `EvidenceIR`；Office 片段带 `page` 或 `line` 锚点，视频片段满足 `startMs < endMs`；请求不可用引擎返回结构化错误；插件缺失时服务仍能启动。
- 依赖：`EvidenceIR` 契约已覆盖三类锚点，不需要改 Schema。

### P2 可选 SQLite Lite 无容器模式

- 范围与边界见 [ADR-0006](../adr/0006-optional-sqlite-lite-driver.md)。
- 验收建议：`DB_DRIVER=sqlite` 下在干净机器上 5 分钟内从零到可检索；两种驱动跑同一组 Seam 测试全绿；Lite 的召回报告与 ParadeDB 基线可对比，劣化幅度写在报告中。
- 依赖：先有 Eval Harness 基线，否则无法证明 Lite 没有降低召回。

## 顺序与取舍

- P0 两项先做：Eval Harness 提供度量，CLI 契约改动小且与检索解耦。
- P1 与 P2 都会改变召回面，放在基线之后；P2 维护成本最高，若近期需要现场演示可提到 P1，但仍要先落最小 Eval 基线。
- 每个方向单独出规格与 todo，不把 Phase 1 的 AC 直接改成 Phase 2 验收。

## 不做的

- 本轮不做 Web 前端、多租户鉴权与 RBAC 管理后台。
- 本轮不做智能体写操作审批流（HITL）；CLI 的 exit-10 确认只解决误触发，不替代审批。

## 参考

- [WeKnora CLI](https://weknora.weixin.qq.com/docs/05-clients/02-cli)
- [WeKnora 总体架构](https://weknora.weixin.qq.com/docs/02-architecture/01-overview)
- [WeKnora 数据库与迁移](https://weknora.weixin.qq.com/docs/06-development/02-database-schema)
