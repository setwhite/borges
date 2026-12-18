import {
  EVAL_REPORT_SCHEMA_VERSION,
  type EvalAttribution,
  type EvalAttributionCounts,
  type EvalCategory,
  type EvalDataset,
  type EvalIngestSummary,
  type EvalLang,
  type EvalLangFilter,
  type EvalLatencyPercentiles,
  type EvalMetrics,
  type EvalQuestionResult,
  type EvalReport,
  type EvalRetrievalHit,
  type EvalRunMode,
  type EvalSanitizedReport,
  evalReportSchema,
  evalSanitizedReportSchema,
} from "./schema.js";

const ATTRIBUTIONS: readonly EvalAttribution[] = [
  "pass",
  "retrieval_miss",
  "retrieval_partial",
  "agent_citation_miss",
  "false_refusal",
  "false_answer",
];

export const EVAL_METRIC_NOTES = [
  "MRR only considers the first relevant document.",
  "recall@k and MRR deduplicate hits by documentId before ranking.",
  "allEvidenceHit counts answerable questions whose expected documents are all present in the retrieved hits.",
  "topKPrecision is computed over answerable questions only.",
  "Retrieval metrics use the independent top-k search. Attribution uses that search in retrieval-only mode and the union of the agent's tool hits in full mode.",
  "citationHitRate counts answerable questions with a non-refusal and at least one citation from this question's tool hits pointing to an expected document. It does not measure factual support.",
] as const;

const LANGS: readonly EvalLang[] = ["zh", "en"];
const CATEGORIES: readonly EvalCategory[] = [
  "fact",
  "multi_hop",
  "out_of_corpus",
];

export interface EvalMetricsGroups {
  overall: EvalMetrics;
  byLang: { zh?: EvalMetrics; en?: EvalMetrics };
  byCategory: {
    fact?: EvalMetrics;
    multi_hop?: EvalMetrics;
    out_of_corpus?: EvalMetrics;
  };
}

export interface EvalReportRunInput {
  mode: EvalRunMode;
  lang: EvalLangFilter;
  topK: number;
  sourceIds: string[];
  indexProfiles: Record<string, string>;
  startedAt: string;
  finishedAt: string;
  gitCommit: string | null;
  models: {
    llm: string | null;
    embedding: string | null;
    rerank: string | null;
  };
  rerank?: EvalReport["run"]["rerank"];
  agentRefusalThreshold: string | null;
  ingest: EvalIngestSummary;
}

export interface BuildEvalReportInput {
  dataset: EvalDataset;
  results: EvalQuestionResult[];
  run: EvalReportRunInput;
}

export function attributeEvalQuestion(input: {
  expectRefusal: boolean;
  matchedExpectedDocs: number;
  expectedDocs?: number;
  agent: EvalQuestionResult["agent"];
}): EvalAttribution | null {
  if (input.expectRefusal) {
    if (!input.agent) {
      return null;
    }
    return input.agent.refused ? "pass" : "false_answer";
  }
  if (input.matchedExpectedDocs === 0) {
    return "retrieval_miss";
  }
  const expectedDocs = input.expectedDocs ?? input.matchedExpectedDocs;
  if (input.matchedExpectedDocs < expectedDocs) {
    return "retrieval_partial";
  }
  if (!input.agent) {
    return "pass";
  }
  if (input.agent.refused) {
    return "false_refusal";
  }
  if (!input.agent.answerMatched || !input.agent.citationMatchedExpected) {
    return "agent_citation_miss";
  }
  return "pass";
}

const SHORT_EXPECTED_CHARS = 2;
const ASCII_EXPECTED = /^[a-z0-9]+$/;
const ASCII_WORD = /[a-z0-9]/;
const NUMERIC_DATE_EXPECTED = /^[0-9]+[日天月年号时分秒]?$/;
const NUMERIC_DATE_SUFFIX_BLOCKLIST = new Set([
  "内",
  "后",
  "前",
  "左",
  "右",
  "以",
  "上",
  "下",
]);
const NEGATION_MARKERS = [
  "并不是",
  "不是",
  "并非",
  "不",
  "未",
  "没有",
  "无",
] as const;
const SINGLE_CHAR_DELIMITER = /[\s，。！？、；：,.!?;:]/;

