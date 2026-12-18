import type { AgentErrorCode } from "../../agent/index.js";
import type { AccessError } from "../../contracts/access.js";
import type { IngestionErrorCode } from "../../ingestion/index.js";
import type { RetrievalErrorCode } from "../../retrieval/index.js";
import { toInterfaceError } from "../errors.js";

export const EXIT_CODES = {
  success: 0,
  internal: 1,
  usage: 2,
  notFound: 4,
  invalidInput: 5,
  quota: 6,
  upstream: 7,
  confirmationRequired: 10,
  timeout: 124,
} as const;

export type CliExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

export interface CliErrorBody {
  code: string;
  message: string;
  retryable: boolean;
  hint?: string;
  retry_argv?: string[];
}

export interface CliFailure {
  exitCode: CliExitCode;
  error: CliErrorBody;
}

export class CliConfirmationRequired extends Error {
  readonly retryArgv: string[];

  constructor(retryArgv: readonly string[]) {
    super("destructive command requires --yes confirmation");
    this.name = "CliConfirmationRequired";
    this.retryArgv = [...retryArgv];
  }
}

export class CliJobNotFound extends Error {
  constructor(jobId: string) {
    super(`ingestion job not found: ${jobId}`);
    this.name = "CliJobNotFound";
  }
}

type CliDomainErrorCode =
  | AccessError["code"]
  | RetrievalErrorCode
  | IngestionErrorCode
  | AgentErrorCode
  | "internal_error";

const EXIT_BY_CODE: Record<CliDomainErrorCode, CliExitCode> = {
  unauthenticated: EXIT_CODES.invalidInput,
  forbidden: EXIT_CODES.invalidInput,
  resource_not_found: EXIT_CODES.notFound,
  source_not_found: EXIT_CODES.notFound,
  invalid_request: EXIT_CODES.invalidInput,
  rg_invalid_pattern: EXIT_CODES.invalidInput,
  rg_sandbox_escape: EXIT_CODES.invalidInput,
  index_profile_unknown: EXIT_CODES.invalidInput,
  index_profile_mismatch: EXIT_CODES.invalidInput,
  embedding_failed: EXIT_CODES.upstream,
  bm25_failed: EXIT_CODES.upstream,
  dense_failed: EXIT_CODES.upstream,
  hyperedge_failed: EXIT_CODES.upstream,
  rerank_budget_exhausted: EXIT_CODES.quota,
  rerank_failed: EXIT_CODES.upstream,
  rg_failed: EXIT_CODES.upstream,
  rg_unavailable: EXIT_CODES.upstream,
  model_failed: EXIT_CODES.upstream,
  model_config_invalid: EXIT_CODES.internal,
  rg_timeout: EXIT_CODES.timeout,
  rerank_timeout: EXIT_CODES.timeout,
  internal_error: EXIT_CODES.internal,
};

export function failureFromError(
  error: unknown,
  retryArgv: readonly string[] | null,
): CliFailure {
  if (error instanceof CliConfirmationRequired) {
    return confirmationFailure(error.retryArgv);
  }
  if (error instanceof CliJobNotFound) {
    return jobNotFoundFailure(error.message);
  }
  const mapped = toInterfaceError(error);
  const exitCode = exitCodeFor(mapped.code);
  const retryable =
    exitCode === EXIT_CODES.upstream || exitCode === EXIT_CODES.timeout;
  const hint = hintFor(mapped.code, exitCode);
  return {
    exitCode,
    error: {
      code: mapped.code,
      message: mapped.message,
      retryable,
      ...(hint === undefined ? {} : { hint }),
      ...(retryable && retryArgv !== null
        ? { retry_argv: [...retryArgv] }
        : {}),
    },
  };
}

export function usageFailure(
  code: "unknown_command" | "missing_command" | "invalid_argument",
  message: string,
): CliFailure {
  return {
    exitCode: EXIT_CODES.usage,
    error: {
      code,
      message,
      retryable: false,
      hint:
        code === "invalid_argument"
          ? "Fix the arguments and retry; run `borges <command> --help` for usage."
          : "Run `borges --help` to list the available commands.",
    },
  };
}

function jobNotFoundFailure(message: string): CliFailure {
  return {
    exitCode: EXIT_CODES.notFound,
    error: {
      code: "job_not_found",
      message,
      retryable: false,
      hint: "Check the job id printed by `borges ingest`.",
    },
  };
}

function confirmationFailure(retryArgv: readonly string[]): CliFailure {
  return {
    exitCode: EXIT_CODES.confirmationRequired,
    error: {
      code: "confirmation_required",
      message: "destructive command requires --yes confirmation",
      retryable: false,
      hint: "Re-run the same command with --yes to confirm the deletion. It changes stored data.",
      retry_argv: [...retryArgv],
    },
  };
}

function exitCodeFor(code: string): CliExitCode {
  return EXIT_BY_CODE[code as CliDomainErrorCode] ?? EXIT_CODES.internal;
}

function hintFor(code: string, exitCode: CliExitCode): string | undefined {
  switch (code) {
    case "unauthenticated":
      return "Set BORGES_API_KEY to a configured credential.";
    case "forbidden":
      return "Check your role, tenant and ACL tags.";
    case "resource_not_found":
    case "source_not_found":
      return "Check the source id with `borges sources list`.";
    case "invalid_request":
      return "Fix the request fields before retrying.";
    case "rg_invalid_pattern":
      return "Fix the ripgrep pattern before retrying.";
    case "rg_sandbox_escape":
      return "Keep the ripgrep pattern inside the source sandbox.";
    case "rg_unavailable":
      return "Make sure ripgrep is installed on the server, then retry.";
    case "rg_timeout":
    case "rerank_timeout":
      return "Retry the same command; lower --top-k if it keeps timing out.";
    case "index_profile_unknown":
    case "index_profile_mismatch":
      return "Check the embedding configuration or rebuild in a separate source.";
    case "rerank_budget_exhausted":
      return "Check RERANK_MAX_REQUESTS before starting a new run.";
    case "model_config_invalid":
      return "Check the model configuration environment variables.";
    case "internal_error":
      return "Check the server logs; retry only after the cause is fixed.";
    default:
      return exitCode === EXIT_CODES.upstream
        ? "An upstream dependency failed; retry the same command later."
        : undefined;
  }
}
