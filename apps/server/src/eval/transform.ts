import { createHash } from "node:crypto";
import {
  EVAL_SCHEMA_VERSION,
  type EvalDataset,
  type EvalDocument,
  type EvalLang,
  type EvalQuestion,
  type EvalSource,
  evalDatasetSchema,
} from "./schema.js";

const MAX_TITLE_BYTES = 120;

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

export interface ComposeEvalDatasetInput {
  name: string;
  seed: number;
  sources: EvalSource[];
  drafts: EvalDatasetDraft[];
}

const scrub = /[<>:"/\\|?*]|\p{Cc}/u;

export function composeEvalDataset(
  input: ComposeEvalDatasetInput,
): ComposedEvalDataset {
  const entries: { document: EvalDocument; text: string }[] = [];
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
      entries.push({
        document: {
          id,
          title: document.title,
          lang: document.lang,
          path: `corpus/${id}.txt`,
          sha256: digest,
        },
        text,
      });
    }
  }

  entries.sort(({ document: left }, { document: right }) =>
    left.title < right.title ? -1 : left.title > right.title ? 1 : 0,
  );
  const dataset = evalDatasetSchema.parse({
    schemaVersion: EVAL_SCHEMA_VERSION,
    name: input.name,
    seed: input.seed,
    sources: input.sources,
    documents: entries.map(({ document }) => document),
    questions: input.drafts.flatMap((draft) => draft.questions),
  });
  return {
    dataset,
    files: entries.map(({ document, text }) => ({ path: document.path, text })),
  };
}

export class DraftCorpus {
  private readonly byText = new Map<string, DraftDocument>();
  private readonly titles = new Set<string>();

  add(document: DraftDocument): void {
    if (this.byText.has(document.text)) {
      return;
    }
    assertSafeTitle(document.title);
    if (this.titles.has(document.title)) {
      throw new Error(`duplicate corpus document title: ${document.title}`);
    }
    this.titles.add(document.title);
    this.byText.set(document.text, document);
  }

  documents(): DraftDocument[] {
    return [...this.byText.values()];
  }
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
