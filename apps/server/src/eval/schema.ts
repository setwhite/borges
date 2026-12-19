import { z } from "zod";

export const EVAL_SCHEMA_VERSION = 1;
export const EVAL_REPORT_SCHEMA_VERSION = 3;

export const evalLangSchema = z.enum(["zh", "en"]);
export const evalCategorySchema = z.enum([
  "fact",
  "multi_hop",
  "out_of_corpus",
]);
export const evalModeSchema = z.enum(["hybrid", "hyperedge", "rg"]);
export const evalRunModeSchema = z.enum(["full", "retrieval-only"]);
export const evalLangFilterSchema = z.enum(["all", "zh", "en"]);

export const evalAttributionSchema = z.enum([
  "pass",
  "retrieval_miss",
  "retrieval_partial",
  "agent_citation_miss",
  "false_refusal",
  "false_answer",
]);

const nonEmptyString = z.string().trim().min(1);
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const rateSchema = z.number().min(0).max(1).nullable();

export const evalSourceSchema = z.object({
  name: nonEmptyString,
  url: z.string().url(),
  license: nonEmptyString,
});

export const evalDocumentSchema = z.object({
  id: nonEmptyString,
  title: nonEmptyString,
  lang: evalLangSchema,
  path: nonEmptyString,
  sha256: sha256Schema,
});

export const evalQuestionSchema = z
  .object({
    id: nonEmptyString,
    lang: evalLangSchema,
    category: evalCategorySchema,
    mode: evalModeSchema,
    query: nonEmptyString,
    expectedDocTitles: z.array(nonEmptyString),
    expectedSubstrings: z.array(nonEmptyString),
    expectRefusal: z.boolean(),
  })
  .superRefine((question, context) => {
    const answerable = question.category !== "out_of_corpus";
    if (answerable) {
      if (question.expectRefusal) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["expectRefusal"],
          message: "answerable questions must set expectRefusal to false",
        });
      }
      if (question.expectedDocTitles.length === 0) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["expectedDocTitles"],
          message: "answerable questions need at least one expected document",
        });
      }
      if (question.expectedSubstrings.length === 0) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["expectedSubstrings"],
          message: "answerable questions need at least one expected substring",
        });
      }
      return;
    }
    if (!question.expectRefusal) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["expectRefusal"],
        message: "out_of_corpus questions must set expectRefusal to true",
      });
    }
    if (question.expectedDocTitles.length > 0) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["expectedDocTitles"],
        message: "out_of_corpus questions must not expect documents",
      });
    }
    if (question.expectedSubstrings.length > 0) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["expectedSubstrings"],
        message: "out_of_corpus questions must not expect substrings",
      });
    }
  });

export const evalDatasetSchema = z
  .object({
    schemaVersion: z.literal(EVAL_SCHEMA_VERSION),
    name: nonEmptyString,
    seed: z.number().int(),
    sources: z.array(evalSourceSchema).min(1),
    documents: z.array(evalDocumentSchema).min(1),
    questions: z.array(evalQuestionSchema).min(1),
  })
  .superRefine((dataset, context) => {
    const documentTitles = new Set<string>();
    const documentIds = new Set<string>();
    const documentPaths = new Set<string>();
    dataset.documents.forEach((document, index) => {
      if (documentTitles.has(document.title)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["documents", index, "title"],
          message: `duplicate document title: ${document.title}`,
        });
      }
      documentTitles.add(document.title);
      if (documentIds.has(document.id)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["documents", index, "id"],
          message: `duplicate document id: ${document.id}`,
        });
      }
      documentIds.add(document.id);
      if (documentPaths.has(document.path)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["documents", index, "path"],
          message: `duplicate document path: ${document.path}`,
        });
      }
      documentPaths.add(document.path);
    });
    const questionIds = new Set<string>();
    dataset.questions.forEach((question, index) => {
      if (questionIds.has(question.id)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["questions", index, "id"],
          message: `duplicate question id: ${question.id}`,
        });
      }
      questionIds.add(question.id);
      for (const title of question.expectedDocTitles) {
        if (!documentTitles.has(title)) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["questions", index, "expectedDocTitles"],
            message: `expected document is not in the dataset: ${title}`,
          });
        }
      }
    });
  });

