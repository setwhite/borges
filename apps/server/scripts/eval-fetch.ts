#!/usr/bin/env node
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  type EvalCorpusFile,
  type EvalDataset,
  type EvalSource,
  composeEvalDataset,
  loadEvalDataset,
  transformMultiHopRagDataset,
  transformRgbDataset,
} from "../src/eval/index.js";

const DEFAULT_SEED = 42;
const BASE_DATASET = "bilingual-v1";
const EN_DISTRACTOR_COUNT = 40;
const CURL_TIMEOUT_MS = 320_000;

const SOURCES: EvalSource[] = [
  {
    name: "RGB (zh_refine.json, zh_int.json)",
    url: "https://github.com/chen700564/RGB",
    license: "CC BY-NC-SA 4.0",
  },
  {
    name: "MultiHop-RAG (corpus.json, MultiHopRAG.json)",
    url: "https://huggingface.co/datasets/yixuantt/MultiHopRAG",
    license: "ODC-BY 1.0",
  },
];

interface RemoteFile {
  name: string;
  urls: string[];
}

const REMOTE_FILES = {
  rgbRefine: {
    name: "zh_refine.json",
    urls: [
      "https://raw.githubusercontent.com/chen700564/RGB/master/data/zh_refine.json",
      "https://github.com/chen700564/RGB/raw/master/data/zh_refine.json",
    ],
  },
  rgbInterval: {
    name: "zh_int.json",
    urls: [
      "https://raw.githubusercontent.com/chen700564/RGB/master/data/zh_int.json",
      "https://github.com/chen700564/RGB/raw/master/data/zh_int.json",
    ],
  },
  multiHopCorpus: {
    name: "corpus.json",
    urls: [
      "https://huggingface.co/datasets/yixuantt/MultiHopRAG/resolve/main/corpus.json",
      "https://hf-mirror.com/datasets/yixuantt/MultiHopRAG/resolve/main/corpus.json",
    ],
  },
  multiHopQuestions: {
    name: "MultiHopRAG.json",
    urls: [
      "https://huggingface.co/datasets/yixuantt/MultiHopRAG/resolve/main/MultiHopRAG.json",
      "https://hf-mirror.com/datasets/yixuantt/MultiHopRAG/resolve/main/MultiHopRAG.json",
    ],
  },
} satisfies Record<string, RemoteFile>;

async function main(): Promise<void> {
  const repoRoot = findRepoRoot(process.cwd());
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      "with-provenance": { type: "boolean", default: false },
      seed: { type: "string", default: String(DEFAULT_SEED) },
      refresh: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  const seed = Number(values.seed);
  if (!Number.isInteger(seed)) {
    throw new Error(`--seed must be an integer, received ${values.seed}`);
  }
  const includeProvenance = values["with-provenance"];
  const datasetName = includeProvenance
    ? `${BASE_DATASET}-provenance`
    : BASE_DATASET;
  const outDir = path.resolve(
    repoRoot,
    values.out ?? `evals/cache/${datasetName}`,
  );
  if (existsSync(path.join(outDir, "dataset.json"))) {
    const existing = await loadEvalDataset(outDir);
    if (existing.name !== datasetName) {
      throw new Error(
        `cannot replace ${existing.name} with ${datasetName}; use a separate --out directory`,
      );
    }
  }
  const rawDir = path.join(outDir, "raw");
  const proxy = proxyFromEnv();

  console.log(`eval-fetch dataset=${datasetName} seed=${seed}`);
  console.log(`  source cache: ${relative(repoRoot, rawDir)}`);

  const [refineText, intervalText, corpusText, questionsText] =
    await Promise.all([
      ensureDownloaded(
        repoRoot,
        rawDir,
        REMOTE_FILES.rgbRefine,
        values.refresh,
        proxy,
      ),
      ensureDownloaded(
        repoRoot,
        rawDir,
        REMOTE_FILES.rgbInterval,
        values.refresh,
        proxy,
      ),
      ensureDownloaded(
        repoRoot,
        rawDir,
        REMOTE_FILES.multiHopCorpus,
        values.refresh,
        proxy,
      ),
      ensureDownloaded(
        repoRoot,
        rawDir,
        REMOTE_FILES.multiHopQuestions,
        values.refresh,
        proxy,
      ),
    ]);

  const refine = parseJsonLines(refineText, REMOTE_FILES.rgbRefine.name);
  const interval = parseJsonLines(intervalText, REMOTE_FILES.rgbInterval.name);
  const corpus = parseJsonArray(corpusText, REMOTE_FILES.multiHopCorpus.name);
  const questions = parseJsonArray(
    questionsText,
    REMOTE_FILES.multiHopQuestions.name,
  );

  const chinese = transformRgbDataset({ refine, interval, seed });
  const english = transformMultiHopRagDataset({
    corpus,
    questions,
    seed,
    distractorCount: EN_DISTRACTOR_COUNT,
    includeProvenance,
  });
  const composed = composeEvalDataset({
    name: datasetName,
    seed,
    sources: SOURCES,
    drafts: [chinese, english],
  });

  await writeDataset(outDir, composed.dataset, composed.files);
  printSummary(repoRoot, outDir, composed.dataset, composed.files.length);
}

