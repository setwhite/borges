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

export type McpServices = SessionServices<"listSources" | "listDocuments">;

export type HttpServices = SessionServices<
  "listSources" | "listDocuments" | "createSource" | "deleteDocument" | "getJob"
>;

export type CliServices = SessionServices<
  | "listSources"
  | "listDocuments"
  | "createSource"
  | "deleteDocument"
  | "getJob"
  | "submitDocument"
  | "enqueueDocument"
  | "runNextJob"
>;
