import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
  type AgentSearch,
  type AgentService,
  type AskRequest,
  type AskResponse,
  createAgentService,
} from "../src/agent/index.js";
import {
  EVAL_MANIFEST_FILES,
  EVAL_SOURCE_IDS,
  type EvalAttribution,
  type EvalCategory,
  type EvalDataset,
  type EvalDocument,
  type EvalIngestion,
  type EvalLang,
  type EvalQuestion,
  type EvalQuestionResult,
  attributeEvalQuestion,
  buildEvalReport,
  composeEvalDataset,
  computeEvalMetrics,
  computeEvalMetricsGroups,
  evalDatasetSchema,
  evalReportSchema,
  evalSanitizedReportSchema,
  matchesExpectedSubstrings,
  replayCitations,
  runEval,
  sanitizeEvalReport,
  transformMultiHopRagDataset,
  transformRgbDataset,
} from "../src/eval/index.js";
import type {
  DocumentView,
  IngestionJobView,
  ListDocumentsInput,
  SubmitDocumentInput,
} from "../src/ingestion/index.js";
import type {
  RetrievalService,
  SearchHit,
  SearchRequest,
} from "../src/retrieval/index.js";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

function document(overrides: Partial<EvalDocument> = {}): EvalDocument {
  return {
    id: "doc-a",
    title: "doc-a",
    lang: "zh",
    path: "corpus/doc-a.txt",
    sha256: SHA_A,
    ...overrides,
  };
}

function question(overrides: Partial<EvalQuestion> = {}): EvalQuestion {
  return {
    id: "q-1",
    lang: "zh",
    category: "fact",
    mode: "hybrid",
    query: "问题",
    expectedDocTitles: ["doc-a"],
    expectedSubstrings: ["答案"],
    expectRefusal: false,
    ...overrides,
  };
}

function dataset(overrides: Partial<EvalDataset> = {}): EvalDataset {
  return {
    schemaVersion: 1,
    name: "unit",
    seed: 42,
    sources: [{ name: "unit", url: "https://example.com", license: "MIT" }],
    documents: [document()],
    questions: [question()],
    ...overrides,
  };
}

function issuesOf(value: unknown): string[] {
  const result = evalDatasetSchema.safeParse(value);
  if (result.success) {
    return [];
  }
  return result.error.issues.map((issue) => issue.message);
}

describe("eval dataset schema", () => {
  it("accepts an answerable dataset whose expected titles exist", () => {
    expect(evalDatasetSchema.parse(dataset())).toEqual(dataset());
  });

  it("accepts an out_of_corpus question without expected evidence", () => {
    const refusal = question({
      id: "q-refusal",
      category: "out_of_corpus",
      query: "库外问题",
      expectedDocTitles: [],
      expectedSubstrings: [],
      expectRefusal: true,
    });
    expect(
      evalDatasetSchema.safeParse(dataset({ questions: [refusal] })).success,
    ).toBe(true);
  });

  it("rejects an out_of_corpus question that expects documents", () => {
    const refusal = question({
      category: "out_of_corpus",
      expectedDocTitles: ["doc-a"],
      expectedSubstrings: [],
      expectRefusal: true,
    });
    expect(issuesOf(dataset({ questions: [refusal] }))).toContain(
      "out_of_corpus questions must not expect documents",
    );
  });

  it("rejects an answerable question that expects refusal", () => {
    expect(
      issuesOf(dataset({ questions: [question({ expectRefusal: true })] })),
    ).toContain("answerable questions must set expectRefusal to false");
  });

  it("rejects an answerable question without expected substrings", () => {
    expect(
      issuesOf(dataset({ questions: [question({ expectedSubstrings: [] })] })),
    ).toContain("answerable questions need at least one expected substring");
  });

  it("rejects an expected title that is absent from the documents", () => {
    const dangling = question({ expectedDocTitles: ["doc-missing"] });
    expect(issuesOf(dataset({ questions: [dangling] }))).toContain(
      "expected document is not in the dataset: doc-missing",
    );
  });

  it("rejects duplicate question ids", () => {
    expect(
      issuesOf(dataset({ questions: [question(), question()] })),
    ).toContain("duplicate question id: q-1");
  });

  it("rejects duplicate document titles even when ids differ", () => {
    const second = document({
      id: "doc-b",
      path: "corpus/doc-b.txt",
      sha256: SHA_B,
    });
    expect(issuesOf(dataset({ documents: [document(), second] }))).toContain(
      "duplicate document title: doc-a",
    );
  });
});

const SOURCES = [
  { name: "unit", url: "https://example.com/unit", license: "MIT" },
];

function rgbRecord(input: {
  id: number;
  query: string;
  answer: string | (string | string[])[];
  positive: (string | string[])[];
  negative: string[];
}): Record<string, unknown> {
  return { ...input };
}

function rgbFixture(): {
  refine: Record<string, unknown>[];
  interval: Record<string, unknown>[];
} {
  return {
    refine: [
      rgbRecord({
        id: 0,
        query: "问题甲",
        answer: ["答案甲"],
        positive: ["段落甲包含答案甲。"],
        negative: ["干扰甲一", "干扰甲二"],
      }),
      rgbRecord({
        id: 1,
        query: "问题乙",
        answer: ["答案乙"],
        positive: ["段落乙不含指定答案。"],
        negative: ["干扰乙一", "干扰乙二"],
      }),
      rgbRecord({
        id: 2,
        query: "库外问题丙",
        answer: ["库外答案丙"],
        positive: ["库外正文档丙不含指定答案。"],
        negative: ["库外干扰丙"],
      }),
    ],
    interval: [
      rgbRecord({
        id: 0,
        query: "多跳问题丁",
        answer: ["1月3日", "1月12日"],
        positive: [["多跳证据丁一在1月3日。"], ["多跳证据丁二在1月12日。"]],
        negative: ["多跳干扰丁"],
      }),
      rgbRecord({
        id: 1,
        query: "多跳问题戊",
        answer: ["6.4%", "18%"],
        positive: [["多跳证据戊一为6.4%。"], ["多跳证据戊二为18%。"]],
        negative: ["多跳干扰戊"],
      }),
      rgbRecord({
        id: 2,
        query: "库外问题己",
        answer: ["库外答案己"],
        positive: [
          ["库外正文档己一包含库外答案己。"],
          ["库外正文档己二包含库外答案己。"],
        ],
        negative: ["库外干扰己"],
      }),
    ],
  };
}

describe("RGB transform", () => {
  it("samples fact, multi-hop and refusal questions with distractor-only refusal corpus", () => {
    const fixture = rgbFixture();
    const draft = transformRgbDataset({
      refine: fixture.refine,
      interval: fixture.interval,
      seed: 42,
      factCount: 1,
      multiHopCount: 1,
      outOfCorpusCount: 2,
      distractorsPerQuestion: 1,
    });

    expect(draft.questions.map((question) => question.category).sort()).toEqual(
      ["fact", "multi_hop", "out_of_corpus", "out_of_corpus"],
    );
    expect(draft.questions.map((question) => question.lang)).toEqual([
      "zh",
      "zh",
      "zh",
      "zh",
    ]);

    const fact = draft.questions.find(
      (question) => question.category === "fact",
    );
    expect(fact).toBeDefined();
    if (!fact) {
      throw new Error("missing fact question");
    }
    expect(fact.expectRefusal).toBe(false);
    expect(fact.expectedDocTitles).toHaveLength(1);
    const factDocument = draft.documents.find(
      (document) => document.title === fact.expectedDocTitles[0],
    );
    for (const substring of fact.expectedSubstrings) {
      expect(factDocument?.text).toContain(substring);
    }

    const multiHop = draft.questions.find(
      (question) => question.category === "multi_hop",
    );
    expect(multiHop).toBeDefined();
    if (!multiHop) {
      throw new Error("missing multi-hop question");
    }
    expect(multiHop.expectedSubstrings).toHaveLength(2);
    expect(multiHop.expectedDocTitles).toHaveLength(2);
    const multiHopTexts = multiHop.expectedDocTitles.map(
      (title) =>
        draft.documents.find((entry) => entry.title === title)?.text ?? "",
    );
    expect(
      multiHop.expectedSubstrings.every((substring) =>
        multiHopTexts.some((text) => text.includes(substring)),
      ),
    ).toBe(true);

    const refusals = draft.questions.filter(
      (question) => question.category === "out_of_corpus",
    );
    expect(refusals).toHaveLength(2);
    const corpusTexts = new Set(
      draft.documents.map((document) => document.text),
    );
    const corpusText = [...corpusTexts].join("\n");
    const fixtureRecords = [
      ...fixture.refine,
      ...fixture.interval,
    ] as unknown as {
      query: string;
      positive: (string | string[])[];
      negative: string[];
    }[];
    for (const refusal of refusals) {
      expect(refusal.expectRefusal).toBe(true);
      expect(refusal.expectedDocTitles).toEqual([]);
      expect(refusal.expectedSubstrings).toEqual([]);
      const record = fixtureRecords.find(
        (entry) => entry.query === refusal.query,
      );
      if (!record) {
        throw new Error(`missing fixture record for ${refusal.query}`);
      }
      const positives = record.positive.flatMap((value) =>
        Array.isArray(value) ? value : [value],
      );
      for (const positive of positives) {
        expect(corpusTexts.has(positive)).toBe(false);
      }
      expect(
        record.negative.some((negative) => corpusTexts.has(negative)),
      ).toBe(true);
    }
    expect(corpusText.length).toBeGreaterThan(0);
  });

  it("is deterministic for the same seed and input", () => {
    const fixture = rgbFixture();
    const options = {
      refine: fixture.refine,
      interval: fixture.interval,
      seed: 7,
      factCount: 1,
      multiHopCount: 1,
      outOfCorpusCount: 2,
      distractorsPerQuestion: 1,
    };
    expect(transformRgbDataset(options)).toEqual(transformRgbDataset(options));
  });
});

