import type { IngestionJobView } from "../../ingestion/index.js";

export const WORKER_IDLE_BACKOFF = {
  initialMs: 250,
  maxMs: 5_000,
} as const;

interface WorkerStop {
  signal: AbortSignal;
  release(): void;
}

export async function runWorker(
  nextJob: () => Promise<IngestionJobView | null>,
  onJob: (job: IngestionJobView) => void,
  signal: AbortSignal | undefined,
): Promise<void> {
  const stop = workerStopSignal(signal);
  let idleMs: number = WORKER_IDLE_BACKOFF.initialMs;
  try {
    while (!stop.signal.aborted) {
      const job = await nextJob();
      if (job !== null) {
        onJob(job);
        idleMs = WORKER_IDLE_BACKOFF.initialMs;
        continue;
      }
      // An idle worker sleeps with exponential backoff instead of spinning.
      await sleepUnlessAborted(idleMs, stop.signal);
      idleMs = Math.min(idleMs * 2, WORKER_IDLE_BACKOFF.maxMs);
    }
  } finally {
    stop.release();
  }
}

function workerStopSignal(signal: AbortSignal | undefined): WorkerStop {
  if (signal !== undefined) {
    return { signal, release: () => {} };
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.on("SIGINT", abort);
  process.on("SIGTERM", abort);
  return {
    signal: controller.signal,
    release: () => {
      process.off("SIGINT", abort);
      process.off("SIGTERM", abort);
    },
  };
}

function sleepUnlessAborted(
  durationMs: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(done, durationMs);
    // A stop request ends the idle wait instead of waiting out the delay.
    signal.addEventListener("abort", done, { once: true });

    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}
