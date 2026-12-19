import {
  Agent,
  type AgentMessage,
  type StreamFn,
} from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { isUuid } from "../contracts/ids.js";
import {
  type Reranker,
  RetrievalError,
  type RetrievalService,
  createDefaultReranker,
  rerankSettings,
} from "../retrieval/index.js";
import { AgentError } from "./errors.js";
import { createAnswerEvidence } from "./evidence.js";
import { createOpenAiCompatibleRuntime } from "./model.js";
import { AGENT_SYSTEM_PROMPT, parseModelAnswer } from "./prompt.js";
import { createRetrievalTools } from "./tools.js";
import type { AgentService, AskRequest } from "./types.js";

export const DEFAULT_REFUSAL_THRESHOLD = 0.2;
const DEFAULT_TOP_K = 5;
const DEFAULT_MAX_TOOL_CALLS = 8;

const TOOL_LIMIT_REASON =
  "Tool call budget exhausted; refuse instead of searching again.";

export interface AgentDependencies {
  retrieval: RetrievalService;
  reranker?: Reranker | undefined;
  model: Model<Api>;
  streamFn: StreamFn;
  refusalThreshold?: number;
  defaultTopK?: number;
  maxToolCalls?: number;
}

export interface DefaultAgentDependencies {
  retrieval: RetrievalService;
  reranker?: Reranker | null;
  env?: NodeJS.ProcessEnv;
}

export function createAgentService(
  dependencies: AgentDependencies,
): AgentService {
  const refusalThreshold =
    dependencies.refusalThreshold ?? DEFAULT_REFUSAL_THRESHOLD;
  const defaultTopK = dependencies.defaultTopK ?? DEFAULT_TOP_K;
  const maxToolCalls = dependencies.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
  assertThreshold(refusalThreshold);
  assertPositiveInteger(defaultTopK, "defaultTopK");
  assertPositiveInteger(maxToolCalls, "maxToolCalls");

  return {
    ask: async (request, onSearch, onVerification) => {
      validateRequest(request);
      const evidence = createAnswerEvidence(refusalThreshold);
      let toolCallCount = 0;
      let fatalSearchError: RetrievalError | undefined;
      const tools = createRetrievalTools({
        retrieval: {
          search: async (search) => {
            try {
              return await dependencies.retrieval.search(search);
            } catch (error) {
              // Pi normally turns tool exceptions into model-visible results.
              if (
                error instanceof RetrievalError &&
                (error.code === "index_profile_unknown" ||
                  error.code === "index_profile_mismatch" ||
                  error.code === "rerank_budget_exhausted" ||
                  error.code === "rerank_timeout")
              ) {
                fatalSearchError = error;
                agent.abort();
              }
              throw error;
            }
          },
        },
        sourceIds: request.sourceIds,
        ...(request.tenantId === undefined
          ? {}
          : { tenantId: request.tenantId }),
        ...(request.aclTags === undefined ? {} : { aclTags: request.aclTags }),
        defaultTopK,
        onHits: (hits, mode, query) => {
          const search = evidence.record(mode, hits, query);
          if (onSearch) onSearch(structuredClone(search));
        },
      });
      const agent = new Agent({
        initialState: {
          systemPrompt: AGENT_SYSTEM_PROMPT,
          model: dependencies.model,
          tools,
        },
        streamFn: dependencies.streamFn,
        beforeToolCall: async () => {
          toolCallCount += 1;
          if (toolCallCount > maxToolCalls) {
            return { block: true, reason: TOOL_LIMIT_REASON, terminate: true };
          }
          return undefined;
        },
      });
      await agent.prompt({
        role: "user",
        content: request.query,
        timestamp: Date.now(),
      });
      if (fatalSearchError) throw fatalSearchError;
      const message = lastAssistantMessage(agent.state.messages);
      if (!message) {
        throw new AgentError(
          "model_failed",
          "agent produced no assistant message",
        );
      }
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        throw new AgentError(
          "model_failed",
          message.errorMessage ??
            `model stopped with reason ${message.stopReason}`,
        );
      }
      const answer = parseModelAnswer(assistantText(message));
      return evidence.verify(
        answer,
        request,
        dependencies.reranker,
        onVerification,
      );
    },
  };
}

export function requireRerankForAsk(env: NodeJS.ProcessEnv) {
  if (rerankSettings(env).mode === "off") {
    throw new AgentError(
      "model_config_invalid",
      "RERANK_MODE=off disables ask and full evaluation; use search or retrieval-only evaluation",
    );
  }
}

export function createDefaultAgentService(
  dependencies: DefaultAgentDependencies,
): AgentService {
  const env = dependencies.env ?? process.env;
  requireRerankForAsk(env);
  const runtime = createOpenAiCompatibleRuntime(env);
  const threshold = env.AGENT_REFUSAL_THRESHOLD?.trim();
  return createAgentService({
    retrieval: dependencies.retrieval,
    reranker: dependencies.reranker ?? createDefaultReranker(env) ?? undefined,
    model: runtime.model,
    streamFn: runtime.streamFn,
    ...(threshold
      ? { refusalThreshold: parseRefusalThreshold(threshold) }
      : {}),
  });
}

function validateRequest(request: AskRequest): void {
  if (request.query.trim().length === 0) {
    throw new AgentError(
      "invalid_request",
      "query must contain non-whitespace characters",
    );
  }
  if (request.sourceIds.length === 0) {
    throw new AgentError("invalid_request", "sourceIds must not be empty");
  }
  const malformedSourceId = request.sourceIds.find(
    (sourceId) => !isUuid(sourceId),
  );
  if (malformedSourceId !== undefined) {
    throw new AgentError(
      "invalid_request",
      `sourceIds must be UUIDs, received ${malformedSourceId}`,
    );
  }
}

function lastAssistantMessage(
  messages: AgentMessage[],
): AssistantMessage | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "assistant") {
      return message;
    }
  }
  return null;
}

function assistantText(message: AssistantMessage): string {
  return message.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("");
}

function assertThreshold(value: number): void {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new AgentError(
      "model_config_invalid",
      `refusalThreshold must be a number between 0 and 1, received ${value}`,
    );
  }
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new AgentError(
      "model_config_invalid",
      `${name} must be a positive integer, received ${value}`,
    );
  }
}

export function parseRefusalThreshold(value: string | null): number {
  const parsed = value?.trim() ? Number(value) : Number.NaN;
  assertThreshold(parsed);
  return parsed;
}
