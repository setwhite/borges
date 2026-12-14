import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";

const label = z
  .string()
  .min(1)
  .refine((s) => s === s.trim() && !s.includes("\0"));
const credential = z
  .object({
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    tenantId: label,
    aclTags: z.array(label),
    role: z.enum(["reader", "editor", "admin"]),
  })
  .strict();

export type Principal = Omit<z.infer<typeof credential>, "sha256">;

const failures = {
  unauthenticated: "A valid Borges API key is required.",
  forbidden: "Access denied.",
  resource_not_found: "Resource not found.",
} as const;

export class AccessError extends Error {
  constructor(readonly code: keyof typeof failures) {
    super(failures[code]);
    this.name = "AccessError";
  }
}

export function createAuthenticator(configuration: string | undefined) {
  const keys = new Map<string, Principal>();
  if (configuration) {
    let entries: unknown;
    try {
      entries = JSON.parse(configuration);
    } catch {
      // JSON parser diagnostics may echo credentials.
      throw new Error("Invalid BORGES_API_KEYS configuration");
    }
    const parsed = z.array(credential).nonempty().safeParse(entries);
    if (!parsed.success)
      throw new Error("Invalid BORGES_API_KEYS configuration");
    for (const { sha256, ...principal } of parsed.data) {
      if (keys.has(sha256)) throw new Error("Duplicate BORGES_API_KEYS digest");
      keys.set(sha256, principal);
    }
  }
  const records = Array.from(keys, ([digest, principal]) => ({
    digest: Buffer.from(digest, "hex"),
    principal,
  }));
  return (key: string | undefined): Principal => {
    if (!key || !/^[A-Za-z0-9_-]{32,128}$/.test(key)) {
      throw new AccessError("unauthenticated");
    }
    const digest = createHash("sha256").update(key).digest();
    for (const record of records) {
      if (timingSafeEqual(record.digest, digest)) return record.principal;
    }
    throw new AccessError("unauthenticated");
  };
}

export function requireRole(actor: Principal, minimum: "editor" | "admin") {
  if (actor.role !== "admin" && actor.role !== minimum) {
    throw new AccessError("forbidden");
  }
}

// The offline scripts provision fixed source IDs directly in the default tenant.
export function requireMaintenanceKey(env: NodeJS.ProcessEnv) {
  const actor = createAuthenticator(env.BORGES_API_KEYS)(env.BORGES_API_KEY);
  requireRole(actor, "admin");
  if (actor.tenantId !== "default") throw new AccessError("forbidden");
}

export interface Scope {
  tenantId: string;
  aclTags: string[];
}

export function authorizedScope(
  actor: Principal,
  input: Partial<Scope>,
): Scope {
  if (
    (input.tenantId !== undefined && input.tenantId !== actor.tenantId) ||
    input.aclTags?.some((tag) => !actor.aclTags.includes(tag))
  ) {
    throw new AccessError("forbidden");
  }
  return {
    tenantId: actor.tenantId,
    aclTags: [...new Set(input.aclTags ?? actor.aclTags)],
  };
}
