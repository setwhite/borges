# ADR-0003 统一证据包契约且不在解析阶段提前摘要

## 决定

所有异构输入经解析后必须输出统一强类型的 `EvidenceIR`，含原文文本、结构或时间定位锚点、附件引用。异构输入当前是 PDF 与音频，后续扩展到视频、Office 与图片。禁止在解析阶段用摘要替代原文。上下文补全信息单独存入 `chunks.context_header`，不污染原文 `chunks.content`。

## 为什么

- 摘要属于有损压缩。信息取舍推迟到检索与智能体推理阶段，原始证据才可核验、可重用。
- 统一 `EvidenceIR` 把上游多模态解析的复杂度隔离在外。下游分块、索引、三模式检索与引用溯源都不必感知源格式差异。
- 参考 [WeKnora 分块上下文头设计](https://weknora.weixin.qq.com/docs/03-features/04-chunking) 与 [Anthropic Contextual Retrieval](https://www.anthropic.com/research/contextual-retrieval)。`context_header` 与原文分列存储，既提升召回率，也保住原文偏移不变式与单块重建能力。

## 代价

- 相比直接存纯文本，要多维护联合类型锚点与跨语言 Schema 校验。锚点有三种：页码、毫秒时间戳与文件行号。
- 后续接入视频关键帧时，要为原始关键帧预留本地或对象存储空间，并承担少量帧级 OCR、VLM 调用成本。
