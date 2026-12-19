import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { FastifyInstance } from "fastify";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import type { AskResponse } from "../src/agent/index.js";
import { AccessError } from "../src/contracts/access.js";
import {
  type ChunkView,
  type CreateSourceInput,
  type DocumentView,
  type GetChunkInput,
  IngestionError,
  type IngestionJobView,
  type ListDocumentsInput,
  type SourceFilter,
  type SourceView,
  type SubmitDocumentInput,
} from "../src/ingestion/index.js";
import {
  type CliServices,
  type HttpServices,
  createCli,
  createHttpApp,
  createMcpServer,
} from "../src/interfaces/index.js";
import {
  RetrievalError,
  type SearchHit,
  type SearchRequest,
} from "../src/retrieval/index.js";

const SOURCE_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const DOCUMENT_ID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const CHUNK_ID = "2c1b3d4e-1234-4abc-9def-0123456789ab";
const JOB_ID = "3d2c1b0a-9876-4fed-8cba-0123456789cd";

const sourceFixture: SourceView = {
  sourceId: SOURCE_ID,
  name: "handbook",
  tenantId: "default",
  aclTags: ["finance"],
  extractHyperedge: true,
  createdAt: "2025-01-01T00:00:00.000Z",
};

const documentFixture: DocumentView = {
  documentId: DOCUMENT_ID,
  sourceId: SOURCE_ID,
  title: "handbook.md",
  mediaType: "text/markdown",
  contentHash: "a".repeat(64),
  version: 2,
  isActive: true,
  parserEngine: "direct-text",
  createdAt: "2025-01-02T00:00:00.000Z",
};

const hitFixture: SearchHit = {
  chunkId: CHUNK_ID,
  documentId: DOCUMENT_ID,
  sourceId: SOURCE_ID,
  content: "Quarterly revenue reached 42 million.",
  score: 0.93,
  anchor: { kind: "page", pageNumber: 3, sectionPath: ["Overview"] },
};

const chunkFixture: ChunkView = {
  chunkId: CHUNK_ID,
  sourceId: SOURCE_ID,
  documentId: DOCUMENT_ID,
  title: documentFixture.title,
  version: documentFixture.version,
  content: hitFixture.content,
  anchor: hitFixture.anchor,
};

const askFixture: AskResponse = {
  answer: "Quarterly revenue reached 42 million.",
  citations: [
    {
      chunkId: CHUNK_ID,
      sourceId: SOURCE_ID,
      anchor: { kind: "page", pageNumber: 3, sectionPath: ["Overview"] },
    },
  ],
  refused: false,
};

const jobFixture: IngestionJobView = {
  jobId: JOB_ID,
  documentId: DOCUMENT_ID,
  sourceId: SOURCE_ID,
  status: "READY",
  errorCode: null,
  errorMessage: null,
};

const queuedJobFixture: IngestionJobView = {
  ...jobFixture,
  documentId: null,
  status: "PENDING",
};

interface RecordedCalls {
  sourceFilters: (SourceFilter | undefined)[];
  documents: SubmitDocumentInput[];
  enqueues: SubmitDocumentInput[];
  sourceCreates: CreateSourceInput[];
  documentLists: ListDocumentsInput[];
  chunkReads: GetChunkInput[];
  searches: SearchRequest[];
  runNextJobs: number;
}

const calls: RecordedCalls = {
  sourceFilters: [],
  documents: [],
  enqueues: [],
  sourceCreates: [],
  documentLists: [],
  chunkReads: [],
  searches: [],
  runNextJobs: 0,
};

let retrievalError: unknown = null;
let ingestionError: unknown = null;

