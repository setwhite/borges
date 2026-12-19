import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AgentError,
  type AskRequest,
  type AskResponse,
} from "../src/agent/index.js";
import { IngestionError } from "../src/ingestion/index.js";
import type {
  ChunkView,
  CreateSourceInput,
  DocumentView,
  GetChunkInput,
  IngestionJobView,
  ListDocumentsInput,
  SourceView,
  SubmitDocumentInput,
} from "../src/ingestion/index.js";
import { WORKER_IDLE_BACKOFF } from "../src/interfaces/cli/index.js";
import {
  type CliErrorBody,
  type CliServices,
  createCli,
} from "../src/interfaces/index.js";
import {
  RetrievalError,
  type RetrievalErrorCode,
  type RetrievalMode,
  type SearchHit,
  type SearchRequest,
} from "../src/retrieval/index.js";

const SOURCE_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const DOCUMENT_ID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const CHUNK_ID = "2c1b3d4e-1234-4abc-9def-0123456789ab";
const JOB_ID = "3d2c1b0a-9876-4fed-8cba-0123456789cd";

const sourceFixture: SourceView = {
  sourceId: SOURCE_ID,
  name: "handbook",
  tenantId: "default",
  aclTags: ["finance"],
  extractHyperedge: true,
  createdAt: "2025-01-01T00:00:00.000Z",
};

const documentFixture: DocumentView = {
  documentId: DOCUMENT_ID,
  sourceId: SOURCE_ID,
  title: "handbook.md",
  mediaType: "text/markdown",
  contentHash: "a".repeat(64),
  version: 2,
  isActive: true,
  parserEngine: "direct-text",
  createdAt: "2025-01-02T00:00:00.000Z",
};

const hitFixture: SearchHit = {
  chunkId: CHUNK_ID,
  documentId: DOCUMENT_ID,
  sourceId: SOURCE_ID,
  content: "Quarterly revenue reached 42 million.",
  score: 0.93,
  anchor: { kind: "page", pageNumber: 3, sectionPath: ["Overview"] },
};

const chunkFixture: ChunkView = {
  chunkId: CHUNK_ID,
  sourceId: SOURCE_ID,
  documentId: DOCUMENT_ID,
  title: documentFixture.title,
  version: documentFixture.version,
  content: hitFixture.content,
  anchor: hitFixture.anchor,
};

const askFixture: AskResponse = {
  answer: "Quarterly revenue reached 42 million.",
  citations: [
    {
      chunkId: CHUNK_ID,
      sourceId: SOURCE_ID,
      anchor: { kind: "page", pageNumber: 3, sectionPath: ["Overview"] },
    },
  ],
  refused: false,
};

const jobFixture: IngestionJobView = {
  jobId: JOB_ID,
  documentId: DOCUMENT_ID,
  sourceId: SOURCE_ID,
  status: "READY",
  errorCode: null,
  errorMessage: null,
};

const queuedJobFixture: IngestionJobView = {
  jobId: JOB_ID,
  documentId: null,
  sourceId: SOURCE_ID,
  status: "PENDING",
  errorCode: null,
  errorMessage: null,
};

const failedJobFixture: IngestionJobView = {
  ...queuedJobFixture,
  status: "FAILED",
  errorCode: "parse_failed",
  errorMessage: "parse_failed",
};

type InjectedOperation =
  | "submitDocument"
  | "enqueueDocument"
  | "runNextJob"
  | "getJob"
  | "search"
  | "ask"
  | "deleteDocument"
  | "createSource"
  | "listDocuments";

interface Calls {
  deletes: string[];
  searches: SearchRequest[];
  asks: AskRequest[];
  sourceCreates: CreateSourceInput[];
  documentLists: ListDocumentsInput[];
  chunkReads: GetChunkInput[];
  submissions: SubmitDocumentInput[];
  enqueues: SubmitDocumentInput[];
  jobLookups: string[];
  runNextJobs: number;
}

const calls: Calls = {
  deletes: [],
  searches: [],
  asks: [],
  sourceCreates: [],
  documentLists: [],
  chunkReads: [],
  submissions: [],
  enqueues: [],
  jobLookups: [],
  runNextJobs: 0,
};
let documentListResult: DocumentView[] = [documentFixture];
let jobResult: IngestionJobView | null = jobFixture;
let workerQueue: IngestionJobView[] = [];
let onRunNextJob: () => void = () => {};
const injected: Partial<Record<InjectedOperation, unknown>> = {};