export const evalLatencyPercentilesSchema = z.object({
  p50: z.number().nonnegative().nullable(),
  p95: z.number().nonnegative().nullable(),
});

export const evalAttributionCountsSchema = z.object({
  pass: z.number().int().nonnegative(),
  retrieval_miss: z.number().int().nonnegative(),
  retrieval_partial: z.number().int().nonnegative(),
  agent_citation_miss: z.number().int().nonnegative(),
  false_refusal: z.number().int().nonnegative(),
  false_answer: z.number().int().nonnegative(),
});

export const evalMetricsSchema = z.object({
  questions: z.number().int().nonnegative(),
  answerable: z.number().int().nonnegative(),
  outOfCorpus: z.number().int().nonnegative(),
  agentEvaluated: z.number().int().nonnegative(),
  recallAtK: rateSchema,
  mrr: rateSchema,
  allEvidenceHit: rateSchema,
  topKPrecision: rateSchema,
  citationHitRate: rateSchema,
  outOfCorpusRefusalRate: rateSchema,
  inCorpusFalseRefusalRate: rateSchema,
  retrievalLatencyMs: evalLatencyPercentilesSchema,
  agentLatencyMs: evalLatencyPercentilesSchema,
  attributions: evalAttributionCountsSchema,
});

export const evalRetrievalHitSchema = z.object({
  chunkId: nonEmptyString,
  documentId: nonEmptyString,
  documentTitle: nonEmptyString.nullable(),
  score: z.number(),
  contentPrefix: z.string(),
});

// Optional for v3 reports written before citation replay.
const agentSearchSchema = z.object({
  mode: evalModeSchema,
  query: nonEmptyString.optional(),
  hits: z.array(
    z.object({
      chunkId: nonEmptyString,
      documentId: nonEmptyString,
      sourceId: nonEmptyString,
      semanticScore: z.number().finite().nullable().optional(),
    }),
  ),
});

const verificationSchema = z.object({
  proposal: z
    .object({
      refused: z.boolean(),
      hasText: z.boolean(),
      citationChunkIds: z.array(z.string()),
    })
    .nullable(),
  rgScores: z.array(
    z.object({
      chunkId: nonEmptyString,
      score: z.number().finite().nullable(),
    }),
  ),
});

export const evalQuestionResultSchema = z.object({
  id: nonEmptyString,
  lang: evalLangSchema,
  category: evalCategorySchema,
  mode: evalModeSchema,
  query: nonEmptyString,
  expectRefusal: z.boolean(),
  expectedDocTitles: z.array(nonEmptyString),
  expectedSubstrings: z.array(nonEmptyString),
  attribution: evalAttributionSchema.nullable(),
  retrieval: z.object({
    latencyMs: z.number().nonnegative(),
    hits: z.array(evalRetrievalHitSchema),
  }),
  agent: z
    .object({
      refused: z.boolean(),
      answer: z.string(),
      answerMatched: z.boolean(),
      searches: z.array(agentSearchSchema),
      verification: verificationSchema.optional(),
      citationCount: z.number().int().nonnegative(),
      citationChunkIds: z.array(nonEmptyString),
      citationDocumentIds: z.array(nonEmptyString),
      citationMatchedExpected: z.boolean(),
      latencyMs: z.number().nonnegative(),
    })
    .nullable(),
});

export const evalIngestSummarySchema = z.object({
  documents: z.number().int().nonnegative(),
  submitted: z.number().int().nonnegative(),
  reused: z.number().int().nonnegative(),
  deleted: z.number().int().nonnegative(),
});

