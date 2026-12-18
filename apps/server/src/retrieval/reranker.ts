import { z } from "zod";
import {
  RetrievalError,
  type RetrievalMode,
  toRetrievalError,
} from "./errors.js";
import type { SearchHit } from "./hit.js";
import {
  type RerankControls,
  type RerankUsage,
  createRerankPolicy,
  rerankSettings,
} from "./rerank-policy.js";

export interface RerankInput {
  tenantId?: string;
  mode: RetrievalMode;
  query: string;
  documents: string[];
}

export interface RerankScore {
  index: number;
  score: number;
}

export interface Reranker {
  readonly maxCandidates?: number | null;
  rerank(input: RerankInput): Promise<RerankScore[]>;
}

export interface OpenAiRerankConfig extends RerankControls {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const tokenCount = z.number().int().nonnegative();
const RerankResponseSchema = z.object({
  usage: z.object({ total_tokens: tokenCount }).optional().catch(undefined),
  meta: z
    .object({
      tokens: z.object({ input_tokens: tokenCount, output_tokens: tokenCount }),
    })
    .optional()
    .catch(undefined),
  results: z
    .array(
      z.object({
        index: z.number().int().nonnegative(),
        relevance_score: z.number(),
      }),
    )
    .min(1),
});

export function createOpenAiReranker(config: OpenAiRerankConfig) {
  const policy = createRerankPolicy(config);
  const endpoint = resolveRerankEndpoint(config.baseUrl);
  const timeoutMs = config.timeoutMs ?? 30_000;
  const fetchImpl = config.fetchImpl ?? fetch;
  return {
    maxCandidates: config.maxCandidates ?? null,
    get usage() {
      return policy.usage;
    },
    rerank: async (input: RerankInput) => {
      if (input.documents.length === 0) {
        return [];
      }
      const body = JSON.stringify({
        model: config.model,
        query: input.query,
        documents: input.documents,
        top_n: input.documents.length,
      });
      return policy.run(input, endpoint, body, async () => {
        const response = await request(
          () =>
            fetchImpl(endpoint, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: `Bearer ${config.apiKey}`,
              },
              body,
              signal: AbortSignal.timeout(timeoutMs),
            }),
          input.mode,
        );
        if (!response.ok) {
          throw new RetrievalError(
            "rerank_failed",
            input.mode,
            `rerank request failed with status ${response.status}${await responseDetail(response)}`,
          );
        }
        const payload = await request(() => response.json(), input.mode);
        const parsed = RerankResponseSchema.safeParse(payload);
        if (!parsed.success) {
          throw new RetrievalError(
            "rerank_failed",
            input.mode,
            `rerank response has an invalid shape: ${parsed.error.message}`,
          );
        }
        for (const result of parsed.data.results) {
          if (result.index >= input.documents.length) {
            throw new RetrievalError(
              "rerank_failed",
              input.mode,
              `rerank response index out of range: ${result.index}`,
            );
          }
        }
        const tokens = parsed.data.meta?.tokens;
        return {
          tokens:
            parsed.data.usage?.total_tokens ??
            (tokens ? tokens.input_tokens + tokens.output_tokens : undefined),
          scores: parsed.data.results.map((result) => ({
            index: result.index,
            score: result.relevance_score,
          })),
        };
      });
    },
  };
}

export function createDefaultReranker(
  env: NodeJS.ProcessEnv = process.env,
  onUsage?: (usage: RerankUsage) => void,
) {
  const settings = rerankSettings(env);
  if (settings.mode === "off") return null;
  const baseUrl = env.RERANK_BASE_URL;
  const apiKey = env.RERANK_API_KEY;
  const model = env.RERANK_MODEL;
  if (!baseUrl || !apiKey || !model) {
    throw new Error(
      "RERANK_BASE_URL, RERANK_API_KEY and RERANK_MODEL are required",
    );
  }
  return createOpenAiReranker({
    ...settings,
    ...(onUsage ? { onUsage } : {}),
    baseUrl,
    apiKey,
    model,
    timeoutMs: timeoutFromEnv(env.RERANK_TIMEOUT_MS, 30_000),
  });
}

interface RerankCandidatesInput {
  reranker: Reranker | null;
  tenantId: string;
  mode: RetrievalMode;
  query: string;
  candidates: SearchHit[];
  topK: number;
}

export async function rerankCandidates(
  input: RerankCandidatesInput,
): Promise<SearchHit[]> {
  if (input.candidates.length === 0) {
    return [];
  }
  if (!input.reranker) return input.candidates.slice(0, input.topK);
  const limit = input.reranker.maxCandidates;
  const candidates =
    limit == null
      ? input.candidates
      : input.candidates.slice(0, Math.max(input.topK, limit));
  let scores: RerankScore[];
  try {
    scores = await input.reranker.rerank({
      mode: input.mode,
      query: input.query,
      tenantId: input.tenantId,
      documents: candidates.map((candidate) => candidate.content),
    });
  } catch (error) {
    throw toRetrievalError(error, "rerank_failed", input.mode);
  }
  if (scores.length === 0) {
    throw new RetrievalError(
      "rerank_failed",
      input.mode,
      "rerank returned no scores for the candidate set",
    );
  }
  return scores
    .flatMap((score) => {
      const candidate = candidates[score.index];
      return candidate ? [{ candidate, score }] : [];
    })
    .sort(
      (left, right) =>
        right.score.score - left.score.score ||
        left.score.index - right.score.index,
    )
    .slice(0, input.topK)
    .map(({ candidate, score }) => ({ ...candidate, score: score.score }));
}

async function request<T>(
  call: () => Promise<T>,
  mode: RetrievalMode,
): Promise<T> {
  try {
    return await call();
  } catch (error) {
    const timedOut =
      error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError");
    throw new RetrievalError(
      timedOut ? "rerank_timeout" : "rerank_failed",
      mode,
      `rerank request failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

function resolveRerankEndpoint(baseUrl: string): string {
  const trimmed = trimTrailingSlash(baseUrl);
  return /\/reranks?$/.test(trimmed) ? trimmed : `${trimmed}/rerank`;
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

async function responseDetail(response: Response): Promise<string> {
  try {
    const body = await response.text();
    return body ? `: ${body.slice(0, 500)}` : "";
  } catch {
    return "";
  }
}

function timeoutFromEnv(value: string | undefined, fallback: number): number {
  if (!value) {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`invalid timeout value: ${value}`);
  }
  return parsed;
}
