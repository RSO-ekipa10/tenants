import {
  BrokenCircuitError,
  BulkheadRejectedError,
  CountBreaker,
  DelegateBackoff,
  ExponentialBackoff,
  TaskCancelledError,
  TimeoutStrategy,
  bulkhead,
  circuitBreaker,
  handleWhen,
  retry,
  timeout,
  wrap,
} from "cockatiel";
import type { IBackoff } from "cockatiel";

/**
 * How an outgoing call behaves when the other side is slow or failing: a bounded wait, a few more attempts within a
 * time budget, then fast failures while it stays down, and never more than a few calls at once, so one sick dependency
 * cannot tie up every request. Every value has a default.
 */
export interface ResilienceSettings {
  /** One HTTP attempt. Default 3000. */
  timeoutMs?: number;
  /** Attempts per call, the first one included. Default 3. */
  attempts?: number;
  /** The first wait before another attempt and the longest one (exponential, with jitter). Defaults 250 and 2000. */
  retryInitialMs?: number;
  retryMaxMs?: number;
  /** No attempt starts later than this after the call began. Default 6000: with the last attempt 9 s in all. */
  budgetMs?: number;
  /** The circuit opens when more than half of the last 20 attempts failed, but not before this many. Default 5. */
  breakerAfter?: number;
  /** How long the circuit stays open before trial attempts. Default 10000. */
  breakerOpenMs?: number;
  /** Calls to the other side at the same time; one more is refused at once. Default 10. */
  maxConcurrent?: number;
}

/** The other side answered with a status the call does not accept. */
export class UnexpectedStatus extends Error {
  constructor(
    readonly service: string,
    readonly status: number,
    /** What the answer's Retry-After asks for; null without one. */
    readonly retryAfterMs: number | null = null,
    /** The other side's own code for it; null when it named none. */
    readonly problem: string | null = null,
  ) {
    super(`${service} answered ${status}`);
    this.name = "UnexpectedStatus";
  }
}

/** A 401 to a cached service token (revoked, or the identity provider has new keys): a new token may well pass. */
export class StaleToken extends UnexpectedStatus {}

