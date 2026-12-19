import type { AgentSearch, AgentVerification } from "./types.js";

type Refusal =
  | "no_hits"
  | "low_relevance"
  | "invalid_reply"
  | "model_refusal"
  | "empty_answer"
  | "no_valid_citation"
  | "no_relevant_citation";

type Decision =
  | { reason: Refusal; citationChunkIds: [] }
  | { reason: "answered"; citationChunkIds: string[] };

function refuse(reason: Refusal): Decision {
  return { reason, citationChunkIds: [] };
}

// Both live verification and offline replay use the original tool scores.
// Never substitute the independent evaluation search or raw rg match scores.
export function checkCitations(
  searches: readonly Pick<AgentSearch, "mode" | "hits">[],
  { proposal, rgScores }: AgentVerification,
  threshold: number,
  rule: "cited-hit" | "any-hit",
): Decision {
  const seen = new Set<string>();
  const relevant = new Set<string>();
  const literal = new Set<string>();
  const verified = new Set<string>();
  for (const { mode, hits } of searches) {
    for (const { chunkId, semanticScore } of hits) {
      seen.add(chunkId);
      if (mode === "rg") {
        literal.add(chunkId);
      } else if (semanticScore === undefined) {
        throw new Error("missing semantic score");
      } else if (semanticScore !== null && semanticScore >= threshold) {
        relevant.add(chunkId);
      }
    }
  }
  const pending = new Set(literal);
  for (const { chunkId, score } of rgScores) {
    if (!pending.delete(chunkId))
      throw new Error("unexpected or duplicate rg score");
    if (score !== null && score >= threshold) verified.add(chunkId);
  }
  if (pending.size) throw new Error("missing rg score");
  if (!seen.size) return refuse("no_hits");
  // The old global maximum started at zero.
  if (
    !relevant.size &&
    !verified.size &&
    !(rule === "any-hit" && threshold === 0)
  ) {
    return refuse("low_relevance");
  }
  if (!proposal) return refuse("invalid_reply");
  if (proposal.refused) return refuse("model_refusal");
  if (!proposal.hasText) return refuse("empty_answer");

  // A literal hit must pass verification even if another tool found it too.
  const citationChunkIds = [...new Set(proposal.citationChunkIds)].filter(
    (id) => seen.has(id) && (!literal.has(id) || verified.has(id)),
  );
  if (!citationChunkIds.length) return refuse("no_valid_citation");
  if (
    rule === "cited-hit" &&
    !citationChunkIds.some((id) => relevant.has(id) || verified.has(id))
  ) {
    return refuse("no_relevant_citation");
  }
  return { reason: "answered", citationChunkIds };
}
