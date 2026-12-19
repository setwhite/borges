import { Command, CommanderError } from "commander";
import type { IngestionJobView } from "../../ingestion/index.js";
import type { CliServices } from "../dependencies.js";
import { DEFAULT_TOP_K } from "../searchRequest.js";
import {
  CliConfirmationRequired,
  type CliFailure,
  CliJobNotFound,
  EXIT_CODES,
  failureFromError,
  usageFailure,
} from "./failures.js";
import {
  type ChunksGetOptions,
  type DeleteOptions,
  type DocumentsListOptions,
  type IngestOptions,
  type JobsGetOptions,
  type OutputFormat,
  PROGRAM,
  type QueryOptions,
  type ScopeOptions,
  type SearchOptions,
  type SourcesCreateOptions,
  type WorkerOptions,
  collect,
  documentsListInput,
  formatOption,
  parseMode,
  parseTopK,
  queryInput,
  requireDocumentId,
  requireOption,
  searchRequest,
  sourceFilter,
  sourcesCreateInput,
  submitDocumentInput,
} from "./options.js";
import * as retry from "./retry.js";
import {
  renderAsk,
  renderChunk,
  renderDeletion,
  renderDocuments,
  renderError,
  renderHits,
  renderJob,
  renderNoPendingJobs,
  renderSource,
  renderSources,
} from "./text.js";
import { runWorker } from "./worker.js";

export type { OutputFormat } from "./options.js";
export { WORKER_IDLE_BACKOFF } from "./worker.js";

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

export function createCli(deps: CliServices, io: Partial<CliIO> = {}): Cli {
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
  deps: CliServices,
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
    .addOption(formatOption())
    .action(async (options: ScopeOptions) => {
      context.format = options.format;
      const filter = sourceFilter(options);
      context.retryArgv = retry.sourcesList(filter, options.format);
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
    .addOption(formatOption())
    .action(async (options: SourcesCreateOptions) => {
      context.format = options.format;
      const input = sourcesCreateInput(options);
      context.retryArgv = retry.sourcesCreate(input, options.format);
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
    .addOption(formatOption())
    .action(async (options: DocumentsListOptions) => {
      context.format = options.format;
      const input = documentsListInput(options);
      context.retryArgv = retry.documentsList(input, options.format);
      const listed = await deps.ingestion.listDocuments(input);
      emit(write, options.format, listed, () => renderDocuments(listed));
    });

  program
    .command("chunks")
    .description("Inspect cited chunks")
    .command("get")
    .description("Read the original text and anchor of an active chunk")
    .option("--chunk-id <chunkId>", "chunk id from ask or search")
    .option("--tenant-id <tenantId>", "tenant scope")
    .option("--acl-tag <aclTag>", "ACL tag filter", collect, [])
    .addOption(formatOption())
    .action(async (options: ChunksGetOptions) => {
      context.format = options.format;
      const input = {
        chunkId: requireOption(options.chunkId, "--chunk-id"),
        ...sourceFilter(options),
      };
      context.retryArgv = retry.chunksGet(input, options.format);
      const chunk = await deps.ingestion.getChunk(input);
      emit(write, options.format, chunk, () => renderChunk(chunk));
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
    .addOption(formatOption())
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
    .addOption(formatOption())
    .action(async (options: JobsGetOptions) => {
      context.format = options.format;
      const jobId = requireOption(options.jobId, "--job-id");
      context.retryArgv = retry.jobsGet(jobId, options.format);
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
    .addOption(formatOption())
    .action(async (options: WorkerOptions) => {
      context.format = options.format;
      const once = options.once === true;
      context.retryArgv = retry.worker(once, options.format);
      const nextJob = () => deps.ingestion.runNextJob();
      const report = (job: IngestionJobView | null) => {
        // A FAILED job is a job result, not a CLI failure: it stays on stdout.
        if (job !== null) reportJobFailure(writeErr, job);
        emit(write, options.format, job, () => renderJobOrIdle(job));
      };
      if (once) {
        report(await nextJob());
        return;
      }
      await runWorker(nextJob, report, context.signal);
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
    .addOption(formatOption())
    .action(async (options: SearchOptions) => {
      context.format = options.format;
      const request = searchRequest(options);
      context.retryArgv = retry.search(request, options.format);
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
    .addOption(formatOption())
    .action(async (options: QueryOptions) => {
      context.format = options.format;
      const request = queryInput(options);
      context.retryArgv = retry.ask(request, options.format);
      const response = await deps.agent.ask(request);
      emit(write, options.format, response, () => renderAsk(response));
    });

  program
    .command("delete")
    .description("Delete a document and its chunks")
    .argument("<documentId>", "document id to delete")
    .option("-y, --yes", "confirm the destructive change", false)
    .addOption(formatOption())
    .action(async (documentId: string, options: DeleteOptions) => {
      context.format = options.format;
      const id = requireDocumentId(documentId);
      const retryArgv = retry.deleteDocument(id, options.format);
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
