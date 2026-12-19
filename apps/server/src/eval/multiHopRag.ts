import { z } from "zod";
import {
  MAX_ANSWER_LENGTH,
  assertCount,
  createRandom,
  normalizeWhitespace,
  shuffle,
  unique,
} from "./sampling.js";
import type { EvalQuestion } from "./schema.js";
import {
  DraftCorpus,
  type DraftDocument,
  type EvalDatasetDraft,
} from "./transform.js";

const DEFAULT_MULTI_HOP_COUNT = 20;
const DEFAULT_OUT_OF_CORPUS_COUNT = 10;
const DEFAULT_DISTRACTORS = 10;
const EXCERPT_CHARS = 1_200;
const EXCERPT_MARGIN = 200;
const DISTRACTOR_CHARS = 1_200;

const multiHopArticleSchema = z.object({
  title: z.string(),
  body: z.string(),
  category: z.string().optional(),
});

const sourcedArticleSchema = multiHopArticleSchema.extend({
  source: z.string().trim().min(1),
  published_at: z.string().datetime({ offset: true }),
});

type MultiHopArticle =
  | z.infer<typeof multiHopArticleSchema>
  | z.infer<typeof sourcedArticleSchema>;

const multiHopQuestionSchema = z.object({
  query: z.string(),
  answer: z.string(),
  question_type: z.enum([
    "inference_query",
    "comparison_query",
    "temporal_query",
    "null_query",
  ]),
  evidence_list: z.array(
    z.object({
      title: z.string(),
      fact: z.string(),
    }),
  ),
});

export interface MultiHopTransformOptions {
  seed: number;
  multiHopCount?: number;
  outOfCorpusCount?: number;
  distractorCount?: number;
  includeProvenance?: boolean;
}

export interface MultiHopTransformInput extends MultiHopTransformOptions {
  corpus: unknown;
  questions: unknown;
}

export function transformMultiHopRagDataset(
  input: MultiHopTransformInput,
): EvalDatasetDraft {
  const articleSchema = input.includeProvenance
    ? sourcedArticleSchema
    : multiHopArticleSchema;
  const corpusRecords = z.array(articleSchema).parse(input.corpus);
  const questions = z.array(multiHopQuestionSchema).parse(input.questions);
  const multiHopCount = input.multiHopCount ?? DEFAULT_MULTI_HOP_COUNT;
  const outOfCorpusCount =
    input.outOfCorpusCount ?? DEFAULT_OUT_OF_CORPUS_COUNT;
  const distractorCount = input.distractorCount ?? DEFAULT_DISTRACTORS;
  assertCount(multiHopCount, "multiHopCount", 0);
  assertCount(outOfCorpusCount, "outOfCorpusCount", 0);
  assertCount(distractorCount, "distractorCount", 0);

  const byTitle = new Map<string, MultiHopArticle>();
  const corpusIndex = new Map<string, number>();
  corpusRecords.forEach((record, index) => {
    if (byTitle.has(record.title)) {
      throw new Error(`duplicate MultiHop-RAG corpus title: ${record.title}`);
    }
    byTitle.set(record.title, record);
    corpusIndex.set(record.title, index);
  });

  const random = createRandom(input.seed);
  const types = [
    "inference_query",
    "comparison_query",
    "temporal_query",
  ] as const;
  const allocations = splitEvenly(multiHopCount, types.length);
  const selected: {
    question: z.infer<typeof multiHopQuestionSchema>;
    index: number;
  }[] = [];
  types.forEach((type, typeIndex) => {
    const pool = shuffle(
      questions.flatMap((question, index) =>
        question.question_type === type ? [{ question, index }] : [],
      ),
      random,
    );
    const target = allocations[typeIndex] ?? 0;
    let picked = 0;
    for (const candidate of pool) {
      if (picked >= target) {
        break;
      }
      if (!isAnswerableMultiHop(candidate.question, byTitle)) {
        continue;
      }
      selected.push(candidate);
      picked += 1;
    }
    if (picked !== target) {
      throw new Error(
        `not enough valid MultiHop-RAG ${type} questions: picked ${picked}, expected ${target}`,
      );
    }
  });

  const nullPool = shuffle(
    questions.flatMap((question, index) =>
      question.question_type === "null_query" ? [{ question, index }] : [],
    ),
    random,
  );
  const refusals = nullPool
    .filter(({ question }) => question.query.trim().length > 0)
    .slice(0, outOfCorpusCount);
  if (refusals.length !== outOfCorpusCount) {
    throw new Error(
      `not enough MultiHop-RAG null_query questions: picked ${refusals.length}, expected ${outOfCorpusCount}`,
    );
  }

  const factsByTitle = new Map<string, string[]>();
  for (const { question } of selected) {
    for (const evidence of question.evidence_list) {
      const facts = factsByTitle.get(evidence.title) ?? [];
      if (!facts.includes(evidence.fact)) {
        facts.push(evidence.fact);
      }
      factsByTitle.set(evidence.title, facts);
    }
  }

  const generatedTitles = new Map<string, string>();
  const evidenceDocuments: DraftDocument[] = [];
  for (const [title, facts] of factsByTitle) {
    const article = byTitle.get(title);
    if (!article) {
      throw new Error(
        `MultiHop-RAG corpus is missing evidence title: ${title}`,
      );
    }
    const generated = englishDocumentTitle(corpusIndex.get(title) ?? 0, title);
    generatedTitles.set(title, generated);
    evidenceDocuments.push({
      title: generated,
      lang: "en",
      text: buildEnglishDocument(article, facts),
    });
  }

  const usedTitles = new Set(factsByTitle.keys());
  const preferredCategories = new Set<string>();
  for (const title of usedTitles) {
    const category = byTitle.get(title)?.category;
    if (category) {
      preferredCategories.add(category);
    }
  }
  const shuffledPool = shuffle(
    corpusRecords
      .map((record, index) => ({ record, index }))
      .filter(({ record }) => !usedTitles.has(record.title)),
    random,
  );
  const preferredPool = shuffledPool.filter(
    ({ record }) =>
      record.category !== undefined && preferredCategories.has(record.category),
  );
  const otherPool = shuffledPool.filter(
    ({ record }) =>
      record.category === undefined ||
      !preferredCategories.has(record.category),
  );
  const distractorPool = [...preferredPool, ...otherPool];
  const distractorDocuments: DraftDocument[] = [];
  const seenDistractorTitles = new Set<string>();
  for (const { record, index } of distractorPool) {
    if (distractorDocuments.length >= distractorCount) {
      break;
    }
    if (record.body.trim().length === 0) {
      continue;
    }
    const title = englishDocumentTitle(index, record.title);
    if (seenDistractorTitles.has(title)) {
      continue;
    }
    seenDistractorTitles.add(title);
    distractorDocuments.push({
      title,
      lang: "en",
      text: buildEnglishDocument(record, [], DISTRACTOR_CHARS),
    });
  }
  if (distractorDocuments.length !== distractorCount) {
    throw new Error(
      `not enough MultiHop-RAG distractor documents: picked ${distractorDocuments.length}, expected ${distractorCount}`,
    );
  }

  const corpusBuilder = new DraftCorpus();
  for (const document of [...evidenceDocuments, ...distractorDocuments]) {
    corpusBuilder.add(document);
  }

  const result: EvalQuestion[] = selected.map(({ question, index }) => {
    const expectedDocTitles = unique(
      question.evidence_list.map((evidence) => {
        const generated = generatedTitles.get(evidence.title);
        if (!generated) {
          throw new Error(
            `missing generated title for evidence: ${evidence.title}`,
          );
        }
        return generated;
      }),
    );
    return {
      id: `en-multi-hop-${index}`,
      lang: "en",
      category: "multi_hop",
      mode: "hybrid",
      query: question.query.trim(),
      expectedDocTitles,
      expectedSubstrings: [normalizeWhitespace(question.answer)],
      expectRefusal: false,
    };
  });
  for (const { question, index } of refusals) {
    result.push({
      id: `en-refusal-${index}`,
      lang: "en",
      category: "out_of_corpus",
      mode: "hybrid",
      query: question.query.trim(),
      expectedDocTitles: [],
      expectedSubstrings: [],
      expectRefusal: true,
    });
  }
  return { documents: corpusBuilder.documents(), questions: result };
}

