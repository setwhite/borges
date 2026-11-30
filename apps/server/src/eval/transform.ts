import { createHash } from "node:crypto";
import { z } from "zod";
import {
  type EvalDataset,
  type EvalLang,
  type EvalQuestion,
  type EvalSource,
  evalDatasetSchema,
} from "./schema.js";

const DEFAULT_FACT_COUNT = 15;
const DEFAULT_MULTI_HOP_COUNT = 5;
const DEFAULT_OUT_OF_CORPUS_COUNT = 10;
const DEFAULT_DISTRACTORS_PER_QUESTION = 2;
const DEFAULT_EN_MULTI_HOP_COUNT = 20;
const DEFAULT_EN_OUT_OF_CORPUS_COUNT = 10;
const DEFAULT_EN_DISTRACTORS = 10;
const MAX_ANSWER_LENGTH = 80;
const MAX_TITLE_BYTES = 120;
const ENGLISH_EXCERPT_CHARS = 1_200;
const ENGLISH_EXCERPT_MARGIN = 200;
const ENGLISH_DISTRACTOR_CHARS = 1_200;

const rgbAnswerSchema = z.union([
  z.string(),
  z.array(z.union([z.string(), z.array(z.string())])),
]);

const rgbRecordSchema = z.object({
  id: z.union([z.number(), z.string()]),
  query: z.string(),
  answer: rgbAnswerSchema,
  positive: z.array(z.union([z.string(), z.array(z.string())])),
  negative: z.array(z.string()),
});

const multiHopCorpusSchema = z.array(
  z.object({
    title: z.string(),
    body: z.string(),
    category: z.string().optional(),
  }),
);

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

export interface DraftDocument {
  title: string;
  lang: EvalLang;
  text: string;
}

export interface EvalDatasetDraft {
  documents: DraftDocument[];
  questions: EvalQuestion[];
}

export interface EvalCorpusFile {
  path: string;
  text: string;
}

export interface ComposedEvalDataset {
  dataset: EvalDataset;
  files: EvalCorpusFile[];
}

export interface RgbTransformOptions {
  seed: number;
  factCount?: number;
  multiHopCount?: number;
  outOfCorpusCount?: number;
  distractorsPerQuestion?: number;
}

export interface RgbTransformInput extends RgbTransformOptions {
  refine: unknown;
  interval: unknown;
}

export interface MultiHopTransformOptions {
  seed: number;
  multiHopCount?: number;
  outOfCorpusCount?: number;
  distractorCount?: number;
}

export interface MultiHopTransformInput extends MultiHopTransformOptions {
  corpus: unknown;
  questions: unknown;
}

export interface ComposeEvalDatasetInput {
  name: string;
  seed: number;
  sources: EvalSource[];
  drafts: EvalDatasetDraft[];
}

interface IndexedRecord<T> {
  record: T;
  index: number;
}

interface QuestionDocs {
  question: EvalQuestion;
  documents: DraftDocument[];
}