const deps: CliServices = {
  ingestion: {
    listSources: async (filter) => {
      calls.sourceFilters.push(filter);
      if (ingestionError) {
        throw ingestionError;
      }
      return [sourceFixture];
    },
    submitDocument: async (input) => {
      calls.documents.push(input);
      return jobFixture;
    },
    enqueueDocument: async (input) => {
      calls.enqueues.push(input);
      return queuedJobFixture;
    },
    runNextJob: async () => {
      calls.runNextJobs += 1;
      return null;
    },
    getJob: async (jobId) => (jobId === JOB_ID ? jobFixture : null),
    deleteDocument: async () => {},
    createSource: async (input) => {
      calls.sourceCreates.push(input);
      if (ingestionError) {
        throw ingestionError;
      }
      return sourceFixture;
    },
    getChunk: async (input) => {
      calls.chunkReads.push(input);
      return chunkFixture;
    },
    listDocuments: async (input) => {
      calls.documentLists.push(input);
      if (ingestionError) {
        throw ingestionError;
      }
      return [documentFixture];
    },
  },
  retrieval: {
    search: async (request) => {
      calls.searches.push(request);
      if (retrievalError) {
        throw retrievalError;
      }
      return [hitFixture];
    },
  },
  agent: {
    ask: async () => askFixture,
  },
};

const API_KEY = "dashboard-key";
const ALT_API_KEY = "reporter-key";

const authCalls: (string | undefined)[] = [];
const reporterFilters: (SourceFilter | undefined)[] = [];

const reporterSource: SourceView = {
  ...sourceFixture,
  sourceId: "1d9e4f17-3b7a-4c48-9a5e-6f0b2c3d4e5f",
  name: "reporter-handbook",
  tenantId: "reporter",
};

const reporterDeps: HttpServices = {
  ...deps,
  ingestion: {
    ...deps.ingestion,
    listSources: async (filter) => {
      reporterFilters.push(filter);
      return [reporterSource];
    },
  },
};

function authenticate(apiKey: string | undefined): HttpServices {
  authCalls.push(apiKey);
  if (apiKey === API_KEY) {
    return deps;
  }
  if (apiKey === ALT_API_KEY) {
    return reporterDeps;
  }
  throw new AccessError("unauthenticated");
}

let app: FastifyInstance;

function resetCalls(): void {
  calls.sourceFilters.length = 0;
  calls.documents.length = 0;
  calls.sourceCreates.length = 0;
  calls.documentLists.length = 0;
  calls.chunkReads.length = 0;
  calls.searches.length = 0;
  calls.enqueues.length = 0;
  calls.runNextJobs = 0;
  authCalls.length = 0;
  reporterFilters.length = 0;
  retrievalError = null;
  ingestionError = null;
}

beforeAll(async () => {
  app = await createHttpApp({ authenticate });
});

afterAll(async () => {
  await app.close();
});

interface InjectOptions {
  method: "GET" | "POST" | "PUT" | "DELETE";
  url: string;
  payload?: string | Record<string, unknown>;
  headers?: Record<string, string>;
}

function authorized(options: InjectOptions) {
  return app.inject({
    ...options,
    headers: {
      authorization: `Bearer ${API_KEY}`,
      ...(options.headers ?? {}),
    },
  });
}

const WWW_AUTHENTICATE = 'Bearer realm="borges"';

beforeEach(() => {
  resetCalls();
});

