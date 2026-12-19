import {
  type RerankScore,
  type Reranker,
  RetrievalError,
  type RetrievalMode,
  type SearchHit,
} from "../retrieval/index.js";
import { checkCitations } from "./citations.js";
import { AgentError } from "./errors.js";
import type { ModelAnswer } from "./prompt.js";
import type {
  AgentSearch,
  AgentVerification,
  AskRequest,
  AskResponse,
  Citation,
} from "./types.js";

const NO_EVIDENCE_ANSWER =
  "No supporting evidence was found in the selected sources, so this question cannot be answered.";
const LOW_RELEVANCE_ANSWER =
  "The retrieved evidence is below the relevance threshold, so this question cannot be answered.";
const UNVERIFIABLE_CITATIONS_ANSWER =
  "The proposed answer could not be verified against the retrieved chunks, so this question cannot be answered.";

export function createAnswerEvidence(threshold: number) {
  const citations = new Map<string, Citation>();
  const searches: AgentSearch[] = [];
  const rgHits = new Map<string, SearchHit>();

  function record(
    mode: RetrievalMode,
    hits: readonly SearchHit[],
    query: string,
  ) {
    const search: AgentSearch = { mode, query, hits: [] };
    for (const hit of hits) {
      const { chunkId, sourceId, documentId, anchor, score } = hit;
      citations.set(chunkId, { chunkId, sourceId, anchor });
      if (mode === "rg") rgHits.set(chunkId, hit);
      search.hits.push({
        chunkId,
        sourceId,
        documentId,
        ...(mode === "rg"
          ? {}
          : { semanticScore: Number.isFinite(score) ? score : null }),
      });
    }
    searches.push(search);
    return search;
  }

  async function verify(
    answer: ModelAnswer | null,
    request: AskRequest,
    reranker: Reranker | undefined,
    onVerification?: (value: AgentVerification) => void,
  ): Promise<AskResponse> {
    const text = answer?.answer.trim() ?? "";
    const verification = {
      proposal: answer
        ? {
            refused: answer.refused,
            hasText: text.length > 0,
            citationChunkIds: answer.citationChunkIds,
          }
        : null,
      rgScores: await scoreRgHits(reranker, rgHits, request),
    };
    const result = checkCitations(
      searches,
      verification,
      threshold,
      "cited-hit",
    );
    onVerification?.(verification);
    switch (result.reason) {
      case "no_hits":
        return refuse(NO_EVIDENCE_ANSWER);
      case "low_relevance":
        return refuse(LOW_RELEVANCE_ANSWER);
      case "model_refusal":
        return refuse(text || NO_EVIDENCE_ANSWER);
      case "answered":
        return {
          answer: text,
          refused: false,
          citations: result.citationChunkIds.map((id) => {
            const citation = citations.get(id);
            if (!citation)
              throw new Error("verified citation missing from search results");
            return citation;
          }),
        };
      default:
        return refuse(UNVERIFIABLE_CITATIONS_ANSWER);
    }
  }

  return { record, verify };
}

async function scoreRgHits(
  reranker: Reranker | undefined,
  hits: ReadonlyMap<string, SearchHit>,
  request: AskRequest,
): Promise<AgentVerification["rgScores"]> {
  const scores: AgentVerification["rgScores"] = [...hits.keys()].map(
    (chunkId) => ({ chunkId, score: null }),
  );
  if (!reranker || hits.size === 0) return scores;
  const { query, tenantId } = request;
  const entries = [...hits.values()];
  let results: RerankScore[];
  try {
    results = await reranker.rerank({
      mode: "rg",
      ...(tenantId !== undefined ? { tenantId } : {}),
      query,
      documents: entries.map((hit) => hit.content),
    });
  } catch (error) {
    if (
      error instanceof RetrievalError &&
      (error.code === "rerank_budget_exhausted" ||
        error.code === "rerank_timeout")
    )
      throw error;
    throw new AgentError(
      "rerank_failed",
      `rg evidence rerank failed: ${errorMessage(error)}`,
      { cause: error },
    );
  }
  for (const { index, score } of results) {
    const hit = scores[index];
    if (hit && Number.isFinite(score)) {
      hit.score = Math.max(hit.score ?? score, score);
    }
  }
  return scores;
}

function refuse(answer: string): AskResponse {
  return { answer, citations: [], refused: true };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
