import { Command, CommanderError, InvalidArgumentError } from "commander";
import type { AskRequest } from "../../agent/index.js";
import type {
  CreateSourceInput,
  IngestionJobView,
  ListDocumentsInput,
  SourceFilter,
  SubmitDocumentInput,
} from "../../ingestion/index.js";
import type { RetrievalMode, SearchRequest } from "../../retrieval/index.js";
import type { InterfaceDependencies } from "../dependencies.js";
import {
  DEFAULT_TOP_K,
  MAX_TOP_K,
  MIN_TOP_K,
  buildSearchRequest,
  isValidTopK,
} from "../searchRequest.js";
import {
  CliConfirmationRequired,
  type CliFailure,
  CliJobNotFound,
  EXIT_CODES,
  failureFromError,
  usageFailure,
} from "./failures.js";
import {
  renderAsk,
  renderDeletion,
  renderDocuments,
  renderError,
  renderHits,
  renderJob,
  renderNoPendingJobs,
  renderSource,
  renderSources,
} from "./text.js";

const PROGRAM = "borges";
const RETRIEVAL_MODES: readonly RetrievalMode[] = ["hybrid", "hyperedge", "rg"];
export const WORKER_IDLE_BACKOFF = {
  initialMs: 250,
  maxMs: 5_000,
} as const;

export type OutputFormat = "json" | "text";

export interface CliIO {
  stdout(text: string): void;
  stderr(text: string): void;
  /** Stops long-running commands such as `worker` without aborting the job in flight. */
  signal?: AbortSignal;
}

export interface Cli {
  run(argv: string[]): Promise<number>;
}

interface RunContext {
  format: OutputFormat;
  retryArgv: string[] | null;
  signal: AbortSignal | undefined;
}

interface FormatOptions {
  format: OutputFormat;
}

interface SourcesListOptions extends FormatOptions {
  tenantId?: string;
  aclTag?: string[];
}

interface SourcesCreateOptions extends FormatOptions {
  name: string;
  extractHyperedge?: boolean;
  tenantId?: string;
  aclTag?: string[];
}

interface DocumentsListOptions extends FormatOptions {
  sourceId: string;
  includeInactive?: boolean;
  tenantId?: string;
  aclTag?: string[];
}

interface IngestOptions extends FormatOptions {
  sourceId: string;
  file: string;
  title?: string;
  tenantId?: string;
  aclTag?: string[];
  async?: boolean;
}

interface JobsGetOptions extends FormatOptions {
  jobId: string;
}

interface WorkerOptions extends FormatOptions {
  once?: boolean;
}

interface SearchOptions extends FormatOptions {
  query: string;
  sourceId?: string[];
  mode: RetrievalMode;
  topK: number;
  tenantId?: string;
  aclTag?: string[];
}

interface AskOptions extends FormatOptions {
  query: string;
  sourceId?: string[];
  tenantId?: string;
  aclTag?: string[];
}

interface DeleteOptions extends FormatOptions {
  yes: boolean;
}

export function createCli(
  deps: InterfaceDependencies,
  io: Partial<CliIO> = {},
): Cli {
  const writeOut = io.stdout ?? ((text: string) => process.stdout.write(text));
  const writeErr = io.stderr ?? ((text: string) => process.stderr.write(text));
  return {
    run: async (argv) => {
      const context: RunContext = {
        format: "json",
        retryArgv: null,
        signal: io.signal,
      };
      const program = buildProgram(deps, writeOut, writeErr, context);
      try {
        await program.parseAsync(argv, { from: "user" });
        return EXIT_CODES.success;
      } catch (error) {
        if (isSuccessfulExit(error)) {
          return EXIT_CODES.success;
        }
        const failure = toFailure(error, program, argv, context.retryArgv);
        writeErr(renderFailure(failure, context.format));
        return failure.exitCode;
      }
    },
  };
}

