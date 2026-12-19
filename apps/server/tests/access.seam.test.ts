import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import * as model from "../src/agent/model.js";
import {
  type Principal,
  createAuthenticator,
  requireMaintenanceKey,
} from "../src/contracts/access.js";
import { createCli, createMcpServer } from "../src/interfaces/index.js";
import { type AppRuntime, createAppRuntime } from "../src/runtime.js";
import {
  chunks,
  documents,
  ingestionJobs,
  sources,
} from "../src/storage/schema.js";

const demo = process.env.BORGES_DEMO === "1";
const tenant = randomUUID();
const otherTenant = randomUUID();
function credential(
  tenantId: string,
  role: Principal["role"],
  aclTags: string[] = [],
) {
  const key = randomBytes(32).toString("base64url");
  return {
    key,
    record: {
      tenantId,
      role,
      aclTags,
      sha256: createHash("sha256").update(key).digest("hex"),
    },
  };
}
const admin = credential(tenant, "admin", ["legal"]);
const restrictedAdmin = credential(tenant, "admin");
const reader = credential(tenant, "reader");
const editor = credential(tenant, "editor");
const foreign = credential(otherTenant, "admin", ["legal"]);
const keys = JSON.stringify(
  [admin, restrictedAdmin, reader, editor, foreign].map((c) => c.record),
);

describe("API keys", () => {
  it("rejects missing, ambiguous and malformed credentials without echoing configuration", () => {
    expect(() => createAuthenticator(undefined)(reader.key)).toThrow();
    const authenticate = createAuthenticator(keys);
    expect(() => authenticate(undefined)).toThrow();
    expect(() => authenticate(reader.record.sha256)).toThrow();
    expect(() =>
      createAuthenticator(JSON.stringify([reader.record, reader.record])),
    ).toThrow("Duplicate");
    expect(() => createAuthenticator(`not-json:${reader.key}`)).toThrow(
      /^Invalid BORGES_API_KEYS configuration$/,
    );
    expect(() =>
      createAuthenticator(
        JSON.stringify([{ ...reader.record, role: "owner" }]),
      ),
    ).toThrow();
    expect(authenticate(reader.key)).toEqual({
      tenantId: tenant,
      aclTags: [],
      role: "reader",
    });
  });
  it("restricts direct maintenance scripts to a default-tenant administrator", () => {
    for (const { key } of [admin, editor, reader, foreign]) {
      expect(() =>
        requireMaintenanceKey({ BORGES_API_KEYS: keys, BORGES_API_KEY: key }),
      ).toThrow();
    }
    const local = credential("default", "admin");
    requireMaintenanceKey({
      BORGES_API_KEYS: JSON.stringify([local.record]),
      BORGES_API_KEY: local.key,
    });
  });
});

