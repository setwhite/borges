export {
  EVAL_REPORT_SCHEMA_VERSION,
  EVAL_SCHEMA_VERSION,
  evalAttributionCountsSchema,
  evalAttributionSchema,
  evalCategorySchema,
  evalDatasetSchema,
  evalDocumentSchema,
  evalIngestSummarySchema,
  evalLangFilterSchema,
  evalLangSchema,
  evalLatencyPercentilesSchema,
  evalMetricsSchema,
  evalModeSchema,
  evalQuestionResultSchema,
  evalQuestionSchema,
  evalReportSchema,
  evalRetrievalHitSchema,
  evalRunModeSchema,
  evalSanitizedHitSchema,
  evalSanitizedQuestionResultSchema,
  evalSanitizedReportSchema,
  evalSourceSchema,
} from "./schema.js";

export {
  type ComposedEvalDataset,
  type ComposeEvalDatasetInput,
  type DraftDocument,
  type EvalCorpusFile,
  type EvalDatasetDraft,
  composeEvalDataset,
} from "./transform.js";
export {
  type RgbTransformInput,
  type RgbTransformOptions,
  transformRgbDataset,
} from "./rgb.js";
export {
  type MultiHopTransformInput,
  type MultiHopTransformOptions,
  transformMultiHopRagDataset,
} from "./multiHopRag.js";
export { replayCitations } from "./replay.js";
export { normalizeWhitespace } from "./sampling.js";

export {
  EVAL_METRIC_NOTES,
  type BuildEvalReportInput,
  type EvalMetricsGroups,
  type EvalReportRunInput,
  attributeEvalQuestion,
  buildEvalReport,
  computeEvalMetrics,
  computeEvalMetricsGroups,
  matchedTitles,
  matchesExpectedSubstrings,
  sanitizeEvalReport,
} from "./metrics.js";

export {
  type EvalIngestion,
  type EvalRunResult,
  type EvalRunnerDependencies,
  EVAL_MANIFEST_FILES,
  EVAL_SOURCE_IDS,
  EVAL_SOURCE_NAMES,
  loadEvalDataset,
  runEval,
} from "./runner.js";

export type {
  EvalAttribution,
  EvalAttributionCounts,
  EvalCategory,
  EvalDataset,
  EvalDocument,
  EvalIngestSummary,
  EvalLang,
  EvalLangFilter,
  EvalLatencyPercentiles,
  EvalMetrics,
  EvalMode,
  EvalQuestion,
  EvalQuestionResult,
  EvalReport,
  EvalRetrievalHit,
  EvalRunMode,
  EvalSanitizedHit,
  EvalSanitizedQuestionResult,
  EvalSanitizedReport,
  EvalSource,
} from "./schema.js";