export const evalReportSchema = z.object({
  schemaVersion: z.literal(EVAL_REPORT_SCHEMA_VERSION),
  dataset: z.object({
    name: nonEmptyString,
    seed: z.number().int(),
    documentCount: z.number().int().nonnegative(),
    positiveDocumentCount: z.number().int().nonnegative(),
    distractorDocumentCount: z.number().int().nonnegative(),
    questionCount: z.number().int().nonnegative(),
  }),
  datasetSources: z.array(evalSourceSchema).min(1),
  licenses: z
    .array(
      z.object({
        name: nonEmptyString,
        license: nonEmptyString,
      }),
    )
    .min(1),
  metricNotes: z.array(nonEmptyString).min(1),
  run: z.object({
    mode: evalRunModeSchema,
    lang: evalLangFilterSchema,
    topK: z.number().int().positive(),
    sourceIds: z.array(nonEmptyString).min(1),
    indexProfiles: z.record(nonEmptyString, sha256Schema),
    startedAt: z.string().datetime(),
    finishedAt: z.string().datetime(),
    durationMs: z.number().nonnegative(),
    gitCommit: nonEmptyString.nullable(),
    models: z.object({
      llm: nonEmptyString.nullable(),
      embedding: nonEmptyString.nullable(),
      rerank: nonEmptyString.nullable(),
    }),
    rerank: z
      .object({
        mode: z.enum(["always", "off"]),
        maxCandidates: z.number().int().positive().nullable(),
        maxRequests: z.number().int().nonnegative().nullable(),
        cacheEnabled: z.boolean(),
        usage: z
          .object({
            requests: z.number().int().nonnegative(),
            documents: z.number().int().nonnegative(),
            reportedTokens: z.number().int().nonnegative(),
            unreportedRequests: z.number().int().nonnegative(),
            cacheHits: z.number().int().nonnegative(),
          })
          .nullable(),
      })
      .optional(),
    agentRefusalThreshold: nonEmptyString.nullable(),
    ingest: evalIngestSummarySchema,
  }),
  overall: evalMetricsSchema,
  byLang: z.object({
    zh: evalMetricsSchema.optional(),
    en: evalMetricsSchema.optional(),
  }),
  byCategory: z.object({
    fact: evalMetricsSchema.optional(),
    multi_hop: evalMetricsSchema.optional(),
    out_of_corpus: evalMetricsSchema.optional(),
  }),
  results: z.array(evalQuestionResultSchema),
});

export const evalSanitizedHitSchema = z.object({
  documentId: nonEmptyString,
  score: z.number(),
});

export const evalSanitizedQuestionResultSchema = z.object({
  id: nonEmptyString,
  lang: evalLangSchema,
  category: evalCategorySchema,
  mode: evalModeSchema,
  expectRefusal: z.boolean(),
  attribution: evalAttributionSchema.nullable(),
  retrieval: z.object({
    latencyMs: z.number().nonnegative(),
    hits: z.array(evalSanitizedHitSchema),
  }),
  agent: z
    .object({
      refused: z.boolean(),
      answerMatched: z.boolean(),
      citationCount: z.number().int().nonnegative(),
      citationDocumentIds: z.array(nonEmptyString),
      citationMatchedExpected: z.boolean(),
      latencyMs: z.number().nonnegative(),
    })
    .nullable(),
});

export const evalSanitizedReportSchema = evalReportSchema
  .omit({ results: true })
  .extend({ results: z.array(evalSanitizedQuestionResultSchema) });

export type EvalLang = z.infer<typeof evalLangSchema>;
export type EvalCategory = z.infer<typeof evalCategorySchema>;
export type EvalMode = z.infer<typeof evalModeSchema>;
export type EvalRunMode = z.infer<typeof evalRunModeSchema>;
export type EvalLangFilter = z.infer<typeof evalLangFilterSchema>;
export type EvalAttribution = z.infer<typeof evalAttributionSchema>;
export type EvalSource = z.infer<typeof evalSourceSchema>;
export type EvalDocument = z.infer<typeof evalDocumentSchema>;
export type EvalQuestion = z.infer<typeof evalQuestionSchema>;
export type EvalDataset = z.infer<typeof evalDatasetSchema>;
export type EvalLatencyPercentiles = z.infer<
  typeof evalLatencyPercentilesSchema
>;
export type EvalAttributionCounts = z.infer<typeof evalAttributionCountsSchema>;
export type EvalMetrics = z.infer<typeof evalMetricsSchema>;
export type EvalRetrievalHit = z.infer<typeof evalRetrievalHitSchema>;
export type EvalQuestionResult = z.infer<typeof evalQuestionResultSchema>;
export type EvalIngestSummary = z.infer<typeof evalIngestSummarySchema>;
export type EvalReport = z.infer<typeof evalReportSchema>;
export type EvalSanitizedHit = z.infer<typeof evalSanitizedHitSchema>;
export type EvalSanitizedQuestionResult = z.infer<
  typeof evalSanitizedQuestionResultSchema
>;
export type EvalSanitizedReport = z.infer<typeof evalSanitizedReportSchema>;
