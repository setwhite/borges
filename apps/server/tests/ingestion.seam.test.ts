import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Principal } from "../src/contracts/access.js";
import type { EvidenceIR } from "../src/contracts/evidence-ir.js";
import { embeddingIdentity } from "../src/contracts/index-profile.js";
import {
  type DocumentIndexer,
  type EmbeddingProvider,
  type HyperedgeExtraction,
  type HyperedgeExtractionInput,
  type HyperedgeExtractor,
  createDocumentIndexer,
} from "../src/indexing/index.js";
import {
  IngestionError,
  type IngestionService,
  type ParserWorker,
  createIngestionService,
} from "../src/ingestion/index.js";
import { createRetrievalService } from "../src/retrieval/index.js";
import {
  type Database,
  type DbClient,
  createDatabase,
} from "../src/storage/db.js";
import {
  events,
  chunks,
  documents,
  entities,
  eventEntities,
  ingestionJobs,
  sources,
} from "../src/storage/schema.js";

const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://borges:borges@127.0.0.1:5432/borges";

let database: Database;
let db: DbClient;
let workDirectory: string;
let mirrorRoot: string;
const createdSourceIds: string[] = [];
const createdDirectories: string[] = [];

class CountingEmbeddingProvider implements EmbeddingProvider {
  readonly identity;
  constructor(model = "counting", revision = "1") {
    this.identity = embeddingIdentity({
      baseUrl: "https://test.invalid",
      model,
      revision,
    });
  }
  calls = 0;
  texts: string[] = [];

  async embed(texts: string[]): Promise<number[][]> {
    this.calls += 1;
    this.texts.push(...texts);
    return texts.map((text) => {
      const digest = createHash("sha256").update(text).digest();
      const vector = new Array<number>(1536).fill(0);
      for (let index = 0; index < 8; index += 1) {
        vector[index] = (digest[index] ?? 0) / 255 + 0.001;
      }
      return vector;
    });
  }
}

class RecordingExtractor implements HyperedgeExtractor {
  calls: string[] = [];

  async extract(input: HyperedgeExtractionInput): Promise<HyperedgeExtraction> {
    this.calls.push(input.content);
    const excerpt = input.content.slice(0, 20);
    return {
      events: [
        {
          summary: `event one for ${excerpt}`,
          entityNames: ["Acme Corp"],
        },
        {
          summary: `event two for ${excerpt}`,
          entityNames: ["Acme Corp", "Revenue"],
        },
      ],
      entities: [
        { name: "Acme Corp", entityType: "organization" },
        { name: "Revenue", entityType: "metric" },
      ],
    };
  }
}

class RejectingParser implements ParserWorker {
  calls: string[] = [];

  async parse(filePath: string): Promise<EvidenceIR> {
    this.calls.push(filePath);
    throw Object.assign(new Error("stub parser rejected the file"), {
      code: "corrupted_file",
    });
  }
}

interface ServiceOverrides {
  actor?: Principal;
  embedding?: EmbeddingProvider;
  extractor?: HyperedgeExtractor;
  parser?: ParserWorker;
  indexer?: DocumentIndexer;
  mirrorRoot?: string;
}

function createService(overrides: ServiceOverrides = {}): IngestionService {
  const indexer =
    overrides.indexer ??
    createDocumentIndexer({
      embeddingProvider: overrides.embedding ?? new CountingEmbeddingProvider(),
      hyperedgeExtractor: overrides.extractor ?? new RecordingExtractor(),
      chunker: { maxChars: 600 },
    });
  return createIngestionService({
    actor: overrides.actor ?? {
      role: "admin",
      tenantId: "default",
      aclTags: [],
    },
    db,
    mirrorRoot: overrides.mirrorRoot ?? mirrorRoot,
    env: { INGEST_SNAPSHOT_ROOT: path.join(workDirectory, "ingestion") },
    parser: overrides.parser ?? new RejectingParser(),
    indexer,
  });
}

function pdfParser(texts: string[]): ParserWorker {
  return {
    parse: async () => ({
      documentMeta: {
        title: "policy.pdf",
        mediaType: "application/pdf",
        contentHash: "a".repeat(64),
        parserEngine: "mineru",
      },
      segments: texts.map((text, index) => ({
        text,
        anchor: { kind: "page", pageNumber: index + 1, sectionPath: [] },
      })),
    }),
  };
}

function createRetrieval(embeddingProvider = new CountingEmbeddingProvider()) {
  return createRetrievalService({
    db,
    mirrorRoot,
    embeddingProvider,
    reranker: {
      rerank: async ({ documents }) =>
        documents.map((_, index) => ({ index, score: 1 })),
    },
  });
}

async function createSource(extractHyperedge = false): Promise<string> {
  const sourceId = randomUUID();
  await db.insert(sources).values({
    id: sourceId,
    name: `test-${sourceId}`,
    extractHyperedge,
  });
  createdSourceIds.push(sourceId);
  return sourceId;
}

async function createCaseDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(workDirectory, "case-"));
  createdDirectories.push(directory);
  return directory;
}

async function writeCaseFile(
  directory: string,
  fileName: string,
  content: string,
): Promise<string> {
  const filePath = path.join(directory, fileName);
  await writeFile(filePath, content, "utf8");
  return filePath;
}

async function countChunks(documentId: string): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(chunks)
    .where(eq(chunks.documentId, documentId));
  return row?.count ?? 0;
}

async function countEvents(documentId: string): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(events)
    .where(eq(events.documentId, documentId));
  return row?.count ?? 0;
}

async function countDocuments(sourceId: string): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(documents)
    .where(eq(documents.sourceId, sourceId));
  return row?.count ?? 0;
}

async function countEntities(sourceId: string): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(entities)
    .where(eq(entities.sourceId, sourceId));
  return row?.count ?? 0;
}

async function countEventEntities(sourceId: string): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(eventEntities)
    .innerJoin(events, eq(eventEntities.eventId, events.id))
    .where(eq(events.sourceId, sourceId));
  return row?.count ?? 0;
}

async function bm25ActiveChunkCount(
  sourceId: string,
  term: string,
): Promise<number> {
  const result = await db.execute(
    sql`select count(*)::int as count from chunks where search_text @@@ ${term} and is_active = true and source_id = ${sourceId}`,
  );
  const row = (result.rows as { count: number }[])[0];
  return row?.count ?? 0;
}

async function expectIngestionError(
  work: Promise<unknown>,
): Promise<IngestionError> {
  const error = await work.then(
    () => {
      throw new Error("expected the ingestion call to fail, but it resolved");
    },
    (rejected: unknown) => rejected,
  );
  expect(error).toBeInstanceOf(IngestionError);
  expect(error).toMatchObject({ code: "invalid_request" });
  return error as IngestionError;
}

function requireDocumentId(
  documentId: string | null,
): asserts documentId is string {
  if (!documentId) {
    throw new Error("expected a document id");
  }
}

