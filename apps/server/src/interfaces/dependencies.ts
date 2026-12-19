import type { AgentService } from "../agent/index.js";
import type { IngestionService } from "../ingestion/index.js";
import type { RetrievalService } from "../retrieval/index.js";

export interface SessionServices<
  IngestionMethods extends keyof IngestionService = keyof IngestionService,
> {
  ingestion: Pick<IngestionService, IngestionMethods>;
  retrieval: RetrievalService;
  agent: AgentService;
}

type CatalogReads = "listSources" | "listDocuments" | "getChunk";

export type McpServices = SessionServices<CatalogReads>;

export type HttpServices = SessionServices<
  CatalogReads | "createSource" | "deleteDocument" | "getJob"
>;

export type CliServices = SessionServices<
  | CatalogReads
  | "createSource"
  | "deleteDocument"
  | "getJob"
  | "submitDocument"
  | "enqueueDocument"
  | "runNextJob"
>;
