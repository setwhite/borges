import { createHash } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { AgentSeam } from "../agent/index.js";
import type { IngestionSeam } from "../ingestion/index.js";
import type { RetrievalSeam } from "../retrieval/index.js";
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
  schemaVersion: z.literal(2),
  datasetName: z.string().min(1),
  sourceId: z.string().min(1),
  lang: evalLangSchema,
  updatedAt: z.string().min(1),
  documents: z.array(manifestDocumentSchema),
});

const legacyManifestSchema = z.object({
  schemaVersion: z.literal(1),
  datasetName: z.string().min(1),
  sourceId: z.string().min(1),
  documents: z.array(manifestDocumentSchema),
});

type EvalIngestManifest = z.infer<typeof manifestSchema>;
type LegacyEvalIngestManifest = z.infer<typeof legacyManifestSchema>;
type ManifestEntry = EvalIngestManifest["documents"][number];

export interface EvalRunnerDependencies {
  ingestion: IngestionSeam;
  retrieval: RetrievalSeam;
  agent?: AgentSeam;
  datasetDir: string;
  sourceIds: Record<EvalLang, string>;
  topK: number;
  mode: EvalRunMode;
  lang?: EvalLangFilter;
  reingest?: boolean;
  now?: () => number;
  wallClock?: () => Date;
}

export interface EvalRunResult {
  dataset: EvalDataset;
  results: EvalQuestionResult[];
  ingest: EvalIngestSummary;
  sourceIds: string[];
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
    throw new Error("full eval mode requires an agent seam");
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
  const ingestedByLang = new Map<EvalLang, IngestedCorpus>();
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
    const previousManifest = await readManifest(manifestPath);
    const legacyManifest = previousManifest
      ? null
      : await readLegacyManifest(path.join(datasetDir, LEGACY_MANIFEST_FILE));
    const inheritedManifest =
      previousManifest ??
      (legacyManifest?.sourceId === sourceId
        ? legacyToManifest(legacyManifest, language)
        : null);
    const ingested = await ingestCorpus({
      ingestion: dependencies.ingestion,
      dataset,
      datasetDir,
      documents,
      lang: language,
      sourceId,
      reingest: dependencies.reingest ?? false,
      previousManifest: inheritedManifest,
      manifestPath,
      now: wallClock,
    });
    ingestedByLang.set(language, ingested);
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
    sourceIds: activeLangs.map((language) => dependencies.sourceIds[language]),
    startedAt,
    finishedAt,
  };
}

interface IngestCorpusInput {
  ingestion: IngestionSeam;
  dataset: EvalDataset;
  datasetDir: string;
  documents: EvalDocument[];
  lang: EvalLang;
  sourceId: string;
  reingest: boolean;
  previousManifest: EvalIngestManifest | null;
  manifestPath: string;
  now: () => Date;
}

async function ingestCorpus(input: IngestCorpusInput): Promise<IngestedCorpus> {
  const entries = new Map<string, ManifestEntry>();
  if (
    input.previousManifest &&
    input.previousManifest.sourceId === input.sourceId &&
    input.previousManifest.lang === input.lang
  ) {
    for (const entry of input.previousManifest.documents) {
      entries.set(entry.title, entry);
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
      if (previous && (input.reingest || previous.sha256 !== sha256)) {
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
    schemaVersion: 2,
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
  retrieval: RetrievalSeam;
  agent: AgentSeam | undefined;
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
  if (input.agent) {
    const agentStarted = input.clock();
    const response = await input.agent.ask({
      query: input.question.query,
      sourceIds: [input.sourceId],
    });
    const latencyMs = elapsed(agentStarted, input.clock());
    const documentIdByChunkId = new Map(
      hits.map((hit) => [hit.chunkId, hit.documentId]),
    );
    const citationDocumentIds = new Set<string>();
    let citationMatchedExpected = false;
    for (const citation of response.citations) {
      const documentId = documentIdByChunkId.get(citation.chunkId);
      if (!documentId) {
        continue;
      }
      citationDocumentIds.add(documentId);
      const title = input.titlesByDocumentId.get(documentId);
      if (
        title !== undefined &&
        input.question.expectedDocTitles.includes(title)
      ) {
        citationMatchedExpected = true;
      }
    }
    agent = {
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
      citationMatchedExpected,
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
      matchedExpectedDocs: matchedTitles(result).size,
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
    if (isNotFound(error)) {
      return null;
    }
    throw error;
  }
  try {
    return manifestSchema.parse(JSON.parse(content));
  } catch (error) {
    throw new Error(
      `invalid eval ingest manifest ${manifestPath}: ${messageOf(error)}`,
      { cause: error },
    );
  }
}

function legacyToManifest(
  legacy: LegacyEvalIngestManifest,
  lang: EvalLang,
): EvalIngestManifest {
  return {
    schemaVersion: 2,
    datasetName: legacy.datasetName,
    sourceId: legacy.sourceId,
    lang,
    updatedAt: new Date(0).toISOString(),
    documents: legacy.documents,
  };
}

async function readLegacyManifest(
  manifestPath: string,
): Promise<LegacyEvalIngestManifest | null> {
  let content: string;
  try {
    content = await readFile(manifestPath, "utf8");
  } catch (error) {
    if (isNotFound(error)) {
      return null;
    }
    throw error;
  }
  try {
    return legacyManifestSchema.parse(JSON.parse(content));
  } catch (error) {
    throw new Error(
      `invalid legacy eval ingest manifest ${manifestPath}: ${messageOf(error)}`,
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