function multiHopCorpus() {
  return [
    {
      title: "Alpha report",
      body: "Alpha Body. SBF faces a fraud trial in New York. Other alpha lines.",
    },
    {
      title: "Beta report",
      body: "Beta Body. The Beta team shipped the Pixel 8 in October. More beta lines.",
    },
    {
      title: "Gamma report",
      body: "Gamma Body. Revenue rose 18 percent compared with last year. More gamma lines.",
    },
    {
      title: "Delta report",
      body: "Delta Body. The merger completed in March 2020 after review. More delta lines.",
    },
    {
      title: "Noise report",
      body: "Noise Body. An unrelated story about a football match. More noise lines.",
    },
  ];
}

function multiHopQuestions(): Record<string, unknown>[] {
  return [
    {
      query: "Which crypto executive faced a fraud trial?",
      answer: "Sam Bankman-Fried",
      question_type: "inference_query",
      evidence_list: [
        { title: "Alpha report", fact: "SBF faces a fraud trial in New York." },
        {
          title: "Gamma report",
          fact: "Revenue rose 18 percent compared with last year.",
        },
      ],
    },
    {
      query: "Which company shipped the Pixel 8 in October?",
      answer: "Google",
      question_type: "comparison_query",
      evidence_list: [
        {
          title: "Beta report",
          fact: "The Beta team shipped the Pixel 8 in October.",
        },
        {
          title: "Gamma report",
          fact: "Revenue rose 18 percent compared with last year.",
        },
      ],
    },
    {
      query: "When did the merger complete?",
      answer: "March 2020",
      question_type: "temporal_query",
      evidence_list: [
        {
          title: "Delta report",
          fact: "The merger completed in March 2020 after review.",
        },
        { title: "Alpha report", fact: "SBF faces a fraud trial in New York." },
      ],
    },
    {
      query: "What is the first letter of an unreported company?",
      answer: "Insufficient information.",
      question_type: "null_query",
      evidence_list: [],
    },
    {
      query: "Which unreported product won an award?",
      answer: "Insufficient information.",
      question_type: "null_query",
      evidence_list: [],
    },
  ];
}

describe("MultiHop-RAG transform", () => {
  it("samples one question per type, keeps evidence excerpts and refusal questions", () => {
    const draft = transformMultiHopRagDataset({
      corpus: multiHopCorpus(),
      questions: multiHopQuestions(),
      seed: 42,
      multiHopCount: 3,
      outOfCorpusCount: 2,
      distractorCount: 1,
    });

    expect(draft.questions).toHaveLength(5);
    expect(
      draft.questions
        .filter((question) => question.category === "multi_hop")
        .map((question) => question.query),
    ).toEqual([
      "Which crypto executive faced a fraud trial?",
      "Which company shipped the Pixel 8 in October?",
      "When did the merger complete?",
    ]);
    const multiHop = draft.questions.filter(
      (question) => question.category === "multi_hop",
    );
    for (const question of multiHop) {
      expect(question.lang).toBe("en");
      expect(question.expectRefusal).toBe(false);
      expect(question.expectedDocTitles).toHaveLength(2);
      expect(question.expectedSubstrings).toHaveLength(1);
    }

    const corpusText = draft.documents
      .map((document) => document.text)
      .join("\n");
    expect(corpusText).toContain("SBF faces a fraud trial in New York.");
    expect(corpusText).toContain(
      "The merger completed in March 2020 after review.",
    );
    expect(corpusText).toContain("# Alpha report");
    expect(corpusText).toContain("Noise Body.");

    const refusals = draft.questions.filter(
      (question) => question.category === "out_of_corpus",
    );
    expect(refusals).toHaveLength(2);
    for (const refusal of refusals) {
      expect(refusal.expectRefusal).toBe(true);
      expect(refusal.expectedDocTitles).toEqual([]);
      expect(refusal.expectedSubstrings).toEqual([]);
    }

    const evidenceTitles = new Set(
      multiHop.flatMap((question) => question.expectedDocTitles),
    );
    expect(draft.documents).toHaveLength(evidenceTitles.size + 1);
  });

  it("adds publication details to evidence and distractors without changing the sample", () => {
    const corpus = multiHopCorpus().map((record, index) => ({
      ...record,
      source: `Publisher ${index}`,
      published_at: `2023-10-0${index + 1}T16:00:00+08:00`,
    }));
    const options = {
      corpus,
      questions: multiHopQuestions(),
      seed: 42,
      multiHopCount: 3,
      outOfCorpusCount: 2,
      distractorCount: 1,
    };
    const baseline = transformMultiHopRagDataset(options);
    expect(baseline).toEqual(
      transformMultiHopRagDataset({ ...options, corpus: multiHopCorpus() }),
    );
    const enriched = transformMultiHopRagDataset({
      ...options,
      includeProvenance: true,
    });
    expect(enriched.questions).toEqual(baseline.questions);
    expect(enriched.documents).toEqual(
      baseline.documents.map((document) => {
        const article = corpus.find(({ title }) =>
          document.text.startsWith(`# ${title}\n`),
        );
        if (!article) throw new Error("missing fixture article");
        return {
          ...document,
          text: document.text.replace(
            "\n\n",
            `\nSource: ${article.source}\nPublished: ${article.published_at}\n\n`,
          ),
        };
      }),
    );
  });

  it.each([
    { source: "  ", published_at: "2023-10-01T00:00:00Z" },
    { source: "Publisher", published_at: "not a date" },
    { source: "Publisher", published_at: undefined },
  ])("rejects invalid publication details when requested: %o", (details) => {
    expect(() =>
      transformMultiHopRagDataset({
        corpus: multiHopCorpus().map((record) => ({ ...record, ...details })),
        questions: multiHopQuestions(),
        seed: 42,
        multiHopCount: 3,
        outOfCorpusCount: 2,
        distractorCount: 1,
        includeProvenance: true,
      }),
    ).toThrow(/source|published_at/);
  });

  it("selects 40 distractors and prefers matching categories", () => {
    const baseCorpus = multiHopCorpus().map((record, index) => ({
      ...record,
      category: index < 4 ? "tech" : "sports",
    }));
    const filler = Array.from({ length: 45 }, (_, index) => ({
      title: `${index < 20 ? "tech" : "sports"} filler ${index}`,
      body: `Filler body ${index}.`,
      category: index < 20 ? "tech" : "sports",
    }));
    const draft = transformMultiHopRagDataset({
      corpus: [...baseCorpus, ...filler],
      questions: multiHopQuestions(),
      seed: 42,
      multiHopCount: 3,
      outOfCorpusCount: 2,
      distractorCount: 40,
    });

    expect(draft.documents).toHaveLength(44);
    expect(
      draft.documents.filter((document) => document.title.includes("-tech-")),
    ).toHaveLength(20);
  });

  it("fails when the requested per-type quota cannot be filled", () => {
    expect(() =>
      transformMultiHopRagDataset({
        corpus: multiHopCorpus(),
        questions: multiHopQuestions().filter(
          (question) => question.question_type !== "comparison_query",
        ),
        seed: 42,
        multiHopCount: 3,
        outOfCorpusCount: 2,
        distractorCount: 1,
      }),
    ).toThrow(/not enough valid MultiHop-RAG comparison_query questions/);
  });
});