function buildProgram(
  deps: InterfaceDependencies,
  write: (text: string) => void,
  writeErr: (text: string) => void,
  context: RunContext,
): Command {
  const program = new Command();
  program
    .name(PROGRAM)
    .description("Agent-first knowledge base CLI")
    .version("0.1.0")
    .exitOverride()
    .showHelpAfterError(false)
    .configureOutput({
      writeOut: (text) => write(text),
      writeErr: () => {},
    });

  const sourcesCommand = program
    .command("sources")
    .description("Inspect knowledge base sources");

  sourcesCommand
    .command("list")
    .description("List visible sources")
    .option("--tenant-id <tenantId>", "tenant scope")
    .option("--acl-tag <aclTag>", "ACL tag filter", collect, [])
    .option(
      "--format <format>",
      "output format: json or text",
      parseFormat,
      "json",
    )
    .action(async (options: SourcesListOptions) => {
      context.format = options.format;
      const filter = sourceFilter(options.tenantId, options.aclTag);
      context.retryArgv = sourcesRetryArgv(filter, options.format);
      const sources = await deps.ingestion.listSources(filter);
      emit(write, options.format, sources, () => renderSources(sources));
    });

  sourcesCommand
    .command("create")
    .description("Create a knowledge base source")
    .option("--name <name>", "source name")
    .option("--extract-hyperedge", "extract hyperedges from documents", false)
    .option("--tenant-id <tenantId>", "tenant scope")
    .option("--acl-tag <aclTag>", "ACL tag", collect, [])
    .option(
      "--format <format>",
      "output format: json or text",
      parseFormat,
      "json",
    )
    .action(async (options: SourcesCreateOptions) => {
      context.format = options.format;
      const input = sourcesCreateInput(options);
      context.retryArgv = sourcesCreateRetryArgv(input, options.format);
      const source = await deps.ingestion.createSource(input);
      emit(write, options.format, source, () => renderSource(source));
    });

  const documentsCommand = program
    .command("documents")
    .description("Inspect ingested documents");

  documentsCommand
    .command("list")
    .description("List documents in a source")
    .option("--source-id <sourceId>", "source id")
    .option("--include-inactive", "include superseded versions", false)
    .option("--tenant-id <tenantId>", "tenant scope")
    .option("--acl-tag <aclTag>", "ACL tag filter", collect, [])
    .option(
      "--format <format>",
      "output format: json or text",
      parseFormat,
      "json",
    )
    .action(async (options: DocumentsListOptions) => {
      context.format = options.format;
      const input = documentsListInput(options);
      context.retryArgv = documentsListRetryArgv(input, options.format);
      const listed = await deps.ingestion.listDocuments(input);
      emit(write, options.format, listed, () => renderDocuments(listed));
    });

  program
    .command("ingest")
    .description("Submit a document to a source")
    .option("--source-id <sourceId>", "target source id")
    .option("--file <filePath>", "path of the file to ingest")
    .option("--title <title>", "document title override")
    .option("--tenant-id <tenantId>", "tenant scope")
    .option("--acl-tag <aclTag>", "ACL tag override", collect, [])
    .option("--async", "queue the job instead of waiting for it", false)
    .option(
      "--format <format>",
      "output format: json or text",
      parseFormat,
      "json",
    )
    .action(async (options: IngestOptions) => {
      context.format = options.format;
      // No retry_argv: --file carries an absolute path, which ADR-0005 keeps out of errors.
      const input = submitDocumentInput(options);
      const job =
        options.async === true
          ? await deps.ingestion.enqueueDocument(input)
          : await deps.ingestion.submitDocument(input);
      emit(write, options.format, job, () => renderJob(job));
    });

  const jobsCommand = program
    .command("jobs")
    .description("Inspect ingestion jobs");

  jobsCommand
    .command("get")
    .description("Show an ingestion job")
    .option("--job-id <jobId>", "job id")
    .option(
      "--format <format>",
      "output format: json or text",
      parseFormat,
      "json",
    )
    .action(async (options: JobsGetOptions) => {
      context.format = options.format;
      const jobId = requireOption(options.jobId, "--job-id");
      context.retryArgv = jobsGetRetryArgv(jobId, options.format);
      const job = await deps.ingestion.getJob(jobId);
      if (job === null) {
        throw new CliJobNotFound(jobId);
      }
      emit(write, options.format, job, () => renderJob(job));
    });

  program
    .command("worker")
    .description("Process queued ingestion jobs")
    .option("--once", "process at most one queued job and exit", false)
    .option(
      "--format <format>",
      "output format: json or text",
      parseFormat,
      "json",
    )
    .action(async (options: WorkerOptions) => {
      context.format = options.format;
      context.retryArgv = workerRetryArgv(
        options.once === true,
        options.format,
      );
      if (options.once === true) {
        // A FAILED job is a job result, not a CLI failure: it stays on stdout.
        const job = await deps.ingestion.runNextJob();
        if (job !== null) {
          reportJobFailure(writeErr, job);
        }
        emit(write, options.format, job, () => renderJobOrIdle(job));
        return;
      }
      await runWorker(deps, { write, writeErr }, context);
    });

  program
    .command("search")
    .description("Search chunks across retrieval modes")
    .option("--query <query>", "search query")
    .option("--source-id <sourceId>", "source id to search", collect, [])
    .option(
      "--mode <mode>",
      "retrieval mode: hybrid, hyperedge or rg",
      parseMode,
      "hybrid",
    )
    .option(
      "--top-k <topK>",
      "maximum hits to return",
      parseTopK,
      DEFAULT_TOP_K,
    )
    .option("--tenant-id <tenantId>", "tenant scope")
    .option("--acl-tag <aclTag>", "ACL tag filter", collect, [])
    .option(
      "--format <format>",
      "output format: json or text",
      parseFormat,
      "json",
    )
    .action(async (options: SearchOptions) => {
      context.format = options.format;
      const request = searchRequest(options);
      context.retryArgv = searchRetryArgv(request, options.format);
      const hits = await deps.retrieval.search(request);
      emit(write, options.format, hits, () => renderHits(hits));
    });

  program
    .command("ask")
    .description("Answer a question with verified citations")
    .option("--query <query>", "question to answer")
    .option("--source-id <sourceId>", "source id to search", collect, [])
    .option("--tenant-id <tenantId>", "tenant scope")
    .option("--acl-tag <aclTag>", "ACL tag filter", collect, [])
    .option(
      "--format <format>",
      "output format: json or text",
      parseFormat,
      "json",
    )
    .action(async (options: AskOptions) => {
      context.format = options.format;
      const request = askRequest(options);
      context.retryArgv = askRetryArgv(request, options.format);
      const response = await deps.agent.ask(request);
      emit(write, options.format, response, () => renderAsk(response));
    });

  program
    .command("delete")
    .description("Delete a document and its chunks")
    .argument("<documentId>", "document id to delete")
    .option("-y, --yes", "confirm the destructive change", false)
    .option(
      "--format <format>",
      "output format: json or text",
      parseFormat,
      "json",
    )
    .action(async (documentId: string, options: DeleteOptions) => {
      context.format = options.format;
      const id = requireDocumentId(documentId);
      const retryArgv = deleteRetryArgv(id, options.format);
      if (!options.yes) {
        throw new CliConfirmationRequired(retryArgv);
      }
      context.retryArgv = retryArgv;
      await deps.ingestion.deleteDocument(id);
      emit(write, options.format, { documentId: id, deleted: true }, () =>
        renderDeletion(id),
      );
    });

  return program;
}

