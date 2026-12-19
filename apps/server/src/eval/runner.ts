import { createHash } from "node:crypto";
import { access, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type {
  AgentSearch,
  AgentService,
  AgentVerification,
} from "../agent/index.js";
import type { IngestionService } from "../ingestion/index.js";
import type { RetrievalService } from "../retrieval/index.js";
import {
  attributeEvalQuestion,
  matchedTitles,
  matchesExpectedSubstrings,
} from "./metrics.js";
import {
  type EvalDataset,
  type EvalDocument,
  type EvalIngestSummary,
  type EvalLang,
  type EvalLangFilter,
  type EvalQuestion,
  type EvalQuestionResult,
  type EvalRunMode,
  evalDatasetSchema,
  evalIngestSummarySchema,
  evalLangSchema,
} from "./schema.js";

export const EVAL_SOURCE_IDS = {
  zh: "6f0d1e9a-4f3c-4e5b-9a7d-2c8b1f0e9d42",
  en: "6f0d1e9a-4f3c-4e5b-9a7d-2c8b1f0e9d43",
} as const satisfies Record<EvalLang, string>;
export const EVAL_SOURCE_NAMES = {
  zh: "borges-eval-zh",
  en: "borges-eval-en",
} as const satisfies Record<EvalLang, string>;
export const EVAL_MANIFEST_FILES = {
  zh: "ingest-manifest-zh.json",
  en: "ingest-manifest-en.json",
} as const satisfies Record<EvalLang, string>;

const LEGACY_MANIFEST_FILE = "ingest-manifest.json";

const CONTENT_PREFIX_CHARS = 160;

const manifestDocumentSchema = z.object({
  title: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  documentId: z.string().min(1),
});

const manifestSchema = z.object({
  schemaVersion: z.literal(3),
  indexProfile: z.string().regex(/^[0-9a-f]{64}$/),
  datasetName: z.string().min(1),
  sourceId: z.string().min(1),
  lang: evalLangSchema,
  updatedAt: z.string().min(1),
  documents: z.array(manifestDocumentSchema),
});

type EvalIngestManifest = z.infer<typeof manifestSchema>;
type ManifestEntry = EvalIngestManifest["documents"][number];

export type EvalIngestion = Pick<
  IngestionService,
  "checkIndexProfile" | "listDocuments" | "submitDocument" | "deleteDocument"
>;

export interface EvalRunnerDependencies {
  ingestion: EvalIngestion;
  retrieval: RetrievalService;
  agent?: AgentService;
  datasetDir: string;
  sourceIds: Record<EvalLang, string>;
  topK: number;
  mode: EvalRunMode;
  lang?: EvalLangFilter;
  reingest?: boolean;
  ensureSources?: (langs: EvalLang[]) => Promise<void>;
  now?: () => number;
  wallClock?: () => Date;
}

export interface EvalRunResult {
  dataset: EvalDataset;
  results: EvalQuestionResult[];
  ingest: EvalIngestSummary;
  sourceIds: string[];
  indexProfiles: Record<string, string>;
  startedAt: string;
  finishedAt: string;
}

interface IngestedCorpus {
  titlesByDocumentId: Map<string, string>;
  summary: EvalRunResult["ingest"];
}

export async function loadEvalDataset(
  datasetDir: string,
): Promise<EvalDataset> {
  const file = path.join(path.resolve(datasetDir), "dataset.json");
  let content: string;
  try {
    content = await readFile(file, "utf8");
  } catch (error) {
    throw new Error(
      `failed to read eval dataset ${file}: ${messageOf(error)}`,
      { cause: error },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    throw new Error(`eval dataset is not valid JSON: ${file}`, {
      cause: error,
    });
  }
  return evalDatasetSchema.parse(parsed);
}

export async function runEval(
  dependencies: EvalRunnerDependencies,
): Promise<EvalRunResult> {
  const lang = dependencies.lang ?? "all";
  const clock = dependencies.now ?? (() => performance.now());
  const wallClock = dependencies.wallClock ?? (() => new Date());
  assertTopK(dependencies.topK);
  if (dependencies.mode === "full" && !dependencies.agent) {
    throw new Error("full eval mode requires an agent service");
  }

  const datasetDir = path.resolve(dependencies.datasetDir);
  const dataset = await loadEvalDataset(datasetDir);
  const questions =
    lang === "all"
      ? dataset.questions
      : dataset.questions.filter((question) => question.lang === lang);
  if (questions.length === 0) {
    throw new Error(
      `dataset ${dataset.name} has no questions for lang ${lang}`,
    );
  }
  const activeLangs: EvalLang[] =
    lang === "all"
      ? (["zh", "en"] as const).filter((candidate) =>
          questions.some((question) => question.lang === candidate),
        )
      : [lang];

  const startedAt = wallClock().toISOString();
  // Validate every source and manifest before the first write, including --reingest.
  const plans: IngestCorpusInput[] = [];
  for (const language of activeLangs) {
    const documents = dataset.documents.filter(
      (document) => document.lang === language,
    );
    if (documents.length === 0) {
      throw new Error(
        `dataset ${dataset.name} has no documents for lang ${language}`,
      );
    }
    const manifestPath = path.join(datasetDir, EVAL_MANIFEST_FILES[language]);
    const sourceId = dependencies.sourceIds[language];
    const indexProfile =
      await dependencies.ingestion.checkIndexProfile(sourceId);
    const previousManifest = await readManifest(manifestPath);
    if (
      previousManifest &&
      (previousManifest.indexProfile !== indexProfile ||
        previousManifest.datasetName !== dataset.name ||
        previousManifest.sourceId !== sourceId ||
        previousManifest.lang !== language)
    ) {
      throw new Error(
        "eval manifest does not match the source, dataset or index profile; use an isolated dataset copy",
      );
    }
    plans.push({
      indexProfile,
      ingestion: dependencies.ingestion,
      dataset,
      datasetDir,
      documents,
      lang: language,
      sourceId,
      reingest: dependencies.reingest ?? false,
      previousManifest,
      manifestPath,
      now: wallClock,
    });
  }
  await dependencies.ensureSources?.(activeLangs);
  const ingestedByLang = new Map<EvalLang, IngestedCorpus>();
  for (const plan of plans) {
    ingestedByLang.set(plan.lang, await ingestCorpus(plan));
  }

  const results: EvalQuestionResult[] = [];
  for (const question of questions) {
    const ingested = ingestedByLang.get(question.lang);
    if (!ingested) {
      throw new Error(
        `no ingested corpus for question ${question.id} lang ${question.lang}`,
      );
    }
    results.push(
      await evaluateQuestion({
        question,
        retrieval: dependencies.retrieval,
        agent: dependencies.mode === "full" ? dependencies.agent : undefined,
        sourceId: dependencies.sourceIds[question.lang],
        topK: dependencies.topK,
        titlesByDocumentId: ingested.titlesByDocumentId,
        clock,
      }),
    );
  }
  const finishedAt = wallClock().toISOString();
  return {
    dataset,
    results,
    ingest: sumIngest([...ingestedByLang.values()].map((item) => item.summary)),
    sourceIds: plans.map((plan) => plan.sourceId),
    indexProfiles: Object.fromEntries(
      plans.map((plan) => [plan.sourceId, plan.indexProfile]),
    ),
    startedAt,
    finishedAt,
  };
}

interface IngestCorpusInput {
  ingestion: EvalIngestion;
  dataset: EvalDataset;
  datasetDir: string;
  documents: EvalDocument[];
  lang: EvalLang;
  sourceId: string;
  reingest: boolean;
  indexProfile: string;
  previousManifest: EvalIngestManifest | null;
  manifestPath: string;
  now: () => Date;
}

async function ingestCorpus(input: IngestCorpusInput): Promise<IngestedCorpus> {
  const entries = new Map<string, ManifestEntry>();
  if (input.previousManifest) {
    // A restored or partially reingested source can have new IDs for the same files.
    const active = await input.ingestion.listDocuments({
      sourceId: input.sourceId,
    });
    // A source that was empty during preflight may have been bound by a
    // concurrent writer. Recheck after taking the snapshot of IDs we may delete.
    if (
      active.length &&
      (await input.ingestion.checkIndexProfile(input.sourceId)) !==
        input.indexProfile
    ) {
      throw new Error("eval index profile changed after preflight");
    }
    const byTitle = new Map(active.map((doc) => [doc.title, doc]));
    for (const entry of input.previousManifest.documents) {
      const current = byTitle.get(entry.title);
      if (current?.contentHash === entry.sha256) {
        entries.set(entry.title, { ...entry, documentId: current.documentId });
      }
    }
  }

  const titlesByDocumentId = new Map<string, string>();
  let submitted = 0;
  let reused = 0;
  let deleted = 0;
  const ordered = [...input.documents].sort(compareTitles);
  for (const document of ordered) {
    const filePath = resolveCorpusPath(input.datasetDir, document.path);
    const sha256 = await sha256File(filePath);
    if (sha256 !== document.sha256) {
      throw new Error(
        `sha256 mismatch for ${document.title}: dataset expects ${document.sha256}, file has ${sha256}`,
      );
    }
    const previous = entries.get(document.title);
    let documentId: string;
    if (!input.reingest && previous?.sha256 === sha256) {
      documentId = previous.documentId;
      reused += 1;
    } else {
      if (previous) {
        await input.ingestion.deleteDocument(previous.documentId);
        deleted += 1;
      }
      const job = await input.ingestion.submitDocument({
        sourceId: input.sourceId,
        filePath,
        title: document.title,
      });
      if (job.status !== "READY" || !job.documentId) {
        throw new Error(
          `ingestion failed for ${document.title}: ${job.status}${job.errorCode ? ` ${job.errorCode}` : ""}${job.errorMessage ? ` ${job.errorMessage}` : ""}`,
        );
      }
      documentId = job.documentId;
      submitted += 1;
      entries.set(document.title, {
        title: document.title,
        sha256,
        documentId,
      });
    }
    const existingTitle = titlesByDocumentId.get(documentId);
    if (existingTitle !== undefined && existingTitle !== document.title) {
      throw new Error(
        `document id ${documentId} is mapped to both ${existingTitle} and ${document.title}`,
      );
    }
    titlesByDocumentId.set(documentId, document.title);
  }

  const currentTitles = new Set(ordered.map((document) => document.title));
  for (const [title, entry] of [...entries]) {
    if (currentTitles.has(title)) {
      continue;
    }
    await input.ingestion.deleteDocument(entry.documentId);
    deleted += 1;
    entries.delete(title);
  }

  const manifest: EvalIngestManifest = {
    schemaVersion: 3,
    indexProfile: input.indexProfile,
    datasetName: input.dataset.name,
    sourceId: input.sourceId,
    lang: input.lang,
    updatedAt: input.now().toISOString(),
    documents: [...entries.values()].sort(compareTitles),
  };
  const temporary = `${input.manifestPath}.tmp-${process.pid}`;
  await writeFile(temporary, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  await rename(temporary, input.manifestPath);

  return {
    titlesByDocumentId,
    summary: evalIngestSummarySchema.parse({
      documents: ordered.length,
      submitted,
      reused,
      deleted,
    }),
  };
}

function sumIngest(summaries: readonly EvalIngestSummary[]): EvalIngestSummary {
  return evalIngestSummarySchema.parse({
    documents: summaries.reduce((sum, item) => sum + item.documents, 0),
    submitted: summaries.reduce((sum, item) => sum + item.submitted, 0),
    reused: summaries.reduce((sum, item) => sum + item.reused, 0),
    deleted: summaries.reduce((sum, item) => sum + item.deleted, 0),
  });
}

interface EvaluateQuestionInput {
  question: EvalQuestion;
  retrieval: RetrievalService;
  agent: AgentService | undefined;
  sourceId: string;
  topK: number;
  titlesByDocumentId: Map<string, string>;
  clock: () => number;
}

async function evaluateQuestion(
  input: EvaluateQuestionInput,
): Promise<EvalQuestionResult> {
  const retrievalStarted = input.clock();
  const hits = await input.retrieval.search({
    query: input.question.query,
    sourceIds: [input.sourceId],
    mode: input.question.mode,
    topK: input.topK,
  });
  const retrievalLatencyMs = elapsed(retrievalStarted, input.clock());

  const retrievalHits = hits.slice(0, input.topK).map((hit) => ({
    chunkId: hit.chunkId,
    documentId: hit.documentId,
    documentTitle: input.titlesByDocumentId.get(hit.documentId) ?? null,
    score: hit.score,
    contentPrefix: hit.content.slice(0, CONTENT_PREFIX_CHARS),
  }));

  let agent: EvalQuestionResult["agent"] = null;
  const matchedAgentDocs = new Set<string>();
  if (input.agent) {
    const searches: AgentSearch[] = [];
    let verification: AgentVerification | undefined;
    const agentStarted = input.clock();
    const response = await input.agent.ask(
      { query: input.question.query, sourceIds: [input.sourceId] },
      (search) => searches.push(search),
      (value) => {
        verification = value;
      },
    );
    const latencyMs = elapsed(agentStarted, input.clock());

    // The agent may rewrite the query, change modes or retrieve beyond top-k.
    const documentIdByChunkId = new Map<string, string>();
    for (const search of searches) {
      for (const hit of search.hits) {
        if (hit.sourceId !== input.sourceId) {
          continue;
        }
        documentIdByChunkId.set(hit.chunkId, hit.documentId);
        const title = input.titlesByDocumentId.get(hit.documentId);
        if (
          title !== undefined &&
          input.question.expectedDocTitles.includes(title)
        ) {
          matchedAgentDocs.add(hit.documentId);
        }
      }
    }
    const citationDocumentIds = new Set<string>();
    for (const citation of response.citations) {
      const documentId = documentIdByChunkId.get(citation.chunkId);
      if (citation.sourceId === input.sourceId && documentId) {
        citationDocumentIds.add(documentId);
      }
    }
    agent = {
      searches,
      verification,
      refused: response.refused,
      answer: response.answer,
      answerMatched:
        !input.question.expectRefusal &&
        matchesExpectedSubstrings(
          response.answer,
          input.question.expectedSubstrings,
        ),
      citationCount: response.citations.length,
      citationChunkIds: response.citations.map((citation) => citation.chunkId),
      citationDocumentIds: [...citationDocumentIds],
      citationMatchedExpected: [...citationDocumentIds].some((id) =>
        matchedAgentDocs.has(id),
      ),
      latencyMs,
    };
  }

  const result: EvalQuestionResult = {
    id: input.question.id,
    lang: input.question.lang,
    category: input.question.category,
    mode: input.question.mode,
    query: input.question.query,
    expectRefusal: input.question.expectRefusal,
    expectedDocTitles: input.question.expectedDocTitles,
    expectedSubstrings: input.question.expectedSubstrings,
    attribution: null,
    retrieval: {
      latencyMs: retrievalLatencyMs,
      hits: retrievalHits,
    },
    agent,
  };
  return {
    ...result,
    attribution: attributeEvalQuestion({
      expectRefusal: result.expectRefusal,
      matchedExpectedDocs: agent
        ? matchedAgentDocs.size
        : matchedTitles(result).size,
      expectedDocs: result.expectedDocTitles.length,
      agent: result.agent,
    }),
  };
}

async function readManifest(
  manifestPath: string,
): Promise<EvalIngestManifest | null> {
  let content: string;
  try {
    content = await readFile(manifestPath, "utf8");
  } catch (error) {
    if (!isNotFound(error)) throw error;
    try {
      await access(path.join(path.dirname(manifestPath), LEGACY_MANIFEST_FILE));
    } catch (legacyError) {
      if (isNotFound(legacyError)) return null;
      throw legacyError;
    }
    throw new Error(
      "legacy eval manifest has no index profile; use an isolated dataset copy",
    );
  }
  try {
    const data: unknown = JSON.parse(content);
    if (z.object({ schemaVersion: z.literal(2) }).safeParse(data).success) {
      throw new Error(
        "legacy eval manifest has no index profile; use an isolated dataset copy",
      );
    }
    return manifestSchema.parse(data);
  } catch (error) {
    throw new Error(
      `invalid eval ingest manifest ${manifestPath}: ${messageOf(error)}`,
      { cause: error },
    );
  }
}

function resolveCorpusPath(datasetDir: string, relativePath: string): string {
  const root = path.resolve(datasetDir);
  const target = path.resolve(root, relativePath);
  const relative = path.relative(root, target);
  if (
    relative.length === 0 ||
    relative.startsWith("..") ||
    path.isAbsolute(relative)
  ) {
    throw new Error(
      `corpus path escapes the dataset directory: ${relativePath}`,
    );
  }
  return target;
}

async function sha256File(filePath: string): Promise<string> {
  const content = await readFile(filePath);
  return createHash("sha256").update(content).digest("hex");
}

function elapsed(startedAt: number, finishedAt: number): number {
  return Math.max(0, finishedAt - startedAt);
}

function compareTitles(
  left: { title: string },
  right: { title: string },
): number {
  return left.title < right.title ? -1 : left.title > right.title ? 1 : 0;
}

function assertTopK(topK: number): void {
  if (!Number.isInteger(topK) || topK < 1) {
    throw new Error(`topK must be a positive integer, received ${topK}`);
  }
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code: unknown }).code === "ENOENT"
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