const deps: CliServices = {
  ingestion: {
    listSources: async () => [sourceFixture],
    submitDocument: async (input) => {
      calls.submissions.push(input);
      throwInjected("submitDocument");
      return jobFixture;
    },
    enqueueDocument: async (input) => {
      calls.enqueues.push(input);
      throwInjected("enqueueDocument");
      return queuedJobFixture;
    },
    runNextJob: async () => {
      calls.runNextJobs += 1;
      throwInjected("runNextJob");
      const job = workerQueue.shift() ?? null;
      onRunNextJob();
      return job;
    },
    createSource: async (input) => {
      calls.sourceCreates.push(input);
      throwInjected("createSource");
      return sourceFixture;
    },
    getChunk: async (input) => {
      calls.chunkReads.push(input);
      return chunkFixture;
    },
    listDocuments: async (input) => {
      calls.documentLists.push(input);
      throwInjected("listDocuments");
      return documentListResult;
    },
    getJob: async (jobId) => {
      calls.jobLookups.push(jobId);
      throwInjected("getJob");
      return jobResult;
    },
    deleteDocument: async (documentId) => {
      calls.deletes.push(documentId);
      throwInjected("deleteDocument");
    },
  },
  retrieval: {
    search: async (request) => {
      calls.searches.push(request);
      throwInjected("search");
      return [hitFixture];
    },
  },
  agent: {
    ask: async (request) => {
      calls.asks.push(request);
      throwInjected("ask");
      return askFixture;
    },
  },
};

beforeEach(() => {
  calls.deletes.length = 0;
  calls.searches.length = 0;
  calls.asks.length = 0;
  calls.sourceCreates.length = 0;
  calls.documentLists.length = 0;
  calls.chunkReads.length = 0;
  calls.submissions.length = 0;
  calls.enqueues.length = 0;
  calls.jobLookups.length = 0;
  calls.runNextJobs = 0;
  documentListResult = [documentFixture];
  jobResult = jobFixture;
  workerQueue = [];
  onRunNextJob = () => {};
  for (const operation of Object.keys(injected) as InjectedOperation[]) {
    delete injected[operation];
  }
});

describe("CLI stream separation", () => {
  it("writes the success envelope to stdout and keeps stderr empty", async () => {
    const result = await runCli(["sources", "list"]);

    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      data: [sourceFixture],
    });
    expect(result.stderr).toBe("");
  });

  it("keeps stderr empty for --format text successes", async () => {
    const result = await runCli([
      "search",
      "--query",
      "revenue",
      "--source-id",
      SOURCE_ID,
      "--format",
      "text",
    ]);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(hitFixture.content);
    expect(result.stderr).toBe("");
  });

  it("prints help on stdout and exits 0", async () => {
    const result = await runCli(["--help"]);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Usage: borges");
    expect(result.stderr).toBe("");
  });

  it("treats the explicit help command as success", async () => {
    const result = await runCli(["help", "sources"]);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Usage: borges sources");
    expect(result.stderr).toBe("");
  });
});

describe("CLI usage errors", () => {
  it("rejects missing required options on stderr with exit code 2", async () => {
    const result = await runCli(["search", "--query", "revenue"]);

    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    const error = errorBody(result.stderr);
    expect(error.code).toBe("invalid_argument");
    expect(error.retryable).toBe(false);
    expect(error.message).toContain("--source-id");
    expect(error.hint).toBeTruthy();
    expect(calls.searches).toEqual([]);
  });

  it("rejects invalid option values on stderr with exit code 2", async () => {
    const result = await runCli([
      "search",
      "--query",
      "revenue",
      "--source-id",
      SOURCE_ID,
      "--mode",
      "bogus",
    ]);

    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    const error = errorBody(result.stderr);
    expect(error.code).toBe("invalid_argument");
    expect(error.hint).toBeTruthy();
    expect(calls.searches).toEqual([]);
  });

  it("rejects unknown commands on stderr with exit code 2", async () => {
    const result = await runCli(["nope"]);

    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    const error = errorBody(result.stderr);
    expect(error.code).toBe("unknown_command");
    expect(error.retryable).toBe(false);
    expect(error.hint).toBeTruthy();
  });

  it("rejects a bare invocation with a missing_command error", async () => {
    const result = await runCli([]);

    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    const error = errorBody(result.stderr);
    expect(error.code).toBe("missing_command");
    expect(error.message).toContain("sources");
    expect(error.hint).toBeTruthy();
  });

  it("rejects help for an unknown command", async () => {
    const result = await runCli(["help", "nope"]);

    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    const error = errorBody(result.stderr);
    expect(error.code).toBe("unknown_command");
    expect(error.message).toContain("nope");
  });

  it("rejects a command group without a subcommand", async () => {
    const result = await runCli(["sources"]);

    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    const error = errorBody(result.stderr);
    expect(error.code).toBe("missing_command");
    expect(error.message).toContain("list");
  });
});