describe("HTTP API", () => {
  it("serves health without credentials and without authenticating", async () => {
    const response = await app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok" });
    expect(authCalls).toEqual([]);
  });

  it("serves only the empty viewer without credentials and protects the chunk API", async () => {
    const page = await app.inject({ url: "/viewer" });
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-type"]).toContain("text/html");
    expect(page.headers["cache-control"]).toBe("no-store");
    expect(page.headers["referrer-policy"]).toBe("no-referrer");
    const policy = page.headers["content-security-policy"];
    expect(policy).toContain("connect-src 'self'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("form-action 'none'");
    const nonce = /script-src 'nonce-([^']+)'/.exec(String(policy))?.[1];
    expect(nonce).toBeTruthy();
    expect(page.body).toContain(`<script nonce="${nonce}">`);
    expect(page.body).toContain('type="password"');
    expect(page.body).not.toContain(chunkFixture.content);
    const next = await authorized({ method: "GET", url: "/viewer" });
    expect(next.body).not.toContain(API_KEY);
    expect(next.headers["content-security-policy"]).not.toEqual(policy);
    expect(authCalls).toEqual([]);

    for (const url of [
      `/chunks/${CHUNK_ID}`,
      "/viewer/chunks",
      "/openapi.json",
    ]) {
      expect((await app.inject({ url })).statusCode).toBe(401);
    }
    expect(calls.chunkReads).toEqual([]);
  });

  it("requires credentials for the OpenAPI document and documents bearer auth", async () => {
    const denied = await app.inject({ method: "GET", url: "/openapi.json" });

    expect(denied.statusCode).toBe(401);
    expect(denied.headers["www-authenticate"]).toBe(WWW_AUTHENTICATE);
    expect(authCalls).toEqual([]);

    const response = await authorized({ method: "GET", url: "/openapi.json" });

    expect(response.statusCode).toBe(200);
    const document = response.json() as {
      openapi?: string;
      paths?: Record<string, Record<string, unknown> | undefined>;
      components?: { securitySchemes?: Record<string, unknown> };
      security?: unknown;
    };
    expect(document.openapi).toBeTruthy();
    expect(document.paths).toHaveProperty("/sources");
    expect(document.paths).toHaveProperty("/chunks/{chunkId}");
    expect(document.paths).toHaveProperty("/search");
    expect(document.paths).toHaveProperty("/ask");
    expect(document.paths?.["/documents"]?.post).toBeUndefined();
    expect(document.components?.securitySchemes).toHaveProperty("bearerAuth");
    expect(document.components?.securitySchemes?.bearerAuth).toEqual({
      type: "http",
      scheme: "bearer",
    });
    expect(document.security).toEqual([{ bearerAuth: [] }]);
    expect(document.paths?.["/health"]?.get).toMatchObject({ security: [] });
  });

  it("rejects requests without credentials before touching the services", async () => {
    const response = await app.inject({ method: "GET", url: "/sources" });

    expect(response.statusCode).toBe(401);
    expect(response.headers["www-authenticate"]).toBe(WWW_AUTHENTICATE);
    expect(errorOf(response).code).toBe("unauthenticated");
    expect(authCalls).toEqual([]);
    expect(calls.sourceFilters).toEqual([]);
  });

  it("rejects malformed authorization headers without calling authenticate", async () => {
    const headers = [
      { authorization: "Basic ZGFzaGJvYXJkLWtleQ==" },
      { authorization: "Bearer" },
      { authorization: "Bearer    " },
      { authorization: API_KEY },
      { authorization: `Bearer ${API_KEY} ${API_KEY}` },
      { authorization: `Bearer :${API_KEY}` },
    ];

    for (const header of headers) {
      const response = await app.inject({
        method: "GET",
        url: "/sources",
        headers: header,
      });

      expect(response.statusCode, header.authorization).toBe(401);
      expect(response.headers["www-authenticate"]).toBe(WWW_AUTHENTICATE);
      expect(errorOf(response).code).toBe("unauthenticated");
    }
    expect(authCalls).toEqual([]);
    expect(calls.sourceFilters).toEqual([]);
  });

  it("denies missing or malformed credentials even when the callback permits any key", async () => {
    const permissive = await createHttpApp({ authenticate: () => deps });
    try {
      const rejected = [
        { method: "GET" as const, url: "/sources" },
        {
          method: "GET" as const,
          url: "/sources",
          headers: { authorization: "token-without-scheme" },
        },
        {
          method: "GET" as const,
          url: "/sources",
          headers: { authorization: "Bearer " },
        },
      ];

      for (const options of rejected) {
        const response = await permissive.inject(options);
        expect(response.statusCode, JSON.stringify(options)).toBe(401);
      }

      const allowed = await permissive.inject({
        method: "GET",
        url: "/sources",
        headers: { authorization: "Bearer arbitrary" },
      });
      expect(allowed.statusCode).toBe(200);
    } finally {
      await permissive.close();
    }
  });

  it("maps a rejected credential to 401 and never reads the request body", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/search",
      headers: {
        authorization: "Bearer unknown-key",
        "content-type": "application/json",
      },
      payload: '{"query": "revenue",',
    });

    expect(response.statusCode).toBe(401);
    expect(response.headers["www-authenticate"]).toBe(WWW_AUTHENTICATE);
    expect(errorOf(response).code).toBe("unauthenticated");
    expect(authCalls).toEqual(["unknown-key"]);
    expect(calls.searches).toEqual([]);
  });

  it("keeps concurrent identities isolated per request", async () => {
    const [dashboard, reporter] = await Promise.all([
      authorized({ method: "GET", url: "/sources?tenantId=default" }),
      app.inject({
        method: "GET",
        url: "/sources?tenantId=reporter",
        headers: { authorization: `Bearer ${ALT_API_KEY}` },
      }),
    ]);

    expect(dashboard.statusCode).toBe(200);
    expect(dashboard.json()).toEqual([sourceFixture]);
    expect(reporter.statusCode).toBe(200);
    expect(reporter.json()).toEqual([reporterSource]);
    expect(calls.sourceFilters).toEqual([{ tenantId: "default" }]);
    expect(reporterFilters).toEqual([{ tenantId: "reporter" }]);
  });

  it("lists sources through the ingestion service", async () => {
    const response = await authorized({
      method: "GET",
      url: "/sources?tenantId=default&aclTags=finance",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([sourceFixture]);
    expect(calls.sourceFilters).toEqual([
      { tenantId: "default", aclTags: ["finance"] },
    ]);
    expect(authCalls).toEqual([API_KEY]);
  });

  it("creates a source through the ingestion service with HTTP 201", async () => {
    const response = await authorized({
      method: "POST",
      url: "/sources",
      payload: {
        name: "handbook",
        tenantId: "acme",
        aclTags: ["finance"],
        extractHyperedge: true,
      },
    });

    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual(sourceFixture);
    expect(calls.sourceCreates).toEqual([
      {
        name: "handbook",
        tenantId: "acme",
        aclTags: ["finance"],
        extractHyperedge: true,
      },
    ]);
  });

  it("no longer exposes POST /documents", async () => {
    const response = await authorized({
      method: "POST",
      url: "/documents",
      payload: { sourceId: SOURCE_ID, filePath: "/tmp/handbook.md" },
    });

    expect(response.statusCode).toBe(404);
    expect(errorOf(response).code).toBe("not_found");
    expect(calls.documents).toEqual([]);
  });

  it("reads a citation directly with the requested scope", async () => {
    const response = await authorized({
      method: "GET",
      url: `/chunks/${CHUNK_ID}?tenantId=acme&aclTags=finance`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(chunkFixture);
    expect(calls.chunkReads).toEqual([
      { chunkId: CHUNK_ID, tenantId: "acme", aclTags: ["finance"] },
    ]);
    expect(calls.searches).toEqual([]);
  });

  it("lists documents through the ingestion service", async () => {
    const response = await authorized({
      method: "GET",
      url: `/sources/${SOURCE_ID}/documents?tenantId=acme&aclTags=finance&includeInactive=true`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([documentFixture]);
    expect(calls.documentLists).toEqual([
      {
        sourceId: SOURCE_ID,
        tenantId: "acme",
        aclTags: ["finance"],
        includeInactive: true,
      },
    ]);
  });

  it("rejects a non-boolean includeInactive query value", async () => {
    const response = await authorized({
      method: "GET",
      url: `/sources/${SOURCE_ID}/documents?includeInactive=yes`,
    });

    expect(response.statusCode).toBe(400);
    expect(errorOf(response).code).toBe("invalid_request");
    expect(calls.documentLists).toEqual([]);
  });

  it("maps an ingestion invalid_request to a structured 400", async () => {
    ingestionError = new IngestionError(
      "invalid_request",
      "sourceId must be a UUID: not-a-uuid",
    );

    const response = await authorized({ method: "GET", url: "/sources" });

    expect(response.statusCode).toBe(400);
    expect(errorOf(response)).toEqual({
      code: "invalid_request",
      message: "sourceId must be a UUID: not-a-uuid",
    });
  });

  it("searches through the retrieval service and defaults topK", async () => {
    const response = await authorized({
      method: "POST",
      url: "/search",
      payload: {
        query: "revenue",
        sourceIds: [SOURCE_ID],
        mode: "hybrid",
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([hitFixture]);
    expect(calls.searches).toEqual([
      {
        query: "revenue",
        sourceIds: [SOURCE_ID],
        mode: "hybrid",
        topK: 10,
      },
    ]);
  });

  it("answers through the agent service", async () => {
    const response = await authorized({
      method: "POST",
      url: "/ask",
      payload: { query: "revenue?", sourceIds: [SOURCE_ID] },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(askFixture);
  });

  it("accepts topK up to 1000 and rejects anything above it", async () => {
    const accepted = await authorized({
      method: "POST",
      url: "/search",
      payload: {
        query: "revenue",
        sourceIds: [SOURCE_ID],
        mode: "hybrid",
        topK: 1000,
      },
    });

    expect(accepted.statusCode).toBe(200);
    expect(calls.searches).toEqual([
      {
        query: "revenue",
        sourceIds: [SOURCE_ID],
        mode: "hybrid",
        topK: 1000,
      },
    ]);

    calls.searches.length = 0;
    const rejected = await authorized({
      method: "POST",
      url: "/search",
      payload: {
        query: "revenue",
        sourceIds: [SOURCE_ID],
        mode: "hybrid",
        topK: 1001,
      },
    });

    expect(rejected.statusCode).toBe(400);
    expect(errorOf(rejected).code).toBe("invalid_request");
    expect(calls.searches).toEqual([]);
  });

  it("reports incompatible indexes as conflicts rather than upstream errors", async () => {
    retrievalError = new RetrievalError(
      "index_profile_mismatch",
      "hybrid",
      "rebuild",
    );
    const response = await authorized({
      method: "POST",
      url: "/search",
      payload: {
        query: "test",
        sourceIds: [SOURCE_ID],
        mode: "hybrid",
        topK: 5,
      },
    });
    expect(response.statusCode).toBe(409);
    expect(errorOf(response).code).toBe("index_profile_mismatch");
  });

  it("rejects an invalid search body with a structured 400", async () => {
    const response = await authorized({
      method: "POST",
      url: "/search",
      payload: { query: "revenue", sourceIds: [SOURCE_ID] },
    });

    expect(response.statusCode).toBe(400);
    expect(errorOf(response).code).toBe("invalid_request");
    expect(errorOf(response).message).toBeTruthy();
  });

  it("maps malformed and empty JSON bodies to a structured 400", async () => {
    const malformed = await authorized({
      method: "POST",
      url: "/search",
      headers: { "content-type": "application/json" },
      payload: '{"query": "revenue",',
    });

    expect(malformed.statusCode).toBe(400);
    expect(errorOf(malformed).code).toBe("invalid_request");
    expect(errorOf(malformed).message).toBeTruthy();

    const empty = await authorized({
      method: "POST",
      url: "/search",
      headers: { "content-type": "application/json" },
      payload: "",
    });

    expect(empty.statusCode).toBe(400);
    expect(errorOf(empty).code).toBe("invalid_request");
    expect(errorOf(empty).message).toBeTruthy();
  });

  it("returns a structured 404 for unknown routes and methods", async () => {
    const unknown = await authorized({ method: "GET", url: "/nope" });

    expect(unknown.statusCode).toBe(404);
    expect(errorOf(unknown).code).toBe("not_found");
    expect(errorOf(unknown).message).toBeTruthy();

    const wrongMethod = await authorized({
      method: "PUT",
      url: "/search",
      payload: {},
    });

    expect(wrongMethod.statusCode).toBe(404);
    expect(errorOf(wrongMethod).code).toBe("not_found");
  });

  it("rejects coerced types and unknown fields instead of rewriting them", async () => {
    const bodies = [
      { query: "revenue", sourceIds: [SOURCE_ID], mode: "hybrid", topK: true },
      { query: "revenue", sourceIds: "abc", mode: "hybrid" },
      {
        query: "revenue",
        sourceIds: [SOURCE_ID],
        mode: "hybrid",
        tenantid: "other",
      },
    ];

    for (const payload of bodies) {
      const response = await authorized({
        method: "POST",
        url: "/search",
        payload,
      });

      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
      expect(errorOf(response).code).toBe("invalid_request");
    }
    expect(calls.searches).toEqual([]);
  });
});

describe("MCP tools", () => {
  let server: ReturnType<typeof createMcpServer>;
  let client: Client;

  beforeEach(async () => {
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    server = createMcpServer(deps);
    await server.connect(serverTransport);
    client = new Client({ name: "borges-test", version: "0.0.0" });
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
  });

  it("returns domain sources from the list_sources tool", async () => {
    const result = await client.callTool({
      name: "list_sources",
      arguments: { tenantId: "default", aclTags: ["finance"] },
    });

    expect(toolPayload(result)).toEqual([sourceFixture]);
    expect(calls.sourceFilters).toEqual([
      { tenantId: "default", aclTags: ["finance"] },
    ]);
  });

  it("keeps an ingestion invalid_request in MCP tool errors", async () => {
    ingestionError = new IngestionError(
      "invalid_request",
      "sourceId must be a UUID: not-a-uuid",
    );

    const result = await client.callTool({
      name: "list_sources",
      arguments: {},
    });

    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(toolPayload(result)).toEqual({
      error: {
        code: "invalid_request",
        message: "sourceId must be a UUID: not-a-uuid",
      },
    });
  });

  it("reads the cited chunk through get_chunk without dropping an empty ACL filter", async () => {
    const input = { chunkId: CHUNK_ID, aclTags: [] };
    const result = await client.callTool({
      name: "get_chunk",
      arguments: input,
    });
    expect(toolPayload(result)).toEqual(chunkFixture);
    expect(calls.chunkReads).toEqual([input]);
    expect(calls.searches).toEqual([]);
  });

  it("returns visible documents from the list_documents tool", async () => {
    const result = await client.callTool({
      name: "list_documents",
      arguments: { sourceId: SOURCE_ID, includeInactive: true },
    });

    expect(toolPayload(result)).toEqual([documentFixture]);
    expect(calls.documentLists).toEqual([
      { sourceId: SOURCE_ID, includeInactive: true },
    ]);
  });

  it("keeps an ingestion source_not_found in list_documents errors", async () => {
    ingestionError = new IngestionError(
      "source_not_found",
      `source not found: ${SOURCE_ID}`,
    );

    const result = await client.callTool({
      name: "list_documents",
      arguments: { sourceId: SOURCE_ID },
    });

    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(toolPayload(result)).toEqual({
      error: {
        code: "source_not_found",
        message: `source not found: ${SOURCE_ID}`,
      },
    });
  });

  it("does not expose create_source over MCP", async () => {
    const tools = await client.listTools();

    expect(tools.tools.map((tool) => tool.name)).not.toContain("create_source");
  });

  it("returns domain hits from the search tool", async () => {
    const result = await client.callTool({
      name: "search",
      arguments: {
        query: "revenue",
        sourceIds: [SOURCE_ID],
        mode: "hybrid",
        topK: 3,
      },
    });

    expect(toolPayload(result)).toEqual([hitFixture]);
    expect(calls.searches).toEqual([
      {
        query: "revenue",
        sourceIds: [SOURCE_ID],
        mode: "hybrid",
        topK: 3,
      },
    ]);
  });

  it("returns the domain answer from the ask tool", async () => {
    const result = await client.callTool({
      name: "ask",
      arguments: { query: "revenue?", sourceIds: [SOURCE_ID] },
    });

    expect(toolPayload(result)).toEqual(askFixture);
  });

  it("keeps domain error codes in MCP tool errors", async () => {
    retrievalError = new RetrievalError(
      "rerank_timeout",
      "hybrid",
      "rerank timed out",
    );

    const result = await client.callTool({
      name: "search",
      arguments: {
        query: "revenue",
        sourceIds: [SOURCE_ID],
        mode: "hybrid",
      },
    });

    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(toolPayload(result)).toEqual({
      error: { code: "rerank_timeout", message: "rerank timed out" },
    });
  });
});

describe("CLI commands", () => {
  it("prints the JSON envelope for sources list", async () => {
    const { code, stdout, stderr } = await runCli(["sources", "list"]);

    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ ok: true, data: [sourceFixture] });
    expect(stderr).toBe("");
  });

  it("prints the JSON envelope for ingest", async () => {
    const { code, stdout, stderr } = await runCli([
      "ingest",
      "--source-id",
      SOURCE_ID,
      "--file",
      "/tmp/handbook.md",
      "--title",
      "handbook.md",
    ]);

    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ ok: true, data: jobFixture });
    expect(stderr).toBe("");
    expect(calls.documents).toEqual([
      {
        sourceId: SOURCE_ID,
        filePath: "/tmp/handbook.md",
        title: "handbook.md",
      },
    ]);
  });

  it("queues the job with ingest --async instead of ingesting inline", async () => {
    const { code, stdout, stderr } = await runCli([
      "ingest",
      "--source-id",
      SOURCE_ID,
      "--file",
      "/tmp/handbook.md",
      "--async",
    ]);

    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ ok: true, data: queuedJobFixture });
    expect(stderr).toBe("");
    expect(calls.enqueues).toEqual([
      { sourceId: SOURCE_ID, filePath: "/tmp/handbook.md" },
    ]);
    expect(calls.documents).toEqual([]);
  });

  it("reads one job through jobs get", async () => {
    const { code, stdout, stderr } = await runCli([
      "jobs",
      "get",
      "--job-id",
      JOB_ID,
    ]);

    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ ok: true, data: jobFixture });
    expect(stderr).toBe("");
  });

  it("drains one job with worker --once and stops", async () => {
    const { code, stdout, stderr } = await runCli(["worker", "--once"]);

    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ ok: true, data: null });
    expect(stderr).toBe("");
    expect(calls.runNextJobs).toBe(1);
  });

  it("prints human-readable text with --format text", async () => {
    const { code, stdout, stderr } = await runCli([
      "search",
      "--query",
      "revenue",
      "--source-id",
      SOURCE_ID,
      "--format",
      "text",
    ]);

    expect(code).toBe(0);
    expect(stdout).toContain(hitFixture.content);
    expect(stdout).toContain("page 3");
    expect(stdout.trimStart().startsWith("{")).toBe(false);
    expect(stderr).toBe("");
  });

  it("rejects an out-of-range --top-k with exit code 2 before calling retrieval", async () => {
    const { code, stdout, stderr } = await runCli([
      "search",
      "--query",
      "revenue",
      "--source-id",
      SOURCE_ID,
      "--top-k",
      "100000",
    ]);

    expect(code).toBe(2);
    expect(stdout).toBe("");
    const envelope = JSON.parse(stderr) as {
      ok?: boolean;
      error?: { code?: string; message?: string };
    };
    expect(envelope.ok).toBe(false);
    expect(envelope.error?.code).toBe("invalid_argument");
    expect(calls.searches).toEqual([]);
  });

  it("rejects missing required options on stderr with exit code 2", async () => {
    const { code, stdout, stderr } = await runCli([
      "search",
      "--query",
      "revenue",
    ]);

    expect(code).toBe(2);
    expect(stdout).toBe("");
    const envelope = JSON.parse(stderr) as {
      ok?: boolean;
      error?: { code?: string; message?: string };
    };
    expect(envelope.ok).toBe(false);
    expect(envelope.error?.code).toBe("invalid_argument");
    expect(envelope.error?.message).toContain("--source-id");
  });
});

