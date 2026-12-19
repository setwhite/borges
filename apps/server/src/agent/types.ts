import type { Anchor } from "../contracts/evidence-ir.js";
import type { RetrievalMode, SearchHit } from "../retrieval/index.js";

export interface Citation {
  chunkId: string;
  sourceId: string;
  anchor: Anchor;
}

export interface AskRequest {
  query: string;
  sourceIds: string[];
  tenantId?: string;
  aclTags?: string[];
}

export interface AskResponse {
  answer: string;
  citations: Citation[];
  refused: boolean;
}

export interface AgentSearch {
  mode: RetrievalMode;
  query: string;
  hits: (Pick<SearchHit, "chunkId" | "documentId" | "sourceId"> & {
    semanticScore?: number | null | undefined;
  })[];
}

export interface AgentVerification {
  proposal: {
    refused: boolean;
    hasText: boolean;
    citationChunkIds: string[];
  } | null;
  rgScores: { chunkId: string; score: number | null }[];
}

export interface AgentService {
  ask(
    request: AskRequest,
    onSearch?: (search: AgentSearch) => void,
    onVerification?: (verification: AgentVerification) => void,
  ): Promise<AskResponse>;
}