export function matchesExpectedSubstrings(
  answer: string,
  expectedSubstrings: readonly string[],
): boolean {
  if (expectedSubstrings.length === 0) {
    return false;
  }
  const normalizedAnswer = normalizeForMatch(answer);
  if (normalizedAnswer.length === 0) {
    return false;
  }
  return expectedSubstrings.every((expected) => {
    const normalizedExpected = normalizeForMatch(expected);
    if (normalizedExpected.length === 0) {
      return false;
    }
    return matchesExpectedSubstring(normalizedAnswer, normalizedExpected);
  });
}

function matchesExpectedSubstring(answer: string, expected: string): boolean {
  if (charLength(expected) > SHORT_EXPECTED_CHARS) {
    return answer.includes(expected);
  }
  let index = answer.indexOf(expected);
  while (index !== -1) {
    if (isStrictShortMatch(answer, index, expected)) {
      return true;
    }
    index = answer.indexOf(expected, index + expected.length);
  }
  return false;
}

function isStrictShortMatch(
  answer: string,
  index: number,
  expected: string,
): boolean {
  const before = answer[index - 1];
  const after = answer[index + expected.length];
  if (ASCII_EXPECTED.test(expected)) {
    return !isAsciiWord(before) && !isAsciiWord(after);
  }
  if (NUMERIC_DATE_EXPECTED.test(expected)) {
    if (isAsciiDigit(before) || isAsciiDigit(after)) {
      return false;
    }
    if (after !== undefined && NUMERIC_DATE_SUFFIX_BLOCKLIST.has(after)) {
      return false;
    }
  }
  if (charLength(expected) === 1) {
    const beforeDelimiter =
      before === undefined || SINGLE_CHAR_DELIMITER.test(before);
    const afterDelimiter =
      after === undefined || SINGLE_CHAR_DELIMITER.test(after);
    if (!beforeDelimiter || !afterDelimiter) {
      return false;
    }
  }
  const beforeWindow = answer.slice(Math.max(0, index - 3), index);
  const afterWindow = answer.slice(
    index + expected.length,
    index + expected.length + 4,
  );
  return !NEGATION_MARKERS.some(
    (marker) => beforeWindow.endsWith(marker) || afterWindow.startsWith(marker),
  );
}

function charLength(value: string): number {
  return [...value].length;
}

function isAsciiWord(value: string | undefined): boolean {
  return value !== undefined && ASCII_WORD.test(value);
}

function isAsciiDigit(value: string | undefined): boolean {
  return value !== undefined && /[0-9]/.test(value);
}

export function computeEvalMetrics(
  results: readonly EvalQuestionResult[],
): EvalMetrics {
  const answerable = results.filter((result) => !result.expectRefusal);
  const outOfCorpus = results.filter((result) => result.expectRefusal);
  const agentEvaluated = results.filter((result) => result.agent !== null);
  const answerableWithAgent = answerable.filter(
    (result) => result.agent !== null,
  );
  const outOfCorpusWithAgent = outOfCorpus.filter(
    (result) => result.agent !== null,
  );

  const recallValues = answerable.map((result) => perQuestionRecall(result));
  const reciprocalRanks = answerable.map((result) => reciprocalRank(result));
  const allEvidenceHits = answerable.filter((result) => {
    if (result.expectedDocTitles.length === 0) {
      return false;
    }
    return matchedTitles(result).size === result.expectedDocTitles.length;
  });
  const citationHits = answerableWithAgent.filter((result) => {
    const agent = result.agent;
    return agent !== null && !agent.refused && agent.citationMatchedExpected;
  });
  const falseRefusals = answerableWithAgent.filter(
    (result) => result.agent?.refused === true,
  );
  const refusals = outOfCorpusWithAgent.filter(
    (result) => result.agent?.refused === true,
  );

  return {
    questions: results.length,
    answerable: answerable.length,
    outOfCorpus: outOfCorpus.length,
    agentEvaluated: agentEvaluated.length,
    recallAtK: meanOrNull(recallValues),
    mrr: meanOrNull(reciprocalRanks),
    allEvidenceHit: ratioOrNull(allEvidenceHits.length, answerable.length),
    topKPrecision: precisionAtK(answerable),
    citationHitRate: ratioOrNull(
      citationHits.length,
      answerableWithAgent.length,
    ),
    outOfCorpusRefusalRate: ratioOrNull(
      refusals.length,
      outOfCorpusWithAgent.length,
    ),
    inCorpusFalseRefusalRate: ratioOrNull(
      falseRefusals.length,
      answerableWithAgent.length,
    ),
    retrievalLatencyMs: percentiles(
      results.map((result) => result.retrieval.latencyMs),
    ),
    agentLatencyMs: percentiles(
      agentEvaluated.map((result) => result.agent?.latencyMs ?? 0),
    ),
    attributions: countAttributions(results),
  };
}

