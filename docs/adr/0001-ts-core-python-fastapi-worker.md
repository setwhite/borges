# ADR-0001 TypeScript 主服务与本地 Python FastAPI 解析服务

## 决定

主服务用 TypeScript（`pnpm`）承载，内容包括入库状态机、检索引擎、Pi SDK 智能体运行时与 HTTP、MCP、CLI 接口。本地 FastAPI 解析服务用 Python（`uv`）构建，只监听 `127.0.0.1`，经 `EvidenceIR` JSON 契约提供多模态解析。TypeScript 主服务直读纯文本与代码文件，不经 Python 解析服务。

## 为什么

- Pi SDK 属原生 TypeScript 生态。智能体循环与主业务留在同一运行时，可省掉跨语言编排。
- 多模态解析在 Python 生态最成熟，包括 MinerU、各类 ASR、OCR、视频抽帧与 Office 解析。参考 [WeKnora docreader 轻量化设计](https://weknora.weixin.qq.com/docs/03-features/03-document-parsing.html)，把 Python 侧严格限定为无状态格式转换与引擎注册表，边界最清晰。
- 选本地常驻 FastAPI 而不选一次性 CLI 子进程，是为了让模型权重常驻内存。后续挂载 FunASR、faster-whisper 这类本地 ASR 或 PaddleOCR 这类本地 OCR 时，不必逐文件冷启动。

## 代价

- 仓库需要同时维护 TypeScript 与 Python 两套依赖管理、测试与静态检查工具链。
- 本地运行与部署时需管理两个进程的健康检查、超时控制与 `x-request-id` 链路透传。
- 跨语言边界要维护共享 JSON Schema，并在双端同步校验。
