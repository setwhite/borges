import { randomUUID } from "node:crypto";
import path from "node:path";
import { eq } from "drizzle-orm";
import {
  AccessError,
  type Principal,
  authorizedScope,
  requireRole,
} from "../contracts/access.js";
import type { EvidenceIR } from "../contracts/evidence-ir.js";
import { profileFingerprint } from "../contracts/index-profile.js";
import {
  type DocumentIndexer,
  createDefaultDocumentIndexer,
} from "../indexing/index.js";
import type { DbClient } from "../storage/db.js";
import { resolveMirrorRoot } from "../storage/mirror-paths.js";
import { ingestionJobs } from "../storage/schema.js";
import {
  type ChunkView,
  type CreateSourceInput,
  type DocumentView,
  type GetChunkInput,
  type ListDocumentsInput,
  type Source,
  type SourceFilter,
  type SourceView,
  checkSourceProfile,
  createCatalog,
  readSource,
  requireSource,
} from "./catalog.js";
import {
  type SourceFormat,
  readDirectTextEvidence,
  resolveSourceFormat,
} from "./directText.js";
import { IngestionError, requireUuid } from "./errors.js";
import { IngestionFailure, toIngestionFailure } from "./failures.js";
import {
  type IngestionJobView,
  markJobFailed,
  readJob,
  setJobStatus,
} from "./jobs.js";
import { validateMirrorPath } from "./mirror.js";
import {
  type ParserWorker,
  createDefaultParserWorkerClient,
} from "./parserWorker.js";
import {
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
  type Submission,
  type VersionWrite,
  claimedVersion,
  createDocumentVersions,
  discardStage,
} from "./versions.js";

export type { IngestionJobStatus, IngestionJobView } from "./jobs.js";
export type {
  ChunkView,
  CreateSourceInput,
  DocumentView,
  GetChunkInput,
  ListDocumentsInput,
  SourceFilter,
  SourceView,
} from "./catalog.js";

export interface SubmitDocumentInput {
  sourceId: string;
  filePath: string;
  title?: string;
  tenantId?: string;
  aclTags?: string[];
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
  getChunk(input: GetChunkInput): Promise<ChunkView>;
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

interface Execution extends VersionWrite {
  filePath: string;
  source: Source;
  requestId: string;
}

export function createIngestionService(
  dependencies: IngestionDependencies,
): IngestionService {
  const { db, actor } = dependencies;
  const env = dependencies.env ?? process.env;
  const parser = dependencies.parser ?? createDefaultParserWorkerClient(env);
  const indexer = dependencies.indexer ?? createLazyDocumentIndexer(env);
  const mirrorRoot = dependencies.mirrorRoot ?? resolveMirrorRoot(env);
  const versions = createDocumentVersions({ db, actor, mirrorRoot, indexer });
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

  async function prepareSubmission(input: SubmitDocumentInput) {
    requireRole(actor, "editor");
    requireUuid(input.sourceId, "sourceId");
    const { tenantId } = authorizedScope(actor, input);
    const source = await requireSource(db, input.sourceId, actor);
    const data: Submission = {
      sourceId: input.sourceId.toLowerCase(),
      tenantId,
      title: input.title ?? path.basename(input.filePath),
      aclTags: [...new Set(input.aclTags ?? source.acl)],
    };
    return { data, source };
  }

  async function enqueueDocument(
    input: SubmitDocumentInput,
  ): Promise<IngestionJobView> {
    const { data } = await prepareSubmission(input);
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
        const baseDocumentId = await versions.lockSubmissionBase(tx, {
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
    const { data, source } = await prepareSubmission(input);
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
    const { snapshot, id: jobId, sourceId } = claim;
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
          const source = await requireSource(db, sourceId, actor);
          const filePath = await verifiedSnapshot(
            snapshotRoot,
            jobId,
            snapshot.extension,
            snapshot.contentHash,
          );
          await execute({
            ...claimedVersion(claim),
            source,
            requestId,
            filePath,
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
      await versions.publishStage({ claim, content: mirrorText });
      trace("publish");
      return;
    }

    const profile = indexer.profile(source.extractHyperedge);
    if (await versions.tryReuse(input, source, profile)) return;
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
    const stage = await versions.persistVersion(
      input,
      profile,
      evidence,
      prepared,
      parsed.mirrorText,
    );
    trace("persist");
    if (stage) {
      await versions.publishStage(stage);
      trace("publish");
    }
  }

  async function getJob(jobId: string): Promise<IngestionJobView | null> {
    requireUuid(jobId, "jobId");
    requireRole(actor, "editor");
    return readJob(db, jobId, actor);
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
    deleteDocument: versions.deleteDocument,
    ...createCatalog(db, actor),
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

export { IngestionError } from "./errors.js";
export type { IngestionErrorCode } from "./errors.js";
export type { ParserWorker } from "./parserWorker.js";
