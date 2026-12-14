import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import path from "node:path";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import {
  AccessError,
  type Principal,
  authorizedScope,
  requireRole,
} from "../contracts/access.js";
import type { EvidenceIR } from "../contracts/evidence-ir.js";
import { isUuid } from "../contracts/ids.js";
import {
  type IndexProfile,
  IndexProfileError,
  profileFingerprint,
  requireCompatibleIndex,
} from "../contracts/index-profile.js";
import {
  type DocumentIndexer,
  type PreparedIndex,
  createDefaultDocumentIndexer,
} from "../indexing/index.js";
import { aclVisible, visibleSource } from "../storage/access.js";
import type { DbClient, DbTransaction } from "../storage/db.js";
import {
  events,
  chunks,
  documents,
  ingestionJobs,
  sources,
} from "../storage/schema.js";
import {
  DIRECT_TEXT_PARSER_ENGINE,
  type SourceFormat,
  readDirectTextEvidence,
  resolveSourceFormat,
} from "./directText.js";
import { IngestionError } from "./errors.js";
import { IngestionFailure, toIngestionFailure } from "./failures.js";
import {
  defaultMirrorRoot,
  deleteMirrorFile,
  validateMirrorPath,
  writeMirrorFile,
} from "./mirror.js";
import {
  type ParserWorker,
  createDefaultParserWorkerClient,
} from "./parserWorker.js";

export type IngestionJobStatus =
  | "PENDING"
  | "PARSING"
  | "INDEXING"
  | "READY"
  | "FAILED";

export interface SubmitDocumentInput {
  sourceId: string;
  filePath: string;
  title?: string;
  tenantId?: string;
  aclTags?: string[];
}