function isAnswerableMultiHop(
  question: z.infer<typeof multiHopQuestionSchema>,
  byTitle: ReadonlyMap<string, { title: string; body: string }>,
): boolean {
  if (question.question_type === "null_query") {
    return false;
  }
  const answer = normalizeWhitespace(question.answer);
  if (answer.length === 0 || answer.length > MAX_ANSWER_LENGTH) {
    return false;
  }
  if (question.evidence_list.length < 2) {
    return false;
  }
  const titles = new Set<string>();
  for (const evidence of question.evidence_list) {
    const article = byTitle.get(evidence.title);
    if (!article || evidence.fact.trim().length === 0) {
      return false;
    }
    if (
      !normalizeWhitespace(article.body).includes(
        normalizeWhitespace(evidence.fact),
      )
    ) {
      return false;
    }
    titles.add(evidence.title);
  }
  return titles.size >= 2;
}

function buildEnglishDocument(
  article: MultiHopArticle,
  facts: readonly string[],
  fallbackChars = EXCERPT_CHARS,
): string {
  const { title, body } = article;
  const ranges = facts.map((fact) => {
    const start = body.indexOf(fact);
    if (start < 0) {
      throw new Error(
        `MultiHop-RAG evidence fact is missing from its article: ${title}`,
      );
    }
    return {
      start: Math.max(0, start - EXCERPT_MARGIN),
      end: Math.min(body.length, start + fact.length + EXCERPT_MARGIN),
    };
  });
  const merged = mergeRanges(ranges);
  const excerpt =
    merged.length === 0
      ? body.slice(0, fallbackChars)
      : merged.map((range) => body.slice(range.start, range.end)).join("\n\n");
  const provenance =
    "source" in article
      ? `\nSource: ${article.source}\nPublished: ${article.published_at}`
      : "";
  return `# ${title}${provenance}\n\n${excerpt.trim()}`;
}

interface Range {
  start: number;
  end: number;
}

function mergeRanges(ranges: Range[]): Range[] {
  const sorted = [...ranges].sort((left, right) => left.start - right.start);
  const merged: Range[] = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end) {
      last.end = Math.max(last.end, range.end);
      continue;
    }
    merged.push({ ...range });
  }
  return merged;
}

function englishDocumentTitle(index: number, title: string): string {
  const slug = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return `mh-${String(index).padStart(3, "0")}-${slug || "doc"}`;
}

function splitEvenly(total: number, parts: number): number[] {
  const base = Math.floor(total / parts);
  const remainder = total % parts;
  return Array.from({ length: parts }, (_, index) =>
    index < remainder ? base + 1 : base,
  );
}
