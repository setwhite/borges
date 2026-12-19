import type { AskRequest } from "../../agent/index.js";
import type {
  CreateSourceInput,
  GetChunkInput,
  ListDocumentsInput,
  SourceFilter,
} from "../../ingestion/index.js";
import type { SearchRequest } from "../../retrieval/index.js";
import { type OutputFormat, PROGRAM } from "./options.js";

// ADR-0005: rebuild retries only from validated inputs. Never replay raw argv or local file paths.
function scopeArgv(scope: SourceFilter): string[] {
  return [
    ...(scope.tenantId === undefined ? [] : ["--tenant-id", scope.tenantId]),
    ...(scope.aclTags ?? []).flatMap((tag) => ["--acl-tag", tag]),
  ];
}

export function sourcesList(
  filter: SourceFilter,
  format: OutputFormat,
): string[] {
  return withFormat([PROGRAM, "sources", "list", ...scopeArgv(filter)], format);
}

export function sourcesCreate(
  input: CreateSourceInput,
  format: OutputFormat,
): string[] {
  return withFormat(
    [
      PROGRAM,
      "sources",
      "create",
      "--name",
      input.name,
      ...(input.extractHyperedge === true ? ["--extract-hyperedge"] : []),
      ...scopeArgv(input),
    ],
    format,
  );
}

export function documentsList(
  input: ListDocumentsInput,
  format: OutputFormat,
): string[] {
  return withFormat(
    [
      PROGRAM,
      "documents",
      "list",
      "--source-id",
      input.sourceId,
      ...(input.includeInactive === true ? ["--include-inactive"] : []),
      ...scopeArgv(input),
    ],
    format,
  );
}

export function chunksGet(
  input: GetChunkInput,
  format: OutputFormat,
): string[] {
  return withFormat(
    [
      PROGRAM,
      "chunks",
      "get",
      "--chunk-id",
      input.chunkId,
      ...scopeArgv(input),
    ],
    format,
  );
}

export function search(request: SearchRequest, format: OutputFormat): string[] {
  return withFormat(
    [
      PROGRAM,
      "search",
      "--query",
      request.query,
      ...request.sourceIds.flatMap((sourceId) => ["--source-id", sourceId]),
      "--mode",
      request.mode,
      "--top-k",
      String(request.topK),
      ...scopeArgv(request),
    ],
    format,
  );
}

export function ask(request: AskRequest, format: OutputFormat): string[] {
  return withFormat(
    [
      PROGRAM,
      "ask",
      "--query",
      request.query,
      ...request.sourceIds.flatMap((sourceId) => ["--source-id", sourceId]),
      ...scopeArgv(request),
    ],
    format,
  );
}

export function jobsGet(jobId: string, format: OutputFormat): string[] {
  return withFormat([PROGRAM, "jobs", "get", "--job-id", jobId], format);
}

export function worker(once: boolean, format: OutputFormat): string[] {
  return withFormat([PROGRAM, "worker", ...(once ? ["--once"] : [])], format);
}

export function deleteDocument(
  documentId: string,
  format: OutputFormat,
): string[] {
  return withFormat([PROGRAM, "delete", documentId, "--yes"], format);
}

function withFormat(argv: string[], format: OutputFormat): string[] {
  return format === "text" ? [...argv, "--format", "text"] : argv;
}