export interface IngestionJobView {
  jobId: string;
  documentId: string | null;
  sourceId: string;
  status: IngestionJobStatus;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface SourceFilter {
  tenantId?: string;
  aclTags?: string[];
}

export interface CreateSourceInput {
  name: string;
  tenantId?: string;
  aclTags?: string[];
  extractHyperedge?: boolean;
}

export interface ListDocumentsInput {
  sourceId: string;
  tenantId?: string;
  aclTags?: string[];
  includeInactive?: boolean;
}

export interface DocumentView {
  documentId: string;
  sourceId: string;
  title: string;
  mediaType: string;
  contentHash: string;
  version: number;
  isActive: boolean;
  parserEngine: string;
  createdAt: string;
}

export interface SourceView {
  sourceId: string;
  name: string;
  tenantId: string;
  aclTags: string[];
  extractHyperedge: boolean;
  createdAt: string;
}

export interface IngestionSeam {
  checkIndexProfile(sourceId: string): Promise<string>;
  submitDocument(input: SubmitDocumentInput): Promise<IngestionJobView>;
  getJob(jobId: string): Promise<IngestionJobView | null>;
  deleteDocument(documentId: string): Promise<void>;
  listSources(filter?: SourceFilter): Promise<SourceView[]>;
  createSource(input: CreateSourceInput): Promise<SourceView>;
  listDocuments(input: ListDocumentsInput): Promise<DocumentView[]>;
}

export interface IngestionDependencies {
  actor: Principal;
  db: DbClient;
  parser?: ParserWorker;
  indexer?: DocumentIndexer;
  mirrorRoot?: string;
  env?: NodeJS.ProcessEnv;
}

type QueryExecutor = DbClient | DbTransaction;

interface PersistVersionResult {
  newDocumentId: string;
  previousDocumentId: string | null;
  createdNewDocument: boolean;
}

const JOB_TRANSITIONS: Record<
  IngestionJobStatus,
  readonly IngestionJobStatus[]
> = {
  PENDING: ["PARSING", "FAILED"],
  PARSING: ["INDEXING", "READY", "FAILED"],
  INDEXING: ["READY", "FAILED"],
  READY: [],
  FAILED: [],
};

const MAX_ERROR_MESSAGE_LENGTH = 2000;

export function createIngestionService(
  dependencies: IngestionDependencies,
): IngestionSeam {
  const { db, actor } = dependencies;
  const env = dependencies.env ?? process.env;
  const parser = dependencies.parser ?? createDefaultParserWorkerClient(env);
  const indexer = dependencies.indexer ?? createLazyDocumentIndexer(env);
  const mirrorRoot = dependencies.mirrorRoot ?? defaultMirrorRoot(env);

  async function checkIndexProfile(sourceId: string): Promise<string> {
    requireUuid(sourceId, "sourceId");
    requireRole(actor, "admin");
    const source = await readSource(db, sourceId, actor);
    // Eval preflights all languages before it creates missing sources.
    const profile = indexer.profile(source?.extractHyperedge ?? false);
    if (source) checkSourceProfile(source, profile);
    return profileFingerprint(profile);
  }

  async function submitDocument(
    input: SubmitDocumentInput,
  ): Promise<IngestionJobView> {
    requireUuid(input.sourceId, "sourceId");
    requireRole(actor, "editor");
    const { tenantId } = authorizedScope(actor, input);
    const source = await readSource(db, input.sourceId, actor);
    if (!source) {
      throw new IngestionError(
        "source_not_found",
        `source not found: ${input.sourceId}`,
      );
    }
    const title = input.title ?? path.basename(input.filePath);
    const aclTags = [...new Set(input.aclTags ?? source.acl)];
    const [createdJob] = await db
      .insert(ingestionJobs)
      .values({
        sourceId: input.sourceId,
        tenantId,
        acl: aclTags,
        status: "PENDING",
      })
      .returning({ id: ingestionJobs.id });
    if (!createdJob) {
      throw new Error("failed to create ingestion job");
    }
    const jobId = createdJob.id;
    let mirrorText: string | null = null;
    let persisted: PersistVersionResult | null = null;
    try {
      await setJobStatus(db, jobId, "PARSING");
      const profile = indexer.profile(source.extractHyperedge);
      checkSourceProfile(source, profile);
      const contentHash = await sha256File(input.filePath);
      const reusableDocumentId = await checkWriteConflicts(db, {
        sourceId: input.sourceId,
        title,
        contentHash,
        tenantId,
        aclTags,
      });
      // An unbound source may have acquired a different profile during hashing.
      if (source.indexProfile !== null && reusableDocumentId) {
        await markJobReady(db, jobId, reusableDocumentId);
        return await requireJob(jobId);
      }
      const format = resolveSourceFormat(input.filePath);
      const parsed = await parseEvidence(
        format,
        input.filePath,
        title,
        contentHash,
      );
      await setJobStatus(db, jobId, "INDEXING");
      const evidence = withDocumentIdentity(
        parsed.evidence,
        title,
        contentHash,
      );
      if (parsed.mirrorText !== null) {
        validateMirrorPath({
          mirrorRoot,
          sourceId: input.sourceId,
          relativePath: title,
        });
      }
      const prepared = await indexer.prepare({
        sourceId: input.sourceId,
        tenantId,
        aclTags,
        evidence,
        extractHyperedge: source.extractHyperedge,
      });
      if (prepared.chunks.length === 0) {
        throw new IngestionFailure(
          "no_indexable_content",
          "document produced no indexable chunks",
        );
      }
      mirrorText = parsed.mirrorText;
      persisted = await persistVersion({
        sourceId: input.sourceId,
        tenantId,
        aclTags,
        title,
        contentHash,
        mediaType: evidence.documentMeta.mediaType,
        parserEngine: evidence.documentMeta.parserEngine,
        profile,
        prepared,
      });
      if (mirrorText !== null && persisted.createdNewDocument) {
        await writeMirrorFile({
          mirrorRoot,
          sourceId: input.sourceId,
          relativePath: title,
          content: mirrorText,
        });
      }
    } catch (error) {
      const failure = toIngestionFailure(error);
      if (persisted) {
        await compensateFailedVersion(jobId, persisted, failure);
      } else {
        await markJobFailed(db, jobId, failure);
      }
      if (error instanceof AccessError) throw error;
      return await requireJob(jobId);
    }
    if (!persisted) {
      throw new Error("indexing did not produce a document");
    }
    await markJobReady(db, jobId, persisted.newDocumentId);
    return await requireJob(jobId);
  }

  async function getJob(jobId: string): Promise<IngestionJobView | null> {
    requireUuid(jobId, "jobId");
    requireRole(actor, "editor");
    return readJob(db, jobId, actor);
  }

  async function listSources(filter: SourceFilter = {}): Promise<SourceView[]> {
    const scope = authorizedScope(actor, filter);
    const rows = await db
      .select({
        sourceId: sources.id,
        name: sources.name,
        tenantId: sources.tenantId,
        aclTags: sources.acl,
        extractHyperedge: sources.extractHyperedge,
        createdAt: sources.createdAt,
      })
      .from(sources)
      .where(visibleSource(scope))
      .orderBy(sources.createdAt, sources.id);
    return rows.map(toSourceView);
  }

  async function createSource(input: CreateSourceInput): Promise<SourceView> {
    requireRole(actor, "admin");
    const name = input.name.trim();
    if (name.length === 0) {
      throw new IngestionError(
        "invalid_request",
        "source name must not be empty",
      );
    }
    const { tenantId, aclTags } = authorizedScope(actor, {
      ...input,
      aclTags: input.aclTags ?? [],
    });
    const [row] = await db
      .insert(sources)
      .values({
        name,
        tenantId,
        acl: aclTags,
        extractHyperedge: input.extractHyperedge ?? false,
      })
      .returning({
        sourceId: sources.id,
        name: sources.name,
        tenantId: sources.tenantId,
        aclTags: sources.acl,
        extractHyperedge: sources.extractHyperedge,
        createdAt: sources.createdAt,
      });
    if (!row) {
      throw new Error("failed to create source");
    }
    return toSourceView(row);
  }

  async function listDocuments(
    input: ListDocumentsInput,
  ): Promise<DocumentView[]> {
    requireUuid(input.sourceId, "sourceId");
    const { tenantId, aclTags } = authorizedScope(actor, input);
    const [source] = await db
      .select({ id: sources.id })
      .from(sources)
      .where(
        and(
          eq(sources.id, input.sourceId),
          visibleSource({ tenantId, aclTags }),
        ),
      )
      .limit(1);
    if (!source) {
      throw new IngestionError(
        "source_not_found",
        `source not found: ${input.sourceId}`,
      );
    }
    const rows = await db
      .select({
        documentId: documents.id,
        sourceId: documents.sourceId,
        title: documents.title,
        mediaType: documents.mediaType,
        contentHash: documents.contentHash,
        version: documents.version,
        isActive: documents.isActive,
        parserEngine: documents.parserEngine,
        createdAt: documents.createdAt,
      })
      .from(documents)
      .where(
        and(
          eq(documents.sourceId, input.sourceId),
          eq(documents.tenantId, tenantId),
          aclVisible(documents.acl, aclTags),
          ...(input.includeInactive === true
            ? []
            : [eq(documents.isActive, true)]),
        ),
      )
      .orderBy(documents.createdAt, documents.id);
    return rows.map((row) => ({
      ...row,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  async function deleteDocument(documentId: string): Promise<void> {
    requireRole(actor, "admin");
    requireUuid(documentId, "documentId");
    await db.transaction(async (tx) => {
      const [deleted] = await tx
        .delete(documents)
        .where(
          and(
            eq(documents.id, documentId),
            eq(documents.tenantId, actor.tenantId),
            aclVisible(documents.acl, actor.aclTags),
            inArray(
              documents.sourceId,
              tx
                .select({ id: sources.id })
                .from(sources)
                .where(visibleSource(actor)),
            ),
          ),
        )
        .returning({
          sourceId: documents.sourceId,
          title: documents.title,
          parserEngine: documents.parserEngine,
          isActive: documents.isActive,
        });
      // Versions share a mirror path. Keep the row locked through cleanup.
      if (
        deleted?.isActive &&
        deleted.parserEngine === DIRECT_TEXT_PARSER_ENGINE
      ) {
        await deleteMirrorFile({
          mirrorRoot,
          sourceId: deleted.sourceId,
          relativePath: deleted.title,
        });
      }
    });
  }

  async function parseEvidence(
    format: SourceFormat,
    filePath: string,
    title: string,
    contentHash: string,
  ): Promise<{ evidence: EvidenceIR; mirrorText: string | null }> {
    if (format.kind === "unsupported") {
      throw new IngestionFailure(
        "unsupported_format",
        `unsupported file type: ${path.extname(filePath) || filePath}`,
      );
    }
    if (format.kind === "parser") {
      return { evidence: await parser.parse(filePath), mirrorText: null };
    }
    const evidence = await readDirectTextEvidence({
      filePath,
      title,
      contentHash,
      mediaType: format.mediaType,
    });
    return { evidence, mirrorText: evidence.segments[0]?.text ?? null };
  }

  async function compensateFailedVersion(
    jobId: string,
    persisted: PersistVersionResult,
    failure: IngestionFailure,
  ): Promise<void> {
    await db.transaction(async (tx) => {
      if (persisted.createdNewDocument) {
        await tx
          .delete(documents)
          .where(eq(documents.id, persisted.newDocumentId));
      }
      if (persisted.previousDocumentId) {
        const previousDocumentId = persisted.previousDocumentId;
        await tx
          .update(documents)
          .set({ isActive: true })
          .where(eq(documents.id, previousDocumentId));
        await tx
          .update(chunks)
          .set({ isActive: true })
          .where(eq(chunks.documentId, previousDocumentId));
        await tx
          .update(events)
          .set({ isActive: true })
          .where(eq(events.documentId, previousDocumentId));
      }
      await markJobFailed(tx, jobId, failure);
    });
  }

  async function persistVersion(input: {
    sourceId: string;
    tenantId: string;
    aclTags: string[];
    title: string;
    contentHash: string;
    mediaType: string;
    parserEngine: string;
    profile: IndexProfile;
    prepared: PreparedIndex;
  }): Promise<PersistVersionResult> {
    return await db.transaction(async (tx) => {
      const source = await readSource(tx, input.sourceId, actor, true);
      if (!source)
        throw new IngestionFailure(
          "source_not_found",
          "source no longer exists",
        );
      checkSourceProfile(source, input.profile);
      if (source.indexProfile === null) {
        await tx
          .update(sources)
          .set({ indexProfile: input.profile })
          .where(eq(sources.id, input.sourceId));
      }
      const concurrentDocumentId = await checkWriteConflicts(tx, input);
      if (concurrentDocumentId) {
        return {
          newDocumentId: concurrentDocumentId,
          previousDocumentId: null,
          createdNewDocument: false,
        };
      }
      const sameTitleDocuments = await tx
        .select({
          id: documents.id,
          version: documents.version,
          isActive: documents.isActive,
        })
        .from(documents)
        .where(
          and(
            eq(documents.sourceId, input.sourceId),
            eq(documents.title, input.title),
          ),
        );
      const activeDocumentIds = sameTitleDocuments
        .filter((document) => document.isActive)
        .map((document) => document.id);
      const previousDocumentId = activeDocumentIds[0] ?? null;
      const nextVersion =
        sameTitleDocuments.reduce(
          (highest, document) => Math.max(highest, document.version),
          0,
        ) + 1;
      if (activeDocumentIds.length > 0) {
        await tx
          .update(documents)
          .set({ isActive: false })
          .where(inArray(documents.id, activeDocumentIds));
        await tx
          .update(chunks)
          .set({ isActive: false })
          .where(inArray(chunks.documentId, activeDocumentIds));
        await tx
          .update(events)
          .set({ isActive: false })
          .where(inArray(events.documentId, activeDocumentIds));
      }
      const [document] = await tx
        .insert(documents)
        .values({
          sourceId: input.sourceId,
          tenantId: input.tenantId,
          acl: input.aclTags,
          title: input.title,
          mediaType: input.mediaType,
          contentHash: input.contentHash,
          version: nextVersion,
          isActive: true,
          parserEngine: input.parserEngine,
        })
        .returning({ id: documents.id });
      if (!document) {
        throw new Error("failed to insert document");
      }
      await indexer.persist(tx, {
        documentId: document.id,
        sourceId: input.sourceId,
        tenantId: input.tenantId,
        aclTags: input.aclTags,
        prepared: input.prepared,
      });
      return {
        newDocumentId: document.id,
        previousDocumentId,
        createdNewDocument: true,
      };
    });
  }

  async function requireJob(jobId: string): Promise<IngestionJobView> {
    const job = await readJob(db, jobId, actor);
    if (!job) {
      throw new Error(`ingestion job not found: ${jobId}`);
    }
    return job;
  }

  return {
    checkIndexProfile,
    submitDocument,
    getJob,
    deleteDocument,
    listSources,
    createSource,
    listDocuments,
  };
}

async function readSource(
  db: QueryExecutor,
  sourceId: string,
  actor: Principal,
  lock = false,
) {
  const query = db
    .select({
      visible: sql<boolean>`${visibleSource(actor)}`,
      acl: sources.acl,
      extractHyperedge: sources.extractHyperedge,
      indexProfile: sources.indexProfile,
      hasDocuments: sql<boolean>`exists (select 1 from documents d where d.source_id = ${sourceId}::uuid)`,
    })
    .from(sources)
    .where(eq(sources.id, sourceId));
  const [source] = await (lock ? query.for("update") : query);
  if (source && !source.visible) {
    throw new IngestionError(
      "source_not_found",
      `source not found: ${sourceId}`,
    );
  }
  return source;
}

function checkSourceProfile(
  source: NonNullable<Awaited<ReturnType<typeof readSource>>>,
  profile: IndexProfile,
): void {
  if (source.extractHyperedge !== profile.extractHyperedge) {
    throw new IndexProfileError("index_profile_mismatch");
  }
  if (source.indexProfile !== null || source.hasDocuments) {
    requireCompatibleIndex(source.indexProfile, profile);
  }
}

function requireUuid(value: string, field: string): void {
  if (!isUuid(value)) {
    throw new IngestionError(
      "invalid_request",
      `${field} must be a UUID: ${value}`,
    );
  }
}

async function readJob(
  executor: QueryExecutor,
  jobId: string,
  actor: Principal,
): Promise<IngestionJobView | null> {
  const [job] = await executor
    .select({
      id: ingestionJobs.id,
      documentId: ingestionJobs.documentId,
      sourceId: ingestionJobs.sourceId,
      status: ingestionJobs.status,
      errorCode: ingestionJobs.errorCode,
      errorMessage: ingestionJobs.errorMessage,
    })
    .from(ingestionJobs)
    .innerJoin(sources, eq(sources.id, ingestionJobs.sourceId))
    .leftJoin(documents, eq(documents.id, ingestionJobs.documentId))
    .where(
      and(
        eq(ingestionJobs.id, jobId),
        visibleSource(actor),
        eq(ingestionJobs.tenantId, actor.tenantId),
        aclVisible(ingestionJobs.acl, actor.aclTags),
        or(
          sql`${ingestionJobs.documentId} is null`,
          and(
            eq(documents.sourceId, sources.id),
            eq(documents.tenantId, actor.tenantId),
            aclVisible(documents.acl, actor.aclTags),
          ),
        ),
      ),
    )
    .limit(1);
  if (!job) {
    return null;
  }
  return {
    jobId: job.id,
    documentId: job.documentId,
    sourceId: job.sourceId,
    status: job.status,
    errorCode: job.errorCode,
    errorMessage: job.errorMessage,
  };
}

// Both uniqueness constraints span an entire source. Filtering out hidden
// rows here would allow a writer to retire them or reuse their IDs.
async function checkWriteConflicts(
  executor: QueryExecutor,
  input: {
    sourceId: string;
    title: string;
    contentHash: string;
    tenantId: string;
    aclTags: string[];
  },
): Promise<string | null> {
  const matches = await executor
    .select({
      id: documents.id,
      hash: documents.contentHash,
      tenantId: documents.tenantId,
      acl: documents.acl,
    })
    .from(documents)
    .where(
      and(
        eq(documents.sourceId, input.sourceId),
        eq(documents.isActive, true),
        or(
          eq(documents.title, input.title),
          eq(documents.contentHash, input.contentHash),
        ),
      ),
    );
  for (const match of matches) {
    const tags = new Set(match.acl);
    if (
      match.tenantId !== input.tenantId ||
      tags.size !== input.aclTags.length ||
      !input.aclTags.every((tag) => tags.has(tag))
    ) {
      throw new AccessError("forbidden");
    }
  }
  return matches.find((row) => row.hash === input.contentHash)?.id ?? null;
}

async function setJobStatus(
  executor: QueryExecutor,
  jobId: string,
  next: IngestionJobStatus,
): Promise<void> {
  const current = await readJobStatus(executor, jobId);
  assertTransition(current, next);
  await executor
    .update(ingestionJobs)
    .set({ status: next, updatedAt: new Date() })
    .where(eq(ingestionJobs.id, jobId));
}

async function markJobReady(
  executor: QueryExecutor,
  jobId: string,
  documentId: string,
): Promise<void> {
  const current = await readJobStatus(executor, jobId);
  assertTransition(current, "READY");
  await executor
    .update(ingestionJobs)
    .set({
      status: "READY",
      documentId,
      errorCode: null,
      errorMessage: null,
      updatedAt: new Date(),
    })
    .where(eq(ingestionJobs.id, jobId));
}

async function markJobFailed(
  executor: QueryExecutor,
  jobId: string,
  failure: IngestionFailure,
): Promise<void> {
  const current = await readJobStatus(executor, jobId);
  if (current === "READY" || current === "FAILED") {
    return;
  }
  await executor
    .update(ingestionJobs)
    .set({
      status: "FAILED",
      errorCode: failure.code,
      errorMessage: failure.message.slice(0, MAX_ERROR_MESSAGE_LENGTH),
      updatedAt: new Date(),
    })
    .where(eq(ingestionJobs.id, jobId));
}

async function readJobStatus(
  executor: QueryExecutor,
  jobId: string,
): Promise<IngestionJobStatus> {
  const [job] = await executor
    .select({ status: ingestionJobs.status })
    .from(ingestionJobs)
    .where(eq(ingestionJobs.id, jobId))
    .limit(1);
  if (!job) {
    throw new Error(`ingestion job not found: ${jobId}`);
  }
  return job.status;
}

function assertTransition(
  current: IngestionJobStatus,
  next: IngestionJobStatus,
): void {
  if (!JOB_TRANSITIONS[current].includes(next)) {
    throw new Error(`illegal ingestion job transition: ${current} -> ${next}`);
  }
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

function withDocumentIdentity(
  evidence: EvidenceIR,
  title: string,
  contentHash: string,
): EvidenceIR {
  return {
    documentMeta: { ...evidence.documentMeta, title, contentHash },
    segments: evidence.segments,
  };
}

function createLazyDocumentIndexer(env: NodeJS.ProcessEnv): DocumentIndexer {
  let indexer: DocumentIndexer | null = null;
  const resolve = (): DocumentIndexer => {
    indexer ??= createDefaultDocumentIndexer(env);
    return indexer;
  };
  return {
    profile: (extractHyperedge) => resolve().profile(extractHyperedge),
    prepare: (input) => resolve().prepare(input),
    persist: (tx, input) => resolve().persist(tx, input),
  };
}

function toSourceView(row: {
  sourceId: string;
  name: string;
  tenantId: string;
  aclTags: string[];
  extractHyperedge: boolean;
  createdAt: Date;
}): SourceView {
  return { ...row, createdAt: row.createdAt.toISOString() };
}

export { IngestionError } from "./errors.js";
export type { IngestionErrorCode } from "./errors.js";
export type { ParserWorker } from "./parserWorker.js";
export { defaultMirrorRoot } from "./mirror.js";
