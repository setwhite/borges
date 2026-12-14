import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

export const EMBEDDING_DIMENSIONS = 1536;

const embeddingSchema = z
  .object({
    endpointHash: z.string().regex(/^[a-f0-9]{64}$/),
    model: z.string().min(1),
    revision: z.string().min(1),
    dimensions: z.literal(EMBEDDING_DIMENSIONS),
  })
  .strict();

export const indexProfileSchema = z
  .object({
    version: z.literal(1),
    embedding: embeddingSchema,
    chunkerVersion: z.number().int().positive(),
    maxChars: z.number().int().positive(),
    extractHyperedge: z.boolean(),
  })
  .strict();

export type EmbeddingIdentity = z.infer<typeof embeddingSchema>;
export type IndexProfile = z.infer<typeof indexProfileSchema>;

export function embeddingIdentity(config: {
  baseUrl: string;
  model: string;
  revision?: string | undefined;
}): EmbeddingIdentity {
  const url = new URL(config.baseUrl);
  const endpoint = url.origin + url.pathname.replace(/\/+$/, "");
  return embeddingSchema.parse({
    endpointHash: digest(endpoint),
    model: config.model,
    revision: config.revision ?? "1",
    dimensions: EMBEDDING_DIMENSIONS,
  });
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function profileFingerprint(profile: IndexProfile): string {
  // Schema order is stable even when PostgreSQL reorders JSONB keys.
  return digest(JSON.stringify(indexProfileSchema.parse(profile)));
}

export type IndexProfileErrorCode =
  | "index_profile_unknown"
  | "index_profile_mismatch";

export class IndexProfileError extends Error {
  constructor(readonly code: IndexProfileErrorCode) {
    super(
      code === "index_profile_unknown"
        ? "Index configuration is unknown. Rebuild in a separate source."
        : "Index configuration does not match. Restore the original configuration or rebuild in a separate source.",
    );
    this.name = "IndexProfileError";
  }
}

export function requireCompatibleIndex(
  stored: unknown,
  expected: IndexProfile | EmbeddingIdentity,
): void {
  const parsed = indexProfileSchema.safeParse(stored);
  if (!parsed.success) {
    throw new IndexProfileError("index_profile_unknown");
  }
  const actual = "embedding" in expected ? parsed.data : parsed.data.embedding;
  if (!isDeepStrictEqual(actual, expected)) {
    throw new IndexProfileError("index_profile_mismatch");
  }
}
