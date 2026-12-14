import { describe, expect, it } from "vitest";
import {
  EMBEDDING_DIMENSIONS,
  createOpenAiEmbeddingProvider,
} from "../src/indexing/index.js";

function embeddingResponse(dimensions: number): Response {
  return new Response(
    JSON.stringify({
      data: [
        {
          index: 0,
          embedding: Array.from(
            { length: dimensions },
            (_, index) => index / dimensions,
          ),
        },
      ],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("createOpenAiEmbeddingProvider", () => {
  it("identifies the deployment without retaining credentials or transport options", () => {
    const base = {
      baseUrl: "https://embedding.example/v1/",
      apiKey: "secret",
      model: "demo",
    };
    const identity = createOpenAiEmbeddingProvider(base).identity;
    const rotated = createOpenAiEmbeddingProvider({
      ...base,
      baseUrl: "https://user:secret@EMBEDDING.example/v1?key=secret#secret",
      apiKey: "rotated",
      timeoutMs: 500,
    });
    expect(rotated.identity).toEqual(identity);
    expect(JSON.stringify(identity)).not.toContain("secret");
    expect(JSON.stringify(identity)).not.toContain("embedding.example");
    expect(
      createOpenAiEmbeddingProvider({
        ...base,
        baseUrl: "https://other.example/v1",
      }).identity,
    ).not.toEqual(identity);
    expect(
      createOpenAiEmbeddingProvider({ ...base, revision: "2" }).identity,
    ).not.toEqual(identity);
  });

  it("returns vectors when the API responds with 1536 dimensions", async () => {
    const requests: { url: string; body: unknown }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      requests.push({
        url: String(input),
        body: JSON.parse(String(init?.body)),
      });
      return embeddingResponse(EMBEDDING_DIMENSIONS);
    };
    const provider = createOpenAiEmbeddingProvider({
      baseUrl: "https://embedding.example/v1/",
      apiKey: "test-key",
      model: "embedding-model",
      fetchImpl,
    });

    const vectors = await provider.embed(["hello"]);

    expect(vectors).toHaveLength(1);
    expect(vectors[0]).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(requests[0]?.url).toBe("https://embedding.example/v1/embeddings");
    expect(requests[0]?.body).toEqual({
      model: "embedding-model",
      input: ["hello"],
      dimensions: EMBEDDING_DIMENSIONS,
    });
  });

  it("splits requests into batches of at most 10 texts", async () => {
    const batches: string[][] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { input: string[] };
      batches.push(body.input);
      return new Response(
        JSON.stringify({
          data: body.input.map((_, index) => ({
            index,
            embedding: Array.from({ length: EMBEDDING_DIMENSIONS }, () => 0.5),
          })),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const provider = createOpenAiEmbeddingProvider({
      baseUrl: "https://embedding.example/v1",
      apiKey: "test-key",
      model: "embedding-model",
      fetchImpl,
    });

    const texts = Array.from({ length: 23 }, (_, index) => `text-${index}`);
    const vectors = await provider.embed(texts);

    expect(batches.map((batch) => batch.length)).toEqual([10, 10, 3]);
    expect(vectors).toHaveLength(23);
    expect(batches[0]?.[0]).toBe("text-0");
    expect(batches[2]?.[2]).toBe("text-22");
  });

  it("fails fast when the returned dimension is not 1536", async () => {
    const fetchImpl: typeof fetch = async () => embeddingResponse(768);
    const provider = createOpenAiEmbeddingProvider({
      baseUrl: "https://embedding.example/v1",
      apiKey: "test-key",
      model: "embedding-model",
      fetchImpl,
    });

    await expect(provider.embed(["hello"])).rejects.toThrow(/1536/);
  });
});