function emit(
  write: (text: string) => void,
  format: OutputFormat,
  data: unknown,
  renderText: () => string,
): void {
  if (format === "text") {
    write(`${renderText()}\n`);
    return;
  }
  write(`${JSON.stringify({ ok: true, data }, null, 2)}\n`);
}

function renderJobOrIdle(job: IngestionJobView | null): string {
  return job === null ? renderNoPendingJobs() : renderJob(job);
}

function reportJobFailure(
  writeErr: (text: string) => void,
  job: IngestionJobView,
): void {
  if (job.status !== "FAILED") {
    return;
  }
  writeErr(`job ${job.jobId} failed: ${job.errorCode ?? "ingestion_failed"}\n`);
}

interface WorkerWriters {
  write(text: string): void;
  writeErr(text: string): void;
}

interface WorkerStop {
  signal: AbortSignal;
  release(): void;
}

async function runWorker(
  deps: InterfaceDependencies,
  writers: WorkerWriters,
  context: RunContext,
): Promise<void> {
  const stop = workerStopSignal(context.signal);
  let idleMs: number = WORKER_IDLE_BACKOFF.initialMs;
  try {
    while (!stop.signal.aborted) {
      const job = await deps.ingestion.runNextJob();
      if (job !== null) {
        reportJobFailure(writers.writeErr, job);
        emit(writers.write, context.format, job, () => renderJob(job));
        idleMs = WORKER_IDLE_BACKOFF.initialMs;
        continue;
      }
      // An idle worker sleeps with exponential backoff instead of spinning.
      await sleepUnlessAborted(idleMs, stop.signal);
      idleMs = Math.min(idleMs * 2, WORKER_IDLE_BACKOFF.maxMs);
    }
  } finally {
    stop.release();
  }
}