describe("CLI sources create", () => {
  it("creates a source and prints the JSON envelope", async () => {
    const result = await runCli([
      "sources",
      "create",
      "--name",
      "handbook",
      "--extract-hyperedge",
      "--tenant-id",
      "acme",
      "--acl-tag",
      "finance",
    ]);

    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      data: sourceFixture,
    });
    expect(result.stderr).toBe("");
    expect(calls.sourceCreates).toEqual([
      {
        name: "handbook",
        extractHyperedge: true,
        tenantId: "acme",
        aclTags: ["finance"],
      },
    ]);
  });

  it("renders the single source line with --format text", async () => {
    const result = await runCli([
      "sources",
      "create",
      "--name",
      "handbook",
      "--format",
      "text",
    ]);

    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      `${SOURCE_ID}  handbook  tenant=default  acl=[finance]\n`,
    );
    expect(result.stderr).toBe("");
  });

  it("rejects a missing or blank --name with exit 2 before calling the service", async () => {
    for (const argv of [
      ["sources", "create"],
      ["sources", "create", "--name", "   "],
    ]) {
      const result = await runCli(argv);

      expect(result.code).toBe(2);
      expect(result.stdout).toBe("");
      const error = errorBody(result.stderr);
      expect(error.code).toBe("invalid_argument");
      expect(error.message).toContain("--name");
    }
    expect(calls.sourceCreates).toEqual([]);
  });

  it("rebuilds retry_argv for an upstream failure", async () => {
    injected.createSource = new RetrievalError(
      "rg_unavailable",
      "rg",
      "storage unavailable",
    );

    const result = await runCli([
      "sources",
      "create",
      "--name",
      "handbook",
      "--extract-hyperedge",
      "--tenant-id",
      "acme",
      "--acl-tag",
      "finance",
    ]);

    expect(result.code).toBe(7);
    expect(result.stdout).toBe("");
    const error = errorBody(result.stderr);
    expect(error.code).toBe("rg_unavailable");
    expect(error.retryable).toBe(true);
    expect(error.retry_argv).toEqual([
      "borges",
      "sources",
      "create",
      "--name",
      "handbook",
      "--extract-hyperedge",
      "--tenant-id",
      "acme",
      "--acl-tag",
      "finance",
    ]);
  });
});

describe("CLI chunks get", () => {
  const args = ["chunks", "get", "--chunk-id", CHUNK_ID];

  it("inherits the caller's scope and returns the chunk without searching", async () => {
    const result = await runCli(args);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ ok: true, data: chunkFixture });
    expect(calls.chunkReads).toEqual([{ chunkId: CHUNK_ID }]);
    expect(calls.searches).toEqual([]);
    expect(calls.asks).toEqual([]);
  });

  it("renders the exact passage, version and location with --format text", async () => {
    const result = await runCli([
      ...args,
      "--tenant-id",
      "acme",
      "--acl-tag",
      "finance",
      "--format",
      "text",
    ]);
    expect(result.code).toBe(0);
    expect(calls.chunkReads).toEqual([
      { chunkId: CHUNK_ID, tenantId: "acme", aclTags: ["finance"] },
    ]);
    expect(result.stdout).toBe(
      `handbook.md  v2  [page 3 (Overview)]\nchunk=${CHUNK_ID}  document=${DOCUMENT_ID}  source=${SOURCE_ID}\n\n${chunkFixture.content}\n`,
    );
  });

  it("requires a chunk ID", async () => {
    const result = await runCli(["chunks", "get"]);
    expect(result.code).toBe(2);
    expect(errorBody(result.stderr).message).toContain("--chunk-id");
    expect(calls.chunkReads).toEqual([]);
  });
});

