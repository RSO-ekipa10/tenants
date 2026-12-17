import { ConsecutiveBreaker, ExponentialBackoff, TaskCancelledError, TimeoutStrategy, circuitBreaker, handleWhen, retry, timeout, wrap } from "cockatiel";

/**
 * How an outgoing call behaves when the other side is slow or failing: a bounded wait, a few more attempts, then fast
 * failures while it stays down, so one sick dependency cannot tie up every request. Every value has a default.
 */
export interface ResilienceSettings {
  /** One HTTP attempt. Default 3000. */
  timeoutMs?: number;
  /** Attempts per call, the first one included. Default 3. */
  attempts?: number;
  /** The first wait before another attempt and the longest one (exponential, with jitter). Defaults 250 and 2000. */
  retryInitialMs?: number;
  retryMaxMs?: number;
  /** Failures in a row that open the circuit, and how long it stays open before one trial call. Defaults 5 and 10000. */
  breakerAfter?: number;
  breakerOpenMs?: number;
}

/** The other side answered with a status the call does not accept. */
export class UnexpectedStatus extends Error {
  constructor(
    readonly service: string,
    readonly status: number,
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

// A stale token says nothing about the other side's health, so it is retried without counting toward the circuit.
const countsAgainstCircuit = (error: unknown): boolean => mayPassSoon(error) && !(error instanceof StaleToken);

/** Another attempt, after a growing pause with jitter, for a failure that `shouldRetry` accepts. */
export function retryPolicy(settings: ResilienceSettings = {}, shouldRetry: (error: unknown) => boolean = mayPassSoon) {
  return retry(handleWhen(shouldRetry), {
    maxAttempts: Math.max(0, (settings.attempts ?? 3) - 1),
    backoff: new ExponentialBackoff({ initialDelay: settings.retryInitialMs ?? 250, maxDelay: settings.retryMaxMs ?? 2000 }),
  });
}

/** The circuit of one remote side: failures in a row open it, and while it is open a call fails at once. */
export function circuitPolicy(settings: ResilienceSettings = {}) {
  return circuitBreaker(handleWhen(countsAgainstCircuit), {
    halfOpenAfter: settings.breakerOpenMs ?? 10_000,
    breaker: new ConsecutiveBreaker(settings.breakerAfter ?? 5),
  });
}

/** One attempt's time limit; it aborts the attempt's signal, so the request itself stops. */
export function attemptTimeout(settings: ResilienceSettings = {}) {
  return timeout(settings.timeoutMs ?? 3000, TimeoutStrategy.Aggressive);
}

/**
 * Retry, then circuit breaker, then timeout: the retry is outermost, so every attempt passes the breaker and has a
 * timeout of its own. One policy per remote side, shared by all its calls, so an outage costs one fast failure per
 * call instead of a timeout each.
 */
export function resiliencePolicy(settings: ResilienceSettings = {}) {
  return wrap(retryPolicy(settings), circuitPolicy(settings), attemptTimeout(settings));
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