describe("composeEvalDataset", () => {
  it("hashes corpus files and validates referential integrity", () => {
    const fixture = rgbFixture();
    const draft = transformRgbDataset({
      refine: fixture.refine,
      interval: fixture.interval,
      seed: 42,
      factCount: 1,
      multiHopCount: 1,
      outOfCorpusCount: 2,
      distractorsPerQuestion: 1,
    });
    const composed = composeEvalDataset({
      name: "unit",
      seed: 42,
      sources: SOURCES,
      drafts: [draft],
    });

    expect(composed.dataset.documents).toHaveLength(composed.files.length);
    for (const document of composed.dataset.documents) {
      const file = composed.files.find((entry) => entry.path === document.path);
      expect(file).toBeDefined();
      if (!file) {
        throw new Error("missing corpus file");
      }
      expect(document.sha256).toBe(
        createHash("sha256").update(file.text, "utf8").digest("hex"),
      );
    }
    expect(evalDatasetSchema.safeParse(composed.dataset).success).toBe(true);
  });

  it("sorts corpus files with their manifest entries but preserves question order", () => {
    const { dataset, files } = composeEvalDataset({
      name: "unit",
      seed: 42,
      sources: SOURCES,
      drafts: ["z", "a"].map((title) => ({
        documents: [{ title, lang: "zh", text: `body ${title}` }],
        questions: [question({ id: `q-${title}`, expectedDocTitles: [title] })],
      })),
    });

    expect(dataset.questions.map((entry) => entry.id)).toEqual(["q-z", "q-a"]);
    expect(dataset.documents.map((entry) => entry.title)).toEqual(["a", "z"]);
    expect(files).toEqual(
      dataset.documents.map(({ path, title }) => ({
        path,
        text: `body ${title}`,
      })),
    );
  });

  it("rejects duplicate document titles across drafts", () => {
    const document = { title: "same", lang: "zh" as const, text: "one" };
    const second = { title: "same", lang: "zh" as const, text: "two" };
    expect(() =>
      composeEvalDataset({
        name: "unit",
        seed: 1,
        sources: SOURCES,
        drafts: [
          { documents: [document], questions: [] },
          { documents: [second], questions: [] },
        ],
      }),
    ).toThrow(/duplicate corpus document title: same/);
  });
});

function makeResult(input: {
  id: string;
  lang?: EvalLang;
  category?: EvalCategory;
  expectedDocTitles?: string[];
  expectedSubstrings?: string[];
  expectRefusal?: boolean;
  hits?: {
    title: string | null;
    chunkId?: string;
    documentId?: string;
  }[];
  latencyMs?: number;
  agent?: {
    refused: boolean;
    answerMatched: boolean;
    citationCount: number;
    searches?: AgentSearch[];
    citationDocumentIds?: string[];
    citationMatchedExpected?: boolean;
    answer?: string;
    latencyMs?: number;
  } | null;
  attribution?: EvalAttribution | null;
}): EvalQuestionResult {
  const expectedDocTitles = input.expectedDocTitles ?? ["doc-a"];
  const expectedSubstrings = input.expectedSubstrings ?? ["答案"];
  const agent = input.agent ?? null;
  return {
    id: input.id,
    lang: input.lang ?? "zh",
    category: input.category ?? "fact",
    mode: "hybrid",
    query: `query-${input.id}`,
    expectRefusal: input.expectRefusal ?? false,
    expectedDocTitles,
    expectedSubstrings,
    attribution: input.attribution ?? null,
    retrieval: {
      latencyMs: input.latencyMs ?? 1,
      hits: (input.hits ?? []).map((hit, index) => ({
        chunkId: hit.chunkId ?? `chunk-${input.id}-${index}`,
        documentId: hit.documentId ?? `document-${index}`,
        documentTitle: hit.title,
        score: 0.9,
        contentPrefix: "excerpt",
      })),
    },
    agent:
      agent === null
        ? null
        : {
            refused: agent.refused,
            answer: agent.answer ?? (agent.refused ? "refused" : "answer"),
            answerMatched: agent.answerMatched,
            citationCount: agent.citationCount,
            citationChunkIds: Array.from(
              { length: agent.citationCount },
              (_, index) => `citation-${index}`,
            ),
            searches: agent.searches ?? [],
            citationDocumentIds: agent.citationDocumentIds ?? [],
            citationMatchedExpected: agent.citationMatchedExpected ?? false,
            latencyMs: agent.latencyMs ?? 1,
          },
  };
}

