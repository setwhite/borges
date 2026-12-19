import type { FastifyInstance } from "fastify";
import { type Logger, pino } from "pino";
import { type AgentService, createDefaultAgentService } from "./agent/index.js";
import { type Principal, createAuthenticator } from "./contracts/access.js";
import { createIngestionService } from "./ingestion/index.js";
import type { SessionServices } from "./interfaces/dependencies.js";
import { createHttpApp } from "./interfaces/http/index.js";
import {
  type RerankUsage,
  type RetrievalService,
  createDefaultReranker,
  createDefaultRetrievalService,
} from "./retrieval/index.js";
import { authorizeRead } from "./storage/access.js";
import { type Database, createDatabase } from "./storage/db.js";

export interface AppRuntimeOptions {
  env?: NodeJS.ProcessEnv;
}

export interface AppRuntime {
  deps: SessionServices;
  database: Database;
  logger: Logger;
  readonly rerankUsage: RerankUsage | null;
  http(): Promise<FastifyInstance>;
  close(): Promise<void>;
}

export function createAppRuntime(options: AppRuntimeOptions = {}): AppRuntime {
  // Lazy services must resolve the same model configuration throughout this runtime.
  const env = { ...(options.env ?? process.env) };
  const authenticate = createAuthenticator(env.BORGES_API_KEYS);
  const database = createDatabase(env.DATABASE_URL);
  const logger = pino({ level: env.LOG_LEVEL ?? "info" }, pino.destination(2));
  const reranker = memoize(() =>
    createDefaultReranker(env, (usage) => logger.debug(usage, "rerank totals")),
  );
  const retrieval = memoize<RetrievalService>(() =>
    createDefaultRetrievalService({
      db: database.db,
      env,
      reranker: reranker(),
    }),
  );
  const agent = memoize<AgentService>(() =>
    createDefaultAgentService({
      get retrieval() {
        return retrieval();
      },
      env,
      reranker: reranker(),
    }),
  );
  function servicesFor(actor: Principal): SessionServices {
    return {
      ingestion: createIngestionService({
        db: database.db,
        env,
        actor,
        trace: (event) => logger.info(event, "ingestion"),
      }),
      retrieval: {
        async search(request) {
          const scope = await authorizeRead(database.db, actor, request);
          return retrieval().search({ ...request, ...scope });
        },
      },
      agent: {
        async ask(request, onSearch, onVerification) {
          const scope = await authorizeRead(database.db, actor, request);
          return agent().ask(
            { ...request, ...scope },
            onSearch,
            onVerification,
          );
        },
      },
    };
  }

  // CLI and stdio handle authentication errors inside their normal error envelopes.
  const localServices = memoize(() =>
    servicesFor(authenticate(env.BORGES_API_KEY)),
  );
  const deps: SessionServices = {
    get ingestion() {
      return localServices().ingestion;
    },
    get retrieval() {
      return localServices().retrieval;
    },
    get agent() {
      return localServices().agent;
    },
  };
  return {
    deps,
    database,
    logger,
    get rerankUsage() {
      return reranker()?.usage ?? null;
    },
    http: () =>
      createHttpApp({
        authenticate: (key) => servicesFor(authenticate(key)),
        loggerInstance: logger,
      }),
    close: async () => {
      await database.close();
    },
  };
}

function memoize<T>(factory: () => T): () => T {
  let value: { current: T } | null = null;
  return () => {
    value ??= { current: factory() };
    return value.current;
  };
}