async function ensureDownloaded(
  repoRoot: string,
  rawDir: string,
  file: RemoteFile,
  refresh: boolean,
  proxy: string | null,
): Promise<string> {
  const destination = path.join(rawDir, file.name);
  if (!refresh && existsSync(destination)) {
    console.log(`  reuse ${relative(repoRoot, destination)}`);
    return await readFile(destination, "utf8");
  }
  await mkdir(rawDir, { recursive: true });
  const temporary = `${destination}.tmp-${process.pid}`;
  const failures: string[] = [];
  for (const url of file.urls) {
    try {
      await runCurl(url, temporary, proxy);
      await rename(temporary, destination);
      console.log(`  fetch ${relative(repoRoot, destination)} <- ${url}`);
      return await readFile(destination, "utf8");
    } catch (error) {
      failures.push(`${url}: ${messageOf(error)}`);
      await rm(temporary, { force: true });
    }
  }
  throw new Error(
    `failed to download ${file.name}; tried:\n${failures.map((failure) => `  - ${failure}`).join("\n")}\nset EVAL_FETCH_PROXY when the network requires a proxy`,
  );
}

function runCurl(
  url: string,
  destination: string,
  proxy: string | null,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const args = [
      "--fail",
      "--location",
      "--silent",
      "--show-error",
      "--retry",
      "2",
      "--retry-delay",
      "1",
      "--connect-timeout",
      "30",
      "--max-time",
      "300",
    ];
    if (proxy) {
      args.push("--proxy", proxy);
    }
    args.push("-o", destination, url);
    execFile(
      "curl",
      args,
      {
        timeout: CURL_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            new Error(
              `curl failed: ${messageOf(error)}${stderr.trim() ? `; ${stderr.trim()}` : ""}${stdout.trim() ? `; ${stdout.trim()}` : ""}`,
            ),
          );
          return;
        }
        resolve();
      },
    );
  });
}

function parseJsonArray(content: string, label: string): unknown[] {
  let value: unknown;
  try {
    value = JSON.parse(stripBom(content));
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${messageOf(error)}`);
  }
  if (!Array.isArray(value)) {
    throw new Error(`${label} must contain a JSON array`);
  }
  return value;
}

function parseJsonLines(content: string, label: string): unknown[] {
  const records: unknown[] = [];
  const lines = stripBom(content).split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (line.trim().length === 0) {
      continue;
    }
    try {
      records.push(JSON.parse(line));
    } catch (error) {
      throw new Error(
        `${label} line ${index + 1} is not valid JSON: ${messageOf(error)}`,
      );
    }
  }
  if (records.length === 0) {
    throw new Error(`${label} contains no JSON lines`);
  }
  return records;
}

async function writeDataset(
  outDir: string,
  dataset: EvalDataset,
  files: EvalCorpusFile[],
): Promise<void> {
  const corpusDir = path.join(outDir, "corpus");
  await mkdir(corpusDir, { recursive: true });
  const keep = new Set(files.map((file) => path.basename(file.path)));
  for (const entry of await readdir(corpusDir, { withFileTypes: true })) {
    if (
      entry.isFile() &&
      entry.name.startsWith("doc-") &&
      entry.name.endsWith(".txt") &&
      !keep.has(entry.name)
    ) {
      await unlink(path.join(corpusDir, entry.name));
    }
  }
  for (const file of files) {
    await writeFile(path.join(outDir, file.path), file.text, "utf8");
  }
  await writeFile(
    path.join(outDir, "dataset.json"),
    `${JSON.stringify(dataset, null, 2)}\n`,
    "utf8",
  );
}

function printSummary(
  repoRoot: string,
  outDir: string,
  dataset: EvalDataset,
  fileCount: number,
): void {
  const positiveTitles = new Set(
    dataset.questions.flatMap((question) => question.expectedDocTitles),
  );
  console.log(
    `dataset ${dataset.name} seed=${dataset.seed} questions=${dataset.questions.length} documents=${dataset.documents.length} positive=${positiveTitles.size} distractor=${dataset.documents.length - positiveTitles.size} files=${fileCount}`,
  );
  for (const lang of ["zh", "en"] as const) {
    const questions = dataset.questions.filter(
      (question) => question.lang === lang,
    );
    const langPositiveTitles = new Set(
      questions.flatMap((question) => question.expectedDocTitles),
    );
    const langDocuments = dataset.documents.filter(
      (document) => document.lang === lang,
    );
    const counts = new Map<string, number>();
    for (const question of questions) {
      counts.set(question.category, (counts.get(question.category) ?? 0) + 1);
    }
    const parts = [...counts.entries()].map(
      ([category, count]) => `${category}=${count}`,
    );
    console.log(
      `  ${lang} total=${questions.length} documents=${langDocuments.length} positive=${langPositiveTitles.size} distractor=${langDocuments.length - langPositiveTitles.size} ${parts.join(" ")}`,
    );
  }
  console.log(`wrote ${relative(repoRoot, outDir)}/dataset.json`);
  const datasetArg = `--dataset "${relative(repoRoot, outDir)}"`;
  console.log(
    `next (isolated database): just eval-retrieval ${datasetArg} or just eval ${datasetArg}`,
  );
}

function proxyFromEnv(): string | null {
  const proxy =
    process.env.EVAL_FETCH_PROXY ??
    process.env.HTTPS_PROXY ??
    process.env.https_proxy ??
    process.env.HTTP_PROXY ??
    process.env.http_proxy;
  return proxy?.trim() ? proxy.trim() : null;
}

function findRepoRoot(start: string): string {
  let current = path.resolve(start);
  while (true) {
    if (existsSync(path.join(current, "pnpm-workspace.yaml"))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return path.resolve(start);
    }
    current = parent;
  }
}

function stripBom(content: string): string {
  return content.replace(/^\uFEFF/, "");
}

function relative(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join("/");
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

main().catch((error: unknown) => {
  console.error(`eval-fetch failed: ${messageOf(error)}`);
  process.exitCode = 1;
});