describe("CLI documents list", () => {
  it("lists documents and prints the JSON envelope", async () => {
    const result = await runCli([
      "documents",
      "list",
      "--source-id",
      SOURCE_ID,
      "--include-inactive",
      "--tenant-id",
      "acme",
      "--acl-tag",
      "finance",
    ]);

    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      data: [documentFixture],
    });
    expect(result.stderr).toBe("");
    expect(calls.documentLists).toEqual([
      {
        sourceId: SOURCE_ID,
        includeInactive: true,
        tenantId: "acme",
        aclTags: ["finance"],
      },
    ]);
  });

  it("renders one line per document with --format text", async () => {
    const result = await runCli([
      "documents",
      "list",
      "--source-id",
      SOURCE_ID,
      "--format",
      "text",
    ]);

    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      `${DOCUMENT_ID}  handbook.md  v2  active  direct-text\n`,
    );
    expect(result.stderr).toBe("");
  });

  it("renders No documents. for an empty list", async () => {
    documentListResult = [];

    const result = await runCli([
      "documents",
      "list",
      "--source-id",
      SOURCE_ID,
      "--format",
      "text",
    ]);

    expect(result.code).toBe(0);
    expect(result.stdout).toBe("No documents.\n");
    expect(result.stderr).toBe("");
  });

  it("rejects a bare documents group with missing_command", async () => {
    const result = await runCli(["documents"]);

    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    const error = errorBody(result.stderr);
    expect(error.code).toBe("missing_command");
    expect(error.message).toContain("list");
    expect(calls.documentLists).toEqual([]);
  });

  it("rejects a missing --source-id with exit 2", async () => {
    const result = await runCli(["documents", "list"]);

    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    const error = errorBody(result.stderr);
    expect(error.code).toBe("invalid_argument");
    expect(error.message).toContain("--source-id");
    expect(calls.documentLists).toEqual([]);
  });

  it("maps source_not_found to exit 4 without retry_argv", async () => {
    injected.listDocuments = new IngestionError(
      "source_not_found",
      `source not found: ${SOURCE_ID}`,
    );

    const result = await runCli([
      "documents",
      "list",
      "--source-id",
      SOURCE_ID,
    ]);

    expect(result.code).toBe(4);
    expect(result.stdout).toBe("");
    const error = errorBody(result.stderr);
    expect(error.code).toBe("source_not_found");
    expect(error.retryable).toBe(false);
    expect(error.retry_argv).toBeUndefined();
  });

  it("maps a malformed source id to exit 5 without retry_argv", async () => {
    injected.listDocuments = new IngestionError(
      "invalid_request",
      "sourceId must be a UUID: not-a-uuid",
    );

    const result = await runCli([
      "documents",
      "list",
      "--source-id",
      "not-a-uuid",
    ]);

    expect(result.code).toBe(5);
    expect(result.stdout).toBe("");
    const error = errorBody(result.stderr);
    expect(error.code).toBe("invalid_request");
    expect(error.retryable).toBe(false);
    expect(error.retry_argv).toBeUndefined();
  });

  it("rebuilds retry_argv for an upstream failure", async () => {
    injected.listDocuments = new RetrievalError(
      "rg_unavailable",
      "rg",
      "storage unavailable",
    );

    const result = await runCli([
      "documents",
      "list",
      "--source-id",
      SOURCE_ID,
      "--include-inactive",
      "--tenant-id",
      "acme",
      "--acl-tag",
      "finance",
    ]);

    expect(result.code).toBe(7);
    expect(result.stdout).toBe("");
    const error = errorBody(result.stderr);
    expect(error.code).toBe("rg_unavailable");
    expect(error.retryable).toBe(true);
    expect(error.retry_argv).toEqual([
      "borges",
      "documents",
      "list",
      "--source-id",
      SOURCE_ID,
      "--include-inactive",
      "--tenant-id",
      "acme",
      "--acl-tag",
      "finance",
    ]);
  });
});

describe("CLI ingest", () => {
  const ingestArgv = [
    "ingest",
    "--source-id",
    SOURCE_ID,
    "--file",
    "/tmp/handbook.md",
    "--title",
    "handbook.md",
  ];

  it("submits synchronously by default and prints the job envelope", async () => {
    const result = await runCli(ingestArgv);

    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ ok: true, data: jobFixture });
    expect(result.stderr).toBe("");
    expect(calls.submissions).toEqual([
      {
        sourceId: SOURCE_ID,
        filePath: "/tmp/handbook.md",
        title: "handbook.md",
      },
    ]);
    expect(calls.enqueues).toEqual([]);
  });

  it("enqueues without waiting with --async", async () => {
    const result = await runCli([...ingestArgv, "--async"]);

    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      data: queuedJobFixture,
    });
    expect(result.stderr).toBe("");
    expect(calls.enqueues).toEqual([
      {
        sourceId: SOURCE_ID,
        filePath: "/tmp/handbook.md",
        title: "handbook.md",
      },
    ]);
    expect(calls.submissions).toEqual([]);
  });

  it("renders the job line with --format text", async () => {
    const result = await runCli([...ingestArgv, "--format", "text"]);

    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      `job ${JOB_ID}  status=READY  source=${SOURCE_ID}  document=${DOCUMENT_ID}\n`,
    );
    expect(result.stderr).toBe("");
  });

  it("maps an enqueue failure to exit 4 and never echoes the file path", async () => {
    injected.enqueueDocument = new IngestionError(
      "source_not_found",
      `source not found: ${SOURCE_ID}`,
    );

    const result = await runCli([...ingestArgv, "--async"]);

    expect(result.code).toBe(4);
    expect(result.stdout).toBe("");
    const error = errorBody(result.stderr);
    expect(error.code).toBe("source_not_found");
    expect(error.retryable).toBe(false);
    expect(error.retry_argv).toBeUndefined();
    expect(result.stderr).not.toContain("/tmp/handbook.md");
  });
});