describe("eval metrics", () => {
  it("computes macro recall@k and MRR from hit ranks", () => {
    const metrics = computeEvalMetrics([
      makeResult({
        id: "q1",
        expectedDocTitles: ["A", "B"],
        hits: [{ title: "X" }, { title: "A" }, { title: "B" }],
        latencyMs: 10,
      }),
      makeResult({
        id: "q2",
        expectedDocTitles: ["C"],
        hits: [{ title: "D" }, { title: "E" }],
        latencyMs: 30,
      }),
    ]);

    expect(metrics.recallAtK).toBe(0.5);
    expect(metrics.mrr).toBe(0.25);
    expect(metrics.allEvidenceHit).toBe(0.5);
    expect(metrics.topKPrecision).toBe(0.4);
    expect(metrics.retrievalLatencyMs).toEqual({ p50: 20, p95: 29 });
  });

  it("dedupes document hits and computes evidence coverage", () => {
    const metrics = computeEvalMetrics([
      makeResult({
        id: "all-evidence",
        expectedDocTitles: ["A", "B"],
        hits: [
          { title: "A", documentId: "doc-a" },
          { title: "A", documentId: "doc-a" },
          { title: "B", documentId: "doc-b" },
        ],
      }),
      makeResult({
        id: "duplicate-first",
        expectedDocTitles: ["B"],
        hits: [
          { title: "A", documentId: "doc-a" },
          { title: "A", documentId: "doc-a" },
          { title: "B", documentId: "doc-b" },
        ],
      }),
      makeResult({
        id: "partial",
        expectedDocTitles: ["A", "B"],
        hits: [{ title: "A", documentId: "doc-a" }],
      }),
    ]);

    expect(metrics.recallAtK).toBe(0.8333);
    expect(metrics.mrr).toBe(0.8333);
    expect(metrics.allEvidenceHit).toBe(0.6667);
    expect(metrics.topKPrecision).toBe(0.8);
  });

  it("computes citation hits, out-of-corpus refusals and in-corpus false refusals", () => {
    const metrics = computeEvalMetrics([
      makeResult({
        id: "hit",
        agent: {
          refused: false,
          answerMatched: true,
          citationCount: 2,
          citationDocumentIds: ["document-0"],
          citationMatchedExpected: true,
          latencyMs: 1,
        },
      }),
      makeResult({
        id: "false-refusal",
        agent: {
          refused: true,
          answerMatched: false,
          citationCount: 0,
          latencyMs: 2,
        },
      }),
      makeResult({
        id: "refusal",
        category: "out_of_corpus",
        expectedDocTitles: [],
        expectedSubstrings: [],
        expectRefusal: true,
        agent: {
          refused: true,
          answerMatched: false,
          citationCount: 0,
          latencyMs: 3,
        },
      }),
      makeResult({
        id: "false-answer",
        category: "out_of_corpus",
        expectedDocTitles: [],
        expectedSubstrings: [],
        expectRefusal: true,
        agent: {
          refused: false,
          answerMatched: false,
          citationCount: 0,
          latencyMs: 4,
        },
      }),
    ]);

    expect(metrics.agentEvaluated).toBe(4);
    expect(metrics.citationHitRate).toBe(0.5);
    expect(metrics.outOfCorpusRefusalRate).toBe(0.5);
    expect(metrics.inCorpusFalseRefusalRate).toBe(0.5);
    expect(metrics.agentLatencyMs).toEqual({ p50: 2.5, p95: 3.85 });
  });

  it("returns null rates when no agent answers were evaluated", () => {
    const metrics = computeEvalMetrics([
      makeResult({ id: "only-retrieval", hits: [{ title: "doc-a" }] }),
    ]);

    expect(metrics.recallAtK).toBe(1);
    expect(metrics.citationHitRate).toBeNull();
    expect(metrics.outOfCorpusRefusalRate).toBeNull();
    expect(metrics.inCorpusFalseRefusalRate).toBeNull();
    expect(metrics.agentLatencyMs).toEqual({ p50: null, p95: null });
  });

  it("counts all six attribution classes and ignores unmeasured questions", () => {
    const attributions: EvalAttribution[] = [
      "pass",
      "retrieval_miss",
      "retrieval_partial",
      "agent_citation_miss",
      "false_refusal",
      "false_answer",
    ];
    const metrics = computeEvalMetrics([
      ...attributions.map((attribution) =>
        makeResult({ id: attribution, attribution }),
      ),
      makeResult({ id: "unmeasured", attribution: null }),
    ]);

    expect(metrics.questions).toBe(7);
    expect(metrics.attributions).toEqual({
      pass: 1,
      retrieval_miss: 1,
      retrieval_partial: 1,
      agent_citation_miss: 1,
      false_refusal: 1,
      false_answer: 1,
    });
  });

  it("groups metrics by lang and category", () => {
    const groups = computeEvalMetricsGroups([
      makeResult({ id: "zh-1", lang: "zh", category: "fact" }),
      makeResult({ id: "zh-2", lang: "zh", category: "fact" }),
      makeResult({
        id: "en-1",
        lang: "en",
        category: "multi_hop",
        expectedDocTitles: ["doc-b", "doc-c"],
        hits: [{ title: "doc-b" }],
      }),
    ]);

    expect(groups.overall.questions).toBe(3);
    expect(groups.byLang.zh?.questions).toBe(2);
    expect(groups.byLang.en?.questions).toBe(1);
    expect(groups.byCategory.fact?.questions).toBe(2);
    expect(groups.byCategory.multi_hop?.questions).toBe(1);
    expect(groups.byCategory.out_of_corpus).toBeUndefined();
  });

  it("matches expected substrings after NFKC, case and whitespace normalization", () => {
    expect(
      matchesExpectedSubstrings("  ＳＡＭ   Bankman-Fried ", [
        "sam bankman-fried",
      ]),
    ).toBe(true);
    expect(matchesExpectedSubstrings("Sam", ["sam", "bankman"])).toBe(false);
    expect(matchesExpectedSubstrings("anything", [])).toBe(false);
    expect(matchesExpectedSubstrings("   ", ["anything"])).toBe(false);
    expect(matchesExpectedSubstrings("该活动为期7日内完成", ["7日"])).toBe(
      false,
    );
    expect(matchesExpectedSubstrings("活动于4月5日至7日举行", ["7日"])).toBe(
      true,
    );
    expect(
      matchesExpectedSubstrings("陈巍并不是冠军，王晓晨才是", [
        "陈巍",
        "王晓晨",
      ]),
    ).toBe(false);
    expect(matchesExpectedSubstrings("陈巍和另一位选手", ["陈巍"])).toBe(true);
    expect(matchesExpectedSubstrings("not available", ["no"])).toBe(false);
    expect(matchesExpectedSubstrings("No.", ["no"])).toBe(true);
  });

  it("builds a schema-valid report with run metadata and逐题明细", () => {
    const report = buildEvalReport({
      dataset: dataset({
        documents: [
          document(),
          document({
            id: "doc-b",
            title: "doc-b",
            path: "corpus/doc-b.txt",
            sha256: SHA_B,
          }),
        ],
        questions: [question()],
      }),
      results: [makeResult({ id: "report-question", attribution: "pass" })],
      run: {
        mode: "retrieval-only",
        lang: "all",
        topK: 5,
        sourceIds: ["eval-source"],
        indexProfiles: { "eval-source": SHA_A },
        startedAt: "2024-01-01T00:00:00.000Z",
        finishedAt: "2024-01-01T00:00:02.500Z",
        gitCommit: "abc123",
        models: { llm: null, embedding: "bge-m3", rerank: "qwen-rerank" },
        agentRefusalThreshold: "0.2",
        ingest: { documents: 2, submitted: 2, reused: 0, deleted: 0 },
      },
    });

    expect(evalReportSchema.safeParse(report).success).toBe(true);
    expect(report.schemaVersion).toBe(3);
    expect(
      evalReportSchema.safeParse({ ...report, schemaVersion: 2 }).success,
    ).toBe(false);
    expect(report.run.indexProfiles).toEqual({ "eval-source": SHA_A });
    expect(report.run.durationMs).toBe(2500);
    expect(report.run.models.embedding).toBe("bge-m3");
    expect(report.dataset.documentCount).toBe(2);
    expect(report.dataset.positiveDocumentCount).toBe(1);
    expect(report.dataset.distractorDocumentCount).toBe(1);
    expect(report.dataset.questionCount).toBe(1);
    expect(report.datasetSources).toEqual([
      { name: "unit", url: "https://example.com", license: "MIT" },
    ]);
    expect(report.licenses).toEqual([{ name: "unit", license: "MIT" }]);
    expect(report.metricNotes.join(" ")).toContain("MRR");
    expect(report.results).toHaveLength(1);
    expect(report.byLang.zh?.questions).toBe(1);
  });

  it("scopes dataset counts to evaluated languages", () => {
    const report = buildEvalReport({
      dataset: dataset({
        documents: [
          document(),
          document({
            id: "doc-en",
            title: "en-doc",
            path: "corpus/doc-en.txt",
            sha256: SHA_B,
            lang: "en",
          }),
        ],
        questions: [
          question(),
          question({
            id: "en-question",
            lang: "en",
            category: "multi_hop",
            expectedDocTitles: ["en-doc"],
          }),
        ],
      }),
      results: [
        makeResult({
          id: "zh-question",
          lang: "zh",
          expectedDocTitles: ["doc-a"],
        }),
      ],
      run: {
        mode: "retrieval-only",
        lang: "zh",
        topK: 5,
        sourceIds: ["eval-zh"],
        indexProfiles: { "eval-zh": SHA_A },
        startedAt: "2024-01-01T00:00:00.000Z",
        finishedAt: "2024-01-01T00:00:01.000Z",
        gitCommit: null,
        models: { llm: null, embedding: "embedding", rerank: "rerank" },
        agentRefusalThreshold: "0.2",
        ingest: { documents: 1, submitted: 1, reused: 0, deleted: 0 },
      },
    });

    expect(report.dataset.documentCount).toBe(1);
    expect(report.dataset.positiveDocumentCount).toBe(1);
    expect(report.dataset.distractorDocumentCount).toBe(0);
    expect(report.dataset.questionCount).toBe(1);
  });

  it("sanitizes third-party text from a report", () => {
    const report = buildEvalReport({
      dataset: dataset(),
      results: [
        makeResult({
          id: "sensitive",
          hits: [{ title: "doc-a", documentId: "doc-a" }],
          agent: {
            refused: false,
            answerMatched: true,
            citationCount: 1,
            citationDocumentIds: ["doc-a"],
            citationMatchedExpected: true,
            answer: "SECRET_AGENT_ANSWER",
            searches: [
              {
                mode: "rg",
                query: "SECRET_TOOL_QUERY",
                hits: [
                  {
                    sourceId: "eval-source",
                    documentId: "doc-a",
                    chunkId: "SECRET_TOOL_CHUNK",
                  },
                ],
              },
            ],
          },
        }),
      ],
      run: {
        mode: "full",
        lang: "all",
        topK: 5,
        sourceIds: ["eval-source"],
        indexProfiles: { "eval-source": SHA_A },
        startedAt: "2024-01-01T00:00:00.000Z",
        finishedAt: "2024-01-01T00:00:01.000Z",
        gitCommit: null,
        models: { llm: "llm", embedding: "embedding", rerank: "rerank" },
        rerank: {
          mode: "always",
          maxCandidates: 12,
          maxRequests: 10,
          cacheEnabled: true,
          usage: {
            requests: 1,
            documents: 12,
            reportedTokens: 432,
            unreportedRequests: 0,
            cacheHits: 1,
          },
        },
        agentRefusalThreshold: "0.2",
        ingest: { documents: 1, submitted: 1, reused: 0, deleted: 0 },
      },
    });

    const sanitized = sanitizeEvalReport(report);
    expect(sanitized.run.rerank?.usage?.reportedTokens).toBe(432);
    expect(sanitized.run.rerank).toEqual(report.run.rerank);
    const serialized = JSON.stringify(sanitized);
    expect(evalSanitizedReportSchema.safeParse(sanitized).success).toBe(true);
    expect(serialized).not.toContain("query-sensitive");
    expect(serialized).not.toContain("答案");
    expect(serialized).not.toContain("excerpt");
    expect(serialized).not.toContain("SECRET_AGENT_ANSWER");
    expect(report.results[0]?.agent?.searches[0]?.hits[0]?.chunkId).toBe(
      "SECRET_TOOL_CHUNK",
    );
    expect(serialized).not.toContain("SECRET_TOOL_CHUNK");
    expect(serialized).not.toContain("SECRET_TOOL_QUERY");
    expect(sanitized.results[0]?.agent).not.toHaveProperty("searches");
    expect(sanitized.datasetSources).toEqual(report.datasetSources);
    expect(sanitized.licenses).toEqual([{ name: "unit", license: "MIT" }]);
    expect(sanitized.results[0]?.retrieval.hits[0]).toEqual({
      documentId: "doc-a",
      score: 0.9,
    });
    expect(sanitized.results[0]?.agent).not.toHaveProperty("answer");
  });
});

function agentState(input: {
  refused: boolean;
  answerMatched: boolean;
  citationCount: number;
  citationMatchedExpected?: boolean;
}): EvalQuestionResult["agent"] {
  return {
    searches: [],
    refused: input.refused,
    answer: input.refused ? "refused" : "answer",
    answerMatched: input.answerMatched,
    citationCount: input.citationCount,
    citationChunkIds: Array.from(
      { length: input.citationCount },
      (_, index) => `citation-${index}`,
    ),
    citationDocumentIds: Array.from(
      { length: input.citationCount },
      (_, index) => `document-${index}`,
    ),
    citationMatchedExpected: input.citationMatchedExpected ?? false,
    latencyMs: 1,
  };
}

