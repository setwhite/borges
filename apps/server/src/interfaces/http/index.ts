import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import fastifySwagger from "@fastify/swagger";
import Fastify, {
  type FastifyBaseLogger,
  type FastifyError,
  type FastifyInstance,
  type FastifyRequest,
  type FastifySchema,
} from "fastify";
import type { AskRequest } from "../../agent/index.js";
import { AccessError } from "../../contracts/access.js";
import type {
  CreateSourceInput,
  ListDocumentsInput,
  SourceFilter,
} from "../../ingestion/index.js";
import type { RetrievalMode } from "../../retrieval/index.js";
import type { HttpServices } from "../dependencies.js";
import { toInterfaceError } from "../errors.js";
import { MAX_TOP_K, MIN_TOP_K, buildSearchRequest } from "../searchRequest.js";

export interface HttpAppOptions {
  authenticate: (apiKey: string | undefined) => HttpServices;
  loggerInstance?: FastifyBaseLogger;
}

interface SourceQuery {
  tenantId?: string;
  aclTags?: string | string[];
}

interface JobParams {
  jobId: string;
}

interface DocumentParams {
  documentId: string;
}

interface SourceParams {
  sourceId: string;
}

interface CreateSourceBody {
  name: string;
  tenantId?: string;
  aclTags?: string[];
  extractHyperedge?: boolean;
}

interface DocumentsQuery {
  tenantId?: string;
  aclTags?: string | string[];
  includeInactive?: "true" | "false";
}

interface SearchBody {
  query: string;
  sourceIds: string[];
  mode: RetrievalMode;
  topK?: number;
  tenantId?: string;
  aclTags?: string[];
}

interface AskBody {
  query: string;
  sourceIds: string[];
  tenantId?: string;
  aclTags?: string[];
}

const AJV_OPTIONS = {
  customOptions: { coerceTypes: false, removeAdditional: false },
} as const;

const WWW_AUTHENTICATE = 'Bearer realm="borges"';

const BEARER_TOKEN_PATTERN = /^Bearer +([A-Za-z0-9._~+/-]+=*)$/i;

// Fastify's schema type omits the OpenAPI-only fields @fastify/swagger merges.
const publicOperationSchema = { security: [] } as unknown as FastifySchema;

const aclTagsSchema = {
  type: "array",
  items: { type: "string", minLength: 1 },
} as const;

const aclTagsQuerySchema = {
  anyOf: [aclTagsSchema, { type: "string", minLength: 1 }],
} as const;

const sourceQuerySchema = {
  type: "object",
  properties: {
    tenantId: { type: "string", minLength: 1 },
    aclTags: aclTagsQuerySchema,
  },
  additionalProperties: false,
} as const;

const createSourceSchema = {
  type: "object",
  required: ["name"],
  properties: {
    name: { type: "string", minLength: 1 },
    tenantId: { type: "string", minLength: 1 },
    aclTags: aclTagsSchema,
    extractHyperedge: { type: "boolean" },
  },
  additionalProperties: false,
} as const;

const documentsQuerySchema = {
  type: "object",
  properties: {
    tenantId: { type: "string", minLength: 1 },
    aclTags: aclTagsQuerySchema,
    includeInactive: { type: "string", enum: ["true", "false"] },
  },
  additionalProperties: false,
} as const;

const searchSchema = {
  type: "object",
  required: ["query", "sourceIds", "mode"],
  properties: {
    query: { type: "string", minLength: 1 },
    sourceIds: {
      type: "array",
      items: { type: "string", minLength: 1 },
      minItems: 1,
    },
    mode: { type: "string", enum: ["hybrid", "hyperedge", "rg"] },
    topK: { type: "integer", minimum: MIN_TOP_K, maximum: MAX_TOP_K },
    tenantId: { type: "string", minLength: 1 },
    aclTags: aclTagsSchema,
  },
  additionalProperties: false,
} as const;

const askSchema = {
  type: "object",
  required: ["query", "sourceIds"],
  properties: {
    query: { type: "string", minLength: 1 },
    sourceIds: {
      type: "array",
      items: { type: "string", minLength: 1 },
      minItems: 1,
    },
    tenantId: { type: "string", minLength: 1 },
    aclTags: aclTagsSchema,
  },
  additionalProperties: false,
} as const;