describe("CLI jobs get", () => {
  it("prints the requested job envelope", async () => {
    const result = await runCli(["jobs", "get", "--job-id", JOB_ID]);

    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ ok: true, data: jobFixture });
    expect(result.stderr).toBe("");
    expect(calls.jobLookups).toEqual([JOB_ID]);
  });

  it("renders the job line with --format text", async () => {
    const result = await runCli([
      "jobs",
      "get",
      "--job-id",
      JOB_ID,
      "--format",
      "text",
    ]);

    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      `job ${JOB_ID}  status=READY  source=${SOURCE_ID}  document=${DOCUMENT_ID}\n`,
    );
    expect(result.stderr).toBe("");
  });

  it("rejects a missing --job-id with exit 2 before calling the service", async () => {
    const result = await runCli(["jobs", "get"]);

    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    const error = errorBody(result.stderr);
    expect(error.code).toBe("invalid_argument");
    expect(error.message).toContain("--job-id");
    expect(calls.jobLookups).toEqual([]);
  });

  it("rejects a bare jobs group with missing_command", async () => {
    const result = await runCli(["jobs"]);

    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    const error = errorBody(result.stderr);
    expect(error.code).toBe("missing_command");
    expect(error.message).toContain("get");
  });

  it("maps an unknown job id to job_not_found with exit 4", async () => {
    jobResult = null;

    const result = await runCli(["jobs", "get", "--job-id", JOB_ID]);

    expect(result.code).toBe(4);
    expect(result.stdout).toBe("");
    const error = errorBody(result.stderr);
    expect(error.code).toBe("job_not_found");
    expect(error.message).toContain(JOB_ID);
    expect(error.retryable).toBe(false);
    expect(error.retry_argv).toBeUndefined();
  });

  it("reports a FAILED job as data without failing the CLI", async () => {
    jobResult = failedJobFixture;

    const result = await runCli(["jobs", "get", "--job-id", JOB_ID]);

    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      data: failedJobFixture,
    });
    expect(result.stderr).toBe("");
  });

  it("rebuilds retry_argv for an upstream failure", async () => {
    injected.getJob = new RetrievalError(
      "rg_unavailable",
      "rg",
      "storage unavailable",
    );

    const result = await runCli(["jobs", "get", "--job-id", JOB_ID]);

    expect(result.code).toBe(7);
    expect(result.stdout).toBe("");
    const error = errorBody(result.stderr);
    expect(error.code).toBe("rg_unavailable");
    expect(error.retryable).toBe(true);
    expect(error.retry_argv).toEqual([
      "borges",
      "jobs",
      "get",
      "--job-id",
      JOB_ID,
    ]);
  });
});