describe("attribution boundaries", () => {
  it("classifies the six attribution classes and the unmeasured refusal case", () => {
    expect(
      attributeEvalQuestion({
        expectRefusal: false,
        matchedExpectedDocs: 0,
        agent: agentState({
          refused: false,
          answerMatched: true,
          citationCount: 1,
        }),
      }),
    ).toBe("retrieval_miss");
    expect(
      attributeEvalQuestion({
        expectRefusal: false,
        matchedExpectedDocs: 1,
        expectedDocs: 2,
        agent: null,
      }),
    ).toBe("retrieval_partial");
    expect(
      attributeEvalQuestion({
        expectRefusal: false,
        matchedExpectedDocs: 2,
        expectedDocs: 2,
        agent: null,
      }),
    ).toBe("pass");
    expect(
      attributeEvalQuestion({
        expectRefusal: false,
        matchedExpectedDocs: 1,
        agent: null,
      }),
    ).toBe("pass");
    expect(
      attributeEvalQuestion({
        expectRefusal: false,
        matchedExpectedDocs: 1,
        agent: agentState({
          refused: true,
          answerMatched: false,
          citationCount: 0,
        }),
      }),
    ).toBe("false_refusal");
    expect(
      attributeEvalQuestion({
        expectRefusal: false,
        matchedExpectedDocs: 1,
        agent: agentState({
          refused: false,
          answerMatched: false,
          citationCount: 1,
        }),
      }),
    ).toBe("agent_citation_miss");
    expect(
      attributeEvalQuestion({
        expectRefusal: false,
        matchedExpectedDocs: 1,
        agent: agentState({
          refused: false,
          answerMatched: true,
          citationCount: 0,
        }),
      }),
    ).toBe("agent_citation_miss");
    expect(
      attributeEvalQuestion({
        expectRefusal: false,
        matchedExpectedDocs: 1,
        agent: agentState({
          refused: false,
          answerMatched: true,
          citationCount: 1,
          citationMatchedExpected: true,
        }),
      }),
    ).toBe("pass");
    expect(
      attributeEvalQuestion({
        expectRefusal: true,
        matchedExpectedDocs: 0,
        agent: null,
      }),
    ).toBeNull();
    expect(
      attributeEvalQuestion({
        expectRefusal: true,
        matchedExpectedDocs: 0,
        agent: agentState({
          refused: true,
          answerMatched: false,
          citationCount: 0,
        }),
      }),
    ).toBe("pass");
    expect(
      attributeEvalQuestion({
        expectRefusal: true,
        matchedExpectedDocs: 0,
        agent: agentState({
          refused: false,
          answerMatched: false,
          citationCount: 0,
        }),
      }),
    ).toBe("false_answer");
  });
});

const RUNNER_SOURCE_IDS = {
  zh: "source-zh",
  en: "source-en",
} as const;

function runnerQuestion(input: {
  id: string;
  query?: string;
  lang?: EvalLang;
  category?: EvalCategory;
  expectedDocTitles?: string[];
  expectedSubstrings?: string[];
  expectRefusal?: boolean;
}): EvalQuestion {
  return {
    id: input.id,
    lang: input.lang ?? "zh",
    category: input.category ?? "fact",
    mode: "hybrid",
    query: input.query ?? input.id,
    expectedDocTitles: input.expectedDocTitles ?? [],
    expectedSubstrings: input.expectedSubstrings ?? [],
    expectRefusal: input.expectRefusal ?? false,
  };
}

interface RunnerFixture {
  dir: string;
  dataset: EvalDataset;
  cleanup: () => Promise<void>;
}