export function computeEvalMetricsGroups(
  results: readonly EvalQuestionResult[],
): EvalMetricsGroups {
  const byLang: EvalMetricsGroups["byLang"] = {};
  for (const lang of LANGS) {
    const group = results.filter((result) => result.lang === lang);
    if (group.length > 0) {
      byLang[lang] = computeEvalMetrics(group);
    }
  }
  const byCategory: EvalMetricsGroups["byCategory"] = {};
  for (const category of CATEGORIES) {
    const group = results.filter((result) => result.category === category);
    if (group.length > 0) {
      byCategory[category] = computeEvalMetrics(group);
    }
  }
  return {
    overall: computeEvalMetrics(results),
    byLang,
    byCategory,
  };
}

export function buildEvalReport(input: BuildEvalReportInput): EvalReport {
  const groups = computeEvalMetricsGroups(input.results);
  const runLangs = new Set(input.results.map((result) => result.lang));
  const questions = input.dataset.questions.filter((question) =>
    runLangs.has(question.lang),
  );
  const documents = input.dataset.documents.filter((document) =>
    runLangs.has(document.lang),
  );
  const positiveTitles = new Set<string>();
  for (const question of questions) {
    for (const title of question.expectedDocTitles) {
      positiveTitles.add(title);
    }
  }
  const positiveDocumentCount = positiveTitles.size;
  const report = {
    schemaVersion: EVAL_REPORT_SCHEMA_VERSION,
    dataset: {
      name: input.dataset.name,
      seed: input.dataset.seed,
      documentCount: documents.length,
      positiveDocumentCount,
      distractorDocumentCount: documents.length - positiveDocumentCount,
      questionCount: questions.length,
    },
    datasetSources: input.dataset.sources,
    licenses: input.dataset.sources.map((source) => ({
      name: source.name,
      license: source.license,
    })),
    metricNotes: [...EVAL_METRIC_NOTES],
    run: {
      mode: input.run.mode,
      lang: input.run.lang,
      topK: input.run.topK,
      sourceIds: input.run.sourceIds,
      indexProfiles: input.run.indexProfiles,
      startedAt: input.run.startedAt,
      finishedAt: input.run.finishedAt,
      durationMs: durationMs(input.run.startedAt, input.run.finishedAt),
      gitCommit: input.run.gitCommit,
      models: input.run.models,
      rerank: input.run.rerank,
      agentRefusalThreshold: input.run.agentRefusalThreshold,
      ingest: input.run.ingest,
    },
    overall: groups.overall,
    byLang: groups.byLang,
    byCategory: groups.byCategory,
    results: input.results,
  };
  return evalReportSchema.parse(report);
}

export function sanitizeEvalReport(report: EvalReport): EvalSanitizedReport {
  return evalSanitizedReportSchema.parse({
    ...report,
    results: report.results.map((result) => ({
      id: result.id,
      lang: result.lang,
      category: result.category,
      mode: result.mode,
      expectRefusal: result.expectRefusal,
      attribution: result.attribution,
      retrieval: {
        latencyMs: result.retrieval.latencyMs,
        hits: result.retrieval.hits.map((hit) => ({
          documentId: hit.documentId,
          score: hit.score,
        })),
      },
      agent: result.agent
        ? {
            refused: result.agent.refused,
            answerMatched: result.agent.answerMatched,
            citationCount: result.agent.citationCount,
            citationDocumentIds: result.agent.citationDocumentIds,
            citationMatchedExpected: result.agent.citationMatchedExpected,
            latencyMs: result.agent.latencyMs,
          }
        : null,
    })),
  });
}

