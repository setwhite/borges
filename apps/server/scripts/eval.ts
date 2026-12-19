#!/usr/bin/env node
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { eq } from "drizzle-orm";
import {
  DEFAULT_REFUSAL_THRESHOLD,
  requireRerankForAsk,
} from "../src/agent/index.js";
import { requireMaintenanceKey } from "../src/contracts/access.js";
import {
  EVAL_SOURCE_IDS,
  EVAL_SOURCE_NAMES,
  type EvalLang,
  type EvalLangFilter,
  type EvalReport,
  type EvalRunMode,
  buildEvalReport,
  runEval,
  sanitizeEvalReport,
} from "../src/eval/index.js";
import { rerankSettings } from "../src/retrieval/index.js";
import { createAppRuntime } from "../src/runtime.js";
import type { DbClient } from "../src/storage/db.js";
import { sources } from "../src/storage/schema.js";

const DEFAULT_DATASET = "evals/cache/bilingual-v1";
const DEFAULT_OUT = ".data/evals/latest.json";
const DEFAULT_TOP_K = 5;

async function main(): Promise<void> {
  const repoRoot = findRepoRoot(process.cwd());
  const { values } = parseArgs({
    options: {
      dataset: { type: "string" },
      mode: { type: "string", default: "full" },
      lang: { type: "string", default: "all" },
      "top-k": { type: "string", default: String(DEFAULT_TOP_K) },
      reingest: { type: "boolean", default: false },
      out: { type: "string", default: DEFAULT_OUT },
      sanitize: { type: "boolean", default: false },
      "no-write": { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  const mode = parseMode(values.mode);
  if (mode === "full") requireRerankForAsk(process.env);
  const rerank = rerankSettings(process.env);
  const lang = parseLang(values.lang);
  const topK = parseTopK(values["top-k"]);
  const datasetDir = path.resolve(repoRoot, values.dataset ?? DEFAULT_DATASET);
  const outPath = path.resolve(repoRoot, values.out);
  const noWrite = values["no-write"] === true;
  const sanitize = values.sanitize === true;
  const reingest = values.reingest === true;
  if (!existsSync(path.join(datasetDir, "dataset.json"))) {
    throw new Error(
      `eval dataset not found at ${datasetDir}/dataset.json; run just eval-fetch first`,
    );
  }

  requireMaintenanceKey(process.env);
  const runtime = createAppRuntime();
  try {
    const result = await runEval({
      ensureSources: (langs) => ensureEvalSources(runtime.database.db, langs),
      ingestion: runtime.deps.ingestion,
      retrieval: runtime.deps.retrieval,
      ...(mode === "full" ? { agent: runtime.deps.agent } : {}),
      datasetDir,
      sourceIds: EVAL_SOURCE_IDS,
      topK,
      mode,
      lang,
      ...(reingest ? { reingest: true } : {}),
    });
    const report = buildEvalReport({
      dataset: result.dataset,
      results: result.results,
      run: {
        mode,
        lang,
        topK,
        sourceIds: result.sourceIds,
        indexProfiles: result.indexProfiles,
        startedAt: result.startedAt,
        finishedAt: result.finishedAt,
        gitCommit: await gitCommit(repoRoot),
        models: {
          llm: process.env.LLM_MODEL ?? null,
          embedding: process.env.EMBEDDING_MODEL ?? null,
          rerank:
            rerank.mode === "off" ? null : (process.env.RERANK_MODEL ?? null),
        },
        rerank: {
          mode: rerank.mode,
          maxCandidates: rerank.maxCandidates,
          maxRequests: rerank.maxRequests,
          cacheEnabled: rerank.mode !== "off" && !!rerank.cacheDir,
          usage: runtime.rerankUsage,
        },
        agentRefusalThreshold:
          process.env.AGENT_REFUSAL_THRESHOLD?.trim() ||
          String(DEFAULT_REFUSAL_THRESHOLD),
        ingest: result.ingest,
      },
    });
    printSummary(report, noWrite, sanitize);
    if (!noWrite) {
      const output = sanitize ? sanitizeEvalReport(report) : report;
      await mkdir(path.dirname(outPath), { recursive: true });
      await writeFile(outPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
      console.log(
        `report ${relative(repoRoot, outPath)}${sanitize ? " (sanitized)" : ""}`,
      );
    }
  } finally {
    await runtime.close();
  }
}

async function ensureEvalSources(
  db: DbClient,
  langs: EvalLang[],
): Promise<void> {
  const values = langs.map((lang) => ({
    id: EVAL_SOURCE_IDS[lang],
    name: EVAL_SOURCE_NAMES[lang],
    tenantId: "default",
    acl: [],
    extractHyperedge: false,
  }));
  await db.insert(sources).values(values).onConflictDoNothing();
  for (const value of values) {
    await db
      .update(sources)
      .set({ name: value.name })
      .where(eq(sources.id, value.id));
  }
}

function printSummary(
  report: EvalReport,
  noWrite: boolean,
  sanitize: boolean,
): void {
  const metrics = report.overall;
  console.log(`rerank ${JSON.stringify(report.run.rerank)}`);
  console.log(
    `eval ${report.dataset.name} mode=${report.run.mode} lang=${report.run.lang} topK=${report.run.topK} questions=${metrics.questions} (answerable=${metrics.answerable} out_of_corpus=${metrics.outOfCorpus})`,
  );
  console.log(
    `documents total=${report.dataset.documentCount} positive=${report.dataset.positiveDocumentCount} distractor=${report.dataset.distractorDocumentCount} sources=${report.run.sourceIds.length}`,
  );
  console.log(
    `metrics recall@${report.run.topK}=${percent(metrics.recallAtK)} mrr=${percent(metrics.mrr)} allEvidenceHit=${percent(metrics.allEvidenceHit)} topKPrecision=${percent(metrics.topKPrecision)} citationHit=${percent(metrics.citationHitRate)} outOfCorpusRefusal=${percent(metrics.outOfCorpusRefusalRate)} inCorpusFalseRefusal=${percent(metrics.inCorpusFalseRefusalRate)}`,
  );
  console.log(
    `latency retrieval p50=${millis(metrics.retrievalLatencyMs.p50)} p95=${millis(metrics.retrievalLatencyMs.p95)} agent p50=${millis(metrics.agentLatencyMs.p50)} p95=${millis(metrics.agentLatencyMs.p95)}`,
  );
  console.log(
    `attributions pass=${metrics.attributions.pass} retrieval_miss=${metrics.attributions.retrieval_miss} retrieval_partial=${metrics.attributions.retrieval_partial} agent_citation_miss=${metrics.attributions.agent_citation_miss} false_refusal=${metrics.attributions.false_refusal} false_answer=${metrics.attributions.false_answer}`,
  );
  console.log(
    `ingest documents=${report.run.ingest.documents} submitted=${report.run.ingest.submitted} reused=${report.run.ingest.reused} deleted=${report.run.ingest.deleted}`,
  );
  for (const [lang, group] of Object.entries(report.byLang)) {
    if (!group) {
      continue;
    }
    console.log(
      `  ${lang} n=${group.questions} recall=${percent(group.recallAtK)} mrr=${percent(group.mrr)} citationHit=${percent(group.citationHitRate)} refusal=${percent(group.outOfCorpusRefusalRate)} falseRefusal=${percent(group.inCorpusFalseRefusalRate)}`,
    );
  }
  if (noWrite) {
    console.log("report not written (--no-write)");
  } else if (sanitize) {
    console.log("report sanitized (--sanitize)");
  }
}

function percent(value: number | null): string {
  return value === null ? "n/a" : `${(value * 100).toFixed(1)}%`;
}

function millis(value: number | null): string {
  return value === null ? "n/a" : `${Math.round(value)}ms`;
}

function parseMode(value: string | undefined): EvalRunMode {
  if (value === "full" || value === "retrieval-only") {
    return value;
  }
  throw new Error(
    `--mode must be full or retrieval-only, received ${String(value)}`,
  );
}

function parseLang(value: string | undefined): EvalLangFilter {
  if (value === "all" || value === "zh" || value === "en") {
    return value;
  }
  throw new Error(`--lang must be all, zh or en, received ${String(value)}`);
}

function parseTopK(value: string | undefined): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(
      `--top-k must be a positive integer, received ${String(value)}`,
    );
  }
  return parsed;
}

function gitCommit(cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["rev-parse", "HEAD"],
      { cwd, timeout: 10_000, windowsHide: true },
      (error, stdout) => {
        resolve(error ? null : stdout.trim() || null);
      },
    );
  });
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

function relative(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join("/");
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

main().catch((error: unknown) => {
  console.error(`eval failed: ${messageOf(error)}`);
  process.exitCode = 1;
});