function workerStopSignal(signal: AbortSignal | undefined): WorkerStop {
  if (signal !== undefined) {
    return { signal, release: () => {} };
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.on("SIGINT", abort);
  process.on("SIGTERM", abort);
  return {
    signal: controller.signal,
    release: () => {
      process.off("SIGINT", abort);
      process.off("SIGTERM", abort);
    },
  };
}

function sleepUnlessAborted(
  durationMs: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(done, durationMs);
    // A stop request ends the idle wait instead of waiting out the delay.
    signal.addEventListener("abort", done, { once: true });

    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}

function renderFailure(failure: CliFailure, format: OutputFormat): string {
  if (format === "text") {
    return renderError(failure);
  }
  return `${JSON.stringify({ ok: false, error: failure.error }, null, 2)}\n`;
}

function isSuccessfulExit(error: unknown): boolean {
  if (!(error instanceof CommanderError)) {
    return false;
  }
  if (
    error.code === "commander.helpDisplayed" ||
    error.code === "commander.version"
  ) {
    return true;
  }
  // Commander reports explicit `help` and a missing subcommand with the same
  // code; only the former exits 0 and has already written help to stdout.
  return error.code === "commander.help" && error.exitCode === 0;
}

function toFailure(
  error: unknown,
  program: Command,
  argv: readonly string[],
  retryArgv: readonly string[] | null,
): CliFailure {
  if (error instanceof CommanderError) {
    if (error.code === "commander.help") {
      return argv[0] === "help"
        ? usageFailure("unknown_command", `unknown command '${argv[1] ?? ""}'`)
        : usageFailure("missing_command", missingCommandMessage(program, argv));
    }
    const message = error.message.replace(/^error:\s*/, "");
    return error.code === "commander.unknownCommand"
      ? usageFailure("unknown_command", message)
      : usageFailure("invalid_argument", message);
  }
  return failureFromError(error, retryArgv);
}

function missingCommandMessage(
  program: Command,
  argv: readonly string[],
): string {
  const command = deepestCommand(program, argv);
  const path = commandPath(command);
  const available = command.commands
    .map((candidate) => candidate.name())
    .filter((name) => name !== "help");
  return available.length === 0
    ? `${path} has no subcommands`
    : `${path} needs one of: ${available.join(", ")}`;
}

function deepestCommand(program: Command, argv: readonly string[]): Command {
  let command = program;
  for (const token of argv) {
    if (token.startsWith("-")) {
      break;
    }
    const next = command.commands.find(
      (candidate) =>
        candidate.name() === token || candidate.aliases().includes(token),
    );
    if (!next) {
      break;
    }
    command = next;
  }
  return command;
}

function commandPath(command: Command): string {
  const names: string[] = [];
  let current: Command | null = command;
  while (current !== null) {
    names.unshift(current.name());
    current = current.parent;
  }
  return names.join(" ");
}

function sourceFilter(
  tenantId: string | undefined,
  aclTags: readonly string[] | undefined,
): SourceFilter {
  return {
    ...(tenantId === undefined ? {} : { tenantId }),
    ...(aclTags === undefined ? {} : { aclTags: [...aclTags] }),
  };
}

function sourcesCreateInput(options: SourcesCreateOptions): CreateSourceInput {
  const aclTags = options.aclTag ?? [];
  return {
    name: requireOption(options.name, "--name"),
    ...(options.extractHyperedge === true ? { extractHyperedge: true } : {}),
    ...(options.tenantId === undefined ? {} : { tenantId: options.tenantId }),
    ...(aclTags.length === 0 ? {} : { aclTags }),
  };
}

function documentsListInput(options: DocumentsListOptions): ListDocumentsInput {
  const aclTags = options.aclTag ?? [];
  return {
    sourceId: requireOption(options.sourceId, "--source-id"),
    ...(options.includeInactive === true ? { includeInactive: true } : {}),
    ...(options.tenantId === undefined ? {} : { tenantId: options.tenantId }),
    ...(aclTags.length === 0 ? {} : { aclTags }),
  };
}

function submitDocumentInput(options: IngestOptions): SubmitDocumentInput {
  const aclTags = options.aclTag ?? [];
  return {
    sourceId: requireOption(options.sourceId, "--source-id"),
    filePath: requireOption(options.file, "--file"),
    ...(options.title === undefined ? {} : { title: options.title }),
    ...(options.tenantId === undefined ? {} : { tenantId: options.tenantId }),
    ...(aclTags.length === 0 ? {} : { aclTags }),
  };
}

function searchRequest(options: SearchOptions): SearchRequest {
  const aclTags = options.aclTag ?? [];
  return buildSearchRequest({
    query: requireOption(options.query, "--query"),
    sourceIds: requireSourceIds(options.sourceId),
    mode: options.mode,
    topK: options.topK,
    ...(options.tenantId === undefined ? {} : { tenantId: options.tenantId }),
    ...(aclTags.length === 0 ? {} : { aclTags }),
  });
}

function askRequest(options: AskOptions): AskRequest {
  return {
    query: requireOption(options.query, "--query"),
    sourceIds: requireSourceIds(options.sourceId),
    ...(options.tenantId === undefined ? {} : { tenantId: options.tenantId }),
    ...(options.aclTag === undefined || options.aclTag.length === 0
      ? {}
      : { aclTags: [...options.aclTag] }),
  };
}

function scopeArgv(scope: SourceFilter): string[] {
  return [
    ...(scope.tenantId === undefined ? [] : ["--tenant-id", scope.tenantId]),
    ...(scope.aclTags ?? []).flatMap((tag) => ["--acl-tag", tag]),
  ];
}

function sourcesRetryArgv(
  filter: SourceFilter,
  format: OutputFormat,
): string[] {
  return withFormat([PROGRAM, "sources", "list", ...scopeArgv(filter)], format);
}

function sourcesCreateRetryArgv(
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

function documentsListRetryArgv(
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

function searchRetryArgv(
  request: SearchRequest,
  format: OutputFormat,
): string[] {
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

function askRetryArgv(request: AskRequest, format: OutputFormat): string[] {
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

function jobsGetRetryArgv(jobId: string, format: OutputFormat): string[] {
  return withFormat([PROGRAM, "jobs", "get", "--job-id", jobId], format);
}

function workerRetryArgv(once: boolean, format: OutputFormat): string[] {
  return withFormat([PROGRAM, "worker", ...(once ? ["--once"] : [])], format);
}

function deleteRetryArgv(documentId: string, format: OutputFormat): string[] {
  return withFormat([PROGRAM, "delete", documentId, "--yes"], format);
}

function withFormat(argv: string[], format: OutputFormat): string[] {
  return format === "text" ? [...argv, "--format", "text"] : argv;
}

function requireOption(value: string | undefined, name: string): string {
  if (value === undefined || value.trim().length === 0) {
    throw new InvalidArgumentError(`required option ${name} not specified`);
  }
  return value;
}

function requireDocumentId(value: string | undefined): string {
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

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function parseFormat(value: string): OutputFormat {
  if (value === "json" || value === "text") {
    return value;
  }
  throw new InvalidArgumentError("format must be json or text");
}

function parseMode(value: string): RetrievalMode {
  if (RETRIEVAL_MODES.includes(value as RetrievalMode)) {
    return value as RetrievalMode;
  }
  throw new InvalidArgumentError(
    `mode must be one of: ${RETRIEVAL_MODES.join(", ")}`,
  );
}

function parseTopK(value: string): number {
  const parsed = Number(value);
  if (!isValidTopK(parsed)) {
    throw new InvalidArgumentError(
      `top-k must be an integer between ${MIN_TOP_K} and ${MAX_TOP_K}`,
    );
  }
  return parsed;
}