describe("authenticated runtime", () => {
  const runtimes: AppRuntime[] = [];
  const created: string[] = [];
  const sent: string[] = [];
  let root: string;
  let a: AppRuntime;
  let b: AppRuntime;
  let writer: AppRuntime;
  let app: FastifyInstance;
  let publicId: string;
  let privateId: string;
  let otherId: string;
  let privateJob: string;
  let secretId: string;
  let otherDoc: string;
  const faux = fauxProvider();

  function local(key?: string, overrides: NodeJS.ProcessEnv = {}) {
    const r = createAppRuntime({
      env: {
        DATABASE_URL:
          process.env.DATABASE_URL ??
          "postgres://borges:borges@127.0.0.1:5432/borges",
        BORGES_API_KEYS: keys,
        BORGES_API_KEY: key,
        MIRROR_ROOT: path.join(root, "mirror"),
        LOG_LEVEL: "silent",
        EMBEDDING_API_KEY: "stub",
        EMBEDDING_BASE_URL: "https://stub.invalid",
        EMBEDDING_MODEL: "test",
        RERANK_API_KEY: "stub",
        RERANK_BASE_URL: "https://stub.invalid",
        RERANK_MODEL: "test",
        ...overrides,
      },
    });
    runtimes.push(r);
    return r;
  }
  async function source(r: AppRuntime, aclTags: string[] = []) {
    const row = await r.deps.ingestion.createSource({
      name: "handbook",
      aclTags,
    });
    created.push(row.sourceId);
    return row.sourceId;
  }
  async function submit(
    r: AppRuntime,
    sourceId: string,
    title: string,
    content: string,
    aclTags?: string[],
  ) {
    const filePath = path.join(root, `${randomUUID()}.txt`);
    await writeFile(filePath, content);
    return r.deps.ingestion.submitDocument({
      sourceId,
      filePath,
      title,
      ...(aclTags ? { aclTags } : {}),
    });
  }
  function headers(key: string) {
    return { authorization: `Bearer ${key}` };
  }
  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "borges-access-"));
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (!url.startsWith("https://stub.invalid/"))
        throw new Error("unexpected network destination");
      if (url === "https://stub.invalid/timeout/rerank") {
        throw new DOMException("rerank timed out", "TimeoutError");
      }
      const body = JSON.parse(String(init.body));
      sent.push(String(init.body));
      if (body.input)
        return Response.json({
          data: body.input.map((_: string, index: number) => ({
            index,
            embedding: Array(1536).fill(0.01),
          })),
        });
      return Response.json({
        results: body.documents.map((_: string, index: number) => ({
          index,
          relevance_score: 1,
        })),
      });
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const llm = models.getModel(faux.provider.id, faux.getModel().id);
    if (!llm) throw new Error("test model missing");
    vi.spyOn(model, "createOpenAiCompatibleRuntime").mockReturnValue({
      model: llm,
      streamFn: models.streamSimple.bind(models),
    });
    a = local(admin.key);
    if (demo) {
      const url = URL.parse(process.env.DATABASE_URL ?? "");
      if (
        !url ||
        !["postgres:", "postgresql:"].includes(url.protocol) ||
        !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
        !/^\/borges_(demo|eval)_[a-z0-9_]+$/.test(url.pathname) ||
        url.search ||
        url.hash
      )
        throw new Error(
          "Use a local borges_demo_* or borges_eval_* database without URL options",
        );
      const { rows } = await a.database.db.execute(
        sql`select current_database() as name`,
      );
      expect(rows[0]?.name).toBe(url.pathname.slice(1));
    }
    b = local(foreign.key);
    writer = local(editor.key);
    app = await a.http();
    publicId = await source(a);
    privateId = await source(a, ["legal"]);
    otherId = await source(b);
    const visible = await submit(
      writer,
      publicId,
      "policy.txt",
      "retention publicpolicy",
    );
    const secret = await submit(
      a,
      publicId,
      "secret.txt",
      "retention legalonly",
      ["legal"],
    );
    const other = await submit(
      b,
      otherId,
      "policy.txt",
      "retention foreigndoc",
    );
    if (!visible.documentId || !secret.documentId || !other.documentId)
      throw new Error(JSON.stringify([visible, secret, other]));
    privateJob = secret.jobId;
    secretId = secret.documentId;
    otherDoc = other.documentId;
  });
  beforeEach(() => {
    sent.length = 0;
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await app?.close();
    try {
      if (created.length)
        await a.database.db.delete(sources).where(inArray(sources.id, created));
    } finally {
      await Promise.all(runtimes.map((r) => r.close()));
      if (root) await rm(root, { recursive: true, force: true });
    }
  });

  it("does not inherit local admin credentials on HTTP or merge tenants on concurrent requests", async () => {
    expect((await app.inject({ url: "/sources" })).statusCode).toBe(401);
    const result = await Promise.all(
      [reader, foreign, admin].map(({ key }) =>
        app.inject({ url: "/sources", headers: headers(key) }),
      ),
    );
    expect(
      result.map((r) =>
        r
          .json()
          .map((s: { sourceId: string }) => s.sourceId)
          .sort(),
      ),
    ).toEqual([[publicId], [otherId], [publicId, privateId].sort()]);
    for (const query of [`tenantId=${otherTenant}`, "aclTags=legal"]) {
      expect(
        (
          await app.inject({
            url: `/sources?${query}`,
            headers: headers(reader.key),
          })
        ).statusCode,
      ).toBe(403);
    }
    const list = await app.inject({
      url: `/sources/${publicId}/documents`,
      headers: headers(reader.key),
    });
    expect(list.json()).toMatchObject([{ title: "policy.txt" }]);
  });

  it("rejects inaccessible or mixed sources and forged scopes before inference", async () => {
    const calls = faux.state.callCount;
    for (const url of ["/search", "/ask"]) {
      for (const [scope, status] of [
        [{ sourceIds: [publicId, otherId] }, 404],
        [{ sourceIds: [privateId] }, 404],
        [{ sourceIds: [publicId], aclTags: ["legal"] }, 403],
        [{ sourceIds: [publicId], tenantId: otherTenant }, 403],
      ] as const) {
        const response = await app.inject({
          method: "POST",
          url,
          headers: headers(reader.key),
          payload: {
            query: "retention",
            ...scope,
            ...(url === "/search" ? { mode: "hybrid" } : {}),
          },
        });
        expect(response.statusCode, response.body).toBe(status);
      }
    }
    expect(faux.state.callCount).toBe(calls);
    expect(sent).toEqual([]);
  });

  it("supports retrieval without rerank credentials, blocking ask before inference", async () => {
    const r = local(reader.key, { RERANK_MODE: "off", RERANK_API_KEY: "" });
    const payload = { query: "retention", sourceIds: [publicId] };
    const calls = faux.state.callCount;
    await expect(r.deps.agent.ask(payload)).rejects.toMatchObject({
      code: "model_config_invalid",
      message: expect.stringContaining("RERANK_MODE=off"),
    });
    expect(faux.state.callCount).toBe(calls);
    expect(sent).toEqual([]);
    const hits = await r.deps.retrieval.search({
      ...payload,
      mode: "hybrid",
      topK: 5,
    });
    expect(hits.map((hit) => hit.content)).toEqual(["retention publicpolicy"]);
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0] ?? "")).toHaveProperty("input");
    expect(r.rerankUsage).toBeNull();
  });

  it("shares one request budget across searches and agent rg verification", async () => {
    const r = local(reader.key, { RERANK_MAX_REQUESTS: "1" });
    const payload = { query: "retention", sourceIds: [publicId] };
    const [hit] = await r.deps.retrieval.search({
      ...payload,
      mode: "hybrid",
      topK: 1,
    });
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("search_rg", { query: "retention" })),
      fauxAssistantMessage(
        JSON.stringify({
          answer: "policy",
          refused: false,
          citationChunkIds: [hit?.chunkId],
        }),
      ),
    ]);
    await expect(r.deps.agent.ask(payload)).rejects.toMatchObject({
      code: "rerank_budget_exhausted",
    });
    expect(r.rerankUsage).toMatchObject({
      requests: 1,
      documents: 1,
      unreportedRequests: 1,
    });
    expect(sent).toHaveLength(2);
  });

  it("keeps rg verification timeouts distinct from other upstream failures across adapters", async () => {
    const r = local(reader.key, {
      RERANK_BASE_URL: "https://stub.invalid/timeout",
    });
    const payload = { query: "retention", sourceIds: [publicId] };
    const [hit] = await r.deps.retrieval.search({
      ...payload,
      mode: "rg",
      topK: 1,
    });
    if (!hit) throw new Error("missing rg fixture");
    const { chunkId } = hit;
    function scriptAnswer() {
      faux.setResponses([
        fauxAssistantMessage(
          fauxToolCall("search_rg", { query: payload.query }),
        ),
        fauxAssistantMessage(
          JSON.stringify({
            answer: "publicpolicy",
            refused: false,
            citationChunkIds: [chunkId],
          }),
        ),
      ]);
    }

    const http = await r.http();
    try {
      scriptAnswer();
      const response = await http.inject({
        method: "POST",
        url: "/ask",
        headers: headers(reader.key),
        payload,
      });
      expect(response.statusCode, response.body).toBe(504);
      expect(response.json().error.code).toBe("rerank_timeout");
    } finally {
      await http.close();
    }

    scriptAnswer();
    const errors: string[] = [];
    const cli = createCli(r.deps, { stderr: (msg) => errors.push(msg) });
    const argv = ["ask", "--query", payload.query, "--source-id", publicId];
    expect(await cli.run(argv)).toBe(124);
    expect(JSON.parse(errors.join("")).error).toMatchObject({
      code: "rerank_timeout",
      retryable: true,
      retry_argv: ["borges", ...argv],
    });

    scriptAnswer();
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const server = createMcpServer(r.deps);
    const client = new Client({ name: "borges-test", version: "1" });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const result = await client.callTool({ name: "ask", arguments: payload });
      expect(result.isError).toBe(true);
      expect(result.content).toMatchObject([
        {
          type: "text",
          text: expect.stringContaining('"code":"rerank_timeout"'),
        },
      ]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("returns 429 instead of silently falling back when no requests remain", async () => {
    const restricted = await local(reader.key, {
      RERANK_MAX_REQUESTS: "0",
    }).http();
    try {
      const result = await restricted.inject({
        method: "POST",
        url: "/search",
        headers: headers(reader.key),
        payload: { mode: "hybrid", query: "retention", sourceIds: [publicId] },
      });
      expect(result.statusCode, result.body).toBe(429);
      expect(result.json().error.code).toBe("rerank_budget_exhausted");
      expect(sent).toHaveLength(1);
      expect(JSON.parse(sent[0] ?? "")).toHaveProperty("input");
    } finally {
      await restricted.close();
    }
  });

  it("filters evidence before reranking and preserves the reader scope across tool calls", async () => {
    const payload = { query: "retention", sourceIds: [publicId] };
    for (const mode of ["rg", "hybrid"]) {
      const response = await app.inject({
        method: "POST",
        url: "/search",
        headers: headers(reader.key),
        payload: { ...payload, mode },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject([
        { content: "retention publicpolicy" },
      ]);
    }
    const [hit] = await writer.deps.retrieval.search({
      ...payload,
      mode: "rg",
      topK: 2,
    });
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("search_hybrid", { query: "retention" }),
      ),
      fauxAssistantMessage(
        JSON.stringify({
          answer: "publicpolicy",
          refused: false,
          citationChunkIds: [hit?.chunkId],
        }),
      ),
    ]);
    const response = await app.inject({
      method: "POST",
      url: "/ask",
      headers: headers(reader.key),
      payload,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      refused: false,
      citations: [{ chunkId: hit?.chunkId }],
    });
    expect(sent.join(" ")).toContain("publicpolicy");
    expect(sent.join(" ")).not.toMatch(/legalonly|foreigndoc/);

    const [citation] = response.json().citations;
    sent.length = 0;
    const evidence = await app.inject({
      url: `/chunks/${citation.chunkId}`,
      headers: headers(reader.key),
    });
    expect(evidence.statusCode).toBe(200);
    expect(evidence.headers["cache-control"]).toContain("no-store");
    expect(evidence.json()).toEqual({
      ...citation,
      documentId: hit?.documentId,
      title: "policy.txt",
      version: 1,
      content: "retention publicpolicy",
    });
    expect(sent).toEqual([]);
  });

  async function chunkFor(documentId: string | null) {
    if (!documentId) throw new Error("missing document");
    const [row] = await a.database.db
      .select({ id: chunks.id })
      .from(chunks)
      .where(eq(chunks.documentId, documentId));
    if (!row) throw new Error("missing chunk");
    return row.id;
  }

  it("hides unknown, foreign and restricted chunks even when the caller knows the ID", async () => {
    const secret = await chunkFor(secretId);
    const read = (id: string, key = reader.key) =>
      app.inject({ url: `/chunks/${id}`, headers: headers(key) });
    expect((await app.inject({ url: `/chunks/${secret}` })).statusCode).toBe(
      401,
    );
    expect((await read("invalid")).statusCode).toBe(400);
    expect((await read(secret, admin.key)).json().content).toBe(
      "retention legalonly",
    );
    for (const result of [
      await read(randomUUID()),
      await read(secret),
      await read(secret, restrictedAdmin.key),
      await read(await chunkFor(otherDoc), admin.key),
    ]) {
      expect(result.statusCode).toBe(404);
      expect(result.json()).toEqual({
        error: { code: "resource_not_found", message: "Resource not found." },
      });
    }
    expect((await read(`${secret}?aclTags=legal`)).statusCode).toBe(403);
    expect(
      (await read(`${secret}?includeInactive=true`, admin.key)).statusCode,
    ).toBe(400);
    await expect(
      a.deps.ingestion.getChunk({ chunkId: secret, aclTags: [] }),
    ).rejects.toMatchObject({ code: "resource_not_found" });
    expect(sent).toEqual([]);
  });

  it("rechecks the source, document and chunk independently at read time", async () => {
    const sourceId = await source(a);
    const job = await submit(
      a,
      sourceId,
      "scoped.txt",
      "private after publication",
    );
    const chunkId = await chunkFor(job.documentId);
    const db = a.database.db;
    const get = () => writer.deps.ingestion.getChunk({ chunkId });
    const hidden = { code: "resource_not_found" };
    await expect(get()).resolves.toMatchObject({ sourceId });
    await db
      .update(sources)
      .set({ acl: ["legal"] })
      .where(eq(sources.id, sourceId));
    await expect(get()).rejects.toMatchObject(hidden);
    await db.update(sources).set({ acl: [] }).where(eq(sources.id, sourceId));
    await db
      .update(documents)
      .set({ acl: ["legal"] })
      .where(eq(documents.sourceId, sourceId));
    await expect(get()).rejects.toMatchObject(hidden);
    await db
      .update(documents)
      .set({ acl: [] })
      .where(eq(documents.sourceId, sourceId));
    await db
      .update(chunks)
      .set({ acl: ["legal"] })
      .where(eq(chunks.id, chunkId));
    await expect(get()).rejects.toMatchObject(hidden);
    await expect(a.deps.ingestion.getChunk({ chunkId })).resolves.toMatchObject(
      { sourceId },
    );

    await db
      .update(chunks)
      .set({ acl: [], isActive: false })
      .where(eq(chunks.id, chunkId));
    await expect(get()).rejects.toMatchObject(hidden);
    await db
      .update(chunks)
      .set({ isActive: true })
      .where(eq(chunks.id, chunkId));
    await db
      .update(documents)
      .set({ isActive: false })
      .where(eq(documents.sourceId, sourceId));
    await expect(get()).rejects.toMatchObject(hidden);
  });

  it("never redirects a stale citation to the new version or revives it on deletion", async () => {
    const sourceId = await source(a);
    const first = await submit(a, sourceId, "policy.txt", "first policy");
    const chunkId = await chunkFor(first.documentId);
    const get = () => writer.deps.ingestion.getChunk({ chunkId });
    await expect(get()).resolves.toMatchObject({
      version: 1,
      content: "first policy",
    });
    const second = await submit(a, sourceId, "policy.txt", "second policy");
    const nextId = await chunkFor(second.documentId);
    await expect(get()).rejects.toMatchObject({ code: "resource_not_found" });
    const next = await writer.deps.ingestion.getChunk({ chunkId: nextId });
    expect(next).toMatchObject({
      documentId: second.documentId,
      version: 2,
      content: "second policy",
    });
    await a.deps.ingestion.deleteDocument(next.documentId);
    await expect(
      writer.deps.ingestion.getChunk({ chunkId: nextId }),
    ).rejects.toMatchObject({ code: "resource_not_found" });
    await expect(get()).rejects.toMatchObject({ code: "resource_not_found" });
  });

  it("citation demo: recovers an interrupted revision and revokes stale citations", async () => {
    const sourceId = await source(a, ["legal"]);
    const file = path.join(root, "差旅制度.txt");
    const first = "差旅报销期限为 30 天。";
    const revised = "差旅报销期限为 15 天。";
    const actor = local(admin.key, { RERANK_MODE: "off" });
    const steps: string[] = [];

    async function run(runtime: AppRuntime, ...args: string[]) {
      let stdout = "";
      let stderr = "";
      const cli = createCli(runtime.deps, {
        stdout: (msg) => {
          stdout += msg;
        },
        stderr: (msg) => {
          stderr += msg;
        },
      });
      const code = await cli.run(args);
      expect(code, stderr).toBe(0);
      return JSON.parse(stdout).data;
    }
    const read = (id: string, key = admin.key) =>
      app.inject({ url: `/chunks/${id}`, headers: headers(key) });
    const current = async (version: number, content: string) => {
      const docs = await run(
        actor,
        "documents",
        "list",
        "--source-id",
        sourceId,
      );
      expect(docs).toMatchObject([
        { title: "差旅制度.txt", version, isActive: true },
      ]);
      const hits = await run(
        actor,
        "search",
        "--mode",
        "rg",
        "--query",
        "报销期限",
        "--source-id",
        sourceId,
      );
      expect(hits).toMatchObject([{ documentId: docs[0].documentId, content }]);
      const result = await read(hits[0].chunkId);
      expect(result.statusCode).toBe(200);
      expect(result.json()).toMatchObject({
        content,
        version,
        anchor: hits[0].anchor,
      });
      steps.push(
        `documents list → v${docs[0].version}；按分块 ID 查看原文 → ${result.json().content}`,
      );
      return hits[0].chunkId as string;
    };

    expect((await app.inject({ url: "/viewer" })).statusCode).toBe(200);
    const ingest = ["ingest", "--source-id", sourceId, "--file", file];
    await writeFile(file, first);
    expect(await run(actor, ...ingest)).toMatchObject({ status: "READY" });
    const oldId = await current(1, first);

    await writeFile(file, revised);
    const { jobId } = await run(actor, ...ingest, "--async");
    await rm(file);
    const inspect = () => run(actor, "jobs", "get", "--job-id", jobId);
    const queued = await inspect();
    expect(queued.status).toBe("PENDING");
    steps.push(`jobs get → ${queued.status}；已移除提交时的原文件。`);

    // Lose the lease while the first worker awaits its embedding, before it can publish.
    const embed = globalThis.fetch;
    const interrupted = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(async (...args) => {
        const expired = await a.database.db
          .update(ingestionJobs)
          .set({ leaseUntil: new Date(0) })
          .where(
            and(
              eq(ingestionJobs.id, jobId),
              eq(ingestionJobs.tenantId, tenant),
              eq(ingestionJobs.status, "INDEXING"),
            ),
          )
          .returning({ id: ingestionJobs.id });
        expect(expired).toEqual([{ id: jobId }]);
        return embed(...args);
      });
    try {
      const worker = local(admin.key);
      expect(await run(worker, "worker", "--once")).toMatchObject({
        jobId,
        status: "INDEXING",
      });
    } finally {
      interrupted.mockRestore();
    }
    const stalled = await inspect();
    expect(stalled.status).toBe("INDEXING");
    steps.push(
      `模拟索引期间租约过期；jobs get → ${stalled.status}，旧版仍可读。`,
    );
    expect(await current(1, first)).toBe(oldId);

    const replacement = local(admin.key);
    expect(await run(replacement, "worker", "--once")).toMatchObject({
      jobId,
      status: "READY",
    });
    const ready = await inspect();
    expect(ready.status).toBe("READY");
    steps.push(`新执行器从快照接管；jobs get → ${ready.status}。`);
    const newId = await current(2, revised);
    const stale = await read(oldId);
    const denied = await read(newId, reader.key);
    expect(stale.statusCode).toBe(404);
    expect(stale.json().error.code).toBe("resource_not_found");
    expect(denied.statusCode).toBe(stale.statusCode);
    expect(denied.json()).toEqual(stale.json());
    steps.push(
      `旧引用和无权读取的新版均返回 ${denied.statusCode} ${denied.json().error.code}。`,
    );
    if (demo) console.log(steps.join("\n"));
  });

  it("protects jobs and deletion even when the caller knows IDs", async () => {
    expect(await a.deps.ingestion.getJob(privateJob)).toMatchObject({
      documentId: secretId,
    });
    expect(await writer.deps.ingestion.getJob(privateJob)).toBeNull();
    expect(await b.deps.ingestion.getJob(privateJob)).toBeNull();
    expect(
      (
        await app.inject({
          url: `/jobs/${privateJob}`,
          headers: headers(reader.key),
        })
      ).statusCode,
    ).toBe(403);
    await expect(
      writer.deps.ingestion.deleteDocument(secretId),
    ).rejects.toMatchObject({ code: "forbidden" });
    await a.deps.ingestion.deleteDocument(otherDoc);
    expect(
      await b.deps.ingestion.listDocuments({ sourceId: otherId }),
    ).toMatchObject([{ documentId: otherDoc }]);
    const restricted = local(restrictedAdmin.key);
    await restricted.deps.ingestion.deleteDocument(secretId);
    expect(
      await a.deps.ingestion.listDocuments({ sourceId: publicId }),
    ).toContainEqual(expect.objectContaining({ documentId: secretId }));
    const disposable = await source(a);
    const job = await submit(writer, disposable, "temp.txt", "temporary text");
    expect(job.status).toBe("READY");
    if (!job.documentId) throw new Error("missing test document");
    await a.deps.ingestion.deleteDocument(job.documentId);
    expect(
      await a.deps.ingestion.listDocuments({ sourceId: disposable }),
    ).toEqual([]);
  });

  it("denies writes, hidden hash reuse and same-title replacement before embedding", async () => {
    await expect(
      writer.deps.ingestion.createSource({ name: "denied" }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      submit(local(reader.key), publicId, "policy.txt", "change"),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      submit(writer, otherId, "policy.txt", "change"),
    ).rejects.toMatchObject({ code: "source_not_found" });
    await expect(
      submit(writer, privateId, "policy.txt", "change"),
    ).rejects.toMatchObject({ code: "source_not_found" });
    await expect(
      submit(writer, publicId, "other.txt", "change", ["legal"]),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      submit(writer, publicId, "secret.txt", "change"),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      submit(writer, publicId, "alias.txt", "retention legalonly"),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(sent).toEqual([]);
    expect(
      await a.deps.ingestion.listDocuments({ sourceId: publicId }),
    ).toContainEqual(
      expect.objectContaining({ documentId: secretId, isActive: true }),
    );
  });

  it("inherits the process ACL when listing sources without CLI filters", async () => {
    const output: string[] = [];
    const cli = createCli(a.deps, { stdout: (msg) => output.push(msg) });
    expect(await cli.run(["sources", "list"])).toBe(0);
    const ids = JSON.parse(output.join("")).data.map(
      (s: { sourceId: string }) => s.sourceId,
    );
    expect(ids).toContain(privateId);
    expect(ids).toContain(publicId);
    expect(ids).not.toContain(otherId);
  });

  it("enforces the process identity for CLI and read-only MCP", async () => {
    const errors: string[] = [];
    const cli = createCli(local().deps, { stderr: (msg) => errors.push(msg) });
    expect(await cli.run(["sources", "list"])).toBe(5);
    expect(errors.join("")).toContain("unauthenticated");
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const server = createMcpServer(writer.deps);
    const client = new Client({ name: "borges-test", version: "1" });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const denied = await client.callTool({
        name: "list_sources",
        arguments: { tenantId: otherTenant },
      });
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied)).toContain("forbidden");
      const allowed = await client.callTool({
        name: "list_sources",
        arguments: {},
      });
      expect(JSON.stringify(allowed)).toContain(publicId);
      expect(JSON.stringify(allowed)).not.toContain(otherId);
      const chunkId = await chunkFor(secretId);
      const chunk = await client.callTool({
        name: "get_chunk",
        arguments: { chunkId },
      });
      expect(chunk.isError).toBe(true);
      expect(JSON.stringify(chunk)).toContain("resource_not_found");
      expect(JSON.stringify(chunk)).not.toContain("legalonly");
      const limited = createCli(writer.deps, {
        stderr: (msg) => errors.push(msg),
      });
      expect(await limited.run(["chunks", "get", "--chunk-id", chunkId])).toBe(
        4,
      );
      expect(errors.join("")).toContain("resource_not_found");
    } finally {
      await client.close();
      await server.close();
    }
  });
});
