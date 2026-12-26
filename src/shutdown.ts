import type { Logger } from "./usecases/ports.js";

/** The most that the steps after the drain delay may take together. */
export const SHUTDOWN_TIMEOUT_MS = 10_000;

/** One thing to close; `name` goes into the log when it fails. */
export interface ShutdownStep {
  name: string;
  run(): Promise<void>;
}

export interface ShutdownPlan {
  /** Readiness answers 503 from now on; requests are still served. */
  drain(): void;
  /** Run one after the other once the delay is over. */
  steps: readonly ShutdownStep[];
}

export interface ShutdownOptions {
  logger: Logger;
  /** How long the service keeps serving after readiness turned 503, so the load balancer stops sending requests. */
  delayMs: number;
  /** The hard limit for the steps; past it the process exits with 1. SHUTDOWN_TIMEOUT_MS when not given. */
  timeoutMs?: number;
  /** process.exit, or a fake in the tests. */
  exit: (code: number) => void;
}

/**
 * The graceful shutdown on SIGTERM (Kubernetes) or SIGINT (a terminal). First the drain: readiness answers 503 at once
 * and the service keeps serving for `delayMs`, the time the load balancer takes to stop sending requests; closing at
 * once would fail the requests already on their way with 502. Then the steps in their order, typically: the server
 * (finishing the requests in flight), then what those requests may still have fed (the relay, the sync worker), then
 * the connections. A step that fails ends it with exit code 1 and the later ones do not run; a timer started with the
 * drain exits with 1 when everything takes longer than `delayMs` plus the timeout, and never keeps the process alive
 * itself. A second signal changes nothing.
 */
export function createShutdown(plan: ShutdownPlan, options: ShutdownOptions): (signal: string) => Promise<void> {
  const { logger, delayMs, exit } = options;
  const timeoutMs = options.timeoutMs ?? SHUTDOWN_TIMEOUT_MS;
  let started = false;

  return async (signal) => {
    if (started) return;
    started = true;
    plan.drain();
    logger.info({ signal, delayMs }, "Shutting down: the readiness probe now answers 503");
    const hardExit = setTimeout(() => {
      logger.error({ limitMs: delayMs + timeoutMs }, "The shutdown took too long; exiting");
      exit(1);
    }, delayMs + timeoutMs);
    hardExit.unref();

    if (delayMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    for (const step of plan.steps) {
      try {
        await step.run();
      } catch (error) {
        logger.error({ step: step.name, err: error }, "The shutdown failed");
        clearTimeout(hardExit);
        exit(1);
        return;
      }
    }
    logger.info({}, "Stopped");
    clearTimeout(hardExit);
    exit(0);
  };
}

/** The part of `process` that delivers signals; an EventEmitter in the tests. */
export interface SignalSource {
  on(signal: "SIGTERM" | "SIGINT", listener: () => void): unknown;
}

export interface StartingSignalSource extends SignalSource {
  off(signal: "SIGTERM" | "SIGINT", listener: () => void): unknown;
}

/**
 * Runs the shutdown on SIGTERM and SIGINT. `on`, not `once`: after a `once` listener has run, a second signal finds
 * none and Node ends the process at once (exit 143), in the middle of the shutdown. The shutdown ignores the repeat.
 */
export function registerShutdownSignals(source: SignalSource, shutdown: (signal: string) => Promise<void>): void {
  for (const signal of ["SIGTERM", "SIGINT"] as const) source.on(signal, () => void shutdown(signal));
}

/**
 * Until there is a shutdown to run: a signal ends the process at once. Node is process 1 in the container, and the kernel
 * drops a signal that process 1 has no listener for, so a stop during a long wait for the database lasted until the SIGKILL.
 * Returns what takes the listeners away again.
 */
export function exitWhileStarting(source: StartingSignalSource, logger: Logger, exit: (code: number) => void): () => void {
  const stop = (signal: string): void => {
    logger.info({ signal }, "Stopped before the start was over");
    exit(0);
  };
  const listeners = (["SIGTERM", "SIGINT"] as const).map((signal) => ({ signal, listener: () => stop(signal) }));
  for (const { signal, listener } of listeners) source.on(signal, listener);
  return () => {
    for (const { signal, listener } of listeners) source.off(signal, listener);
  };
}
