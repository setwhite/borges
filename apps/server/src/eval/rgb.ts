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

const DEFAULT_FACT_COUNT = 15;
const DEFAULT_MULTI_HOP_COUNT = 5;
const DEFAULT_OUT_OF_CORPUS_COUNT = 10;
const DEFAULT_DISTRACTORS_PER_QUESTION = 2;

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

type RgbRecord = z.infer<typeof rgbRecordSchema>;

interface IndexedRgbRecord {
  record: RgbRecord;
  index: number;
}

interface QuestionDocs {
  question: EvalQuestion;
  documents: DraftDocument[];
}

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

function selectRgbFacts(
  pool: IndexedRgbRecord[],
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
    const passages = record.positive.flatMap(passagesOf);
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
  pool: IndexedRgbRecord[],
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
      .map(passagesOf)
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
  refinePool: IndexedRgbRecord[],
  intervalPool: IndexedRgbRecord[],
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
    pool: IndexedRgbRecord[],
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
      const positiveTexts = new Set(record.positive.flatMap(passagesOf));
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

function indexed(values: readonly RgbRecord[]): IndexedRgbRecord[] {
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