describe("CLI worker", () => {
  it("processes at most one job with --once", async () => {
    workerQueue = [jobFixture, queuedJobFixture];

    const result = await runCli(["worker", "--once"]);

    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ ok: true, data: jobFixture });
    expect(result.stderr).toBe("");
    expect(calls.runNextJobs).toBe(1);
  });

  it("returns data:null when --once finds no queued job", async () => {
    const result = await runCli(["worker", "--once"]);

    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ ok: true, data: null });
    expect(result.stderr).toBe("");
    expect(calls.runNextJobs).toBe(1);
  });

  it("renders No pending jobs. for an idle --once text run", async () => {
    const result = await runCli(["worker", "--once", "--format", "text"]);

    expect(result.code).toBe(0);
    expect(result.stdout).toBe("No pending jobs.\n");
    expect(result.stderr).toBe("");
  });

  it("keeps a FAILED job on stdout and logs it to stderr", async () => {
    workerQueue = [failedJobFixture];

    const result = await runCli(["worker", "--once"]);

    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      data: failedJobFixture,
    });
    expect(result.stderr).toBe(`job ${JOB_ID} failed: parse_failed\n`);
  });

  it("maps a thrown service failure to a CLI error with retry_argv", async () => {
    injected.runNextJob = new RetrievalError(
      "rg_unavailable",
      "rg",
      "storage unavailable",
    );

    const result = await runCli(["worker", "--once"]);

    expect(result.code).toBe(7);
    expect(result.stdout).toBe("");
    const error = errorBody(result.stderr);
    expect(error.code).toBe("rg_unavailable");
    expect(error.retry_argv).toEqual(["borges", "worker", "--once"]);
  });

  it("drains queued jobs and exits cleanly when the stop signal arrives", async () => {
    workerQueue = [jobFixture, queuedJobFixture];
    const controller = new AbortController();
    onRunNextJob = () => {
      if (calls.runNextJobs === 3) {
        controller.abort();
      }
    };

    const result = await runCli(["worker"], { signal: controller.signal });

    expect(result.code).toBe(0);
    expect(jsonEnvelopes(result.stdout)).toEqual([
      { ok: true, data: jobFixture },
      { ok: true, data: queuedJobFixture },
    ]);
    expect(result.stderr).toBe("");
    expect(calls.runNextJobs).toBe(3);
  });

  it("reports the in-flight job before stopping without claiming another", async () => {
    workerQueue = [failedJobFixture, jobFixture];
    const controller = new AbortController();
    onRunNextJob = () => controller.abort();

    const result = await runCli(["worker"], { signal: controller.signal });

    expect(result.code).toBe(0);
    expect(calls.runNextJobs).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      data: failedJobFixture,
    });
    expect(result.stderr).toBe(`job ${JOB_ID} failed: parse_failed\n`);
  });

  it("backs off while idle instead of spinning", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const running = runCli(["worker"], { signal: controller.signal });

      await vi.advanceTimersByTimeAsync(0);
      expect(calls.runNextJobs).toBe(1);

      await Promise.resolve();
      expect(calls.runNextJobs).toBe(1);

      await vi.advanceTimersByTimeAsync(WORKER_IDLE_BACKOFF.initialMs);
      expect(calls.runNextJobs).toBe(2);

      await vi.advanceTimersByTimeAsync(WORKER_IDLE_BACKOFF.initialMs);
      expect(calls.runNextJobs).toBe(2);

      await vi.advanceTimersByTimeAsync(WORKER_IDLE_BACKOFF.initialMs);
      expect(calls.runNextJobs).toBe(3);

      controller.abort();
      const result = await running;

      expect(result.code).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("CLI domain error exit codes", () => {
  const searchArgv = ["search", "--query", "revenue", "--source-id", SOURCE_ID];
  const askArgv = ["ask", "--query", "revenue?", "--source-id", SOURCE_ID];
  const ingestArgv = [
    "ingest",
    "--source-id",
    SOURCE_ID,
    "--file",
    "/tmp/handbook.md",
  ];

  function retrievalFailure(
    code: RetrievalErrorCode,
    mode: RetrievalMode,
  ): () => void {
    return () => {
      injected.search = new RetrievalError(code, mode, `${code} failed`);
    };
  }

  const exitMatrix = [
    {
      code: "source_not_found",
      exit: 4,
      retryable: false,
      argv: ingestArgv,
      inject: () => {
        injected.submitDocument = new IngestionError(
          "source_not_found",
          "source not found: missing",
        );
      },
    },
    {
      code: "invalid_request",
      exit: 5,
      retryable: false,
      argv: searchArgv,
      inject: retrievalFailure("invalid_request", "hybrid"),
    },
    {
      code: "rg_invalid_pattern",
      exit: 5,
      retryable: false,
      argv: searchArgv,
      inject: retrievalFailure("rg_invalid_pattern", "rg"),
    },
    {
      code: "rg_sandbox_escape",
      exit: 5,
      retryable: false,
      argv: searchArgv,
      inject: retrievalFailure("rg_sandbox_escape", "rg"),
    },
    {
      code: "index_profile_unknown",
      exit: 5,
      retryable: false,
      argv: searchArgv,
      inject: retrievalFailure("index_profile_unknown", "hybrid"),
    },
    {
      code: "embedding_failed",
      exit: 7,
      retryable: true,
      argv: searchArgv,
      inject: retrievalFailure("embedding_failed", "hybrid"),
    },
    {
      code: "bm25_failed",
      exit: 7,
      retryable: true,
      argv: searchArgv,
      inject: retrievalFailure("bm25_failed", "hybrid"),
    },
    {
      code: "dense_failed",
      exit: 7,
      retryable: true,
      argv: searchArgv,
      inject: retrievalFailure("dense_failed", "hybrid"),
    },
    {
      code: "hyperedge_failed",
      exit: 7,
      retryable: true,
      argv: searchArgv,
      inject: retrievalFailure("hyperedge_failed", "hyperedge"),
    },
    {
      code: "rerank_budget_exhausted",
      exit: 6,
      retryable: false,
      argv: searchArgv,
      inject: retrievalFailure("rerank_budget_exhausted", "hybrid"),
    },
    {
      code: "rerank_failed",
      exit: 7,
      retryable: true,
      argv: searchArgv,
      inject: retrievalFailure("rerank_failed", "hybrid"),
    },
    {
      code: "rg_failed",
      exit: 7,
      retryable: true,
      argv: searchArgv,
      inject: retrievalFailure("rg_failed", "rg"),
    },
    {
      code: "rg_unavailable",
      exit: 7,
      retryable: true,
      argv: searchArgv,
      inject: retrievalFailure("rg_unavailable", "rg"),
    },
    {
      code: "model_failed",
      exit: 7,
      retryable: true,
      argv: askArgv,
      inject: () => {
        injected.ask = new AgentError("model_failed", "model failed");
      },
    },
    {
      code: "model_config_invalid",
      exit: 1,
      retryable: false,
      argv: askArgv,
      inject: () => {
        injected.ask = new AgentError("model_config_invalid", "bad config");
      },
    },
    {
      code: "rg_timeout",
      exit: 124,
      retryable: true,
      argv: searchArgv,
      inject: retrievalFailure("rg_timeout", "rg"),
    },
    {
      code: "rerank_timeout",
      exit: 124,
      retryable: true,
      argv: searchArgv,
      inject: retrievalFailure("rerank_timeout", "hybrid"),
    },
    {
      code: "internal_error",
      exit: 1,
      retryable: false,
      argv: searchArgv,
      inject: () => {
        injected.search = new Error("boom");
      },
    },
  ];

  it.each(exitMatrix)(
    "maps $code to exit $exit with retryable=$retryable",
    async ({ code, exit, retryable, argv, inject }) => {
      inject();

      const result = await runCli(argv);

      expect(result.code).toBe(exit);
      expect(result.stdout).toBe("");
      const error = errorBody(result.stderr);
      expect(error.code).toBe(code);
      expect(error.retryable).toBe(retryable);
      expect(error.hint).toBeTruthy();
      if (retryable) {
        expect(error.retry_argv?.[0]).toBe("borges");
      } else {
        expect(error.retry_argv).toBeUndefined();
      }
    },
  );

  it("replays an ask retry with the same sources, tenant and ACL tags", async () => {
    injected.ask = new AgentError("model_failed", "model failed");
    const first = await runCli([
      ...askArgv,
      "--acl-tag",
      "legal",
      "--tenant-id",
      "acme",
      "--source-id",
      "second-source",
      "--acl-tag",
      "finance",
    ]);
    const retry = errorBody(first.stderr).retry_argv;
    if (!retry) throw new Error("expected a retry command");
    injected.ask = undefined;
    expect((await runCli(retry.slice(1))).code).toBe(0);

    const expected = {
      query: "revenue?",
      sourceIds: [SOURCE_ID, "second-source"],
      tenantId: "acme",
      aclTags: ["legal", "finance"],
    };
    expect(calls.asks).toEqual([expected, expected]);
  });

  it("maps an ingestion invalid_request from delete to exit 5 without retry_argv", async () => {
    injected.deleteDocument = new IngestionError(
      "invalid_request",
      "documentId must be a UUID: not-a-uuid",
    );

    const result = await runCli(["delete", DOCUMENT_ID, "--yes"]);

    expect(result.code).toBe(5);
    expect(result.stdout).toBe("");
    const error = errorBody(result.stderr);
    expect(error.code).toBe("invalid_request");
    expect(error.retryable).toBe(false);
    expect(error.hint).toBeTruthy();
    expect(error.retry_argv).toBeUndefined();
  });

  it("maps an upstream failure to exit code 7, retryable true and rebuilt retry_argv", async () => {
    injected.search = new RetrievalError(
      "rg_unavailable",
      "rg",
      "ripgrep is not installed",
    );

    const result = await runCli([
      "search",
      "--query",
      "revenue",
      "--source-id",
      SOURCE_ID,
      "--mode",
      "rg",
    ]);

    expect(result.code).toBe(7);
    expect(result.stdout).toBe("");
    const error = errorBody(result.stderr);
    expect(error.code).toBe("rg_unavailable");
    expect(error.retryable).toBe(true);
    expect(error.hint).toBeTruthy();
    expect(error.retry_argv).toEqual([
      "borges",
      "search",
      "--query",
      "revenue",
      "--source-id",
      SOURCE_ID,
      "--mode",
      "rg",
      "--top-k",
      "10",
    ]);
  });

  it("maps an upstream timeout to exit code 124 and rebuilds retry_argv from validated options", async () => {
    injected.search = new RetrievalError(
      "rerank_timeout",
      "hybrid",
      "rerank timed out",
    );

    const result = await runCli([
      "search",
      "--mode",
      "hybrid",
      "--top-k",
      "3",
      "--source-id",
      SOURCE_ID,
      "--query",
      "revenue",
    ]);

    expect(result.code).toBe(124);
    expect(result.stdout).toBe("");
    const error = errorBody(result.stderr);
    expect(error.code).toBe("rerank_timeout");
    expect(error.retryable).toBe(true);
    expect(error.retry_argv).toEqual([
      "borges",
      "search",
      "--query",
      "revenue",
      "--source-id",
      SOURCE_ID,
      "--mode",
      "hybrid",
      "--top-k",
      "3",
    ]);
  });

  it("renders --format text failures as readable stderr lines", async () => {
    injected.ask = new RetrievalError(
      "rerank_timeout",
      "hybrid",
      "rerank timed out",
    );

    const result = await runCli([
      "ask",
      "--query",
      "revenue?",
      "--source-id",
      SOURCE_ID,
      "--format",
      "text",
    ]);

    expect(result.code).toBe(124);
    expect(result.stdout).toBe("");
    expect(result.stderr.startsWith("{")).toBe(false);
    expect(result.stderr).toContain("rerank_timeout");
    expect(result.stderr).toContain("hint:");
    expect(result.stderr).toContain("retry:");
  });
});

describe("CLI delete confirmation", () => {
  it("refuses to delete without --yes and never calls the ingestion service", async () => {
    const result = await runCli(["delete", DOCUMENT_ID]);

    expect(result.code).toBe(10);
    expect(result.stdout).toBe("");
    const error = errorBody(result.stderr);
    expect(error.code).toBe("confirmation_required");
    expect(error.retryable).toBe(false);
    expect(error.hint).toContain("--yes");
    expect(error.retry_argv).toEqual([
      "borges",
      "delete",
      DOCUMENT_ID,
      "--yes",
    ]);
    expect(calls.deletes).toEqual([]);
  });

  it("keeps confirmation_required readable with --format text", async () => {
    const result = await runCli(["delete", DOCUMENT_ID, "--format", "text"]);

    expect(result.code).toBe(10);
    expect(result.stdout).toBe("");
    expect(result.stderr.startsWith("{")).toBe(false);
    expect(result.stderr).toContain("confirmation_required");
    expect(result.stderr).toContain("--yes");
    expect(calls.deletes).toEqual([]);
  });

  it("deletes through the ingestion service when --yes is passed", async () => {
    const result = await runCli(["delete", DOCUMENT_ID, "--yes"]);

    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      data: { documentId: DOCUMENT_ID, deleted: true },
    });
    expect(result.stderr).toBe("");
    expect(calls.deletes).toEqual([DOCUMENT_ID]);
  });
});

async function runCli(
  argv: string[],
  options: { signal?: AbortSignal } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const cli = createCli(deps, {
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  const code = await cli.run(argv);
  return { code, stdout: stdout.join(""), stderr: stderr.join("") };
}

function jsonEnvelopes(stdout: string): unknown[] {
  return stdout.split(/\n(?=\{)/).map((chunk) => JSON.parse(chunk));
}

function throwInjected(operation: InjectedOperation): void {
  const error = injected[operation];
  if (error !== undefined) {
    throw error;
  }
}

function errorBody(stderr: string): CliErrorBody {
  const payload = JSON.parse(stderr) as {
    ok?: boolean;
    error?: CliErrorBody;
  };
  expect(payload.ok).toBe(false);
  if (payload.error === undefined) {
    throw new Error("CLI stderr has no error envelope");
  }
  return payload.error;
}
