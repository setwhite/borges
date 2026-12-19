import { InvalidArgumentError, Option } from "commander";
import type {
  CreateSourceInput,
  ListDocumentsInput,
  SourceFilter,
  SubmitDocumentInput,
} from "../../ingestion/index.js";
import type { RetrievalMode, SearchRequest } from "../../retrieval/index.js";
import {
  MAX_TOP_K,
  MIN_TOP_K,
  buildSearchRequest,
  isValidTopK,
} from "../searchRequest.js";

export const PROGRAM = "borges";
const RETRIEVAL_MODES: readonly RetrievalMode[] = ["hybrid", "hyperedge", "rg"];

export type OutputFormat = "json" | "text";

interface FormatOptions {
  format: OutputFormat;
}

export interface ScopeOptions extends FormatOptions {
  tenantId?: string;
  aclTag?: string[];
}

export interface SourcesCreateOptions extends ScopeOptions {
  name?: string;
  extractHyperedge?: boolean;
}

export interface DocumentsListOptions extends ScopeOptions {
  sourceId?: string;
  includeInactive?: boolean;
}

export interface IngestOptions extends ScopeOptions {
  sourceId?: string;
  file?: string;
  title?: string;
  async?: boolean;
}

export interface JobsGetOptions extends FormatOptions {
  jobId?: string;
}

export interface WorkerOptions extends FormatOptions {
  once?: boolean;
}

export interface QueryOptions extends ScopeOptions {
  query?: string;
  sourceId?: string[];
}

export interface SearchOptions extends QueryOptions {
  mode: RetrievalMode;
  topK: number;
}

export interface DeleteOptions extends FormatOptions {
  yes: boolean;
}

export function formatOption(): Option {
  return new Option("--format <format>", "output format: json or text")
    .argParser(parseFormat)
    .default("json");
}

export function sourceFilter(
  tenantId: string | undefined,
  aclTag: readonly string[] | undefined,
): SourceFilter {
  return {
    ...(tenantId === undefined ? {} : { tenantId }),
    ...(aclTag === undefined ? {} : { aclTags: [...aclTag] }),
  };
}

// An omitted ACL inherits the service default. Only sources list passes an explicit empty filter.
function requestScope({ tenantId, aclTag }: ScopeOptions): SourceFilter {
  return sourceFilter(tenantId, aclTag?.length ? aclTag : undefined);
}

export function sourcesCreateInput(
  options: SourcesCreateOptions,
): CreateSourceInput {
  return {
    name: requireOption(options.name, "--name"),
    ...(options.extractHyperedge === true ? { extractHyperedge: true } : {}),
    ...requestScope(options),
  };
}

export function documentsListInput(
  options: DocumentsListOptions,
): ListDocumentsInput {
  return {
    sourceId: requireOption(options.sourceId, "--source-id"),
    ...(options.includeInactive === true ? { includeInactive: true } : {}),
    ...requestScope(options),
  };
}

export function submitDocumentInput(
  options: IngestOptions,
): SubmitDocumentInput {
  return {
    sourceId: requireOption(options.sourceId, "--source-id"),
    filePath: requireOption(options.file, "--file"),
    ...(options.title === undefined ? {} : { title: options.title }),
    ...requestScope(options),
  };
}

export function searchRequest(options: SearchOptions): SearchRequest {
  return buildSearchRequest({
    ...queryInput(options),
    mode: options.mode,
    topK: options.topK,
  });
}

export function queryInput(options: QueryOptions) {
  return {
    query: requireOption(options.query, "--query"),
    sourceIds: requireSourceIds(options.sourceId),
    ...requestScope(options),
  };
}

export function requireOption(value: string | undefined, name: string): string {
  if (value === undefined || value.trim().length === 0) {
    throw new InvalidArgumentError(`required option ${name} not specified`);
  }
  return value;
}

export function requireDocumentId(value: string | undefined): string {
  if (value === undefined || value.trim().length === 0) {
    throw new InvalidArgumentError("documentId must not be empty");
  }
  return value;
}

function requireSourceIds(values: readonly string[] | undefined): string[] {
  if (!values || values.length === 0) {
    throw new InvalidArgumentError("required option --source-id not specified");
  }
  return [...values];
}

export function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function parseFormat(value: string): OutputFormat {
  if (value === "json" || value === "text") {
    return value;
  }
  throw new InvalidArgumentError("format must be json or text");
}

export function parseMode(value: string): RetrievalMode {
  if (RETRIEVAL_MODES.includes(value as RetrievalMode)) {
    return value as RetrievalMode;
  }
  throw new InvalidArgumentError(
    `mode must be one of: ${RETRIEVAL_MODES.join(", ")}`,
  );
}

export function parseTopK(value: string): number {
  const parsed = Number(value);
  if (!isValidTopK(parsed)) {
    throw new InvalidArgumentError(
      `top-k must be an integer between ${MIN_TOP_K} and ${MAX_TOP_K}`,
    );
  }
  return parsed;
}
