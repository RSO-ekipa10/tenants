import { BrokenCircuitError, BulkheadRejectedError, TaskCancelledError } from "cockatiel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StaleToken, UnexpectedStatus, mayPassSoon, refusedAtOnce, resiliencePolicy, retryAfterMs, retryPolicy } from "../../src/adapters/http/resilience.js";
import type { ResilienceSettings } from "../../src/adapters/http/resilience.js";

const down = (retryAfter: number | null = null) => new UnexpectedStatus("markets", 503, retryAfter);
const refused = () => new UnexpectedStatus("markets", 403);
const failure = (promise: Promise<unknown>) => promise.then(() => "passed", (error: unknown) => error);

/** The other side: answers what `answers` says, call by call, then "ok", and notes when it was asked. */
function side(...answers: (Error | "ok" | "hang")[]) {
  const askedAt: number[] = [];
  const start = Date.now();
  const call = ({ signal }: { signal?: AbortSignal } = {}): Promise<string> => {
    askedAt.push(Date.now() - start);
    const answer = answers.shift() ?? "ok";
    if (answer === "ok") return Promise.resolve(answer);
    if (answer !== "hang") return Promise.reject(answer);
    return new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
  };
  return { askedAt, call };
}

describe("the policy of outgoing calls", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** The outcome of a call once `ms` have passed on the fake clock. */
  async function after(ms: number, promise: Promise<unknown>) {
    const outcome = failure(promise);
    await vi.advanceTimersByTimeAsync(ms);
    return outcome;
  }

  describe("attempts", () => {
    it("tries what may pass soon three times, with waits that grow", async () => {
      const remote = side(down(), down(), down());
      await expect(after(5000, resiliencePolicy().execute(remote.call))).resolves.toMatchObject({ status: 503 });

      expect(remote.askedAt).toHaveLength(3);
      const [, second = 0, third = 0] = remote.askedAt;
      expect(second).toBeGreaterThan(0);
      expect(second).toBeLessThanOrEqual(2000);
      expect(third - second).toBeLessThanOrEqual(2000);
    });

    it("does not repeat a refusal", async () => {
      const remote = side(refused());
      await expect(after(5000, resiliencePolicy().execute(remote.call))).resolves.toMatchObject({ status: 403 });
      expect(remote.askedAt).toHaveLength(1);
    });

    it("spreads the waits: two clients that failed together do not come back together", async () => {
      const waits = new Set<number>();
      for (let n = 0; n < 10; n += 1) {
        const remote = side(down());
        await after(5000, resiliencePolicy().execute(remote.call));
        waits.add(remote.askedAt[1] ?? -1);
      }
      expect(waits.size).toBeGreaterThan(1);
    });

    it("waits at least as long as Retry-After asks, also when a client has wrapped the error", async () => {
      const plain = side(down(3000));
      const wrapped = side(new Error("no token", { cause: down(3000) }));
      const calls = [resiliencePolicy().execute(plain.call), retryPolicy({}, () => true).execute(() => wrapped.call())];
      await vi.advanceTimersByTimeAsync(2999);
      expect([plain.askedAt, wrapped.askedAt]).toEqual([[0], [0]]);
      await vi.advanceTimersByTimeAsync(1);
      await expect(Promise.all(calls)).resolves.toEqual(["ok", "ok"]);
    });

    it("gives up at once when Retry-After asks for more than the budget has left", async () => {
      const remote = side(down(6001));
      await expect(after(0, resiliencePolicy().execute(remote.call))).resolves.toMatchObject({ status: 503 });
      expect(remote.askedAt).toEqual([0]);
    });

    it("starts no attempt after the budget, so a silent side costs budget and one timeout at most", async () => {
      const remote = side(...Array.from({ length: 10 }, () => "hang" as const));
      const started = Date.now();
      let endedAfter = 0;
      const call = failure(resiliencePolicy({ attempts: 10 }).execute(remote.call)).finally(() => {
        endedAfter = Date.now() - started;
      });
      await vi.advanceTimersByTimeAsync(20_000);

      expect(mayPassSoon(await call)).toBe(true);
      expect(remote.askedAt.length).toBeGreaterThan(1);
      expect(Math.max(...remote.askedAt)).toBeLessThanOrEqual(6000);
      expect(endedAfter).toBeLessThanOrEqual(9000);
    });
  });

  describe("the circuit", () => {
    const once: ResilienceSettings = { attempts: 1 };

    it("opens when more than half of the latest attempts fail, although no two fail in a row more than once", async () => {
      const remote = side(down(), "ok", down(), "ok", down());
      const policy = resiliencePolicy(once);
      for (let n = 0; n < 5; n += 1) await failure(policy.execute(remote.call));

      await expect(failure(policy.execute(remote.call))).resolves.toBeInstanceOf(BrokenCircuitError);
      expect(remote.askedAt).toHaveLength(5);
    });

    it("stays closed for refusals and stale tokens, and while half of the attempts pass", async () => {
      const remote = side(refused(), refused(), refused(), new StaleToken("markets", 401), new StaleToken("markets", 401), "ok", down(), "ok", down(), "ok", down());
      const policy = resiliencePolicy(once);
      for (let n = 0; n < 11; n += 1) await failure(policy.execute(remote.call));
      await expect(policy.execute(remote.call)).resolves.toBe("ok");
    });

    it("needs two trial attempts that pass to close, and opens again when one fails", async () => {
      const failing = Array.from({ length: 5 }, () => down());
      const remote = side(...failing, "ok", down(), "ok", "ok", down());
      const policy = resiliencePolicy(once);
      for (let n = 0; n < 5; n += 1) await failure(policy.execute(remote.call));

      await vi.advanceTimersByTimeAsync(9999);
      await expect(failure(policy.execute(remote.call))).resolves.toBeInstanceOf(BrokenCircuitError);
      await vi.advanceTimersByTimeAsync(1);
      await expect(policy.execute(remote.call)).resolves.toBe("ok");
      await expect(failure(policy.execute(remote.call))).resolves.toMatchObject({ status: 503 });
      await expect(failure(policy.execute(remote.call))).resolves.toBeInstanceOf(BrokenCircuitError);

      await vi.advanceTimersByTimeAsync(10_000);
      await policy.execute(remote.call);
      await policy.execute(remote.call);
      // Closed, not half-open: a single failure is forgiven again.
      await expect(failure(policy.execute(remote.call))).resolves.toMatchObject({ status: 503 });
      await expect(policy.execute(remote.call)).resolves.toBe("ok");
    });
  });

  describe("calls at the same time", () => {
    it("refuses the eleventh at once, neither tried again nor counted by the circuit", async () => {
      const remote = side(...Array.from({ length: 10 }, () => "hang" as const));
      const policy = resiliencePolicy({ attempts: 1 });
      const running = Array.from({ length: 10 }, () => failure(policy.execute(remote.call)));

      for (let n = 0; n < 25; n += 1) await expect(failure(policy.execute(remote.call))).resolves.toBeInstanceOf(BulkheadRejectedError);
      expect(remote.askedAt).toHaveLength(10);

      await vi.advanceTimersByTimeAsync(3000);
      await Promise.all(running);
    });

    it("does not let a refusal close a circuit that is trying out the other side", async () => {
      const remote = side(...Array.from({ length: 5 }, () => down()), "hang", down());
      const policy = resiliencePolicy({ attempts: 1, maxConcurrent: 1 });
      for (let n = 0; n < 5; n += 1) await failure(policy.execute(remote.call));
      await vi.advanceTimersByTimeAsync(10_000);

      const trial = failure(policy.execute(remote.call));
      await expect(failure(policy.execute(remote.call))).resolves.toBeInstanceOf(BulkheadRejectedError);
      await expect(failure(policy.execute(remote.call))).resolves.toBeInstanceOf(BulkheadRejectedError);
      await vi.advanceTimersByTimeAsync(3000);
      await trial;

      await expect(failure(policy.execute(remote.call))).resolves.toBeInstanceOf(BrokenCircuitError);
    });
  });
});

