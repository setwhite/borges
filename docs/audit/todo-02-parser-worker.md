# todo-02 解析服务审计报告

结论：通过。AC2 通过。原「WAV 时间锚点被元数据块放大」缺陷已修复。本轮是复审，未发现新的可复现缺陷。

## 验收

- AC2 通过。`just check-py` 全绿：ruff check、ruff format --check、basedpyright 均通过。pytest 25 passed，其中新增 `test_parse_wav_ignores_junk_chunk_before_streamed_data` 与 `test_parse_pdf_rejects_file_over_mineru_size_limit`。
- AC2 通过。干净服务加真实上游，地址 127.0.0.1:8001，配置来自 `source .env`。netstat 监听 PID 与 uvicorn 日志 `Started server process` 一致。
  - `GET /health` → 200，`{"status":"ok","engines":[...]}`，两引擎 `available:true`。
  - `POST /parse` 真实 PDF（w3.org dummy.pdf）→ 200，耗时 8.46s。MinerU 上传已改为异步分块流式发送，见 `mineru_pdf.py:52,173`。真实预签名 URL 接受，无回归。jsonschema 通过，`pageNumber=1`，`contentHash` 与文件 SHA-256 一致。
  - `POST /parse` 真实 11s 语音（whisper.cpp jfk.wav）→ 200，耗时 1.24s。jsonschema 通过，`time {startMs:0, endMs:11000}`，转写为真实文本。
  - `POST /parse` 原缺陷输入 → 200，耗时 1.59s。输入是 1MiB `JUNK` 加流式 data 长度的 11s WAV。返回 `time {startMs:0, endMs:11000}`，与真实音频一致。
- AC2 通过。损坏与非法输入仍返回 4xx 或 5xx，body 恰为 `{code,message,retryable}`。`broken.pdf` 返回 422 `corrupted_file`。`broken.wav` 返回 422，原因 `WAV carries no data chunk`。`truncated.pdf` 返回 502 `upstream_error`。`.txt` 返回 415 `unsupported_format`。未知引擎返回 400 `unknown_engine`。
- AC2 通过。无 token 启动时，`/health` 返回 200 与 `status:"degraded"`，两引擎 `available:false` 且带原因。`POST /parse` 返回 503 `engine_unavailable`。
- 范围蔓延：无。`justfile:22` 的 `parser-serve` 仍属本地验证便利，不越 spec 边界。

## 实跑缺陷与安全前提

- 原缺陷已修复。WAV 锚点不再把 data 前的元数据块算作音频。
  - 修复点：`deepseek_asr.py:57` 新增 RIFF chunk 扫描，定位 data 偏移。`read_wav_info` 用 `file_size - data_offset` 估算字节数。`_segments_from` 优先使用 ASR 返回的 `duration_ms`，估算值只做兜底，见 `deepseek_asr.py:209`。
  - 证明：新单测 `test_parser_worker_seam.py:497` 用 `duration_ms=0` 的 mock 证明，只靠偏移计算也能得到 `endMs=11000`。真实上游复测同样返回 `endMs=11000`，修复前是 `43768`。
- 新缺陷：无。
- 安全前提已证明：真实上游接受当前请求。MinerU 流式上传并解析返回 200。DeepSeek ASR 真实转写返回 200，锚点与音频时长一致。
- 安全前提已证明：只监听本机。`netstat -ano` 显示 `TCP 127.0.0.1:8001 LISTENING`，没有 0.0.0.0 监听。

## 质量建议

- `workers/parser/src/borges_parser/engines/deepseek_asr.py:69`：`payload_bytes` 仍取到文件末尾。data 块之后若有尾随 chunk，帧数仍会高估。依据：RIFF 允许 chunk 任意顺序，建议在 data 块长度可信时取 `min(data_size, file_size - data_offset)`。这是低概率边界，不影响本次验收。
- `workers/parser/src/borges_parser/engines/deepseek_asr.py:174`：压缩音频先 `read_bytes()`，再判 8MiB 上限，超大 `.ogg` 与 `.opus` 会先整文件入内存。依据：Fail Fast 与资源边界，建议先 `stat().st_size` 再读。
- `workers/parser/src/borges_parser/app.py:124`：先 `_sha256(file_path)`，再进引擎。超过 200MiB 的 PDF 要整份哈希完才触发 413。依据：Minimal Footprint 与资源边界，建议把大小守卫前移到路由，或改成分块哈希。
- `workers/parser/tests/test_parser_worker_seam.py:45,146`：上游仍全 mock，用静音 WAV 与 6 行伪 PDF。真实 MinerU 与 ASR 契约只能手工验证。依据：AC2 要求样例 PDF 与音频，建议补真实小样例与显式开启的 live 契约测试，防止再次漏掉元数据类差异。
