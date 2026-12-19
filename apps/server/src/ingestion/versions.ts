import { and, eq, or, sql } from "drizzle-orm";
import {
  AccessError,
  type Principal,
  requireRole,
} from "../contracts/access.js";
import type { EvidenceIR } from "../contracts/evidence-ir.js";
import type { IndexProfile } from "../contracts/index-profile.js";
import type { DocumentIndexer, PreparedIndex } from "../indexing/index.js";
import { aclVisible, visibleSource } from "../storage/access.js";
import type { DbClient, DbTransaction } from "../storage/db.js";
import {
  events,
  chunks,
  documents,
  ingestionJobs,
  sources,
} from "../storage/schema.js";
import { type Source, checkSourceProfile, requireSource } from "./catalog.js";
import { DIRECT_TEXT_PARSER_ENGINE } from "./directText.js";
import { requireUuid } from "./errors.js";
import { IngestionFailure } from "./failures.js";
import { markJobReady } from "./jobs.js";
import { deleteMirrorFile, writeMirrorFile } from "./mirror.js";
import { type Claim, lockClaim } from "./queue.js";

export interface Submission {
  sourceId: string;
  tenantId: string;
  title: string;
  aclTags: string[];
}

export interface VersionWrite extends Submission {
  jobId: string;
  contentHash: string;
  claim?: Claim;
}

export function claimedVersion(claim: Claim): VersionWrite {
  return {
    claim,
    sourceId: claim.sourceId,
    tenantId: claim.tenantId,
    jobId: claim.id,
    aclTags: claim.acl,
    title: claim.snapshot.title,
    contentHash: claim.snapshot.contentHash,
  };
}

interface StagedMirror {
  claim: Claim;
  content: string;
}

interface VersionDependencies {
  db: DbClient;
  actor: Principal;
  mirrorRoot: string;
  indexer: Pick<DocumentIndexer, "persist">;
}

export function createDocumentVersions({
  db,
  actor,
  mirrorRoot,
  indexer,
}: VersionDependencies) {
  function lockSource(tx: DbTransaction, sourceId: string) {
    return requireSource(tx, sourceId, actor, true);
  }

  // Always lock the source before the job, including reuse and recovery.
  async function lockForPublication(tx: DbTransaction, input: VersionWrite) {
    const source = await lockSource(tx, input.sourceId);
    const job = input.claim ? await lockClaim(tx, input.claim) : null;
    return { source, stagedDocumentId: job?.stagedDocumentId };
  }

  async function lockSubmissionBase(
    tx: DbTransaction,
    input: Submission & { contentHash: string },
  ) {
    await lockSource(tx, input.sourceId);
    const { baseDocumentId } = await checkWriteConflicts(tx, input);
    return baseDocumentId;
  }

  async function tryReuse(
    input: VersionWrite,
    source: Source,
    profile: IndexProfile,
  ): Promise<boolean> {
    checkSourceProfile(source, profile);
    const { reusableId, baseDocumentId } = await checkWriteConflicts(db, input);
    if (!reusableId) {
      if (input.claim) requireBase(input.claim, baseDocumentId);
      return false;
    }
    if (source.indexProfile === null) return false;

    // The first lookup is only a hint. Recheck under the same locks as a new version.
    return db.transaction(async (tx) => {
      const { source: current } = await lockForPublication(tx, input);
      checkSourceProfile(current, profile);
      const match = await checkWriteConflicts(tx, input);
      if (!match.reusableId) return false;
      await markJobReady(tx, input.jobId, match.reusableId);
      return true;
    });
  }

  async function persistVersion(
    input: VersionWrite,
    profile: IndexProfile,
    evidence: EvidenceIR,
    prepared: PreparedIndex,
    mirrorText: string | null,
  ): Promise<StagedMirror | null> {
    return db.transaction(async (tx) => {
      const { source } = await lockForPublication(tx, input);
      checkSourceProfile(source, profile);
      if (source.indexProfile === null) {
        await tx
          .update(sources)
          .set({ indexProfile: profile })
          .where(eq(sources.id, input.sourceId));
      }
      const { reusableId, baseDocumentId, baseHasMirror } =
        await checkWriteConflicts(tx, input);
      if (reusableId) {
        await markJobReady(tx, input.jobId, reusableId);
        return null;
      }
      if (input.claim) requireBase(input.claim, baseDocumentId);
      const stage =
        input.claim && mirrorText !== null
          ? { claim: input.claim, content: mirrorText }
          : null;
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
        const mirror = {
          mirrorRoot,
          sourceId: input.sourceId,
          relativePath: input.title,
        };
        if (mirrorText !== null) {
          await writeMirrorFile({ ...mirror, content: mirrorText });
        } else if (baseHasMirror) {
          await deleteMirrorFile(mirror);
        }
      }
      return stage;
    });
  }

  async function publishStage({ claim, content }: StagedMirror) {
    const input = claimedVersion(claim);
    await db.transaction(async (tx) => {
      const { stagedDocumentId } = await lockForPublication(tx, input);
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

  return {
    lockSubmissionBase,
    tryReuse,
    persistVersion,
    publishStage,
    deleteDocument,
  };
}

export async function discardStage(tx: DbTransaction, id: string) {
  await tx
    .delete(documents)
    .where(and(eq(documents.id, id), eq(documents.isActive, false)));
}

async function setActive(tx: DbTransaction, id: string, isActive: boolean) {
  await tx.update(documents).set({ isActive }).where(eq(documents.id, id));
  await tx.update(chunks).set({ isActive }).where(eq(chunks.documentId, id));
  await tx.update(events).set({ isActive }).where(eq(events.documentId, id));
}

function requireBase(claim: Claim, activeId: string | null) {
  if (claim.snapshot.baseDocumentId !== activeId) {
    throw new IngestionFailure(
      "version_conflict",
      "active version changed after submission",
    );
  }
}

// Both uniqueness constraints span an entire source. Filtering out hidden
// rows here would allow a writer to retire them or reuse their IDs.
async function checkWriteConflicts(
  executor: DbClient | DbTransaction,
  input: Submission & { contentHash: string },
) {
  const matches = await executor
    .select({
      id: documents.id,
      hash: documents.contentHash,
      title: documents.title,
      parserEngine: documents.parserEngine,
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
  const base = matches.find((row) => row.title === input.title);
  return {
    reusableId:
      matches.find((row) => row.hash === input.contentHash)?.id ?? null,
    baseDocumentId: base?.id ?? null,
    baseHasMirror: base?.parserEngine === DIRECT_TEXT_PARSER_ENGINE,
  };
}
