import { type SQLWrapper, and, eq, inArray, sql } from "drizzle-orm";
import {
  AccessError,
  type Principal,
  type Scope,
  authorizedScope,
} from "../contracts/access.js";
import { isUuid } from "../contracts/ids.js";
import type { DbClient } from "./db.js";
import { sources } from "./schema.js";

export function aclVisible(acl: SQLWrapper, tags: readonly string[]) {
  const items = sql.join(
    tags.map((tag) => sql`${tag}::text`),
    sql`, `,
  );
  return sql`(cardinality(${acl}) = 0 or ${acl} && ARRAY[${items}]::text[])`;
}

export function visibleSource(scope: Scope) {
  return and(
    eq(sources.tenantId, scope.tenantId),
    aclVisible(sources.acl, scope.aclTags),
  );
}

// Check the entire requested set before starting an agent turn or opening mirrors.
// The agent's tools close over this scope, not over model-supplied identifiers.
export async function authorizeRead(
  db: DbClient,
  actor: Principal,
  input: Partial<Scope> & { sourceIds: string[] },
) {
  const scope = authorizedScope(actor, input);
  const sourceIds = [...new Set(input.sourceIds.map((id) => id.toLowerCase()))];
  if (!sourceIds.length || !sourceIds.every(isUuid)) {
    throw new AccessError("resource_not_found");
  }
  const rows = await db
    .select({ id: sources.id })
    .from(sources)
    .where(and(inArray(sources.id, sourceIds), visibleSource(scope)));
  if (rows.length !== sourceIds.length)
    throw new AccessError("resource_not_found");
  return { ...scope, sourceIds };
}