export async function createHttpApp(
  options: HttpAppOptions,
): Promise<FastifyInstance> {
  const app = options.loggerInstance
    ? Fastify({
        loggerInstance: options.loggerInstance,
        ajv: AJV_OPTIONS,
      })
    : Fastify({ logger: false, ajv: AJV_OPTIONS });
  const servicesByRequest = new WeakMap<FastifyRequest, HttpServices>();
  const requestServices = (request: FastifyRequest): HttpServices => {
    const deps = servicesByRequest.get(request);
    if (deps === undefined) {
      throw new AccessError("unauthenticated");
    }
    return deps;
  };

  await app.register(fastifySwagger, {
    openapi: {
      info: {
        title: "Borges API",
        description:
          "Manage sources and documents, search the knowledge base and ask questions.",
        version: "0.1.0",
      },
      components: {
        securitySchemes: {
          bearerAuth: { type: "http", scheme: "bearer" },
        },
      },
      security: [{ bearerAuth: [] }],
    },
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    const mapped = toInterfaceError(error);
    if (mapped.status >= 500) {
      request.log.error({ err: error }, "request failed");
    }
    if (mapped.status === 401) {
      reply.header("www-authenticate", WWW_AUTHENTICATE);
    }
    return reply
      .status(mapped.status)
      .send({ error: { code: mapped.code, message: mapped.message } });
  });

  app.setNotFoundHandler((request, reply) =>
    reply.status(404).send({
      error: {
        code: "not_found",
        message: `route not found: ${request.method} ${request.url}`,
      },
    }),
  );

  // Authenticate before parsing any protected request, including its body.
  app.addHook("onRequest", async (request) => {
    if (isPublicGet(request)) {
      return;
    }
    servicesByRequest.set(
      request,
      options.authenticate(bearerToken(request.headers.authorization)),
    );
  });

  app.get("/openapi.json", { schema: { hide: true } }, async () =>
    app.swagger(),
  );

  app.get("/health", { schema: publicOperationSchema }, async () => ({
    status: "ok",
  }));

  app.get("/viewer", { schema: { hide: true } }, async (_, reply) => {
    const page = await readFile(
      new URL("./viewer.html", import.meta.url),
      "utf8",
    );
    const nonce = randomBytes(18).toString("base64");
    return reply
      .type("text/html; charset=utf-8")
      .header("Cache-Control", "no-store")
      .header("Referrer-Policy", "no-referrer")
      .header("X-Content-Type-Options", "nosniff")
      .header(
        "Content-Security-Policy",
        `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      )
      .send(page.replaceAll("{{nonce}}", nonce));
  });

  app.get<{ Querystring: SourceQuery }>(
    "/sources",
    { schema: { querystring: sourceQuerySchema } },
    async (request) =>
      await requestServices(request).ingestion.listSources(
        sourceFilter(request.query.tenantId, request.query.aclTags),
      ),
  );

  app.post<{ Body: CreateSourceBody }>(
    "/sources",
    { schema: { body: createSourceSchema } },
    async (request, reply) =>
      reply
        .status(201)
        .send(
          await requestServices(request).ingestion.createSource(
            createSourceInput(request.body),
          ),
        ),
  );

  app.get<{ Params: SourceParams; Querystring: DocumentsQuery }>(
    "/sources/:sourceId/documents",
    { schema: { querystring: documentsQuerySchema } },
    async (request) =>
      await requestServices(request).ingestion.listDocuments(
        listDocumentsInput(request.params.sourceId, request.query),
      ),
  );

  app.get<{ Params: { chunkId: string }; Querystring: SourceQuery }>(
    "/chunks/:chunkId",
    { schema: { querystring: sourceQuerySchema } },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return requestServices(request).ingestion.getChunk({
        chunkId: request.params.chunkId,
        ...sourceFilter(request.query.tenantId, request.query.aclTags),
      });
    },
  );

  app.get<{ Params: JobParams }>("/jobs/:jobId", async (request, reply) => {
    const job = await requestServices(request).ingestion.getJob(
      request.params.jobId,
    );
    if (!job) {
      return reply.status(404).send({
        error: {
          code: "job_not_found",
          message: `ingestion job not found: ${request.params.jobId}`,
        },
      });
    }
    return job;
  });

  app.delete<{ Params: DocumentParams }>(
    "/documents/:documentId",
    async (request, reply) => {
      await requestServices(request).ingestion.deleteDocument(
        request.params.documentId,
      );
      return reply.status(204).send();
    },
  );

  app.post<{ Body: SearchBody }>(
    "/search",
    { schema: { body: searchSchema } },
    async (request) =>
      await requestServices(request).retrieval.search(
        buildSearchRequest(request.body),
      ),
  );

  app.post<{ Body: AskBody }>(
    "/ask",
    { schema: { body: askSchema } },
    async (request) =>
      await requestServices(request).agent.ask(askRequest(request.body)),
  );

  return app;
}

function bearerToken(header: string | undefined): string {
  const match =
    typeof header === "string" ? BEARER_TOKEN_PATTERN.exec(header) : null;
  const token = match?.[1];
  if (token === undefined) {
    throw new AccessError("unauthenticated");
  }
  return token;
}

function isPublicGet(request: FastifyRequest): boolean {
  const route = request.routeOptions.url;
  return (
    request.method === "GET" && (route === "/health" || route === "/viewer")
  );
}

function sourceFilter(
  tenantId: string | undefined,
  aclTags: string | string[] | undefined,
): SourceFilter {
  const normalized =
    aclTags === undefined || Array.isArray(aclTags) ? aclTags : [aclTags];
  return {
    ...(tenantId === undefined ? {} : { tenantId }),
    ...(normalized === undefined ? {} : { aclTags: normalized }),
  };
}

function createSourceInput(body: CreateSourceBody): CreateSourceInput {
  return {
    name: body.name,
    ...(body.tenantId === undefined ? {} : { tenantId: body.tenantId }),
    ...(body.aclTags === undefined ? {} : { aclTags: body.aclTags }),
    ...(body.extractHyperedge === undefined
      ? {}
      : { extractHyperedge: body.extractHyperedge }),
  };
}

function listDocumentsInput(
  sourceId: string,
  query: DocumentsQuery,
): ListDocumentsInput {
  return {
    sourceId,
    ...sourceFilter(query.tenantId, query.aclTags),
    ...(query.includeInactive === "true" ? { includeInactive: true } : {}),
  };
}

function askRequest(body: AskBody): AskRequest {
  return {
    query: body.query,
    sourceIds: body.sourceIds,
    ...(body.tenantId === undefined ? {} : { tenantId: body.tenantId }),
    ...(body.aclTags === undefined ? {} : { aclTags: body.aclTags }),
  };
}
