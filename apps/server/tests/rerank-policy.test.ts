import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  type RerankInput,
  createDefaultReranker,
  createOpenAiReranker,
  rerankSettings,
} from "../src/retrieval/index.js";

const input: RerankInput = {
  mode: "hybrid",
  tenantId: "tenant-a",
  query: "private question",
  documents: ["private first", "private second"],
};

const config = {
  model: "test-model",
  baseUrl: "https://test.invalid/v1",
  apiKey: "private key",
};
function response() {
  return Response.json({
    usage: { total_tokens: 123 },
    results: [
      { index: 1, relevance_score: 0.9 },
      { index: 0, relevance_score: 0.1 },
    ],
  });
}

describe("rerank cost controls", () => {
  it("keeps defaults unlimited and requires no credentials in off mode", () => {
    expect(rerankSettings({})).toEqual({
      mode: "always",
      maxCandidates: null,
      maxRequests: null,
      cacheDir: null,
    });
    expect(createDefaultReranker({ RERANK_MODE: "off" })).toBeNull();
    expect(() => createDefaultReranker({})).toThrow("RERANK_BASE_URL");
    expect(
      rerankSettings({ RERANK_MAX_CANDIDATES: "12", RERANK_MAX_REQUESTS: "0" }),
    ).toMatchObject({ maxCandidates: 12, maxRequests: 0 });
  });

  it.each([
    ["RERANK_MODE", "auto"],
    ["RERANK_MAX_CANDIDATES", "0"],
    ["RERANK_MAX_REQUESTS", "-1"],
    ["RERANK_MAX_REQUESTS", "1.5"],
    ["RERANK_MAX_REQUESTS", "9007199254740992"],
  ])("rejects invalid %s=%s", (key, value) => {
    expect(() => rerankSettings({ [key]: value })).toThrow(key);
  });

  it("reserves requests before awaiting fetch, and accounts for missing usage and failures", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(response())
      .mockResolvedValueOnce(
        Response.json({ results: [{ index: 0, relevance_score: 0.5 }] }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    const ranker = createOpenAiReranker({
      ...config,
      maxRequests: 3,
      fetchImpl,
    });
    expect(await ranker.rerank({ ...input, documents: [] })).toEqual([]);
    const results = await Promise.allSettled(
      ["hybrid", "hyperedge", "rg", "hybrid"].map((mode) =>
        ranker.rerank({ ...input, mode: mode as RerankInput["mode"] }),
      ),
    );
    expect(results.map((r) => r.status)).toEqual([
      "fulfilled",
      "fulfilled",
      "rejected",
      "rejected",
    ]);
    expect(results[2]).toMatchObject({ reason: { code: "rerank_failed" } });
    expect(results[3]).toMatchObject({
      reason: { code: "rerank_budget_exhausted" },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(ranker.usage).toEqual({
      requests: 3,
      documents: 6,
      reportedTokens: 123,
      unreportedRequests: 2,
      cacheHits: 0,
    });
  });

  it("replays exact batches across runs without storing plaintext or spending budget", async ({
    onTestFinished,
  }) => {
    const cacheDir = await mkdtemp(path.join(tmpdir(), "borges-rerank-"));
    onTestFinished(() => rm(cacheDir, { recursive: true, force: true }));
    const fetchImpl = vi.fn(async () => response());
    const options = { ...config, cacheDir, fetchImpl };
    const scores = await createOpenAiReranker(options).rerank(input);
    const files = await readdir(cacheDir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^[a-f0-9]{64}\.json$/);
    const file = path.join(cacheDir, String(files[0]));
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual([
      { index: 1, score: 0.9 },
      { index: 0, score: 0.1 },
    ]);
    const replay = { ...options, maxRequests: 0 };
    const ranker = createOpenAiReranker(replay);
    expect(await ranker.rerank(input)).toEqual(scores);
    expect(ranker.usage).toMatchObject({
      cacheHits: 1,
      requests: 0,
      documents: 0,
      reportedTokens: 0,
    });
    for (const change of [
      { tenantId: "tenant-b" },
      { query: "another" },
      { documents: [...input.documents].reverse() },
      { documents: ["changed", "private second"] },
    ]) {
      await expect(
        ranker.rerank({ ...input, ...change }),
      ).rejects.toMatchObject({ code: "rerank_budget_exhausted" });
    }
    for (const change of [
      { model: "other" },
      { baseUrl: "https://other.invalid" },
    ]) {
      await expect(
        createOpenAiReranker({ ...replay, ...change }).rerank(input),
      ).rejects.toMatchObject({ code: "rerank_budget_exhausted" });
    }
    await writeFile(
      file,
      JSON.stringify([
        { index: 0, score: 1 },
        { index: 0, score: 1 },
      ]),
    );
    await expect(ranker.rerank(input)).rejects.toThrow(
      "Invalid rerank cache indices",
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
