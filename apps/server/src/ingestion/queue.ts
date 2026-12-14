import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { Principal } from "../contracts/access.js";
import { visibleSource } from "../storage/access.js";
import type { DbClient, DbTransaction } from "../storage/db.js";
import { ingestionJobs as jobs, sources } from "../storage/schema.js";
import { removeSnapshot } from "./snapshot.js";

type Job = typeof jobs.$inferSelect;
export type Claim = Pick<
  Job,
  "id" | "sourceId" | "tenantId" | "acl" | "attempts" | "stagedDocumentId"
> & {
  snapshot: NonNullable<Job["snapshot"]>;
};

const LEASE_SECONDS = 60;
const expiry = sql`clock_timestamp() + ${LEASE_SECONDS} * interval '1 second'`;
const unfinished = inArray(jobs.status, ["PENDING", "PARSING", "INDEXING"]);

export class LeaseLost extends Error {
  constructor() {
    super("Ingestion lease expired or was reassigned");
  }
}

// A worker can only publish an ACL it could have submitted itself. An
// inherited ACL can include other labels on a source visible to the worker.
function eligible(actor: Principal) {
  const tags = sql.join(
    actor.aclTags.map((tag) => sql`${tag}::text`),
    sql`, `,
  );
  return and(
    eq(jobs.tenantId, actor.tenantId),
    isNotNull(jobs.snapshot),
    visibleSource(actor),
    sql`(${jobs.acl} <@ ARRAY[${tags}]::text[] or ${jobs.acl} = ${sources.acl})`,
  );
}

export async function claimNext(
  db: DbClient,
  actor: Principal,
): Promise<Claim | null> {
  return db.transaction(async (tx) => {
    const [job] = await tx
      .select({ id: jobs.id, staged: jobs.stagedDocumentId })
      .from(jobs)
      .innerJoin(sources, eq(jobs.sourceId, sources.id))
      .where(
        and(
          eligible(actor),
          unfinished,
          sql`(${jobs.leaseUntil} is null or ${jobs.leaseUntil} <= clock_timestamp())`,
        ),
      )
      .orderBy(jobs.createdAt, jobs.id)
      .limit(1)
      .for("update", { of: jobs, skipLocked: true });
    if (!job) return null;
    const [claimed] = await tx
      .update(jobs)
      .set({
        attempts: sql`${jobs.attempts} + 1`,
        leaseUntil: expiry,
        status: job.staged ? "INDEXING" : "PARSING",
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(jobs.id, job.id))
      .returning();
    if (!claimed?.snapshot) throw new Error("Claimed job has no snapshot");
    return { ...claimed, snapshot: claimed.snapshot };
  });
}

// The attempt counter is a fencing token. Database time, not worker clocks,
// decides expiry. Hold this row until the publication transaction commits.
function owned(claim: Claim) {
  return and(
    eq(jobs.id, claim.id),
    eq(jobs.attempts, claim.attempts),
    unfinished,
    sql`${jobs.leaseUntil} > clock_timestamp()`,
  );
}

export async function lockClaim(tx: DbTransaction, claim: Claim) {
  const [job] = await tx
    .select({ stagedDocumentId: jobs.stagedDocumentId })
    .from(jobs)
    .where(owned(claim))
    .for("update");
  if (!job) throw new LeaseLost();
  return job;
}

export async function beginIndexing(db: DbClient, claim: Claim) {
  const [job] = await db
    .update(jobs)
    .set({ status: "INDEXING", updatedAt: sql`clock_timestamp()` })
    .where(and(owned(claim), eq(jobs.status, "PARSING")))
    .returning({ id: jobs.id });
  if (!job) throw new LeaseLost();
}

export async function withHeartbeat<T>(
  db: DbClient,
  claim: Claim,
  work: () => Promise<T>,
): Promise<T> {
  let renewal: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  function schedule() {
    timer = setTimeout(
      () => {
        renewal = db
          .update(jobs)
          .set({ leaseUntil: expiry })
          .where(owned(claim))
          .returning({ id: jobs.id })
          .then((rows) => {
            if (!stopped && rows.length) schedule();
          });
        // Observe a rejection immediately; propagate it when work finishes.
        void renewal.catch(() => clearTimeout(timer));
      },
      (LEASE_SECONDS * 1000) / 3,
    );
    timer.unref();
  }
  schedule();
  try {
    return await work();
  } finally {
    stopped = true;
    clearTimeout(timer);
    await renewal;
  }
}

export async function releaseSnapshot(
  db: DbClient,
  root: string,
  id: string,
  extension: string,
) {
  await removeSnapshot(root, id, extension);
  await db
    .update(jobs)
    .set({ snapshot: null })
    .where(and(eq(jobs.id, id), inArray(jobs.status, ["READY", "FAILED"])));
}

// A kill between terminal commit and unlink leaves a durable cleanup marker.
export async function cleanupFinished(
  db: DbClient,
  actor: Principal,
  root: string,
) {
  const [row] = await db
    .select({ id: jobs.id, snapshot: jobs.snapshot })
    .from(jobs)
    .innerJoin(sources, eq(jobs.sourceId, sources.id))
    .where(and(eligible(actor), inArray(jobs.status, ["READY", "FAILED"])))
    .limit(1);
  if (row?.snapshot)
    await releaseSnapshot(db, root, row.id, row.snapshot.extension);
}
