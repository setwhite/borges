import { and, eq, sql } from "drizzle-orm";
import {
  AccessError,
  type Principal,
  authorizedScope,
  requireRole,
} from "../contracts/access.js";
import type { Anchor } from "../contracts/evidence-ir.js";
import {
  type IndexProfile,
  IndexProfileError,
  requireCompatibleIndex,
} from "../contracts/index-profile.js";
import { aclVisible, visibleSource } from "../storage/access.js";
import type { DbClient, DbTransaction } from "../storage/db.js";
import { chunks, documents, sources } from "../storage/schema.js";
import { IngestionError, requireUuid } from "./errors.js";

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

export interface GetChunkInput extends SourceFilter {
  chunkId: string;
}

export interface ChunkView {
  chunkId: string;
  documentId: string;
  sourceId: string;
  title: string;
  version: number;
  content: string;
  anchor: Anchor;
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

const sourceColumns = {
  sourceId: sources.id,
  name: sources.name,
  tenantId: sources.tenantId,
  aclTags: sources.acl,
  extractHyperedge: sources.extractHyperedge,
  createdAt: sources.createdAt,
};

export function createCatalog(db: DbClient, actor: Principal) {
  async function listSources(filter: SourceFilter = {}): Promise<SourceView[]> {
    const scope = authorizedScope(actor, filter);
    const rows = await db
      .select(sourceColumns)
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
      .returning(sourceColumns);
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
    if (!source) throw sourceNotFound(input.sourceId);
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

  async function getChunk(input: GetChunkInput): Promise<ChunkView> {
    requireUuid(input.chunkId, "chunkId");
    const scope = authorizedScope(actor, input);
    const [chunk] = await db
      .select({
        chunkId: chunks.id,
        documentId: documents.id,
        sourceId: sources.id,
        title: documents.title,
        version: documents.version,
        content: chunks.content,
        anchor: chunks.anchor,
      })
      .from(chunks)
      .innerJoin(documents, eq(chunks.documentId, documents.id))
      .innerJoin(sources, eq(documents.sourceId, sources.id))
      .where(
        and(
          eq(chunks.id, input.chunkId),
          eq(chunks.sourceId, sources.id),
          eq(chunks.isActive, true),
          eq(documents.isActive, true),
          eq(chunks.tenantId, scope.tenantId),
          eq(documents.tenantId, scope.tenantId),
          aclVisible(chunks.acl, scope.aclTags),
          aclVisible(documents.acl, scope.aclTags),
          visibleSource(scope),
        ),
      );
    if (!chunk) throw new AccessError("resource_not_found");
    return chunk;
  }

  return { listSources, createSource, listDocuments, getChunk };
}

function toSourceView(
  row: Omit<SourceView, "createdAt"> & { createdAt: Date },
): SourceView {
  return { ...row, createdAt: row.createdAt.toISOString() };
}

function sourceNotFound(sourceId: string) {
  return new IngestionError(
    "source_not_found",
    `source not found: ${sourceId}`,
  );
}

type QueryExecutor = DbClient | DbTransaction;
export type Source = NonNullable<Awaited<ReturnType<typeof readSource>>>;

export async function readSource(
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
  if (source && !source.visible) throw sourceNotFound(sourceId);
  return source;
}

export async function requireSource(
  executor: QueryExecutor,
  sourceId: string,
  actor: Principal,
  lock = false,
): Promise<Source> {
  const source = await readSource(executor, sourceId, actor, lock);
  if (!source) throw sourceNotFound(sourceId);
  return source;
}

export function checkSourceProfile(
  source: Source,
  profile: IndexProfile,
): void {
  if (source.extractHyperedge !== profile.extractHyperedge) {
    throw new IndexProfileError("index_profile_mismatch");
  }
  if (source.indexProfile !== null || source.hasDocuments) {
    requireCompatibleIndex(source.indexProfile, profile);
  }
}