beforeAll(async () => {
  database = createDatabase(DATABASE_URL);
  db = database.db;
  await db.execute(sql`select 1`);
  workDirectory = await mkdtemp(path.join(tmpdir(), "borges-ingestion-"));
  mirrorRoot = path.join(workDirectory, "mirror");
});

afterEach(async () => {
  for (const sourceId of createdSourceIds.splice(0)) {
    await db.delete(sources).where(eq(sources.id, sourceId));
  }
  for (const directory of createdDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

afterAll(async () => {
  await database.close();
  await rm(workDirectory, { recursive: true, force: true });
});

describe("durable ingestion", () => {
  async function fixture() {
    const actor: Principal = {
      role: "admin",
      tenantId: randomUUID(),
      aclTags: ["legal"],
    };
    const embedding = new CountingEmbeddingProvider();
    const service = createService({ actor, embedding });
    const { sourceId } = await service.createSource({ name: "queue" });
    createdSourceIds.push(sourceId);
    const directory = await createCaseDirectory();
    const filePath = await writeCaseFile(
      directory,
      "policy.md",
      "original policy",
    );
    const target = path.join(mirrorRoot, sourceId, "policy.md");
    return { actor, service, embedding, sourceId, directory, filePath, target };
  }

  async function record(jobId: string) {
    const [row] = await db
      .select()
      .from(ingestionJobs)
      .where(eq(ingestionJobs.id, jobId));
    if (!row) throw new Error("job missing");
    return row;
  }

  it("returns PENDING with an immutable input and lets exactly one scoped worker claim it", async () => {
    const { actor, service, embedding, filePath, sourceId, target } =
      await fixture();
    const job = await service.enqueueDocument({
      filePath,
      sourceId,
      aclTags: ["legal"],
    });
    expect(job).toMatchObject({ status: "PENDING", documentId: null });
    expect(embedding.calls).toBe(0);
    await writeFile(filePath, "changed after submission");
    const other = createService({
      actor: { ...actor, tenantId: randomUUID() },
    });
    const restricted = createService({ actor: { ...actor, aclTags: [] } });
    const reader = createService({ actor: { ...actor, role: "reader" } });
    await expect(
      reader.enqueueDocument({ filePath, sourceId }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(reader.runNextJob()).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(await other.runNextJob()).toBeNull();
    expect(await restricted.runNextJob()).toBeNull();
    expect(await restricted.getJob(job.jobId)).toBeNull();
    const results = await Promise.all([
      service.runNextJob(),
      service.runNextJob(),
    ]);
    expect(results.filter(Boolean)).toMatchObject([
      { jobId: job.jobId, status: "READY" },
    ]);
    expect(await readFile(target, "utf8")).toBe("original policy");
    expect(await record(job.jobId)).toMatchObject({
      attempts: 1,
      leaseUntil: null,
      snapshot: null,
      stagedDocumentId: null,
    });
    expect(embedding.calls).toBe(1);
    await expect(
      restricted.enqueueDocument({ filePath, sourceId }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(await service.runNextJob()).toBeNull();
  });

  it("never replays legacy jobs and bounds retries when uncommitted work repeatedly crashes", async () => {
    const { actor, service, sourceId, filePath, embedding } = await fixture();
    await db
      .insert(ingestionJobs)
      .values({ tenantId: actor.tenantId, sourceId, status: "PARSING" });
    expect(await service.runNextJob()).toBeNull();
    const job = await service.enqueueDocument({ sourceId, filePath });
    await db
      .update(ingestionJobs)
      .set({ status: "PARSING", attempts: 3, leaseUntil: new Date(0) })
      .where(eq(ingestionJobs.id, job.jobId));
    expect(await service.runNextJob()).toMatchObject({
      status: "FAILED",
      errorCode: "attempts_exhausted",
    });
    expect(embedding.calls).toBe(0);
    expect(await service.runNextJob()).toBeNull();
  });

  it("checks the stored SHA-256 before indexing and reaps snapshots left after terminal commit", async () => {
    const { service, sourceId, filePath, embedding } = await fixture();
    const job = await service.enqueueDocument({ sourceId, filePath });
    const { snapshot } = await record(job.jobId);
    if (!snapshot) throw new Error("job missing snapshot");
    await db
      .update(ingestionJobs)
      .set({ snapshot: { ...snapshot, contentHash: "0".repeat(64) } })
      .where(eq(ingestionJobs.id, job.jobId));
    expect(await service.runNextJob()).toMatchObject({
      status: "FAILED",
      errorCode: "snapshot_corrupted",
    });
    expect(embedding.calls).toBe(0);
    const interrupted = await service.enqueueDocument({ sourceId, filePath });
    await db
      .update(ingestionJobs)
      .set({ status: "FAILED" })
      .where(eq(ingestionJobs.id, interrupted.jobId));
    expect(await service.runNextJob()).toBeNull();
    expect((await record(interrupted.jobId)).snapshot).toBeNull();
    expect(
      existsSync(path.join(workDirectory, "ingestion", interrupted.jobId)),
    ).toBe(false);
  });

  it("fences an expired parser, including late failure, after another worker publishes", async () => {
    const { actor, service, directory, sourceId } = await fixture();
    const filePath = await writeCaseFile(
      directory,
      "manual.pdf",
      "pdf fixture",
    );
    const job = await service.enqueueDocument({ filePath, sourceId });
    await rm(filePath);
    const replacement = createService({
      actor,
      parser: pdfParser(["second attempt"]),
    });
    let takeover: Awaited<ReturnType<IngestionService["runNextJob"]>> = null;
    const stalled = createService({
      actor,
      parser: {
        async parse() {
          await db
            .update(ingestionJobs)
            .set({ leaseUntil: new Date(0) })
            .where(eq(ingestionJobs.id, job.jobId));
          takeover = await replacement.runNextJob();
          throw new Error("late failure");
        },
      },
    });
    const result = await stalled.runNextJob();
    expect(takeover).toMatchObject({ status: "READY", jobId: job.jobId });
    expect(result).toEqual(takeover);
    expect(await record(job.jobId)).toMatchObject({
      attempts: 2,
      status: "READY",
      errorCode: null,
    });
    expect(await countDocuments(sourceId)).toBe(1);
  });

  it("prevents a stale indexer from committing even before a replacement claims the task", async () => {
    const { actor, service, embedding, filePath, sourceId } = await fixture();
    const job = await service.enqueueDocument({ filePath, sourceId });
    const stale = createService({
      actor,
      embedding: {
        identity: embedding.identity,
        async embed(texts) {
          await db
            .update(ingestionJobs)
            .set({ leaseUntil: new Date(0) })
            .where(eq(ingestionJobs.id, job.jobId));
          return embedding.embed(texts);
        },
      },
    });
    expect(await stale.runNextJob()).toMatchObject({ status: "INDEXING" });
    expect(await countDocuments(sourceId)).toBe(0);
    expect(await service.runNextJob()).toMatchObject({ status: "READY" });
    expect(await countDocuments(sourceId)).toBe(1);
  });

  it("resumes a committed, invisible index without re-embedding or retiring the old mirror early", async () => {
    const { service, actor, sourceId, embedding, filePath, target } =
      await fixture();
    const original = await service.submitDocument({ sourceId, filePath });
    await writeFile(filePath, "second policy");
    const job = await service.enqueueDocument({ sourceId, filePath });
    const base = createDocumentIndexer({
      embeddingProvider: embedding,
      chunker: { maxChars: 600 },
    });
    // Expire the lease in the same transaction that commits the staged index.
    const interrupted = createService({
      actor,
      indexer: {
        ...base,
        async persist(tx, input) {
          const result = await base.persist(tx, input);
          await tx
            .update(ingestionJobs)
            .set({ leaseUntil: new Date(0) })
            .where(eq(ingestionJobs.id, job.jobId));
          return result;
        },
      },
    });
    expect(await interrupted.runNextJob()).toMatchObject({
      status: "INDEXING",
      documentId: null,
    });
    const stage = (await record(job.jobId)).stagedDocumentId;
    expect(stage).toBeTruthy();
    expect(
      await service.listDocuments({ sourceId, includeInactive: true }),
    ).toMatchObject([{ documentId: original.documentId, isActive: true }]);
    expect(await readFile(target, "utf8")).toBe("original policy");
    expect(await bm25ActiveChunkCount(sourceId, "second")).toBe(0);
    const calls = embedding.calls;
    expect(await service.runNextJob()).toMatchObject({
      status: "READY",
      documentId: stage,
    });
    expect(embedding.calls).toBe(calls);
    expect(await service.listDocuments({ sourceId })).toMatchObject([
      { documentId: stage, version: 2 },
    ]);
    expect(await readFile(target, "utf8")).toBe("second policy");
    expect(await bm25ActiveChunkCount(sourceId, "second")).toBe(1);
  });

  it("reuses an identical version published after enqueue without embedding twice", async () => {
    const { service, sourceId, filePath, embedding, target } = await fixture();
    const queued = await service.enqueueDocument({ sourceId, filePath });
    const current = await service.submitDocument({ sourceId, filePath });
    requireDocumentId(current.documentId);
    const calls = embedding.calls;

    expect(await service.runNextJob()).toMatchObject({
      jobId: queued.jobId,
      status: "READY",
      documentId: current.documentId,
    });
    expect(embedding.calls).toBe(calls);
    expect(await countDocuments(sourceId)).toBe(1);
    expect(await readFile(target, "utf8")).toBe("original policy");
  });

  it("never replaces a newer version with a delayed job", async () => {
    const { service, sourceId, filePath, target } = await fixture();
    await service.enqueueDocument({ sourceId, filePath });
    await writeFile(filePath, "newer policy");
    const latest = await service.submitDocument({ sourceId, filePath });
    expect(await service.runNextJob()).toMatchObject({
      status: "FAILED",
      errorCode: "version_conflict",
    });
    expect(await readFile(target, "utf8")).toBe("newer policy");
    expect(await service.listDocuments({ sourceId })).toMatchObject([
      { documentId: latest.documentId },
    ]);
  });

  it("discards staging when the mirror fails and sanitizes the durable error", async () => {
    const { actor, service, filePath, sourceId, target, directory } =
      await fixture();
    const original = await service.submitDocument({ sourceId, filePath });
    await writeFile(filePath, "replacement");
    const job = await service.enqueueDocument({ sourceId, filePath });
    const invalid = await writeCaseFile(directory, "blocked", "file");
    const worker = createIngestionService({
      db,
      actor,
      mirrorRoot: invalid,
      env: { INGEST_SNAPSHOT_ROOT: path.join(workDirectory, "ingestion") },
      indexer: createDocumentIndexer({
        embeddingProvider: new CountingEmbeddingProvider(),
        chunker: { maxChars: 600 },
      }),
    });
    expect(await worker.runNextJob()).toMatchObject({
      status: "FAILED",
      errorCode: "mirror_write_failed",
      errorMessage: "mirror_write_failed",
    });
    expect(await record(job.jobId)).toMatchObject({
      stagedDocumentId: null,
      snapshot: null,
      documentId: null,
    });
    expect(await readFile(target, "utf8")).toBe("original policy");
    expect(await countDocuments(sourceId)).toBe(1);
    expect(await service.listDocuments({ sourceId })).toMatchObject([
      { documentId: original.documentId },
    ]);
  });
});

describe("IngestionService", () => {
  it("rejects a malformed source id before querying Postgres", async () => {
    const service = createService();

    const error = await expectIngestionError(
      service.submitDocument({
        sourceId: "not-a-uuid",
        filePath: "/tmp/handbook.md",
      }),
    );

    expect(error.message).not.toContain("invalid input syntax for type uuid");
  });

  it("rejects a malformed job id before querying Postgres", async () => {
    const service = createService();

    const error = await expectIngestionError(service.getJob("not-a-uuid"));

    expect(error.message).not.toContain("invalid input syntax for type uuid");
  });

  it("rejects a malformed document id before deleting anything", async () => {
    const service = createService();

    const error = await expectIngestionError(
      service.deleteDocument("not-a-uuid"),
    );

    expect(error.message).not.toContain("invalid input syntax for type uuid");
  });

  it("accepts the all-zero sentinel UUID as well formed", async () => {
    const service = createService();

    expect(
      await service.getJob("00000000-0000-0000-0000-000000000000"),
    ).toBeNull();
  });

  it("checks the profile before hash reuse or appending new content", async () => {
    const sourceId = await createSource();
    const directory = await createCaseDirectory();
    const filePath = await writeCaseFile(directory, "profile.md", "marker");
    const original = createService();
    const first = await original.submitDocument({ sourceId, filePath });
    requireDocumentId(first.documentId);

    const changed = new CountingEmbeddingProvider("other");
    const revised = new CountingEmbeddingProvider("counting", "2");
    const changedChunks = createDocumentIndexer({
      embeddingProvider: new CountingEmbeddingProvider(),
      chunker: { maxChars: 601 },
    });
    for (const service of [
      createService({ embedding: changed }),
      createService({ embedding: revised }),
      createService({ indexer: changedChunks }),
    ]) {
      await expect(service.checkIndexProfile(sourceId)).rejects.toMatchObject({
        code: "index_profile_mismatch",
      });
      expect(
        await service.submitDocument({ sourceId, filePath }),
      ).toMatchObject({
        status: "FAILED",
        errorCode: "index_profile_mismatch",
        documentId: null,
      });
    }
    await writeFile(filePath, "updated");
    const next = createService({ embedding: changed });
    expect(await next.submitDocument({ sourceId, filePath })).toMatchObject({
      errorCode: "index_profile_mismatch",
    });
    expect(changed.calls + revised.calls).toBe(0);
    expect(await original.listDocuments({ sourceId })).toMatchObject([
      { documentId: first.documentId },
    ]);
    await original.deleteDocument(first.documentId);
    await expect(next.checkIndexProfile(sourceId)).rejects.toMatchObject({
      code: "index_profile_mismatch",
    });
  });

  it("rechecks the winning first writer's profile under lock even when the hash is identical", async () => {
    const sourceId = await createSource();
    const filePath = await writeCaseFile(
      await createCaseDirectory(),
      "race.md",
      "first writer",
    );
    const winner = createService();
    const slow = new CountingEmbeddingProvider("slow");
    const loser = createService({
      embedding: {
        identity: slow.identity,
        embed: async (texts) => {
          const first = await winner.submitDocument({ sourceId, filePath });
          expect(first.status).toBe("READY");
          return slow.embed(texts);
        },
      },
    });
    const job = await loser.submitDocument({ sourceId, filePath });
    expect(job).toMatchObject({
      status: "FAILED",
      errorCode: "index_profile_mismatch",
    });
    expect(
      await winner.listDocuments({ sourceId, includeInactive: true }),
    ).toHaveLength(1);
    expect((await winner.submitDocument({ sourceId, filePath })).status).toBe(
      "READY",
    );
  });

  it("rechecks document ACLs when a restricted version wins a concurrent first write", async () => {
    const sourceId = await createSource();
    const dir = await createCaseDirectory();
    const first = await writeCaseFile(dir, "first.md", "restricted");
    const second = await writeCaseFile(dir, "second.md", "replacement");
    const title = "policy.md";
    const winner = createService({
      actor: { tenantId: "default", role: "editor", aclTags: ["legal"] },
    });
    const provider = new CountingEmbeddingProvider();
    const loser = createService({
      embedding: {
        identity: provider.identity,
        embed: async (texts) => {
          const job = await winner.submitDocument({
            sourceId,
            title,
            filePath: first,
            aclTags: ["legal"],
          });
          expect(job.status).toBe("READY");
          return provider.embed(texts);
        },
      },
    });
    await expect(
      loser.submitDocument({ sourceId, title, filePath: second }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(await loser.listDocuments({ sourceId })).toEqual([]);
    expect(
      await winner.listDocuments({ sourceId, includeInactive: true }),
    ).toMatchObject([{ version: 1, isActive: true }]);
    expect(await readFile(path.join(mirrorRoot, sourceId, title), "utf8")).toBe(
      "restricted",
    );
  });

  it("rolls back the first profile binding when index persistence fails", async () => {
    const sourceId = await createSource();
    const filePath = await writeCaseFile(
      await createCaseDirectory(),
      "rollback.md",
      "rollback",
    );
    const failed = createService({
      indexer: {
        ...createDocumentIndexer({
          embeddingProvider: new CountingEmbeddingProvider(),
        }),
        persist: async () => {
          throw new Error("persist failed");
        },
      },
    });
    expect((await failed.submitDocument({ sourceId, filePath })).status).toBe(
      "FAILED",
    );
    const replacement = createService({
      embedding: new CountingEmbeddingProvider("replacement"),
    });
    expect(
      (await replacement.submitDocument({ sourceId, filePath })).status,
    ).toBe("READY");
  });

  it("rejects incompatible visible sources as a group without embedding or blocking rg", async () => {
    const a = await createSource();
    const b = await createSource();
    const filePath = await writeCaseFile(
      await createCaseDirectory(),
      "mixed.md",
      "marker",
    );
    const service = createService();
    expect(
      (await service.submitDocument({ sourceId: a, filePath })).status,
    ).toBe("READY");
    const other = createService({
      actor: { role: "admin", tenantId: "default", aclTags: ["private"] },
      embedding: new CountingEmbeddingProvider("other"),
    });
    expect(
      (
        await other.submitDocument({
          sourceId: b,
          filePath,
          aclTags: ["private"],
        })
      ).status,
    ).toBe("READY");
    const provider = new CountingEmbeddingProvider();
    const retrieval = createRetrieval(provider);
    const request = {
      sourceIds: [a, b],
      query: "marker",
      topK: 5,
      aclTags: ["private"],
    };
    for (const mode of ["hybrid", "hyperedge"] as const) {
      await expect(
        retrieval.search({ ...request, mode }),
      ).rejects.toMatchObject({ code: "index_profile_mismatch", mode });
    }
    expect(await retrieval.search({ ...request, mode: "rg" })).toHaveLength(2);
    expect(provider.calls).toBe(0);
    expect(
      await retrieval.search({ ...request, aclTags: [], mode: "hybrid" }),
    ).toMatchObject([{ sourceId: a }]);
  });

  it("does not infer a profile for legacy or malformed indexes", async () => {
    const sourceId = await createSource();
    const filePath = await writeCaseFile(
      await createCaseDirectory(),
      "legacy.md",
      "marker",
    );
    const service = createService();
    expect((await service.submitDocument({ sourceId, filePath })).status).toBe(
      "READY",
    );
    const provider = new CountingEmbeddingProvider();
    const retrieval = createRetrieval(provider);
    for (const indexProfile of [null, sql`'{"version":99}'::jsonb`]) {
      await db
        .update(sources)
        .set({ indexProfile })
        .where(eq(sources.id, sourceId));
      expect(
        await service.submitDocument({ sourceId, filePath }),
      ).toMatchObject({ status: "FAILED", errorCode: "index_profile_unknown" });
      for (const mode of ["hybrid", "hyperedge"] as const) {
        await expect(
          retrieval.search({
            sourceIds: [sourceId],
            query: "marker",
            mode,
            topK: 5,
          }),
        ).rejects.toMatchObject({ code: "index_profile_unknown" });
      }
    }
    expect(provider.calls).toBe(0);
    expect(
      await retrieval.search({
        sourceIds: [sourceId],
        query: "marker",
        mode: "rg",
        topK: 5,
      }),
    ).toHaveLength(1);
  });

  it("reuses the active document when the same content is submitted twice", async () => {
    const sourceId = await createSource(false);
    const directory = await createCaseDirectory();
    const filePath = await writeCaseFile(
      directory,
      "notes.md",
      "# Idempotent\n\nalpha paragraph with idempotenttoken\n",
    );
    const embedding = new CountingEmbeddingProvider();
    const service = createService({ embedding });

    const first = await service.submitDocument({ sourceId, filePath });
    expect(first.status).toBe("READY");
    requireDocumentId(first.documentId);
    const firstChunkCount = await countChunks(first.documentId);
    expect(firstChunkCount).toBeGreaterThan(0);
    const embeddingCallsAfterFirst = embedding.calls;

    const second = await service.submitDocument({ sourceId, filePath });
    expect(second.status).toBe("READY");
    expect(second.jobId).not.toBe(first.jobId);
    expect(second.documentId).toBe(first.documentId);
    expect(embedding.calls).toBe(embeddingCallsAfterFirst);
    expect(await countDocuments(sourceId)).toBe(1);
    expect(await countChunks(first.documentId)).toBe(firstChunkCount);

    const persisted = await service.getJob(second.jobId);
    expect(persisted?.status).toBe("READY");
    expect(persisted?.documentId).toBe(first.documentId);
  });

  it("atomically replaces same-title versions and hides old chunks and events from active BM25", async () => {
    const sourceId = await createSource(true);
    const directory = await createCaseDirectory();
    const filePath = path.join(directory, "report.md");
    await writeFile(
      filePath,
      "# Legacy\n\nlegacyonlytoken appears in the first version.",
      "utf8",
    );
    const service = createService();

    const first = await service.submitDocument({ sourceId, filePath });
    expect(first.status).toBe("READY");
    requireDocumentId(first.documentId);

    await writeFile(
      filePath,
      "# Fresh\n\nfreshonlytoken appears in the second version.",
      "utf8",
    );
    const second = await service.submitDocument({ sourceId, filePath });
    expect(second.status).toBe("READY");
    requireDocumentId(second.documentId);
    expect(second.documentId).not.toBe(first.documentId);

    const versionRows = await db
      .select({
        id: documents.id,
        version: documents.version,
        isActive: documents.isActive,
      })
      .from(documents)
      .where(eq(documents.sourceId, sourceId));
    expect(
      versionRows.find((row) => row.id === first.documentId),
    ).toMatchObject({ version: 1, isActive: false });
    expect(
      versionRows.find((row) => row.id === second.documentId),
    ).toMatchObject({ version: 2, isActive: true });

    const oldChunks = await db
      .select({ isActive: chunks.isActive })
      .from(chunks)
      .where(eq(chunks.documentId, first.documentId));
    expect(oldChunks.length).toBeGreaterThan(0);
    expect(oldChunks.every((chunk) => chunk.isActive === false)).toBe(true);

    const newChunks = await db
      .select({ isActive: chunks.isActive })
      .from(chunks)
      .where(eq(chunks.documentId, second.documentId));
    expect(newChunks.length).toBeGreaterThan(0);
    expect(newChunks.every((chunk) => chunk.isActive)).toBe(true);

    const oldEvents = await db
      .select({ isActive: events.isActive })
      .from(events)
      .where(eq(events.documentId, first.documentId));
    expect(oldEvents.length).toBeGreaterThan(0);
    expect(oldEvents.every((event) => event.isActive === false)).toBe(true);
    expect(await countEvents(second.documentId)).toBeGreaterThan(0);
    expect(await countEventEntities(sourceId)).toBeGreaterThan(0);

    const entityNames = await db
      .select({ name: entities.name })
      .from(entities)
      .where(eq(entities.sourceId, sourceId));
    expect(entityNames.map((entity) => entity.name).sort()).toEqual([
      "Acme Corp",
      "Revenue",
    ]);

    expect(await bm25ActiveChunkCount(sourceId, "legacyonlytoken")).toBe(0);
    expect(
      await bm25ActiveChunkCount(sourceId, "freshonlytoken"),
    ).toBeGreaterThan(0);
  });

  it("rejects an empty first parse without creating a document", async () => {
    const sourceId = await createSource();
    const directory = await createCaseDirectory();
    const filePath = await writeCaseFile(directory, "policy.pdf", "empty");
    const service = createService({ parser: pdfParser([]) });

    expect(await service.submitDocument({ sourceId, filePath })).toMatchObject({
      status: "FAILED",
      documentId: null,
      errorCode: "no_indexable_content",
    });
    expect(
      await service.listDocuments({ sourceId, includeInactive: true }),
    ).toEqual([]);
  });

  it.each([
    { name: "no segments", texts: [] },
    { name: "only whitespace", texts: ["  \n\t"] },
  ])(
    "rejects a PDF update with $name and keeps the previous version searchable",
    async ({ texts }) => {
      const sourceId = await createSource();
      const directory = await createCaseDirectory();
      const filePath = await writeCaseFile(directory, "policy.pdf", "valid");
      const initial = createService({ parser: pdfParser(["retentionpolicy"]) });
      const first = await initial.submitDocument({ sourceId, filePath });
      expect(first.status).toBe("READY");
      requireDocumentId(first.documentId);

      await writeFile(filePath, "empty update");
      const service = createService({ parser: pdfParser(texts) });
      const update = await service.submitDocument({ sourceId, filePath });
      expect(update).toMatchObject({
        status: "FAILED",
        documentId: null,
        errorCode: "no_indexable_content",
      });
      expect(await service.getJob(update.jobId)).toEqual(update);
      expect(
        await service.listDocuments({ sourceId, includeInactive: true }),
      ).toMatchObject([
        { documentId: first.documentId, version: 1, isActive: true },
      ]);
      const hits = await createRetrieval().search({
        sourceIds: [sourceId],
        mode: "hybrid",
        query: "retentionpolicy",
        topK: 5,
      });
      expect(hits).toMatchObject([
        { documentId: first.documentId, content: "retentionpolicy" },
      ]);
    },
  );

  it("leaves the previous mirror untouched when a same-title update fails to persist", async () => {
    const sourceId = await createSource(false);
    const directory = await createCaseDirectory();
    const filePath = path.join(directory, "versioned.md");
    const v1Content = "# Mirror v1\n\nfirstversiontoken";
    await writeFile(filePath, v1Content, "utf8");
    const baseIndexer = createDocumentIndexer({
      embeddingProvider: new CountingEmbeddingProvider(),
      hyperedgeExtractor: new RecordingExtractor(),
      chunker: { maxChars: 600 },
    });
    const service = createService({ indexer: baseIndexer });

    const first = await service.submitDocument({ sourceId, filePath });
    expect(first.status).toBe("READY");
    requireDocumentId(first.documentId);
    const mirrorPath = path.join(mirrorRoot, sourceId, "versioned.md");
    expect(await readFile(mirrorPath, "utf8")).toBe(v1Content);

    const v2Content = "# Mirror v2\n\nsecondversiontoken";
    await writeFile(filePath, v2Content, "utf8");
    const failingService = createService({
      indexer: {
        profile: baseIndexer.profile,
        prepare: (input) => baseIndexer.prepare(input),
        persist: async () => {
          throw new Error("stub persist failure");
        },
      },
    });
    const failed = await failingService.submitDocument({ sourceId, filePath });

    expect(failed.status).toBe("FAILED");
    expect(failed.errorCode).toBe("ingestion_failed");
    const activeDocuments = await db
      .select({
        id: documents.id,
        version: documents.version,
        isActive: documents.isActive,
      })
      .from(documents)
      .where(
        and(eq(documents.sourceId, sourceId), eq(documents.isActive, true)),
      );
    expect(activeDocuments).toEqual([
      { id: first.documentId, version: 1, isActive: true },
    ]);
    expect(await countDocuments(sourceId)).toBe(1);
    expect(await readFile(mirrorPath, "utf8")).toBe(v1Content);
  });

  it("normalizes a broken mirror root to mirror_write_failed and keeps the previous version", async () => {
    const sourceId = await createSource(true);
    const directory = await createCaseDirectory();
    const filePath = path.join(directory, "mirror-target.md");
    const v1Content = "# Mirror target\n\nmirrorfirsttoken";
    await writeFile(filePath, v1Content, "utf8");
    const brokenRoot = path.join(directory, "mirror-root-file");
    await writeFile(brokenRoot, "not a directory", "utf8");

    const initialFailure = await createService({
      mirrorRoot: brokenRoot,
    }).submitDocument({ sourceId, filePath });
    expect(initialFailure.status).toBe("FAILED");
    expect(initialFailure.documentId).toBeNull();
    expect(initialFailure.errorCode).toBe("mirror_write_failed");
    expect(initialFailure.errorMessage).toContain("mirror write failed");
    expect(await countDocuments(sourceId)).toBe(0);

    const first = await createService().submitDocument({ sourceId, filePath });
    expect(first.status).toBe("READY");
    requireDocumentId(first.documentId);

    const v2Content = "# Mirror target\n\nmirrorsecondtoken";
    await writeFile(filePath, v2Content, "utf8");
    const updateFailure = await createService({
      mirrorRoot: brokenRoot,
    }).submitDocument({ sourceId, filePath });
    expect(updateFailure.status).toBe("FAILED");
    expect(updateFailure.documentId).toBeNull();
    expect(updateFailure.errorCode).toBe("mirror_write_failed");
    expect(updateFailure.errorMessage).toContain("mirror write failed");

    const activeDocuments = await db
      .select({
        id: documents.id,
        version: documents.version,
        isActive: documents.isActive,
      })
      .from(documents)
      .where(
        and(eq(documents.sourceId, sourceId), eq(documents.isActive, true)),
      );
    expect(activeDocuments).toEqual([
      { id: first.documentId, version: 1, isActive: true },
    ]);
    expect(await countDocuments(sourceId)).toBe(1);
    const activeChunks = await db
      .select({ isActive: chunks.isActive })
      .from(chunks)
      .where(eq(chunks.documentId, first.documentId));
    expect(activeChunks.length).toBeGreaterThan(0);
    expect(activeChunks.every((chunk) => chunk.isActive)).toBe(true);
    const activeEvents = await db
      .select({ isActive: events.isActive })
      .from(events)
      .where(eq(events.documentId, first.documentId));
    expect(activeEvents.length).toBeGreaterThan(0);
    expect(activeEvents.every((event) => event.isActive)).toBe(true);
    expect(
      await readFile(
        path.join(mirrorRoot, sourceId, "mirror-target.md"),
        "utf8",
      ),
    ).toBe(v1Content);
  });

  it("normalizes a failed mirror rename to mirror_write_failed", async () => {
    const sourceId = await createSource(false);
    const directory = await createCaseDirectory();
    const filePath = await writeCaseFile(
      directory,
      "blocked.md",
      "# Blocked\n\nblockedwrite token",
    );
    await mkdir(path.join(mirrorRoot, sourceId, "blocked.md"), {
      recursive: true,
    });

    const job = await createService().submitDocument({ sourceId, filePath });

    expect(job.status).toBe("FAILED");
    expect(job.documentId).toBeNull();
    expect(job.errorCode).toBe("mirror_write_failed");
    expect(job.errorMessage).toContain("mirror write failed");
    expect(await countDocuments(sourceId)).toBe(0);
  });

  it("rejects a title longer than the mirror path segment limit", async () => {
    const sourceId = await createSource(false);
    const directory = await createCaseDirectory();
    const filePath = await writeCaseFile(
      directory,
      "long-title.md",
      "# Long title\n\ninvalidtitletoken",
    );

    const job = await createService().submitDocument({
      sourceId,
      filePath,
      title: "a".repeat(300),
    });

    expect(job.status).toBe("FAILED");
    expect(job.errorCode).toBe("invalid_title");
    expect(await countDocuments(sourceId)).toBe(0);
  });

  it("isolates a broken file failure from a healthy file in the same batch", async () => {
    const sourceId = await createSource(false);
    const directory = await createCaseDirectory();
    const brokenPath = path.join(directory, "broken.pdf");
    await writeFile(brokenPath, "%PDF-1.4 broken", "utf8");
    const healthyPath = await writeCaseFile(
      directory,
      "healthy.md",
      "# Healthy\n\nhealthyonlytoken is indexed.",
    );
    const parser = new RejectingParser();
    const service = createService({ parser });

    const [brokenJob, healthyJob] = await Promise.all([
      service.submitDocument({ sourceId, filePath: brokenPath }),
      service.submitDocument({ sourceId, filePath: healthyPath }),
    ]);

    expect(brokenJob.status).toBe("FAILED");
    expect(brokenJob.documentId).toBeNull();
    expect(brokenJob.errorCode).toBe("corrupted_file");
    expect(healthyJob.status).toBe("READY");
    expect(healthyJob.errorCode).toBeNull();
    expect(parser.calls).toEqual([brokenPath]);

    const persistedBroken = await service.getJob(brokenJob.jobId);
    expect(persistedBroken?.status).toBe("FAILED");
    expect(persistedBroken?.errorCode).toBeTruthy();
    expect(persistedBroken?.errorMessage).toBeTruthy();

    requireDocumentId(healthyJob.documentId);
    expect(await countChunks(healthyJob.documentId)).toBeGreaterThan(0);
  });

  it("does not call the hyperedge extractor when extraction is disabled", async () => {
    const sourceId = await createSource(false);
    const directory = await createCaseDirectory();
    const filePath = await writeCaseFile(
      directory,
      "plain.md",
      "# Plain\n\nplain content without hyperedges.",
    );
    const extractor = new RecordingExtractor();
    const service = createService({ extractor });

    const job = await service.submitDocument({ sourceId, filePath });

    expect(job.status).toBe("READY");
    requireDocumentId(job.documentId);
    expect(extractor.calls).toHaveLength(0);
    expect(await countEvents(job.documentId)).toBe(0);
    expect(await countEntities(sourceId)).toBe(0);
    expect(await countEventEntities(sourceId)).toBe(0);
  });

  it("lists sources with the same tenant and acl filtering rules as retrieval", async () => {
    const publicSourceId = await createSource(false);
    const financeSourceId = randomUUID();
    const legalSourceId = randomUUID();
    const otherTenantSourceId = randomUUID();
    await db.insert(sources).values([
      {
        id: financeSourceId,
        name: "finance",
        tenantId: "acme",
        acl: ["finance"],
      },
      {
        id: legalSourceId,
        name: "legal",
        tenantId: "acme",
        acl: ["legal"],
      },
      {
        id: otherTenantSourceId,
        name: "other",
        tenantId: "other",
        acl: ["finance"],
      },
    ]);
    createdSourceIds.push(financeSourceId, legalSourceId, otherTenantSourceId);
    const created = new Set([
      publicSourceId,
      financeSourceId,
      legalSourceId,
      otherTenantSourceId,
    ]);
    const visibleIds = async (tenantId: string, aclTags: string[] = []) =>
      (
        await createService({
          actor: { tenantId, aclTags, role: "reader" },
        }).listSources()
      )
        .map((source) => source.sourceId)
        .filter((id) => created.has(id));

    expect(await visibleIds("default")).toEqual([publicSourceId]);
    expect(await visibleIds("acme", ["finance"])).toEqual([financeSourceId]);
    expect(await visibleIds("acme")).toEqual([]);
    expect(await visibleIds("other", ["finance"])).toEqual([
      otherTenantSourceId,
    ]);
    expect(await visibleIds("missing")).toEqual([]);

    const service = createService({
      actor: {
        role: "reader",
        tenantId: "acme",
        aclTags: ["finance", "legal"],
      },
    });
    const [finance] = await service.listSources({
      tenantId: "acme",
      aclTags: ["finance"],
    });
    expect(finance).toMatchObject({
      sourceId: financeSourceId,
      name: "finance",
      tenantId: "acme",
      aclTags: ["finance"],
      extractHyperedge: false,
    });
    expect(Number.isNaN(Date.parse(finance?.createdAt ?? ""))).toBe(false);
  });

  it("keeps the current rg mirror when deleting an older version", async () => {
    const sourceId = await createSource();
    const directory = await createCaseDirectory();
    const filePath = await writeCaseFile(directory, "policy.md", "OLD_MARKER");
    const service = createService();
    const first = await service.submitDocument({ sourceId, filePath });
    requireDocumentId(first.documentId);
    await writeFile(filePath, "# Policy\nNEW_MARKER");
    const second = await service.submitDocument({ sourceId, filePath });
    requireDocumentId(second.documentId);

    const retrieval = createRetrieval();
    const search = (query: string) =>
      retrieval.search({ sourceIds: [sourceId], mode: "rg", query, topK: 5 });
    const before = await search("NEW_MARKER");
    expect(before).toMatchObject([
      {
        documentId: second.documentId,
        anchor: {
          kind: "line",
          filePath: "policy.md",
          startLine: 2,
          endLine: 2,
        },
      },
    ]);

    await service.deleteDocument(first.documentId);
    expect(await search("NEW_MARKER")).toEqual(before);
    await service.deleteDocument(first.documentId);
    expect(await search("NEW_MARKER")).toEqual(before);
    expect(await search("OLD_MARKER")).toEqual([]);
    expect(
      await service.listDocuments({ sourceId, includeInactive: true }),
    ).toMatchObject([{ documentId: second.documentId, isActive: true }]);

    await service.deleteDocument(second.documentId);
    expect(await search("NEW_MARKER")).toEqual([]);
  });

  it.each(["inline", "queued"])(
    "retires the text mirror when a PDF replaces the same title (%s)",
    async (mode) => {
      const sourceId = await createSource();
      const directory = await createCaseDirectory();
      const title = "policy";
      const text = await writeCaseFile(directory, "policy.md", "OLD_MARKER");
      const pdf = await writeCaseFile(directory, "policy.pdf", "new pdf");
      const service = createService({ parser: pdfParser(["New policy"]) });
      const first = await service.submitDocument({
        sourceId,
        title,
        filePath: text,
      });
      requireDocumentId(first.documentId);
      const mirror = path.join(mirrorRoot, sourceId, title);
      expect(await readFile(mirror, "utf8")).toBe("OLD_MARKER");

      const input = { sourceId, title, filePath: pdf };
      const job =
        mode === "inline"
          ? await service.submitDocument(input)
          : await service.enqueueDocument(input);
      if (mode === "queued") {
        expect(await readFile(mirror, "utf8")).toBe("OLD_MARKER");
        expect(await service.runNextJob()).toMatchObject({
          jobId: job.jobId,
          status: "READY",
        });
      }
      const second = await service.getJob(job.jobId);
      expect(second?.status).toBe("READY");
      expect(await service.listDocuments({ sourceId })).toMatchObject([
        { documentId: second?.documentId, version: 2, isActive: true },
      ]);
      expect(existsSync(mirror)).toBe(false);
    },
  );

  it("rolls back a format change if it cannot remove the old mirror", async () => {
    const sourceId = await createSource();
    const directory = await createCaseDirectory();
    const title = "policy";
    const service = createService({ parser: pdfParser(["New policy"]) });
    const first = await service.submitDocument({
      sourceId,
      title,
      filePath: await writeCaseFile(directory, "policy.md", "OLD_MARKER"),
    });
    requireDocumentId(first.documentId);
    const mirror = path.join(mirrorRoot, sourceId, title);
    await rm(mirror);
    await mkdir(mirror);

    const result = await service.submitDocument({
      sourceId,
      title,
      filePath: await writeCaseFile(directory, "policy.pdf", "new pdf"),
    });
    expect(result.status).toBe("FAILED");
    expect(
      await service.listDocuments({ sourceId, includeInactive: true }),
    ).toMatchObject([{ documentId: first.documentId, isActive: true }]);
  });

  it("preserves the document if active mirror cleanup fails", async () => {
    const sourceId = await createSource();
    const directory = await createCaseDirectory();
    const filePath = await writeCaseFile(directory, "policy.md", "policy");
    const service = createService();
    const job = await service.submitDocument({ sourceId, filePath });
    requireDocumentId(job.documentId);
    const mirror = path.join(mirrorRoot, sourceId, "policy.md");
    await rm(mirror);
    await mkdir(mirror);

    await expect(service.deleteDocument(job.documentId)).rejects.toThrow();
    expect(await service.listDocuments({ sourceId })).toMatchObject([
      { documentId: job.documentId, isActive: true },
    ]);
  });

  it("deletes database rows and the sandbox mirror file", async () => {
    const sourceId = await createSource(false);
    const directory = await createCaseDirectory();
    const content = "# Delete me\n\ndeleteme content";
    const filePath = await writeCaseFile(directory, "delete-me.md", content);
    const service = createService();

    const job = await service.submitDocument({ sourceId, filePath });
    expect(job.status).toBe("READY");
    requireDocumentId(job.documentId);

    const mirrorPath = path.join(mirrorRoot, sourceId, "delete-me.md");
    expect(await readFile(mirrorPath, "utf8")).toBe(content);

    await service.deleteDocument(job.documentId);

    expect(await countDocuments(sourceId)).toBe(0);
    expect(await countChunks(job.documentId)).toBe(0);
    expect(existsSync(mirrorPath)).toBe(false);
  });

  it("rejects a mirror path that escapes the source directory", async () => {
    const sourceId = await createSource(false);
    const directory = await createCaseDirectory();
    const filePath = await writeCaseFile(
      directory,
      "escape.md",
      "# Escape\n\nescape content",
    );
    const service = createService();

    const job = await service.submitDocument({
      sourceId,
      filePath,
      title: "../escape.md",
    });

    expect(job.status).toBe("FAILED");
    expect(job.errorCode).toBe("mirror_path_escape");
    expect(await countDocuments(sourceId)).toBe(0);
    expect(existsSync(path.join(mirrorRoot, "escape.md"))).toBe(false);
  });

  it("creates a source with trimmed defaults and lists it back", async () => {
    const service = createService();

    const created = await service.createSource({
      name: "  Handbook  ",
    });
    createdSourceIds.push(created.sourceId);

    expect(created).toMatchObject({
      name: "Handbook",
      tenantId: "default",
      aclTags: [],
      extractHyperedge: false,
    });
    expect(Number.isNaN(Date.parse(created.createdAt))).toBe(false);
    expect(await service.listSources()).toContainEqual(created);
  });

  it("creates a source with a custom tenant, deduped acl tags and hyperedge extraction", async () => {
    const service = createService({
      actor: { role: "admin", tenantId: "acme", aclTags: ["finance", "legal"] },
    });

    const created = await service.createSource({
      name: "finance",
      tenantId: "acme",
      aclTags: ["finance", "finance", "legal"],
      extractHyperedge: true,
    });
    createdSourceIds.push(created.sourceId);

    expect(created).toMatchObject({
      name: "finance",
      tenantId: "acme",
      aclTags: ["finance", "legal"],
      extractHyperedge: true,
    });
    expect(
      await service.listSources({ tenantId: "acme", aclTags: ["finance"] }),
    ).toContainEqual(created);
  });

  it("rejects a blank source name", async () => {
    const service = createService();

    const error = await service
      .createSource({ name: "   " })
      .catch((rejected: unknown) => rejected);

    expect(error).toBeInstanceOf(IngestionError);
    expect(error).toMatchObject({
      code: "invalid_request",
      message: "source name must not be empty",
    });
  });

  it("rejects a malformed document-list source id before querying Postgres", async () => {
    const service = createService();

    const error = await expectIngestionError(
      service.listDocuments({ sourceId: "not-a-uuid" }),
    );

    expect(error.message).not.toContain("invalid input syntax for type uuid");
  });

  it("hides documents of a missing or invisible source behind source_not_found", async () => {
    const service = createService();
    const financeSourceId = randomUUID();
    await db.insert(sources).values({
      id: financeSourceId,
      name: "finance",
      tenantId: "acme",
      acl: ["finance"],
    });
    createdSourceIds.push(financeSourceId);

    await expect(
      service.listDocuments({ sourceId: randomUUID() }),
    ).rejects.toMatchObject({ code: "source_not_found" });
    await expect(
      service.listDocuments({ sourceId: financeSourceId }),
    ).rejects.toMatchObject({ code: "source_not_found" });
    await expect(
      service.listDocuments({ sourceId: financeSourceId, tenantId: "acme" }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(
      await createService({
        actor: { role: "reader", tenantId: "acme", aclTags: ["finance"] },
      }).listDocuments({
        sourceId: financeSourceId,
        tenantId: "acme",
        aclTags: ["finance"],
      }),
    ).toEqual([]);
  });

  it("lists only active documents by default and every version on request", async () => {
    const service = createService();
    const source = await service.createSource({ name: "versions" });
    createdSourceIds.push(source.sourceId);
    const directory = await createCaseDirectory();
    const filePath = await writeCaseFile(
      directory,
      "versioned.md",
      "# Legacy\n\nlegacyonlytoken appears in the first version.",
    );

    const first = await service.submitDocument({
      sourceId: source.sourceId,
      filePath,
    });
    expect(first.status).toBe("READY");
    requireDocumentId(first.documentId);
    await writeFile(
      filePath,
      "# Fresh\n\nfreshonlytoken appears in the second version.",
      "utf8",
    );
    const second = await service.submitDocument({
      sourceId: source.sourceId,
      filePath,
    });
    expect(second.status).toBe("READY");
    requireDocumentId(second.documentId);

    const active = await service.listDocuments({ sourceId: source.sourceId });
    expect(active.map((document) => document.version)).toEqual([2]);
    expect(active[0]).toMatchObject({
      documentId: second.documentId,
      sourceId: source.sourceId,
      title: "versioned.md",
      mediaType: "text/markdown",
      version: 2,
      isActive: true,
      parserEngine: "direct-text",
    });
    expect(active[0]?.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(Number.isNaN(Date.parse(active[0]?.createdAt ?? ""))).toBe(false);

    const all = await service.listDocuments({
      sourceId: source.sourceId,
      includeInactive: true,
    });
    expect(all.map((document) => document.version)).toEqual([1, 2]);
    expect(all.map((document) => document.documentId)).toEqual([
      first.documentId,
      second.documentId,
    ]);
    expect(all.find((document) => document.version === 1)?.isActive).toBe(
      false,
    );
  });

  it("hides documents whose acl does not match the caller tags", async () => {
    const service = createService({
      actor: { role: "admin", tenantId: "default", aclTags: ["secret"] },
    });
    const source = await service.createSource({ name: "public" });
    createdSourceIds.push(source.sourceId);
    const directory = await createCaseDirectory();
    const filePath = await writeCaseFile(
      directory,
      "secret.md",
      "# Secret\n\nsecret content",
    );

    const job = await service.submitDocument({
      sourceId: source.sourceId,
      filePath,
      aclTags: ["secret"],
    });
    expect(job.status).toBe("READY");

    expect(
      await createService().listDocuments({ sourceId: source.sourceId }),
    ).toEqual([]);
    expect(
      await service.listDocuments({
        sourceId: source.sourceId,
        aclTags: ["secret"],
      }),
    ).toHaveLength(1);
  });

  it("rejects a tenant override instead of creating a foreign document", async () => {
    const service = createService();
    const source = await service.createSource({ name: "shared" });
    createdSourceIds.push(source.sourceId);
    const directory = await createCaseDirectory();
    const visiblePath = await writeCaseFile(
      directory,
      "visible.md",
      "# Visible\n\nvisible content",
    );
    const foreignPath = await writeCaseFile(
      directory,
      "foreign.md",
      "# Foreign\n\nforeign content",
    );

    const visible = await service.submitDocument({
      sourceId: source.sourceId,
      filePath: visiblePath,
    });
    await expect(
      service.submitDocument({
        sourceId: source.sourceId,
        filePath: foreignPath,
        tenantId: "other",
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(visible.status).toBe("READY");

    expect(
      (await service.listDocuments({ sourceId: source.sourceId })).map(
        (document) => document.documentId,
      ),
    ).toEqual([visible.documentId]);
    await expect(
      service.listDocuments({ sourceId: source.sourceId, tenantId: "other" }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });
});
