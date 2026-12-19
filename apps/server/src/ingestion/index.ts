import { randomUUID } from "node:crypto";
import path from "node:path";
import { and, eq, or, sql } from "drizzle-orm";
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
import {
  type Claim,
  LeaseLost,
  beginIndexing,
  claimNext,
  cleanupFinished,
  lockClaim,
  releaseSnapshot,
  withHeartbeat,
} from "./queue.js";
import {
  removeSnapshot,
  saveSnapshot,
  sha256File,
  verifiedSnapshot,
} from "./snapshot.js";

import {
  type IngestionJobView,
  markJobFailed,
  markJobReady,
  readJob,
  setJobStatus,
} from "./jobs.js";
export type { IngestionJobStatus, IngestionJobView } from "./jobs.js";

export interface SubmitDocumentInput {
  sourceId: string;
  filePath: string;
  title?: string;
  tenantId?: string;
  aclTags?: string[];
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

export interface IngestionService {
  checkIndexProfile(sourceId: string): Promise<string>;
  submitDocument(input: SubmitDocumentInput): Promise<IngestionJobView>;
  enqueueDocument(input: SubmitDocumentInput): Promise<IngestionJobView>;
  runNextJob(): Promise<IngestionJobView | null>;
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
  trace?: (event: {
    requestId: string;
    jobId: string;
    attempt: number;
    stage: string;
    durationMs: number;
    errorCode?: string;
  }) => void;
  env?: NodeJS.ProcessEnv;
}

type QueryExecutor = DbClient | DbTransaction;

interface Submission {
  sourceId: string;
  tenantId: string;
  title: string;
  aclTags: string[];
}
type Source = NonNullable<Awaited<ReturnType<typeof readSource>>>;

interface Execution extends Submission {
  jobId: string;
  filePath: string;
  contentHash: string;
  source: Source;
  claim?: Claim;
  requestId: string;
}

export function createIngestionService(
  dependencies: IngestionDependencies,
): IngestionService {
  const { db, actor } = dependencies;
  const env = dependencies.env ?? process.env;
  const parser = dependencies.parser ?? createDefaultParserWorkerClient(env);
  const indexer = dependencies.indexer ?? createLazyDocumentIndexer(env);
  const mirrorRoot = dependencies.mirrorRoot ?? defaultMirrorRoot(env);
  const snapshotRoot = path.resolve(
    env.INGEST_SNAPSHOT_ROOT || path.join(mirrorRoot, "..", "ingestion"),
  );

  async function checkIndexProfile(sourceId: string): Promise<string> {
    requireUuid(sourceId, "sourceId");
    requireRole(actor, "admin");
    const source = await readSource(db, sourceId, actor);
    // Eval preflights all languages before it creates missing sources.
    const profile = indexer.profile(source?.extractHyperedge ?? false);
    if (source) checkSourceProfile(source, profile);
    return profileFingerprint(profile);
  }

  async function submission(input: SubmitDocumentInput) {
    requireRole(actor, "editor");
    requireUuid(input.sourceId, "sourceId");
    const { tenantId } = authorizedScope(actor, input);
    const source = await requireSource(db, input.sourceId);
    const data: Submission = {
      sourceId: input.sourceId.toLowerCase(),
      tenantId,
      title: input.title ?? path.basename(input.filePath),
      aclTags: [...new Set(input.aclTags ?? source.acl)],
    };
    return { data, source };
  }

  async function requireSource(
    executor: QueryExecutor,
    sourceId: string,
    lock = false,
  ) {
    const source = await readSource(executor, sourceId, actor, lock);
    if (!source)
      throw new IngestionError(
        "source_not_found",
        `source not found: ${sourceId}`,
      );
    return source;
  }

  async function enqueueDocument(
    input: SubmitDocumentInput,
  ): Promise<IngestionJobView> {
    const { data } = await submission(input);
    const id = randomUUID();
    if (resolveSourceFormat(input.filePath).kind === "unsupported") {
      throw new IngestionError(
        "invalid_request",
        "unsupported file type for background ingestion",
      );
    }
    const saved = await saveSnapshot(snapshotRoot, id, input.filePath);
    try {
      return await db.transaction(async (tx) => {
        await requireSource(tx, data.sourceId, true);
        const { baseDocumentId } = await checkWriteConflicts(tx, {
          ...data,
          contentHash: saved.contentHash,
        });
        await tx.insert(ingestionJobs).values({
          id,
          tenantId: data.tenantId,
          sourceId: data.sourceId,
          acl: data.aclTags,
          snapshot: { ...saved, title: data.title, baseDocumentId },
        });
        const job = await readJob(tx, id, actor);
        if (!job) throw new AccessError("forbidden");
        return job;
      });
    } catch (error) {
      // A connection failure during COMMIT need not mean rollback.
      const [inserted] = await db
        .select({ id: ingestionJobs.id })
        .from(ingestionJobs)
        .where(eq(ingestionJobs.id, id));
      if (!inserted) await removeSnapshot(snapshotRoot, id, saved.extension);
      throw error;
    }
  }

  async function submitDocument(
    input: SubmitDocumentInput,
  ): Promise<IngestionJobView> {
    const { data, source } = await submission(input);
    const jobId = randomUUID();
    await db.insert(ingestionJobs).values({
      id: jobId,
      sourceId: data.sourceId,
      tenantId: data.tenantId,
      acl: data.aclTags,
    });
    try {
      await setJobStatus(db, jobId, "PARSING");
      await execute({
        ...data,
        source,
        jobId,
        requestId: randomUUID(),
        filePath: input.filePath,
        contentHash: await sha256File(input.filePath),
      });
    } catch (error) {
      await markJobFailed(db, jobId, toIngestionFailure(error));
      if (error instanceof AccessError) throw error;
    }
    return requireJob(jobId);
  }

  async function runNextJob(): Promise<IngestionJobView | null> {
    requireRole(actor, "editor");
    await cleanupFinished(db, actor, snapshotRoot);
    const claim = await claimNext(db, actor);
    if (!claim) return null;
    const { snapshot, id: jobId, sourceId, tenantId } = claim;
    const requestId = randomUUID();
    const started = Date.now();
    dependencies.trace?.({
      jobId,
      requestId,
      attempt: claim.attempts,
      stage: claim.stagedDocumentId ? "resume" : "claim",
      durationMs: 0,
    });
    try {
      await withHeartbeat(db, claim, async () => {
        try {
          if (!claim.stagedDocumentId && claim.attempts > 3) {
            throw new IngestionFailure(
              "attempts_exhausted",
              "ingestion recovery limit reached",
            );
          }
          const source = await requireSource(db, sourceId);
          const filePath = await verifiedSnapshot(
            snapshotRoot,
            jobId,
            snapshot.extension,
            snapshot.contentHash,
          );
          await execute({
            claim,
            source,
            sourceId,
            tenantId,
            jobId,
            requestId,
            filePath,
            aclTags: claim.acl,
            title: snapshot.title,
            contentHash: snapshot.contentHash,
          });
        } catch (error) {
          if (error instanceof LeaseLost) throw error;
          await db.transaction(async (tx) => {
            const { stagedDocumentId } = await lockClaim(tx, claim);
            if (stagedDocumentId) await discardStage(tx, stagedDocumentId);
            // External errors can contain file paths or provider payloads.
            const { code } = toIngestionFailure(error);
            const safeCode = /^[a-z0-9_]{1,64}$/.test(code)
              ? code
              : "ingestion_failed";
            await markJobFailed(
              tx,
              jobId,
              new IngestionFailure(safeCode, safeCode),
            );
          });
        }
      });
    } catch (error) {
      if (!(error instanceof LeaseLost)) throw error;
      dependencies.trace?.({
        jobId,
        requestId,
        attempt: claim.attempts,
        stage: "lease_lost",
        durationMs: Date.now() - started,
      });
      return getJob(jobId);
    }
    const result = await requireJob(jobId);
    dependencies.trace?.({
      jobId,
      requestId,
      attempt: claim.attempts,
      stage: result.status,
      durationMs: Date.now() - started,
      ...(result.errorCode ? { errorCode: result.errorCode } : {}),
    });
    await releaseSnapshot(db, snapshotRoot, jobId, snapshot.extension);
    return result;
  }

  async function execute(input: Execution) {
    const {
      claim,
      jobId,
      source,
      filePath,
      title,
      sourceId,
      contentHash,
      requestId,
    } = input;
    let started = Date.now();
    function trace(stage: string) {
      const now = Date.now();
      if (claim)
        dependencies.trace?.({
          jobId,
          requestId,
          attempt: claim.attempts,
          stage,
          durationMs: now - started,
        });
      started = now;
    }
    const format = resolveSourceFormat(filePath);
    if (claim?.stagedDocumentId) {
      const { mirrorText } = await parseEvidence(
        format,
        filePath,
        title,
        contentHash,
        requestId,
      );
      if (mirrorText === null)
        throw new IngestionFailure("invalid_stage", "missing text for mirror");
      await publishStage(input, claim, mirrorText);
      trace("publish");
      return;
    }

    const profile = indexer.profile(source.extractHyperedge);
    checkSourceProfile(source, profile);
    const { reusableId, baseDocumentId } = await checkWriteConflicts(db, input);
    if (claim && !reusableId) requireBase(claim, baseDocumentId);
    if (source.indexProfile !== null && reusableId) {
      const reused = await db.transaction(async (tx) => {
        const current = await requireSource(tx, sourceId, true);
        if (claim) await lockClaim(tx, claim);
        checkSourceProfile(current, profile);
        const match = await checkWriteConflicts(tx, input);
        if (!match.reusableId) return false;
        await markJobReady(tx, jobId, match.reusableId);
        return true;
      });
      if (reused) return;
    }
    const parsed = await parseEvidence(
      format,
      filePath,
      title,
      contentHash,
      requestId,
    );
    trace("parse");
    if (claim) await beginIndexing(db, claim);
    else await setJobStatus(db, jobId, "INDEXING");
    const evidence = withDocumentIdentity(parsed.evidence, title, contentHash);
    if (parsed.mirrorText !== null)
      validateMirrorPath({ mirrorRoot, sourceId, relativePath: title });
    const prepared = await indexer.prepare({
      sourceId,
      tenantId: input.tenantId,
      aclTags: input.aclTags,
      evidence,
      extractHyperedge: source.extractHyperedge,
    });
    if (prepared.chunks.length === 0)
      throw new IngestionFailure(
        "no_indexable_content",
        "document produced no indexable chunks",
      );
    trace("index");
    const staged = await persistVersion(
      input,
      profile,
      evidence,
      prepared,
      parsed.mirrorText,
    );
    trace("persist");
    if (staged && claim && parsed.mirrorText !== null) {
      await publishStage(input, claim, parsed.mirrorText);
      trace("publish");
    }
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
            ? [
                sql`not exists (select 1 from ingestion_jobs j where j.staged_document_id = ${documents}.id)`,
              ]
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
      // Serialize deletion with the base-version check and mirror rename.
      const [source] = await tx
        .select({ id: sources.id })
        .from(sources)
        .innerJoin(documents, eq(documents.sourceId, sources.id))
        .where(
          and(
            visibleSource(actor),
            eq(documents.id, documentId),
            eq(documents.tenantId, actor.tenantId),
            aclVisible(documents.acl, actor.aclTags),
          ),
        )
        .for("update", { of: sources });
      if (!source) return;
      const [deleted] = await tx
        .delete(documents)
        .where(
          and(eq(documents.id, documentId), eq(documents.sourceId, source.id)),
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
    requestId: string,
  ): Promise<{ evidence: EvidenceIR; mirrorText: string | null }> {
    if (format.kind === "unsupported") {
      throw new IngestionFailure(
        "unsupported_format",
        `unsupported file type: ${path.extname(filePath) || filePath}`,
      );
    }
    if (format.kind === "parser") {
      return {
        evidence: await parser.parse(filePath, requestId),
        mirrorText: null,
      };
    }
    const evidence = await readDirectTextEvidence({
      filePath,
      title,
      contentHash,
      mediaType: format.mediaType,
    });
    return { evidence, mirrorText: evidence.segments[0]?.text ?? null };
  }

  async function discardStage(tx: DbTransaction, id: string) {
    await tx
      .delete(documents)
      .where(and(eq(documents.id, id), eq(documents.isActive, false)));
  }

  async function setActive(tx: DbTransaction, id: string, isActive: boolean) {
    await tx.update(documents).set({ isActive }).where(eq(documents.id, id));
    await tx.update(chunks).set({ isActive }).where(eq(chunks.documentId, id));
    await tx.update(events).set({ isActive }).where(eq(events.documentId, id));
  }

  async function publishStage(input: Execution, claim: Claim, content: string) {
    await db.transaction(async (tx) => {
      await requireSource(tx, input.sourceId, true);
      const { stagedDocumentId } = await lockClaim(tx, claim);
      if (!stagedDocumentId)
        throw new IngestionFailure("invalid_stage", "missing staging marker");
      const [stage] = await tx
        .select({ id: documents.id })
        .from(documents)
        .where(
          and(
            eq(documents.id, stagedDocumentId),
            eq(documents.sourceId, input.sourceId),
            eq(documents.title, input.title),
            eq(documents.contentHash, input.contentHash),
            eq(documents.isActive, false),
          ),
        )
        .for("update");
      if (!stage)
        throw new IngestionFailure(
          "stage_deleted",
          "staged version no longer exists",
        );
      const { baseDocumentId, reusableId } = await checkWriteConflicts(
        tx,
        input,
      );
      if (reusableId) {
        await discardStage(tx, stage.id);
        await markJobReady(tx, input.jobId, reusableId);
        return;
      }
      requireBase(claim, baseDocumentId);
      if (baseDocumentId) await setActive(tx, baseDocumentId, false);
      await setActive(tx, stage.id, true);
      await markJobReady(tx, input.jobId, stage.id);
      // Rename last, still holding the source and job locks. A crash before
      // COMMIT leaves the staging marker; replaying the same rename is safe.
      await writeMirrorFile({
        mirrorRoot,
        sourceId: input.sourceId,
        relativePath: input.title,
        content,
      });
    });
  }

  function requireBase(claim: Claim, activeId: string | null) {
    if (claim.snapshot.baseDocumentId !== activeId) {
      throw new IngestionFailure(
        "version_conflict",
        "active version changed after submission",
      );
    }
  }

  async function persistVersion(
    input: Execution,
    profile: IndexProfile,
    evidence: EvidenceIR,
    prepared: PreparedIndex,
    mirrorText: string | null,
  ): Promise<boolean> {
    return db.transaction(async (tx) => {
      const source = await requireSource(tx, input.sourceId, true);
      if (input.claim) await lockClaim(tx, input.claim);
      checkSourceProfile(source, profile);
      if (source.indexProfile === null) {
        await tx
          .update(sources)
          .set({ indexProfile: profile })
          .where(eq(sources.id, input.sourceId));
      }
      const { reusableId, baseDocumentId } = await checkWriteConflicts(
        tx,
        input,
      );
      if (reusableId) {
        await markJobReady(tx, input.jobId, reusableId);
        return false;
      }
      if (input.claim) requireBase(input.claim, baseDocumentId);
      const stage = Boolean(input.claim && mirrorText !== null);
      const [previous] = await tx
        .select({
          version: sql<number>`coalesce(max(${documents.version}),0)::int`,
        })
        .from(documents)
        .where(
          and(
            eq(documents.sourceId, input.sourceId),
            eq(documents.title, input.title),
          ),
        );
      if (!stage && baseDocumentId) await setActive(tx, baseDocumentId, false);
      const [document] = await tx
        .insert(documents)
        .values({
          sourceId: input.sourceId,
          tenantId: input.tenantId,
          acl: input.aclTags,
          title: input.title,
          contentHash: input.contentHash,
          mediaType: evidence.documentMeta.mediaType,
          parserEngine: evidence.documentMeta.parserEngine,
          version: (previous?.version ?? 0) + 1,
          isActive: !stage,
        })
        .returning({ id: documents.id });
      if (!document) throw new Error("failed to insert document");
      await indexer.persist(tx, {
        documentId: document.id,
        sourceId: input.sourceId,
        tenantId: input.tenantId,
        aclTags: input.aclTags,
        prepared,
        isActive: !stage,
      });
      if (stage) {
        await tx
          .update(ingestionJobs)
          .set({ stagedDocumentId: document.id })
          .where(eq(ingestionJobs.id, input.jobId));
      } else {
        await markJobReady(tx, input.jobId, document.id);
        if (mirrorText !== null)
          await writeMirrorFile({
            mirrorRoot,
            sourceId: input.sourceId,
            relativePath: input.title,
            content: mirrorText,
          });
      }
      return stage;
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
    enqueueDocument,
    runNextJob,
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
) {
  const matches = await executor
    .select({
      id: documents.id,
      hash: documents.contentHash,
      title: documents.title,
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
  return {
    reusableId:
      matches.find((row) => row.hash === input.contentHash)?.id ?? null,
    baseDocumentId:
      matches.find((row) => row.title === input.title)?.id ?? null,
  };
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
