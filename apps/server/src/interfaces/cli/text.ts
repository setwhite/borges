import type { AskResponse } from "../../agent/index.js";
import type { Anchor } from "../../contracts/evidence-ir.js";
import type {
  ChunkView,
  DocumentView,
  IngestionJobView,
  SourceView,
} from "../../ingestion/index.js";
import type { SearchHit } from "../../retrieval/index.js";
import type { CliFailure } from "./failures.js";

export function renderSource(source: SourceView): string {
  return sourceLine(source);
}

export function renderSources(sources: readonly SourceView[]): string {
  if (sources.length === 0) {
    return "No sources.";
  }
  return sources.map(sourceLine).join("\n");
}

export function renderDocuments(documents: readonly DocumentView[]): string {
  if (documents.length === 0) {
    return "No documents.";
  }
  return documents.map(documentLine).join("\n");
}

export function renderDeletion(documentId: string): string {
  return `Deleted document ${documentId}.`;
}

export function renderNoPendingJobs(): string {
  return "No pending jobs.";
}

export function renderJob(job: IngestionJobView): string {
  const lines = [
    `job ${job.jobId}  status=${job.status}  source=${job.sourceId}  document=${job.documentId ?? "-"}`,
  ];
  if (job.errorCode) {
    lines.push(`error ${job.errorCode}: ${job.errorMessage ?? ""}`.trim());
  }
  return lines.join("\n");
}

export function renderChunk(chunk: ChunkView): string {
  return [
    `${chunk.title}  v${chunk.version}  [${formatAnchor(chunk.anchor)}]`,
    `chunk=${chunk.chunkId}  document=${chunk.documentId}  source=${chunk.sourceId}`,
    "",
    chunk.content,
  ].join("\n");
}

export function renderHits(hits: readonly SearchHit[]): string {
  if (hits.length === 0) {
    return "No hits.";
  }
  return hits
    .map((hit, index) => {
      const header = `${index + 1}. [${formatAnchor(hit.anchor)}] score=${hit.score.toFixed(3)} chunk=${hit.chunkId}`;
      const body = hit.content
        .split("\n")
        .map((line) => `   ${line}`)
        .join("\n");
      return `${header}\n${body}`;
    })
    .join("\n\n");
}

export function renderAsk(response: AskResponse): string {
  const lines = [response.answer];
  if (response.refused) {
    lines.push("", "Refused: no verifiable citations.");
    return lines.join("\n");
  }
  lines.push("", "Citations:");
  for (const citation of response.citations) {
    lines.push(
      `- ${citation.chunkId}  source=${citation.sourceId}  ${formatAnchor(citation.anchor)}`,
    );
  }
  return lines.join("\n");
}

export function renderError(failure: CliFailure): string {
  const { error } = failure;
  const lines = [`error: ${error.code}: ${error.message}`];
  if (error.hint !== undefined) {
    lines.push(`hint: ${error.hint}`);
  }
  if (error.retry_argv !== undefined) {
    lines.push(`retry: ${error.retry_argv.join(" ")}`);
  }
  return `${lines.join("\n")}\n`;
}

function sourceLine(source: SourceView): string {
  return `${source.sourceId}  ${source.name}  tenant=${source.tenantId}  acl=[${source.aclTags.join(", ")}]`;
}

function documentLine(document: DocumentView): string {
  return `${document.documentId}  ${document.title}  v${document.version}  ${document.isActive ? "active" : "inactive"}  ${document.parserEngine}`;
}

function formatAnchor(anchor: Anchor): string {
  switch (anchor.kind) {
    case "page":
      return `page ${anchor.pageNumber}${anchor.sectionPath.length > 0 ? ` (${anchor.sectionPath.join(" > ")})` : ""}`;
    case "time":
      return `${formatMilliseconds(anchor.startMs)}-${formatMilliseconds(anchor.endMs)}${anchor.speaker ? ` ${anchor.speaker}` : ""}`;
    case "line":
      return `${anchor.filePath}:${anchor.startLine}-${anchor.endLine}`;
  }
}

function formatMilliseconds(value: number): string {
  const minutes = Math.floor(value / 60_000);
  const seconds = Math.floor((value % 60_000) / 1000);
  const milliseconds = value % 1000;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(milliseconds).padStart(3, "0")}`;
}