function perQuestionRecall(result: EvalQuestionResult): number {
  const matched = matchedTitles(result);
  if (result.expectedDocTitles.length === 0) {
    return 0;
  }
  return matched.size / result.expectedDocTitles.length;
}

function reciprocalRank(result: EvalQuestionResult): number {
  const expected = new Set(result.expectedDocTitles);
  for (const [index, hit] of dedupeHits(result.retrieval.hits).entries()) {
    if (hit.documentTitle !== null && expected.has(hit.documentTitle)) {
      return 1 / (index + 1);
    }
  }
  return 0;
}

export function matchedTitles(result: EvalQuestionResult): Set<string> {
  const expected = new Set(result.expectedDocTitles);
  const matched = new Set<string>();
  for (const hit of dedupeHits(result.retrieval.hits)) {
    if (hit.documentTitle !== null && expected.has(hit.documentTitle)) {
      matched.add(hit.documentTitle);
    }
  }
  return matched;
}

function dedupeHits(hits: readonly EvalRetrievalHit[]): EvalRetrievalHit[] {
  const seen = new Set<string>();
  const deduped: EvalRetrievalHit[] = [];
  for (const hit of hits) {
    if (seen.has(hit.documentId)) {
      continue;
    }
    seen.add(hit.documentId);
    deduped.push(hit);
  }
  return deduped;
}

function precisionAtK(results: readonly EvalQuestionResult[]): number | null {
  let hitCount = 0;
  let expectedHitCount = 0;
  for (const result of results) {
    const expected = new Set(result.expectedDocTitles);
    for (const hit of dedupeHits(result.retrieval.hits)) {
      hitCount += 1;
      if (hit.documentTitle !== null && expected.has(hit.documentTitle)) {
        expectedHitCount += 1;
      }
    }
  }
  return ratioOrNull(expectedHitCount, hitCount);
}

function countAttributions(
  results: readonly EvalQuestionResult[],
): EvalAttributionCounts {
  const counts: EvalAttributionCounts = {
    pass: 0,
    retrieval_miss: 0,
    retrieval_partial: 0,
    agent_citation_miss: 0,
    false_refusal: 0,
    false_answer: 0,
  };
  for (const result of results) {
    if (
      result.attribution !== null &&
      ATTRIBUTIONS.includes(result.attribution)
    ) {
      counts[result.attribution] += 1;
    }
  }
  return counts;
}

function percentiles(values: readonly number[]): EvalLatencyPercentiles {
  if (values.length === 0) {
    return { p50: null, p95: null };
  }
  const sorted = [...values].sort((left, right) => left - right);
  return {
    p50: round(linearPercentile(sorted, 0.5), 3),
    p95: round(linearPercentile(sorted, 0.95), 3),
  };
}

function linearPercentile(
  sorted: readonly number[],
  percentile: number,
): number {
  const position = (sorted.length - 1) * percentile;
  const lowerIndex = Math.floor(position);
  const upperIndex = Math.ceil(position);
  const lower = sorted[lowerIndex] ?? 0;
  const upper = sorted[upperIndex] ?? lower;
  return lower + (upper - lower) * (position - lowerIndex);
}

function meanOrNull(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const total = values.reduce((sum, value) => sum + value, 0);
  return round(total / values.length, 4);
}

function ratioOrNull(numerator: number, denominator: number): number | null {
  if (denominator === 0) {
    return null;
  }
  return round(numerator / denominator, 4);
}

function durationMs(startedAt: string, finishedAt: string): number {
  const started = Date.parse(startedAt);
  const finished = Date.parse(finishedAt);
  if (!Number.isFinite(started) || !Number.isFinite(finished)) {
    return 0;
  }
  return round(Math.max(0, finished - started), 3);
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function normalizeForMatch(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}