/** The same call may well pass a moment later: the network failed, an attempt timed out, the other side is busy or down. */
export function mayPassSoon(error: unknown): boolean {
  if (error instanceof StaleToken || error instanceof TaskCancelledError) return true;
  if (error instanceof UnexpectedStatus) return error.status === 429 || error.status >= 500;
  // fetch: a TypeError when the network fails; AbortError or TimeoutError when its signal fires.
  return error instanceof TypeError || (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"));
}

/** Refused here, without asking the other side: its circuit is open or too many calls to it are under way. */
export const refusedAtOnce = (error: unknown): boolean => error instanceof BrokenCircuitError || error instanceof BulkheadRejectedError;

/** What a side that works answers about one organization alone. All of them share its circuit, so it must not open for one. */
const ABOUT_ONE_TENANT: ReadonlySet<string> = new Set(["tenant_not_ready"]);

// Tried again like the rest, but they say nothing about the other side's health: a stale token, and one organization's trouble.
const countsAgainstCircuit = (error: unknown): boolean =>
  mayPassSoon(error) && !(error instanceof StaleToken) && !(error instanceof UnexpectedStatus && ABOUT_ONE_TENANT.has(error.problem ?? ""));

/** The wait a Retry-After header asks for, in seconds or until a date; null without one or for anything else. */
export function retryAfterMs(headers: Headers, now = Date.now()): number | null {
  const value = headers.get("retry-after")?.trim() ?? "";
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  // Only the HTTP form of a date: Date.parse also takes "-1" and "1.5".
  const date = /^[A-Za-z]{3}, /.test(value) ? Date.parse(value) : Number.NaN;
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

/** What the failed answer asked for, also when a client has wrapped its error in one of its own. */
function askedWaitMs(error: unknown): number {
  if (error instanceof UnexpectedStatus) return error.retryAfterMs ?? 0;
  return error instanceof Error && error.cause !== undefined ? askedWaitMs(error.cause) : 0;
}

/** Runs a call under a policy. */
export interface CallPolicy {
  execute: <T>(call: () => Promise<T>) => Promise<T>;
}

/**
 * Another attempt, after a growing pause with jitter, for a failure that `shouldRetry` accepts: never sooner than the
 * other side's Retry-After, and none that would start after the budget. The failure then reaches the caller at once.
 */
export function retryPolicy(settings: ResilienceSettings = {}, shouldRetry: (error: unknown) => boolean = mayPassSoon): CallPolicy {
  const { attempts = 3, retryInitialMs = 250, retryMaxMs = 2000, budgetMs = 6000 } = settings;
  const exponential = new ExponentialBackoff({ initialDelay: retryInitialMs, maxDelay: retryMaxMs });
  return {
    // A cockatiel policy per call, as only a call knows when it began; there is nothing in it that calls should share.
    execute: (call) => {
      const lastStart = Date.now() + budgetMs;
      let pause: IBackoff<unknown> | null = null;
      const inBudget = (error: unknown) => Date.now() + Math.max(askedWaitMs(error), retryInitialMs) <= lastStart;
      return retry(
        handleWhen((error) => shouldRetry(error) && inBudget(error)),
        {
          maxAttempts: Math.max(0, attempts - 1),
          backoff: new DelegateBackoff<{ result: unknown }>(({ result }) => {
            pause = pause === null ? exponential.next() : pause.next(undefined);
            const asked = askedWaitMs((result as { error?: unknown }).error);
            return Math.min(Math.max(pause.duration, asked), Math.max(0, lastStart - Date.now()));
          }),
        },
      ).execute(call);
    },
  };
}

const CIRCUIT_WINDOW = 20;
const CIRCUIT_TRIALS = 2;

/**
 * The circuit of one remote side: it opens when most of the latest attempts fail, not only when they fail in a row, and
 * while it is open a call fails at once. Then two trial attempts decide, and one failure among them opens it again.
 */
export function circuitPolicy(settings: ResilienceSettings = {}) {
  const minimumNumberOfCalls = settings.breakerAfter ?? 5;
  return circuitBreaker(handleWhen(countsAgainstCircuit), {
    halfOpenAfter: settings.breakerOpenMs ?? 10_000,
    halfOpenSampling: { calls: CIRCUIT_TRIALS, threshold: 0 },
    breaker: new CountBreaker({ threshold: 0.5, size: Math.max(CIRCUIT_WINDOW, minimumNumberOfCalls), minimumNumberOfCalls }),
  });
}

/** One attempt's time limit; it aborts the attempt's signal, so the request itself stops. */
export function attemptTimeout(settings: ResilienceSettings = {}) {
  return timeout(settings.timeoutMs ?? 3000, TimeoutStrategy.Aggressive);
}

/** The calls to one remote side at the same time. No queue: waiting for a place would only add to the caller's wait. */
export function concurrencyLimit(settings: ResilienceSettings = {}) {
  return bulkhead(settings.maxConcurrent ?? 10, 0);
}

/**
 * Concurrency limit, then retry, then circuit, then timeout. The limit is outermost: a refused call is not tried again,
 * and the circuit would take a refusal, an error it does not know, for a success while it is half-open. The retry is
 * outside the circuit, so every attempt passes it and has a timeout of its own. One policy per remote side, shared by
 * all its calls, so an outage costs one fast failure per call instead of a timeout each.
 */
export function resiliencePolicy(settings: ResilienceSettings = {}) {
  const limit = concurrencyLimit(settings);
  const again = retryPolicy(settings);
  const attempt = wrap(circuitPolicy(settings), attemptTimeout(settings));
  return {
    execute: <T>(call: (context: { signal: AbortSignal }) => Promise<T>): Promise<T> => limit.execute(() => again.execute(() => attempt.execute(call))),
  };
}

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** The body as JSON, or null when it is empty or no JSON at all. */
export function parseJson(text: string): unknown {
  if (text.length === 0) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
