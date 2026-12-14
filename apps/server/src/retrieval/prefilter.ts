import { type SQL, sql } from "drizzle-orm";
import {
  type EmbeddingIdentity,
  requireCompatibleIndex,
} from "../contracts/index-profile.js";
import { aclVisible } from "../storage/access.js";
import type { DbClient, DbTransaction } from "../storage/db.js";

const DEFAULT_TENANT_ID = "default";

const CANDIDATE_POOL_FLOOR = 20;
const CANDIDATE_POOL_MULTIPLIER = 4;
const HNSW_EF_SEARCH_FLOOR = 64;
const HNSW_EF_SEARCH_CEILING = 1000;

export interface SearchScope {
  tenantId: string;
  aclTags: string[];
  sourceIds: string[];
}

interface SearchScopeInput {
  tenantId?: string | undefined;
  aclTags?: string[] | undefined;
  sourceIds: string[];
}

export function resolveScope(input: SearchScopeInput): SearchScope {
  const tenantId = input.tenantId?.trim() ?? "";
  return {
    tenantId: tenantId.length > 0 ? tenantId : DEFAULT_TENANT_ID,
    aclTags: unique(input.aclTags ?? []),
    sourceIds: unique(input.sourceIds),
  };
}

export function uuidList(values: readonly string[]): SQL {
  const items = sql.join(
    values.map((value) => sql`${value}::uuid`),
    sql`, `,
  );
  return sql`ARRAY[${items}]::uuid[]`;
}

export function textList(values: readonly string[]): SQL {
  const items = sql.join(
    values.map((value) => sql`${value}::text`),
    sql`, `,
  );
  return sql`ARRAY[${items}]::text[]`;
}

export function scopePredicate(
  alias: string,
  scope: SearchScope,
  options: { isActive?: boolean; sourceIdColumn?: "id" | "source_id" } = {},
): SQL {
  const column = (name: string) => sql.raw(`${alias}.${name}`);
  const activeOnly =
    (options.isActive ?? true) ? [sql`${column("is_active")} = true`] : [];
  return sql.join(
    [
      sql`${column("tenant_id")} = ${scope.tenantId}`,
      ...activeOnly,
      aclVisible(column("acl"), scope.aclTags),
      sql`${column(options.sourceIdColumn ?? "source_id")} = ANY(${uuidList(scope.sourceIds)})`,
    ],
    sql` and `,
  );
}

export async function compatibleSources(
  db: DbClient,
  scope: SearchScope,
  identity: EmbeddingIdentity,
): Promise<string[]> {
  // Freeze the participating IDs: a previously empty source could bind
  // to a different model while we wait for the query embedding.
  const { rows } = await db.execute<{ id: string; index_profile: unknown }>(sql`
    select s.id, s.index_profile from sources s
    where ${scopePredicate("s", scope, { isActive: false, sourceIdColumn: "id" })}
      and exists (
        select 1 from documents d
        where d.source_id = s.id and ${scopePredicate("d", scope)}
      )
  `);
  return rows.map((row) => {
    requireCompatibleIndex(row.index_profile, identity);
    return row.id;
  });
}

export function candidatePoolSize(topK: number): number {
  return Math.max(CANDIDATE_POOL_FLOOR, topK * CANDIDATE_POOL_MULTIPLIER);
}

export function vectorLiteral(values: readonly number[]): string {
  return `[${values.join(",")}]`;
}

export async function applyHnswSettings(
  tx: DbTransaction,
  candidateLimit: number,
): Promise<void> {
  await tx.execute(sql`set local hnsw.iterative_scan = strict_order`);
  await tx.execute(
    sql.raw(`set local hnsw.ef_search = ${clampEfSearch(candidateLimit)}`),
  );
}

function clampEfSearch(candidateLimit: number): number {
  return Math.min(
    HNSW_EF_SEARCH_CEILING,
    Math.max(HNSW_EF_SEARCH_FLOOR, Math.trunc(candidateLimit)),
  );
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}