describe("what a failure means", () => {
  it.each([
    ["a stale token", new StaleToken("markets", 401), true],
    ["429", new UnexpectedStatus("markets", 429), true],
    ["500", new UnexpectedStatus("markets", 500), true],
    ["a network failure", new TypeError("fetch failed"), true],
    ["a timeout", new TaskCancelledError(), true],
    ["401 to a new token", new UnexpectedStatus("markets", 401), false],
    ["404", new UnexpectedStatus("markets", 404), false],
    ["an open circuit", new BrokenCircuitError(), false],
    ["too many calls", new BulkheadRejectedError(1, 0), false],
    ["a bug", new RangeError("x"), false],
  ])("%s may pass soon: %s", (_case, error, soon) => {
    expect(mayPassSoon(error)).toBe(soon);
    expect(refusedAtOnce(error)).toBe(error instanceof BrokenCircuitError || error instanceof BulkheadRejectedError);
  });

  it.each<[string | null, number | null]>([
    ["2", 2000],
    [" 0 ", 0],
    ["Tue, 01 Dec 2026 10:00:05 GMT", 5000],
    ["Tue, 01 Dec 2026 09:00:00 GMT", 0],
    [null, null],
    ["-1", null],
    ["1.5", null],
    ["soon", null],
  ])("reads Retry-After %j as %j ms", (value, ms) => {
    const headers = new Headers(value === null ? {} : { "retry-after": value });
    expect(retryAfterMs(headers, Date.parse("2026-12-01T10:00:00Z"))).toBe(ms);
  });
});