async function createRunnerFixture(): Promise<RunnerFixture> {
  const dir = await mkdtemp(path.join(tmpdir(), "borges-eval-"));
  const docs = [
    { title: "zh-pass", lang: "zh" as const, text: "证据包含答案通过。" },
    { title: "zh-miss", lang: "zh" as const, text: "缺失证据在这里。" },
    { title: "zh-agent", lang: "zh" as const, text: "证据写着答案是代理。" },
    { title: "zh-refuse", lang: "zh" as const, text: "证据写着答案是不拒。" },
    { title: "noise", lang: "zh" as const, text: "无关噪声文档。" },
    {
      title: "en-doc",
      lang: "en" as const,
      text: "English evidence lives here.",
    },
  ];
  const documentEntries: EvalDocument[] = [];
  for (const doc of docs) {
    const sha256 = createHash("sha256").update(doc.text, "utf8").digest("hex");
    const id = `doc-${sha256.slice(0, 16)}`;
    const relative = `corpus/${id}.txt`;
    documentEntries.push({
      id,
      title: doc.title,
      lang: doc.lang,
      path: relative,
      sha256,
    });
    await mkdir(path.join(dir, "corpus"), { recursive: true });
    await writeFile(path.join(dir, relative), doc.text, "utf8");
  }
  const dataset: EvalDataset = {
    schemaVersion: 1,
    name: "runner-unit",
    seed: 42,
    sources: SOURCES,
    documents: documentEntries,
    questions: [
      runnerQuestion({
        id: "q-pass",
        expectedDocTitles: ["zh-pass"],
        expectedSubstrings: ["答案通过"],
      }),
      runnerQuestion({
        id: "q-miss",
        expectedDocTitles: ["zh-miss"],
        expectedSubstrings: ["缺失答案"],
      }),
      runnerQuestion({
        id: "q-agent",
        category: "multi_hop",
        expectedDocTitles: ["zh-agent"],
        expectedSubstrings: ["答案是代理"],
      }),
      runnerQuestion({
        id: "q-refuse",
        expectedDocTitles: ["zh-refuse"],
        expectedSubstrings: ["答案是不拒"],
      }),
      runnerQuestion({
        id: "q-out-answer",
        category: "out_of_corpus",
        expectRefusal: true,
      }),
      runnerQuestion({
        id: "q-out-pass",
        category: "out_of_corpus",
        expectRefusal: true,
      }),
      runnerQuestion({
        id: "q-en",
        lang: "en",
        expectedDocTitles: ["en-doc"],
        expectedSubstrings: ["English"],
      }),
    ],
  };
  await writeFile(
    path.join(dir, "dataset.json"),
    `${JSON.stringify(dataset, null, 2)}\n`,
    "utf8",
  );
  return {
    dir,
    dataset: evalDatasetSchema.parse(dataset),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

function lineAnchor(filePath: string): SearchHit["anchor"] {
  return { kind: "line", filePath, startLine: 1, endLine: 1 };
}

class FakeIngestion implements EvalIngestion {
  async checkIndexProfile(_sourceId: string): Promise<string> {
    return SHA_A;
  }

  readonly documents = new Map<string, DocumentView>();
  readonly submitted: SubmitDocumentInput[] = [];
  readonly deleted: string[] = [];
  private nextId = 0;

  async submitDocument(input: SubmitDocumentInput): Promise<IngestionJobView> {
    this.submitted.push(input);
    const title = input.title ?? path.basename(input.filePath);
    const documentId = `document-${++this.nextId}`;
    this.documents.set(title, {
      documentId,
      sourceId: input.sourceId,
      title,
      contentHash: createHash("sha256")
        .update(await readFile(input.filePath))
        .digest("hex"),
      mediaType: "text/plain",
      version: 1,
      isActive: true,
      parserEngine: "direct-text",
      createdAt: new Date(0).toISOString(),
    });
    return {
      jobId: `job-${this.nextId}`,
      documentId,
      sourceId: input.sourceId,
      status: "READY",
      errorCode: null,
      errorMessage: null,
    };
  }

  async deleteDocument(documentId: string): Promise<void> {
    this.deleted.push(documentId);
    for (const [title, document] of this.documents) {
      if (document.documentId === documentId) {
        this.documents.delete(title);
      }
    }
  }

  async listDocuments({
    sourceId,
  }: ListDocumentsInput): Promise<DocumentView[]> {
    return [...this.documents.values()].filter(
      (doc) => doc.sourceId === sourceId && doc.isActive,
    );
  }
}

class FakeRetrieval implements RetrievalService {
  readonly calls: SearchRequest[] = [];

  constructor(
    private readonly titlesByQuery: Map<string, string[]>,
    private readonly ingestion: FakeIngestion,
  ) {}

  async search(request: SearchRequest): Promise<SearchHit[]> {
    this.calls.push(request);
    const sourceId = request.sourceIds[0];
    const titles = (this.titlesByQuery.get(request.query) ?? []).filter(
      (title) => this.ingestion.documents.get(title)?.sourceId === sourceId,
    );
    return titles.map((title, index) => {
      const documentId = this.ingestion.documents.get(title)?.documentId;
      if (!documentId) {
        throw new Error(
          `fake retrieval does not know document title: ${title}`,
        );
      }
      return {
        chunkId: `chunk-${title}-${index}`,
        documentId,
        sourceId: sourceId ?? RUNNER_SOURCE_IDS.zh,
        content: `content ${title}`,
        score: 0.9 - index * 0.05,
        anchor: lineAnchor(title),
      };
    });
  }
}

class FakeAgent implements AgentService {
  readonly calls: AskRequest[] = [];

  constructor(
    private readonly responses: Map<string, AskResponse>,
    private readonly tools: RetrievalService,
  ) {}

  async ask(
    request: AskRequest,
    onSearch?: (search: AgentSearch) => void,
  ): Promise<AskResponse> {
    this.calls.push(request);
    const response = this.responses.get(request.query);
    if (!response) {
      throw new Error(`fake agent has no response for query: ${request.query}`);
    }
    const hits = await this.tools.search({ ...request, mode: "rg", topK: 5 });
    onSearch?.({
      mode: "rg",
      query: request.query,
      hits: hits.map(({ chunkId, documentId, sourceId }) => ({
        chunkId,
        documentId,
        sourceId,
      })),
    });
    return response;
  }
}

function answered(
  text: string,
  citationChunkIds: string[],
  sourceId: string = RUNNER_SOURCE_IDS.zh,
): AskResponse {
  return {
    answer: text,
    refused: false,
    citations: citationChunkIds.map((chunkId) => ({
      chunkId,
      sourceId,
      anchor: lineAnchor("citation"),
    })),
  };
}

function refused(): AskResponse {
  return { answer: "refused", refused: true, citations: [] };
}

function runnerServices(options?: {
  qPassHits?: string[];
  qPassCitations?: string[];
}): {
  ingestion: FakeIngestion;
  retrieval: FakeRetrieval;
  agent: FakeAgent;
} {
  const ingestion = new FakeIngestion();
  const retrieval = new FakeRetrieval(
    new Map([
      ["q-pass", options?.qPassHits ?? ["zh-pass"]],
      ["q-miss", ["noise"]],
      ["q-agent", ["zh-agent"]],
      ["q-refuse", ["zh-refuse"]],
      ["q-out-answer", ["noise"]],
      ["q-out-pass", ["noise"]],
      ["q-en", ["en-doc"]],
    ]),
    ingestion,
  );
  const agent = new FakeAgent(
    new Map([
      [
        "q-pass",
        answered(
          "答案是 答案通过",
          options?.qPassCitations ?? ["chunk-zh-pass-0"],
        ),
      ],
      ["q-miss", answered("no idea", ["chunk-noise-0"])],
      ["q-agent", answered("完全不同", ["chunk-zh-agent-0"])],
      ["q-refuse", refused()],
      ["q-out-answer", answered("42", ["chunk-noise-0"])],
      ["q-out-pass", refused()],
      [
        "q-en",
        answered("English evidence", ["chunk-en-doc-0"], RUNNER_SOURCE_IDS.en),
      ],
    ]),
    retrieval,
  );
  return { ingestion, retrieval, agent };
}

async function readManifest(
  dir: string,
  lang: EvalLang,
): Promise<{
  sourceId: string;
  lang: string;
  documents: { title: string; documentId: string; sha256: string }[];
}> {
  return JSON.parse(
    await readFile(path.join(dir, EVAL_MANIFEST_FILES[lang]), "utf8"),
  ) as {
    sourceId: string;
    lang: string;
    documents: { title: string; documentId: string; sha256: string }[];
  };
}

describe("offline citation replay", () => {
  async function capture(citationChunkIds = ["weak", "literal"]) {
    const fixture = await createRunnerFixture();
    try {
      const { ingestion, retrieval } = runnerServices();
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = models.getModel(faux.provider.id, faux.getModel().id);
      if (!model) throw new Error("missing faux model");
      faux.setResponses([
        fauxAssistantMessage(
          fauxToolCall("search_hybrid", { query: "rewrite" }),
        ),
        fauxAssistantMessage(fauxToolCall("search_rg", { query: "literal" })),
        fauxAssistantMessage(
          JSON.stringify({
            answer: "UNVERIFIED_REPLY",
            refused: false,
            citationChunkIds,
          }),
        ),
      ]);
      const agent = createAgentService({
        model,
        streamFn: models.streamSimple.bind(models),
        retrieval: {
          async search({ mode }) {
            const hit = {
              sourceId: EVAL_SOURCE_IDS.en,
              documentId: "document-1",
              content: "TOOL_CONTENT",
              anchor: lineAnchor("en-doc"),
            };
            return mode === "rg"
              ? [{ ...hit, chunkId: "literal", score: 1 }]
              : [
                  { ...hit, chunkId: "strong", score: 0.9 },
                  { ...hit, chunkId: "weak", score: 0.02 },
                ];
          },
        },
        reranker: { rerank: async () => [{ index: 0, score: 0.01 }] },
      });
      const run = await runEval({
        datasetDir: fixture.dir,
        sourceIds: EVAL_SOURCE_IDS,
        ingestion,
        retrieval,
        agent,
        mode: "full",
        lang: "en",
        topK: 5,
      });
      return buildEvalReport({
        dataset: run.dataset,
        results: run.results,
        run: {
          ...run,
          mode: "full",
          lang: "en",
          topK: 5,
          gitCommit: null,
          models: { llm: "faux", embedding: "stub", rerank: "stub" },
          agentRefusalThreshold: "0.2",
        },
      });
    } finally {
      await fixture.cleanup();
    }
  }

  it("compares the two rules and thresholds on the same serialized model proposal", async () => {
    const report = await capture();
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("UNVERIFIED_REPLY");
    expect(serialized).not.toContain("TOOL_CONTENT");
    expect(report.results[0]?.agent).toMatchObject({
      refused: true,
      citationChunkIds: [],
      searches: [
        {
          query: "rewrite",
          hits: [{ semanticScore: 0.9 }, { semanticScore: 0.02 }],
        },
        { query: "literal", hits: [{ chunkId: "literal" }] },
      ],
      verification: {
        proposal: {
          refused: false,
          hasText: true,
          citationChunkIds: ["weak", "literal"],
        },
        rgScores: [{ chunkId: "literal", score: 0.01 }],
      },
    });
    const replay = replayCitations(JSON.parse(serialized));
    expect(replay).toMatchObject({
      previous: { falseRefusals: 0 },
      current: { falseRefusals: 1 },
      questions: [
        {
          previous: "answered",
          current: "no_relevant_citation",
          ruleChanged: true,
        },
      ],
    });
    expect(replayCitations(report, "0.02").questions).toMatchObject([
      {
        previous: "answered",
        current: "answered",
        ruleChanged: false,
        thresholdChanged: true,
      },
    ]);
    expect(replayCitations(report, "0.95").questions[0]?.current).toBe(
      "low_relevance",
    );
    expect(JSON.stringify(report)).toBe(serialized);
    const sanitized = sanitizeEvalReport(report);
    expect(sanitized.results[0]?.agent).not.toHaveProperty("verification");
    expect(() => replayCitations(sanitized)).toThrow(/unsanitized/);
  });

  it("detects a changed citation even if the refusal decision stays the same", async () => {
    const report = await capture(["strong", "literal", "strong", "weak"]);
    const agent = report.results[0]?.agent;
    if (!agent) throw new Error("missing agent");
    expect(agent.citationChunkIds).toEqual(["strong", "weak"]);
    expect(replayCitations(report, "0.01").questions[0]).toMatchObject({
      recorded: "answered",
      current: "answered",
      thresholdChanged: true,
    });
    agent.citationChunkIds.reverse();
    expect(() => replayCitations(report)).toThrow(/does not match/);
  });

  it("fails closed on missing scores, old reports and inconsistent recorded decisions", async () => {
    const report = await capture();
    const agent = report.results[0]?.agent;
    const hit = agent?.searches[0]?.hits[0];
    if (!agent?.verification || !hit) throw new Error("missing trace");
    expect(() => replayCitations(report, "1.1")).toThrow(/refusalThreshold/);
    agent.refused = false;
    expect(() => replayCitations(report, "0.02")).toThrow(/does not match/);
    agent.refused = true;
    hit.semanticScore = undefined;
    expect(() => replayCitations(report)).toThrow(/missing semantic score/);
    hit.semanticScore = 0.9;
    agent.verification.rgScores = [];
    expect(() => replayCitations(report)).toThrow(/missing rg score/);
    agent.verification = undefined;
    expect(evalReportSchema.safeParse(report).success).toBe(true);
    expect(() => replayCitations(report)).toThrow(/older reports/);
    report.run.mode = "retrieval-only";
    expect(() => replayCitations(report)).toThrow(/full/);
  });
});

describe("eval runner", () => {
  it("runs full and retrieval-only paths, reuses the manifest and reingests on demand", async () => {
    const fixture = await createRunnerFixture();
    try {
      const { ingestion, retrieval, agent } = runnerServices();
      const common = {
        datasetDir: fixture.dir,
        sourceIds: RUNNER_SOURCE_IDS,
        topK: 5,
      };

      const full = await runEval({
        ...common,
        ingestion,
        retrieval,
        agent,
        mode: "full",
      });
      expect(full.ingest).toEqual({
        documents: 6,
        submitted: 6,
        reused: 0,
        deleted: 0,
      });
      expect(full.results).toHaveLength(7);
      expect(full.indexProfiles).toEqual({
        [RUNNER_SOURCE_IDS.zh]: SHA_A,
        [RUNNER_SOURCE_IDS.en]: SHA_A,
      });
      expect(full.sourceIds).toEqual([
        RUNNER_SOURCE_IDS.zh,
        RUNNER_SOURCE_IDS.en,
      ]);
      expect(
        full.results.every((result) =>
          result.retrieval.hits.every((hit) => hit.documentTitle !== null),
        ),
      ).toBe(true);

      const byId = new Map(full.results.map((result) => [result.id, result]));
      expect(byId.get("q-pass")?.attribution).toBe("pass");
      expect(byId.get("q-pass")?.agent?.answerMatched).toBe(true);
      expect(byId.get("q-pass")?.retrieval.hits[0]?.documentTitle).toBe(
        "zh-pass",
      );
      expect(byId.get("q-miss")?.attribution).toBe("retrieval_miss");
      expect(byId.get("q-miss")?.retrieval.hits[0]?.documentTitle).toBe(
        "noise",
      );
      expect(byId.get("q-agent")?.attribution).toBe("agent_citation_miss");
      expect(byId.get("q-agent")?.agent?.answerMatched).toBe(false);
      expect(byId.get("q-refuse")?.attribution).toBe("false_refusal");
      expect(byId.get("q-out-answer")?.attribution).toBe("false_answer");
      expect(byId.get("q-out-pass")?.attribution).toBe("pass");
      expect(byId.get("q-en")?.attribution).toBe("pass");

      const metrics = computeEvalMetrics(full.results);
      expect(metrics.recallAtK).toBe(0.8);
      expect(metrics.mrr).toBe(0.8);
      expect(metrics.allEvidenceHit).toBe(0.8);
      expect(metrics.topKPrecision).toBe(0.8);
      expect(metrics.citationHitRate).toBe(0.6);
      expect(metrics.outOfCorpusRefusalRate).toBe(0.5);
      expect(metrics.inCorpusFalseRefusalRate).toBe(0.2);
      expect(metrics.attributions).toEqual({
        pass: 3,
        retrieval_miss: 1,
        retrieval_partial: 0,
        agent_citation_miss: 1,
        false_refusal: 1,
        false_answer: 1,
      });

      const zhManifest = await readManifest(fixture.dir, "zh");
      expect(zhManifest.lang).toBe("zh");
      expect(zhManifest.sourceId).toBe(RUNNER_SOURCE_IDS.zh);
      expect(zhManifest.documents.map((entry) => entry.title).sort()).toEqual([
        "noise",
        "zh-agent",
        "zh-miss",
        "zh-pass",
        "zh-refuse",
      ]);
      const enManifest = await readManifest(fixture.dir, "en");
      expect(enManifest.lang).toBe("en");
      expect(enManifest.sourceId).toBe(RUNNER_SOURCE_IDS.en);
      expect(enManifest.documents.map((entry) => entry.title)).toEqual([
        "en-doc",
      ]);

      const second = await runEval({
        ...common,
        ingestion,
        retrieval,
        agent,
        mode: "full",
      });
      expect(second.ingest).toEqual({
        documents: 6,
        submitted: 0,
        reused: 6,
        deleted: 0,
      });
      expect(ingestion.submitted).toHaveLength(6);

      const agentCallsBefore = agent.calls.length;
      const retrievalOnly = await runEval({
        ...common,
        ingestion,
        retrieval,
        agent,
        mode: "retrieval-only",
      });
      expect(agent.calls.length).toBe(agentCallsBefore);
      expect(retrievalOnly.ingest).toEqual({
        documents: 6,
        submitted: 0,
        reused: 6,
        deleted: 0,
      });
      expect(
        retrievalOnly.results.every((result) => result.agent === null),
      ).toBe(true);
      const outOfCorpus = retrievalOnly.results.filter(
        (result) => result.category === "out_of_corpus",
      );
      expect(outOfCorpus).toHaveLength(2);
      expect(outOfCorpus.every((result) => result.attribution === null)).toBe(
        true,
      );
      const retrievalOnlyMetrics = computeEvalMetrics(retrievalOnly.results);
      expect(retrievalOnlyMetrics.attributions).toEqual({
        pass: 4,
        retrieval_miss: 1,
        retrieval_partial: 0,
        agent_citation_miss: 0,
        false_refusal: 0,
        false_answer: 0,
      });
      expect(retrievalOnlyMetrics.citationHitRate).toBeNull();
      expect(retrievalOnlyMetrics.outOfCorpusRefusalRate).toBeNull();
      expect(retrievalOnlyMetrics.inCorpusFalseRefusalRate).toBeNull();

      const previousDocumentIds = [...ingestion.documents.values()]
        .map((doc) => doc.documentId)
        .sort();
      const reingested = await runEval({
        ...common,
        ingestion,
        retrieval,
        agent,
        mode: "full",
        reingest: true,
      });
      expect(reingested.ingest).toEqual({
        documents: 6,
        submitted: 6,
        reused: 0,
        deleted: 6,
      });
      expect([...ingestion.deleted].sort()).toEqual(previousDocumentIds);
      expect(ingestion.submitted).toHaveLength(12);
    } finally {
      await fixture.cleanup();
    }
  });

  it("refreshes changed IDs and only submits missing or changed content", async () => {
    const fixture = await createRunnerFixture();
    try {
      const { ingestion, retrieval } = runnerServices();
      const options = {
        ingestion,
        retrieval,
        datasetDir: fixture.dir,
        sourceIds: RUNNER_SOURCE_IDS,
        topK: 5,
        mode: "retrieval-only" as const,
        lang: "zh" as const,
      };
      await runEval(options);
      const replaced = ingestion.documents.get("zh-pass");
      const changed = ingestion.documents.get("zh-agent");
      if (!replaced || !changed) {
        throw new Error("missing fixture documents");
      }
      replaced.documentId = "restored-id";
      changed.contentHash = SHA_A;
      ingestion.documents.delete("noise");

      const run = await runEval(options);
      expect(run.ingest).toEqual({
        documents: 5,
        submitted: 2,
        reused: 3,
        deleted: 0,
      });
      expect(ingestion.submitted.slice(5).map((doc) => doc.title)).toEqual([
        "noise",
        "zh-agent",
      ]);
      expect(ingestion.deleted).toEqual([]);
      expect(run.results.find((q) => q.id === "q-pass")?.attribution).toBe(
        "pass",
      );
      const manifest = await readManifest(fixture.dir, "zh");
      for (const entry of manifest.documents) {
        expect(ingestion.documents.get(entry.title)).toMatchObject({
          documentId: entry.documentId,
          contentHash: entry.sha256,
        });
      }
      expect((await runEval(options)).ingest.reused).toBe(5);
    } finally {
      await fixture.cleanup();
    }
  });

  it("isolates language sources and keeps the other manifest", async () => {
    const fixture = await createRunnerFixture();
    try {
      const { ingestion, retrieval } = runnerServices();
      const common = {
        datasetDir: fixture.dir,
        sourceIds: RUNNER_SOURCE_IDS,
        topK: 5,
        mode: "retrieval-only" as const,
      };

      const enRun = await runEval({
        ...common,
        ingestion,
        retrieval,
        lang: "en",
      });
      expect(enRun.results.map((result) => result.id)).toEqual(["q-en"]);
      expect(enRun.ingest).toEqual({
        documents: 1,
        submitted: 1,
        reused: 0,
        deleted: 0,
      });
      expect(retrieval.calls.map((call) => call.query)).toEqual(["q-en"]);
      expect(
        enRun.results.every((result) =>
          result.retrieval.hits.every((hit) => hit.documentTitle !== null),
        ),
      ).toBe(true);
      expect(
        retrieval.calls.every(
          (call) => call.sourceIds[0] === RUNNER_SOURCE_IDS.en,
        ),
      ).toBe(true);
      expect(
        (await readManifest(fixture.dir, "en")).documents.map(
          (entry) => entry.title,
        ),
      ).toEqual(["en-doc"]);

      const zhRun = await runEval({
        ...common,
        ingestion,
        retrieval,
        lang: "zh",
      });
      expect(zhRun.results).toHaveLength(6);
      expect(zhRun.ingest).toEqual({
        documents: 5,
        submitted: 5,
        reused: 0,
        deleted: 0,
      });
      expect(retrieval.calls).toHaveLength(7);
      expect(
        retrieval.calls
          .filter((call) => call.query !== "q-en")
          .every((call) => call.sourceIds[0] === RUNNER_SOURCE_IDS.zh),
      ).toBe(true);
      expect(
        zhRun.results.every((result) =>
          result.retrieval.hits.every((hit) => hit.documentTitle !== null),
        ),
      ).toBe(true);
      expect(
        (await readManifest(fixture.dir, "zh")).documents
          .map((entry) => entry.title)
          .sort(),
      ).toEqual(["noise", "zh-agent", "zh-miss", "zh-pass", "zh-refuse"]);
      expect(
        (await readManifest(fixture.dir, "en")).documents.map(
          (entry) => entry.title,
        ),
      ).toEqual(["en-doc"]);

      const enDocumentId = ingestion.documents.get("en-doc")?.documentId;
      const deletedBefore = ingestion.deleted.length;
      const reingestedEn = await runEval({
        ...common,
        ingestion,
        retrieval,
        lang: "en",
        reingest: true,
      });
      expect(reingestedEn.ingest).toEqual({
        documents: 1,
        submitted: 1,
        reused: 0,
        deleted: 1,
      });
      expect(ingestion.deleted.slice(deletedBefore)).toEqual([enDocumentId]);
      expect((await readManifest(fixture.dir, "zh")).documents).toHaveLength(5);
    } finally {
      await fixture.cleanup();
    }
  });

  it("preflights all profiles before source creation or reingesting either language", async () => {
    const fixture = await createRunnerFixture();
    try {
      const { ingestion, retrieval } = runnerServices();
      const options = {
        ingestion,
        retrieval,
        datasetDir: fixture.dir,
        sourceIds: RUNNER_SOURCE_IDS,
        topK: 5,
        mode: "retrieval-only" as const,
      };
      await runEval(options);
      const zhManifest = path.join(fixture.dir, EVAL_MANIFEST_FILES.zh);
      const before = await readFile(zhManifest, "utf8");
      const submitted = ingestion.submitted.length;
      let initialized = false;
      ingestion.checkIndexProfile = async (sourceId) => {
        if (sourceId === RUNNER_SOURCE_IDS.en)
          throw new Error("index_profile_mismatch");
        return SHA_A;
      };
      await expect(
        runEval({
          ...options,
          reingest: true,
          ensureSources: async () => {
            initialized = true;
          },
        }),
      ).rejects.toThrow("index_profile_mismatch");
      expect(initialized).toBe(false);
      expect(ingestion.deleted).toEqual([]);
      expect(ingestion.submitted).toHaveLength(submitted);
      expect(await readFile(zhManifest, "utf8")).toBe(before);
    } finally {
      await fixture.cleanup();
    }
  });

  it("checks the profile again before reusing or deleting IDs listed after preflight", async () => {
    const fixture = await createRunnerFixture();
    try {
      const { ingestion, retrieval } = runnerServices();
      const options = {
        ingestion,
        retrieval,
        datasetDir: fixture.dir,
        sourceIds: RUNNER_SOURCE_IDS,
        topK: 5,
        mode: "retrieval-only" as const,
        lang: "zh" as const,
      };
      await runEval(options);
      const before = ingestion.submitted.length;
      await expect(
        runEval({
          ...options,
          reingest: true,
          ensureSources: async () => {
            ingestion.checkIndexProfile = async () => SHA_B;
          },
        }),
      ).rejects.toThrow("index profile changed after preflight");
      expect(ingestion.deleted).toEqual([]);
      expect(ingestion.submitted).toHaveLength(before);
    } finally {
      await fixture.cleanup();
    }
  });

  it.each([1, 2, 3])(
    "does not trust stale v%i manifest profiles for deletion",
    async (schemaVersion) => {
      const fixture = await createRunnerFixture();
      try {
        const { ingestion, retrieval } = runnerServices();
        const file =
          schemaVersion === 1 ? "ingest-manifest.json" : EVAL_MANIFEST_FILES.zh;
        const stale = JSON.stringify({
          schemaVersion,
          ...(schemaVersion === 3 ? { indexProfile: SHA_B } : {}),
          lang: "zh",
          updatedAt: new Date(0).toISOString(),
          sourceId: RUNNER_SOURCE_IDS.zh,
          datasetName: fixture.dataset.name,
          documents: [],
        });
        await writeFile(path.join(fixture.dir, file), stale);
        await expect(
          runEval({
            ingestion,
            retrieval,
            datasetDir: fixture.dir,
            sourceIds: RUNNER_SOURCE_IDS,
            mode: "retrieval-only",
            topK: 5,
            reingest: true,
          }),
        ).rejects.toThrow(/index profile/);
        expect(ingestion.deleted).toEqual([]);
        expect(ingestion.submitted).toEqual([]);
        expect(await readFile(path.join(fixture.dir, file), "utf8")).toBe(
          stale,
        );
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it("prunes stale documents only from a verified index manifest", async () => {
    const fixture = await createRunnerFixture();
    try {
      const { ingestion, retrieval } = runnerServices();
      ingestion.documents.set("stale-document", {
        title: "stale-document",
        sourceId: RUNNER_SOURCE_IDS.zh,
        contentHash: SHA_A,
        documentId: "stale-document-id",
        mediaType: "text/plain",
        version: 1,
        isActive: true,
        parserEngine: "direct-text",
        createdAt: new Date(0).toISOString(),
      });
      await writeFile(
        path.join(fixture.dir, EVAL_MANIFEST_FILES.zh),
        JSON.stringify({
          schemaVersion: 3,
          indexProfile: SHA_A,
          lang: "zh",
          updatedAt: new Date(0).toISOString(),
          datasetName: "runner-unit",
          sourceId: RUNNER_SOURCE_IDS.zh,
          documents: [
            {
              title: "stale-document",
              sha256: SHA_A,
              documentId: "stale-document-id",
            },
            {
              title: "missing-document",
              sha256: SHA_B,
              documentId: "unverified-id",
            },
          ],
        }),
        "utf8",
      );
      const run = await runEval({
        datasetDir: fixture.dir,
        sourceIds: RUNNER_SOURCE_IDS,
        topK: 5,
        mode: "retrieval-only",
        lang: "zh",
        ingestion,
        retrieval,
      });
      expect(run.ingest).toEqual({
        documents: 5,
        submitted: 5,
        reused: 0,
        deleted: 1,
      });
      expect(ingestion.deleted).toEqual(["stale-document-id"]);
      expect(ingestion.submitted).toHaveLength(5);
      expect(
        run.results.every((result) =>
          result.retrieval.hits.every((hit) => hit.documentTitle !== null),
        ),
      ).toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it("keeps full attribution and citation scores stable when only baseline retrieval changes", async () => {
    const fixture = await createRunnerFixture();
    try {
      const services = runnerServices();
      const options = {
        ...services,
        datasetDir: fixture.dir,
        sourceIds: RUNNER_SOURCE_IDS,
        topK: 1,
        mode: "full" as const,
        now: () => 0,
      };
      const baseline = await runEval(options);
      const empty = await runEval({
        ...options,
        retrieval: { search: async () => [] },
      });
      const before = computeEvalMetrics(baseline.results);
      const after = computeEvalMetrics(empty.results);
      expect(before.recallAtK).toBe(0.8);
      expect(after.recallAtK).toBe(0);
      expect(after.citationHitRate).toBe(0.6);
      expect(after.attributions).toEqual(before.attributions);
      expect(empty.results.map(({ agent }) => agent)).toEqual(
        baseline.results.map(({ agent }) => agent),
      );
      const doc = services.ingestion.documents.get("zh-pass");
      expect(empty.results[0]).toMatchObject({
        attribution: "pass",
        agent: {
          searches: [
            {
              mode: "rg",
              hits: [
                { chunkId: "chunk-zh-pass-0", documentId: doc?.documentId },
              ],
            },
          ],
          citationDocumentIds: [doc?.documentId],
        },
      });
    } finally {
      await fixture.cleanup();
    }
  });

  it("rejects a citation seen only in the baseline, even for a document seen by the agent", async () => {
    const fixture = await createRunnerFixture();
    try {
      const { ingestion, agent } = runnerServices({
        qPassHits: ["noise", "zh-pass"],
      });
      const run = await runEval({
        datasetDir: fixture.dir,
        sourceIds: RUNNER_SOURCE_IDS,
        topK: 5,
        mode: "full",
        ingestion,
        retrieval: new FakeRetrieval(
          new Map([["q-pass", ["zh-pass"]]]),
          ingestion,
        ),
        agent,
      });
      expect(run.results[0]).toMatchObject({
        attribution: "agent_citation_miss",
        agent: {
          citationChunkIds: ["chunk-zh-pass-0"],
          citationDocumentIds: [],
          citationMatchedExpected: false,
        },
      });
    } finally {
      await fixture.cleanup();
    }
  });

  it("requires citations to point at an expected document", async () => {
    const fixture = await createRunnerFixture();
    try {
      const { ingestion, retrieval, agent } = runnerServices({
        qPassHits: ["zh-pass", "noise"],
        qPassCitations: ["chunk-noise-1"],
      });
      const run = await runEval({
        datasetDir: fixture.dir,
        sourceIds: RUNNER_SOURCE_IDS,
        topK: 5,
        mode: "full",
        ingestion,
        retrieval,
        agent,
      });
      const qPass = run.results.find((result) => result.id === "q-pass");
      expect(qPass?.agent?.answerMatched).toBe(true);
      expect(qPass?.agent?.citationMatchedExpected).toBe(false);
      expect(qPass?.attribution).toBe("agent_citation_miss");
      const metrics = computeEvalMetrics(run.results);
      expect(metrics.citationHitRate).toBe(0.4);
      expect(metrics.topKPrecision).toBe(0.6667);
    } finally {
      await fixture.cleanup();
    }
  });

  it("requires an agent service in full mode", async () => {
    const fixture = await createRunnerFixture();
    try {
      const { ingestion, retrieval } = runnerServices();
      await expect(
        runEval({
          datasetDir: fixture.dir,
          sourceIds: RUNNER_SOURCE_IDS,
          topK: 5,
          mode: "full",
          ingestion,
          retrieval,
        }),
      ).rejects.toThrow("full eval mode requires an agent service");
    } finally {
      await fixture.cleanup();
    }
  });

  it("rejects a corpus file whose sha256 no longer matches the dataset", async () => {
    const fixture = await createRunnerFixture();
    try {
      const { ingestion, retrieval } = runnerServices();
      const target = fixture.dataset.documents[0];
      if (!target) {
        throw new Error("fixture has no documents");
      }
      await writeFile(path.join(fixture.dir, target.path), "tampered", "utf8");
      await expect(
        runEval({
          datasetDir: fixture.dir,
          sourceIds: RUNNER_SOURCE_IDS,
          topK: 5,
          mode: "retrieval-only",
          ingestion,
          retrieval,
        }),
      ).rejects.toThrow(/sha256 mismatch/);
    } finally {
      await fixture.cleanup();
    }
  });
});