async function runCli(
  argv: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const cli = createCli(deps, {
    stdout: (chunk) => stdout.push(chunk),
    stderr: (chunk) => stderr.push(chunk),
  });
  const code = await cli.run(argv);
  return { code, stdout: stdout.join(""), stderr: stderr.join("") };
}

function errorOf(response: { json(): unknown }): {
  code?: string;
  message?: string;
} {
  const body = response.json();
  if (typeof body !== "object" || body === null) {
    return {};
  }
  const error = (body as { error?: unknown }).error;
  if (typeof error !== "object" || error === null) {
    return {};
  }
  const { code, message } = error as { code?: unknown; message?: unknown };
  return {
    ...(typeof code === "string" ? { code } : {}),
    ...(typeof message === "string" ? { message } : {}),
  };
}

function toolPayload(result: unknown): unknown {
  const rawContent =
    typeof result === "object" && result !== null
      ? (result as { content?: unknown }).content
      : undefined;
  const content = Array.isArray(rawContent) ? rawContent : [];
  const textBlock = content.find(
    (block): block is { type: "text"; text: string } =>
      typeof block === "object" &&
      block !== null &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string",
  );
  if (!textBlock) {
    throw new Error("MCP tool result has no text content");
  }
  return JSON.parse(textBlock.text);
}
