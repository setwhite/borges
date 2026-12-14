import { and, eq, or, sql } from "drizzle-orm";
import type { Principal } from "../contracts/access.js";
import { aclVisible, visibleSource } from "../storage/access.js";
import type { DbClient, DbTransaction } from "../storage/db.js";
import { documents, ingestionJobs, sources } from "../storage/schema.js";
import type { IngestionFailure } from "./failures.js";

type QueryExecutor = DbClient | DbTransaction;
export type IngestionJobStatus = typeof ingestionJobs.$inferSelect.status;

export interface IngestionJobView {
  jobId: string;
  documentId: string | null;
  sourceId: string;
  status: IngestionJobStatus;
  errorCode: string | null;
  errorMessage: string | null;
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

export async function readJob(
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

export async function setJobStatus(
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

export async function markJobReady(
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
      stagedDocumentId: null,
      leaseUntil: null,
      documentId,
      errorCode: null,
      errorMessage: null,
      updatedAt: new Date(),
    })
    .where(eq(ingestionJobs.id, jobId));
}

export async function markJobFailed(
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
      stagedDocumentId: null,
      leaseUntil: null,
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
