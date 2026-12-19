import {
  type RerankScore,
  type Reranker,
  RetrievalError,
  type RetrievalMode,
  type SearchHit,
} from "../retrieval/index.js";
import { AgentError } from "./errors.js";
import type { ModelAnswer } from "./prompt.js";
import type { AskRequest, AskResponse, Citation } from "./types.js";

const NO_EVIDENCE_ANSWER =
  "No supporting evidence was found in the selected sources, so this question cannot be answered.";
const LOW_RELEVANCE_ANSWER =
  "The retrieved evidence is below the relevance threshold, so this question cannot be answered.";
const UNVERIFIABLE_CITATIONS_ANSWER =
  "The proposed answer could not be verified against the retrieved chunks, so this question cannot be answered.";

export function createAnswerEvidence(threshold: number) {
  const citations = new Map<string, Citation>();
  const semanticMatches = new Set<string>();
  const rgHits = new Map<string, SearchHit>();

  function record(mode: RetrievalMode, hits: readonly SearchHit[]) {
    for (const hit of hits) {
      const { chunkId, sourceId, anchor } = hit;
      citations.set(chunkId, { chunkId, sourceId, anchor });
      if (mode === "rg") {
        rgHits.set(chunkId, hit);
      } else if (Number.isFinite(hit.score) && hit.score >= threshold) {
        // The same chunk may score differently across tool queries.
        semanticMatches.add(chunkId);
      }
    }
  }

  async function verify(
    answer: ModelAnswer | null,
    request: AskRequest,
    reranker: Reranker | undefined,
  ): Promise<AskResponse> {
    if (citations.size === 0) {
      return refuse(NO_EVIDENCE_ANSWER);
    }
    const rgMatches = await verifyRgHits(reranker, rgHits, request, threshold);
    if (semanticMatches.size === 0 && rgMatches.size === 0) {
      return refuse(LOW_RELEVANCE_ANSWER);
    }
    if (!answer) {
      return refuse(UNVERIFIABLE_CITATIONS_ANSWER);
    }
    const text = answer.answer.trim();
    if (answer.refused) {
      return refuse(text || NO_EVIDENCE_ANSWER);
    }

    const resolved: Citation[] = [];
    for (const chunkId of new Set(answer.citationChunkIds)) {
      const citation = citations.get(chunkId);
      if (!citation) continue;
      // A literal hit requires verification even if another tool found it.
      if (rgHits.has(chunkId) && !rgMatches.has(chunkId)) continue;
      resolved.push(citation);
    }
    const hasRelevantCitation = resolved.some(
      ({ chunkId }) => semanticMatches.has(chunkId) || rgMatches.has(chunkId),
    );
    if (!text || !hasRelevantCitation) {
      return refuse(UNVERIFIABLE_CITATIONS_ANSWER);
    }
    return { answer: text, citations: resolved, refused: false };
  }

  return { record, verify };
}

async function verifyRgHits(
  reranker: Reranker | undefined,
  hits: ReadonlyMap<string, SearchHit>,
  request: AskRequest,
  threshold: number,
): Promise<Set<string>> {
  const matches = new Set<string>();
  if (!reranker || hits.size === 0) {
    return matches;
  }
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
    const hit = entries[index];
    if (hit && Number.isFinite(score) && score >= threshold) {
      matches.add(hit.chunkId);
    }
  }
  return matches;
}

function refuse(answer: string): AskResponse {
  return { answer, citations: [], refused: true };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
