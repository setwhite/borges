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
import { inArray } from "drizzle-orm";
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
import { sources } from "../src/storage/schema.js";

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
    } finally {
      await client.close();
      await server.close();
    }
  });
});