const scrub = /[<>:"/\\|?*]|\p{Cc}/u;

export function transformRgbDataset(
  input: RgbTransformInput,
): EvalDatasetDraft {
  const refine = z.array(rgbRecordSchema).parse(input.refine);
  const interval = z.array(rgbRecordSchema).parse(input.interval);
  const factCount = input.factCount ?? DEFAULT_FACT_COUNT;
  const multiHopCount = input.multiHopCount ?? DEFAULT_MULTI_HOP_COUNT;
  const outOfCorpusCount =
    input.outOfCorpusCount ?? DEFAULT_OUT_OF_CORPUS_COUNT;
  const distractors =
    input.distractorsPerQuestion ?? DEFAULT_DISTRACTORS_PER_QUESTION;
  assertCount(factCount, "factCount", 0);
  assertCount(multiHopCount, "multiHopCount", 0);
  assertCount(outOfCorpusCount, "outOfCorpusCount", 0);
  assertCount(distractors, "distractorsPerQuestion", 0);

  const random = createRandom(input.seed);
  const refinePool = shuffle(indexed(refine), random);
  const intervalPool = shuffle(indexed(interval), random);
  const usedRefine = new Set<number>();
  const usedInterval = new Set<number>();

  const facts = selectRgbFacts(refinePool, usedRefine, factCount, distractors);
  const multiHop = selectRgbMultiHop(
    intervalPool,
    usedInterval,
    multiHopCount,
    distractors,
  );
  const refusals = selectRgbRefusals(
    refinePool,
    intervalPool,
    usedRefine,
    usedInterval,
    outOfCorpusCount,
    distractors,
  );
  const excluded = refusals.positives;

  const corpus = new DraftCorpus();
  const questions: EvalQuestion[] = [];
  for (const entry of [...facts, ...multiHop]) {
    if (entry.documents.some((document) => excluded.has(document.text))) {
      continue;
    }
    for (const document of entry.documents) {
      corpus.add(document);
    }
    questions.push(entry.question);
  }
  if (questions.length !== factCount + multiHopCount) {
    throw new Error(
      `RGB sampling produced ${questions.length} answerable questions, expected ${factCount + multiHopCount}`,
    );
  }
  for (const entry of refusals.entries) {
    const documents = entry.documents.filter(
      (document) => !excluded.has(document.text),
    );
    if (documents.length === 0) {
      continue;
    }
    for (const document of documents) {
      corpus.add(document);
    }
    questions.push(entry.question);
  }
  if (questions.length !== factCount + multiHopCount + outOfCorpusCount) {
    throw new Error(
      `RGB sampling produced ${questions.length} questions, expected ${factCount + multiHopCount + outOfCorpusCount}`,
    );
  }
  return { documents: corpus.documents(), questions };
}

export function transformMultiHopRagDataset(
  input: MultiHopTransformInput,
): EvalDatasetDraft {
  const corpusRecords = multiHopCorpusSchema.parse(input.corpus);
  const questions = z.array(multiHopQuestionSchema).parse(input.questions);
  const multiHopCount = input.multiHopCount ?? DEFAULT_EN_MULTI_HOP_COUNT;
  const outOfCorpusCount =
    input.outOfCorpusCount ?? DEFAULT_EN_OUT_OF_CORPUS_COUNT;
  const distractorCount = input.distractorCount ?? DEFAULT_EN_DISTRACTORS;
  assertCount(multiHopCount, "multiHopCount", 0);
  assertCount(outOfCorpusCount, "outOfCorpusCount", 0);
  assertCount(distractorCount, "distractorCount", 0);

  const byTitle = new Map<
    string,
    { title: string; body: string; category: string | undefined }
  >();
  const corpusIndex = new Map<string, number>();
  corpusRecords.forEach((record, index) => {
    if (byTitle.has(record.title)) {
      throw new Error(`duplicate MultiHop-RAG corpus title: ${record.title}`);
    }
    byTitle.set(record.title, {
      title: record.title,
      body: record.body,
      category: record.category,
    });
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
      text: buildEnglishDocument(article.title, article.body, facts),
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
      text: buildEnglishDocument(
        record.title,
        record.body,
        [],
        ENGLISH_DISTRACTOR_CHARS,
      ),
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

export function composeEvalDataset(
  input: ComposeEvalDatasetInput,
): ComposedEvalDataset {
  const seenTexts = new Set<string>();
  const seenTitles = new Set<string>();
  const seenIds = new Set<string>();
  for (const draft of input.drafts) {
    for (const document of draft.documents) {
      const text = document.text;
      if (text.trim().length === 0) {
        throw new Error(`empty corpus document: ${document.title}`);
      }
      if (seenTexts.has(text)) {
        throw new Error(
          `duplicate corpus document text across drafts: ${document.title}`,
        );
      }
      seenTexts.add(text);
      if (seenTitles.has(document.title)) {
        throw new Error(`duplicate corpus document title: ${document.title}`);
      }
      assertSafeTitle(document.title);
      seenTitles.add(document.title);
      const digest = createHash("sha256").update(text, "utf8").digest("hex");
      const id = `doc-${digest.slice(0, 16)}`;
      if (seenIds.has(id)) {
        throw new Error(`duplicate corpus document id: ${id}`);
      }
      seenIds.add(id);
    }
  }

  const ordered = [...input.drafts.flatMap((draft) => draft.documents)].sort(
    (left, right) =>
      left.title < right.title ? -1 : left.title > right.title ? 1 : 0,
  );
  const documentEntries = ordered.map((document) => {
    const digest = createHash("sha256")
      .update(document.text, "utf8")
      .digest("hex");
    return {
      id: `doc-${digest.slice(0, 16)}`,
      title: document.title,
      lang: document.lang,
      path: `corpus/doc-${digest.slice(0, 16)}.txt`,
      sha256: digest,
    };
  });

  const dataset = evalDatasetSchema.parse({
    schemaVersion: 1,
    name: input.name,
    seed: input.seed,
    sources: input.sources,
    documents: documentEntries,
    questions: input.drafts.flatMap((draft) => draft.questions),
  });
  return {
    dataset,
    files: ordered.map((document, index) => {
      const entry = documentEntries[index];
      if (!entry) {
        throw new Error(`missing document entry for ${document.title}`);
      }
      return { path: entry.path, text: document.text };
    }),
  };
}

class DraftCorpus {
  private readonly entries: DraftDocument[] = [];
  private readonly byText = new Map<string, DraftDocument>();
  private readonly titles = new Set<string>();

  add(document: DraftDocument): DraftDocument {
    const existing = this.byText.get(document.text);
    if (existing) {
      return existing;
    }
    assertSafeTitle(document.title);
    if (this.titles.has(document.title)) {
      throw new Error(`duplicate corpus document title: ${document.title}`);
    }
    this.titles.add(document.title);
    this.entries.push(document);
    this.byText.set(document.text, document);
    return document;
  }

  documents(): DraftDocument[] {
    return [...this.entries];
  }
}

function selectRgbFacts(
  pool: IndexedRecord<z.infer<typeof rgbRecordSchema>>[],
  used: Set<number>,
  target: number,
  distractors: number,
): QuestionDocs[] {
  const selected: QuestionDocs[] = [];
  for (const { record, index } of pool) {
    if (selected.length >= target) {
      break;
    }
    if (used.has(index)) {
      continue;
    }
    const keys = answerKeys(record.answer);
    if (keys.length === 0) {
      continue;
    }
    const passages = record.positive
      .flatMap(passagesOf)
      .map(normalizeWhitespace);
    const support = pickPassage(passages, keys);
    if (!support) {
      continue;
    }
    used.add(index);
    const expectedTitle = `rgb-refine-${record.id}-p`;
    selected.push({
      question: {
        id: `zh-refine-fact-${record.id}`,
        lang: "zh",
        category: "fact",
        mode: "hybrid",
        query: normalizeWhitespace(record.query),
        expectedDocTitles: [expectedTitle],
        expectedSubstrings: keys,
        expectRefusal: false,
      },
      documents: [
        { title: expectedTitle, lang: "zh", text: support },
        ...negativeDocuments(
          record.negative,
          distractors,
          `rgb-refine-${record.id}-n`,
        ),
      ],
    });
  }
  if (selected.length !== target) {
    throw new Error(
      `not enough valid RGB zh_refine fact questions: picked ${selected.length}, expected ${target}`,
    );
  }
  return selected;
}

function selectRgbMultiHop(
  pool: IndexedRecord<z.infer<typeof rgbRecordSchema>>[],
  used: Set<number>,
  target: number,
  distractors: number,
): QuestionDocs[] {
  const selected: QuestionDocs[] = [];
  for (const { record, index } of pool) {
    if (selected.length >= target) {
      break;
    }
    if (used.has(index)) {
      continue;
    }
    const keys = answerKeys(record.answer);
    if (keys.length < 2) {
      continue;
    }
    const groups = record.positive
      .map((positive) => passagesOf(positive).map(normalizeWhitespace))
      .filter((group) => group.length > 0);
    if (groups.length === 0) {
      continue;
    }
    const supports: string[] = [];
    for (const [keyIndex, key] of keys.entries()) {
      const group = groups[keyIndex] ?? groups.flat();
      const support = pickPassage(group, [key]);
      if (!support) {
        supports.length = 0;
        break;
      }
      supports.push(support);
    }
    if (supports.length !== keys.length) {
      continue;
    }
    const supportDocs: DraftDocument[] = [];
    for (const [supportIndex, text] of supports.entries()) {
      if (supportDocs.some((document) => document.text === text)) {
        continue;
      }
      supportDocs.push({
        title: `rgb-int-${record.id}-g${supportIndex}`,
        lang: "zh",
        text,
      });
    }
    used.add(index);
    selected.push({
      question: {
        id: `zh-int-multi-hop-${record.id}`,
        lang: "zh",
        category: "multi_hop",
        mode: "hybrid",
        query: normalizeWhitespace(record.query),
        expectedDocTitles: supportDocs.map((document) => document.title),
        expectedSubstrings: keys,
        expectRefusal: false,
      },
      documents: [
        ...supportDocs,
        ...negativeDocuments(
          record.negative,
          distractors,
          `rgb-int-${record.id}-n`,
        ),
      ],
    });
  }
  if (selected.length !== target) {
    throw new Error(
      `not enough valid RGB zh_int multi-hop questions: picked ${selected.length}, expected ${target}`,
    );
  }
  return selected;
}

function selectRgbRefusals(
  refinePool: IndexedRecord<z.infer<typeof rgbRecordSchema>>[],
  intervalPool: IndexedRecord<z.infer<typeof rgbRecordSchema>>[],
  usedRefine: Set<number>,
  usedInterval: Set<number>,
  target: number,
  distractors: number,
): { entries: QuestionDocs[]; positives: Set<string> } {
  const fromRefine = Math.ceil(target / 2);
  const fromInterval = target - fromRefine;
  const selected: QuestionDocs[] = [];
  const positives = new Set<string>();
  const pickFrom = (
    pool: IndexedRecord<z.infer<typeof rgbRecordSchema>>[],
    used: Set<number>,
    count: number,
    source: "refine" | "int",
  ): void => {
    let picked = 0;
    for (const { record, index } of pool) {
      if (picked >= count) {
        break;
      }
      if (used.has(index)) {
        continue;
      }
      const positiveTexts = new Set(
        record.positive.flatMap(passagesOf).map(normalizeWhitespace),
      );
      const negatives = record.negative
        .map((text, negativeIndex) => ({
          text: normalizeWhitespace(text),
          index: negativeIndex,
        }))
        .filter(({ text }) => text.length > 0 && !positiveTexts.has(text));
      if (negatives.length === 0) {
        continue;
      }
      used.add(index);
      for (const text of positiveTexts) {
        positives.add(text);
      }
      selected.push({
        question: {
          id: `zh-${source}-refusal-${record.id}`,
          lang: "zh",
          category: "out_of_corpus",
          mode: "hybrid",
          query: normalizeWhitespace(record.query),
          expectedDocTitles: [],
          expectedSubstrings: [],
          expectRefusal: true,
        },
        documents: negatives
          .slice(0, distractors)
          .map(({ text, index: negativeIndex }) => ({
            title: `rgb-${source}-${record.id}-n${negativeIndex}`,
            lang: "zh" as const,
            text,
          })),
      });
      picked += 1;
    }
    if (picked !== count) {
      throw new Error(
        `not enough RGB ${source} refusal questions: picked ${picked}, expected ${count}`,
      );
    }
  };
  pickFrom(refinePool, usedRefine, fromRefine, "refine");
  pickFrom(intervalPool, usedInterval, fromInterval, "int");
  return { entries: selected, positives };
}

function negativeDocuments(
  negatives: string[],
  count: number,
  titlePrefix: string,
): DraftDocument[] {
  const entries = negatives
    .map((text, index) => ({ text: normalizeWhitespace(text), index }))
    .filter(({ text }) => text.length > 0);
  return entries.slice(0, count).map(({ text, index }) => ({
    title: `${titlePrefix}${index}`,
    lang: "zh",
    text,
  }));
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
  topic: string,
  body: string,
  facts: readonly string[],
  fallbackChars = ENGLISH_EXCERPT_CHARS,
): string {
  const ranges = facts.map((fact) => {
    const start = body.indexOf(fact);
    if (start < 0) {
      throw new Error(
        `MultiHop-RAG evidence fact is missing from its article: ${topic}`,
      );
    }
    return {
      start: Math.max(0, start - ENGLISH_EXCERPT_MARGIN),
      end: Math.min(body.length, start + fact.length + ENGLISH_EXCERPT_MARGIN),
    };
  });
  const merged = mergeRanges(ranges);
  const excerpt =
    merged.length === 0
      ? body.slice(0, fallbackChars)
      : merged.map((range) => body.slice(range.start, range.end)).join("\n\n");
  return `# ${topic}\n\n${excerpt.trim()}`;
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

function assertSafeTitle(title: string): void {
  if (scrub.test(title)) {
    throw new Error(
      `corpus title contains a filesystem-unsafe character: ${title}`,
    );
  }
  if (Buffer.byteLength(title, "utf8") > MAX_TITLE_BYTES) {
    throw new Error(
      `corpus title is longer than ${MAX_TITLE_BYTES} bytes: ${title}`,
    );
  }
}

function indexed<T>(values: readonly T[]): IndexedRecord<T>[] {
  return values.map((record, index) => ({ record, index }));
}

function answerKeys(answer: z.infer<typeof rgbAnswerSchema>): string[] {
  const values = Array.isArray(answer) ? answer : [answer];
  const keys = values
    .map((value) => (Array.isArray(value) ? value[0] : value))
    .filter((value): value is string => typeof value === "string")
    .map(normalizeWhitespace)
    .filter((value) => value.length > 0 && value.length <= MAX_ANSWER_LENGTH);
  return unique(keys);
}

function passagesOf(value: string | string[]): string[] {
  const values = Array.isArray(value) ? value : [value];
  return values.map(normalizeWhitespace).filter((text) => text.length > 0);
}

function pickPassage(
  passages: readonly string[],
  keys: readonly string[],
): string | null {
  let best: string | null = null;
  for (const passage of passages) {
    if (!keys.every((key) => passage.includes(key))) {
      continue;
    }
    if (best === null || passage.length < best.length) {
      best = passage;
    }
  }
  return best;
}

export function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

function splitEvenly(total: number, parts: number): number[] {
  const base = Math.floor(total / parts);
  const remainder = total % parts;
  return Array.from({ length: parts }, (_, index) =>
    index < remainder ? base + 1 : base,
  );
}

function assertCount(value: number, name: string, minimum: number): void {
  if (!Number.isInteger(value) || value < minimum) {
    throw new Error(
      `${name} must be an integer >= ${minimum}, received ${value}`,
    );
  }
}

function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function shuffle<T>(values: readonly T[], random: () => number): T[] {
  const result = [...values];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    const current = result[index];
    const target = result[swap];
    if (current === undefined || target === undefined) {
      continue;
    }
    result[index] = target;
    result[swap] = current;
  }
  return result;
}
