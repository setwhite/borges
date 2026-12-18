import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { RetrievalError } from "./errors.js";
import type { RerankInput, RerankScore } from "./reranker.js";

export function rerankSettings(env: NodeJS.ProcessEnv) {
  const mode = env.RERANK_MODE?.trim() || "always";
  if (mode !== "always" && mode !== "off") {
    throw new Error("RERANK_MODE must be always or off");
  }
  return {
    mode,
    maxCandidates: limit(env, "RERANK_MAX_CANDIDATES", 1),
    maxRequests: limit(env, "RERANK_MAX_REQUESTS", 0),
    cacheDir: env.RERANK_CACHE_DIR?.trim() || null,
  } as const;
}

function limit(env: NodeJS.ProcessEnv, key: string, minimum: number) {
  const value = env[key]?.trim();
  if (!value) return null;
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < minimum) {
    throw new Error(`${key} must be an integer >= ${minimum}`);
  }
  return n;
}

export interface RerankUsage {
  requests: number;
  documents: number;
  reportedTokens: number;
  unreportedRequests: number;
  cacheHits: number;
}

export interface RerankControls {
  maxCandidates?: number | null;
  maxRequests?: number | null;
  cacheDir?: string | null;
  onUsage?: (usage: RerankUsage) => void;
}

const cachedScores = z.array(
  z.object({
    index: z.number().int().nonnegative(),
    score: z.number().finite(),
  }),
);

async function readScores(file: string, size: number) {
  let data: string;
  try {
    data = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const scores = cachedScores.parse(JSON.parse(data));
  if (!complete(scores, size)) throw new Error("Invalid rerank cache indices");
  return scores;
}

function complete(scores: RerankScore[], size: number) {
  return (
    scores.length === size &&
    scores.every(({ index }) => index < size) &&
    new Set(scores.map(({ index }) => index)).size === size
  );
}

export function createRerankPolicy(controls: RerankControls) {
  const usage: RerankUsage = {
    requests: 0,
    documents: 0,
    reportedTokens: 0,
    unreportedRequests: 0,
    cacheHits: 0,
  };
  return {
    get usage() {
      return { ...usage };
    },
    async run(
      input: RerankInput,
      endpoint: string,
      body: string,
      send: () => Promise<{
        scores: RerankScore[];
        tokens: number | undefined;
      }>,
    ) {
      const { cacheDir, maxRequests } = controls;
      let file: string | undefined;
      if (cacheDir) {
        // Hash the exact wire payload, including ordered documents, but never credentials.
        const key = createHash("sha256")
          .update(JSON.stringify(["v1", input.tenantId ?? "default", endpoint]))
          .update(body)
          .digest("hex");
        file = path.join(cacheDir, `${key}.json`);
        const cached = await readScores(file, input.documents.length);
        if (cached) {
          usage.cacheHits++;
          controls.onUsage?.({ ...usage });
          return cached;
        }
      }
      // Reserve synchronously before dispatch, including failed or timed-out attempts.
      if (maxRequests != null && usage.requests >= maxRequests) {
        throw new RetrievalError(
          "rerank_budget_exhausted",
          input.mode,
          "RERANK_MAX_REQUESTS exhausted; no rerank request sent",
        );
      }
      usage.requests++;
      usage.documents += input.documents.length;
      usage.unreportedRequests++;
      try {
        const { scores, tokens } = await send();
        if (tokens !== undefined) {
          usage.reportedTokens += tokens;
          usage.unreportedRequests--;
        }
        if (file && complete(scores, input.documents.length)) {
          await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
          const tmp = `${file}.${randomUUID()}.tmp`;
          await writeFile(tmp, JSON.stringify(scores), {
            flag: "wx",
            mode: 0o600,
          });
          await rename(tmp, file);
        }
        return scores;
      } finally {
        controls.onUsage?.({ ...usage });
      }
    },
  };
}
