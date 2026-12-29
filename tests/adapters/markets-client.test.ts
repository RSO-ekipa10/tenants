import { BrokenCircuitError } from "cockatiel";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServiceToken } from "../../src/adapters/http/client-credentials-token.js";
import { UnexpectedStatus } from "../../src/adapters/http/resilience.js";
import { MarketsClient, parseAdmission } from "../../src/adapters/markets/markets-client.js";
import type { ShareAdmissionRequest } from "../../src/usecases/ports.js";
import { admissionErrors } from "../support/contracts.js";
import { fakeFetch, unanswered } from "../support/fake-fetch.js";
import { shareToken } from "../support/fake-markets.js";

const TENANT = "00000000-0000-7000-8000-0000000000aa";
const MARKET = "00000000-0000-7000-8000-0000000000bb";
const REQUEST: ShareAdmissionRequest = { token: shareToken(1), userEmail: "ana@example.com", emailVerified: true };
const JOIN = { decision: "join", linkType: "everyone", tenantId: TENANT, marketId: MARKET };
// Fast retries; the defaults are what production uses.
const FAST = { retryInitialMs: 1, retryMaxMs: 2, timeoutMs: 200 };

type Answer = Response | Error | "hang";

/** markets as a list of answers, one per request, and what it was asked. */
function markets(...answers: Answer[]) {
  const seen: { url: string; headers: Headers; body: unknown }[] = [];
  const fetch = fakeFetch(({ url, headers, body, signal }) => {
    seen.push({ url, headers, body: JSON.parse(body) as unknown });
    const answer = answers.shift() ?? Response.json(JOIN);
    if (answer === "hang") return unanswered(signal);
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  });
  return { seen, fetch };
}

/** Service tokens that count up; the first one is handed out as cached, as it would be after an earlier call. */
function tokens() {
  const source = {
    issued: 0,
    forgotten: 0,
    token: (): Promise<ServiceToken> => Promise.resolve({ value: `service-${++source.issued}`, cached: source.forgotten === 0 }),
    forget: () => {
      source.forgotten += 1;
    },
  };
  return source;
}

/** A token source whose first `failures` requests reject with `failure()`, and the ones after them succeed. */
function tokensFailing(failures: number, failure: () => Error) {
  const source = {
    requested: 0,
    token: (): Promise<ServiceToken> => {
      source.requested += 1;
      return source.requested <= failures ? Promise.reject(failure()) : Promise.resolve({ value: `service-${source.requested}`, cached: false });
    },
    forget: () => undefined,
  };
  return source;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const problem = (status: number, code?: string) => Response.json({ type: "about:blank", title: "x", status, code }, { status });

function client(remote: ReturnType<typeof markets>, extra: Partial<ConstructorParameters<typeof MarketsClient>[0]> = {}) {
  const source = extra.tokens ?? tokens();
  return new MarketsClient({ baseUrl: "http://markets:8080//", tokens: source, fetch: remote.fetch, ...FAST, ...extra });
}

describe("MarketsClient", () => {
  afterEach(() => vi.useRealTimers());

  it("posts the question with the service token, the share token in the body only, as the contract has it", async () => {
    const remote = markets();

    await expect(client(remote).admit(REQUEST)).resolves.toEqual({ kind: "answered", ...JOIN });

    const [request] = remote.seen;
    expect(request?.url).toBe("http://markets:8080/v1/internal/share-links/admission");
    expect(request?.headers.get("authorization")).toBe("Bearer service-1");
    expect(request?.body).toEqual(REQUEST);
    expect(admissionErrors("AdmissionRequest", request?.body)).toEqual([]);
  });

  it("answers not_found to a 404 without asking again", async () => {
    const remote = markets(problem(404));
    await expect(client(remote).admit(REQUEST)).resolves.toEqual({ kind: "not_found" });
    expect(remote.seen).toHaveLength(1);
  });

  it("asks again after a 503, a 429 and a network failure", async () => {
    const remote = markets(problem(503), problem(429), new TypeError("fetch failed"));
    await expect(client(remote, { attempts: 4 }).admit(REQUEST)).resolves.toMatchObject({ kind: "answered" });
    expect(remote.seen).toHaveLength(4);
  });

  it("gives up after the allowed attempts with the status as the reason", async () => {
    const remote = markets(problem(502), problem(502), problem(502));
    await expect(client(remote).admit(REQUEST)).resolves.toEqual({ kind: "unavailable", reason: "markets answered 502" });
    expect(remote.seen).toHaveLength(3);
  });

  it.each([400, 403])("does not repeat a %i: asking again cannot change it", async (status) => {
    const remote = markets(problem(status));
    await expect(client(remote).admit(REQUEST)).resolves.toEqual({ kind: "unavailable", reason: `markets answered ${status}` });
    expect(remote.seen).toHaveLength(1);
  });

  it("gets a new service token when the cached one is refused, and asks again with it", async () => {
    const remote = markets(problem(401));
    const source = tokens();

    await expect(client(remote, { tokens: source }).admit(REQUEST)).resolves.toMatchObject({ kind: "answered" });

    expect(remote.seen.map((request) => request.headers.get("authorization"))).toEqual(["Bearer service-1", "Bearer service-2"]);
    expect(source.forgotten).toBe(1);
  });

  it("stops when a fresh token is refused too: the client lacks a right, another token will not help", async () => {
    const remote = markets(problem(401), problem(401), problem(401));
    await expect(client(remote).admit(REQUEST)).resolves.toEqual({ kind: "unavailable", reason: "markets answered 401" });
    expect(remote.seen).toHaveLength(2);
  });

  it("takes an answer that is not the agreed one as unavailable", async () => {
    for (const body of [{ ...JOIN, decision: "maybe" }, { ...JOIN, tenantId: "acme" }, "not json"]) {
      const remote = markets(typeof body === "string" ? new Response(body) : Response.json(body));
      await expect(client(remote).admit(REQUEST)).resolves.toEqual({ kind: "unavailable", reason: "markets answered something else than an admission" });
    }
  });

  it("gives up on attempts that get no answer in time", async () => {
    const remote = markets("hang", "hang");
    const outcome = await client(remote, { attempts: 2, timeoutMs: 20 }).admit(REQUEST);
    expect(outcome).toEqual({ kind: "unavailable", reason: "markets gave no answer in time" });
    expect(remote.seen).toHaveLength(2);
  });

  it("gives an attempt 3 s when no timeout is set", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const remote = markets("hang");
    let settled = false;
    const outcome = new MarketsClient({ baseUrl: "http://markets:8080", tokens: tokens(), fetch: remote.fetch, attempts: 1 }).admit(REQUEST).finally(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(2999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(outcome).resolves.toEqual({ kind: "unavailable", reason: "markets gave no answer in time" });
  });

  it("opens the circuit after failures in a row and then answers without asking markets", async () => {
    const remote = markets(problem(503), problem(503), problem(503));
    const shared = client(remote, { attempts: 1, breakerAfter: 2, breakerOpenMs: 60_000 });
    await shared.admit(REQUEST);
    await shared.admit(REQUEST);

    await expect(shared.admit(REQUEST)).resolves.toEqual({ kind: "unavailable", reason: "the circuit to markets is open" });
    expect(remote.seen).toHaveLength(2);
  });

  it("goes on for the others while markets has lost the data of one organization", async () => {
    const remote = markets(problem(503, "tenant_not_ready"), problem(503, "tenant_not_ready"));
    const shared = client(remote, { attempts: 1, breakerAfter: 1, breakerOpenMs: 60_000 });
    for (let n = 0; n < 2; n += 1) await expect(shared.admit(REQUEST)).resolves.toEqual({ kind: "unavailable", reason: "markets answered 503" });
    await expect(shared.admit(REQUEST)).resolves.toMatchObject({ kind: "answered" });
  });

  it("answers unavailable at once to one question more than may be under way, without asking for a token", async () => {
    const remote = markets("hang", "hang");
    const source = tokens();
    const shared = client(remote, { tokens: source, attempts: 1, maxConcurrent: 2 });
    const running = [shared.admit(REQUEST), shared.admit(REQUEST)];

    await expect(shared.admit(REQUEST)).resolves.toEqual({ kind: "unavailable", reason: "too many calls to markets are under way" });
    expect(source.issued).toBe(2);
    await expect(Promise.all(running)).resolves.toHaveLength(2);
    await expect(shared.admit(REQUEST)).resolves.toMatchObject({ kind: "answered" });
  });

  it("asks again no sooner than markets' Retry-After", async () => {
    const remote = markets(Response.json({}, { status: 503, headers: { "retry-after": "1" } }));
    const started = Date.now();
    await expect(client(remote).admit(REQUEST)).resolves.toMatchObject({ kind: "answered" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(990);
  });

  it("answers no_service_token when Keycloak refuses the token, asks neither again, and never names the share token", async () => {
    const remote = markets();
    const failing = tokensFailing(Number.POSITIVE_INFINITY, () => new UnexpectedStatus("Keycloak", 401));

    const outcome = await client(remote, { tokens: failing }).admit(REQUEST);

    expect(outcome).toEqual({ kind: "no_service_token", reason: "Keycloak answered 401" });
    expect(failing.requested).toBe(1);
    expect(remote.seen).toHaveLength(0);
    expect(JSON.stringify(outcome)).not.toContain(REQUEST.token);
  });

  it("asks for the token again when Keycloak may answer soon, then asks markets", async () => {
    const remote = markets();
    const flaky = tokensFailing(2, () => new UnexpectedStatus("Keycloak", 503));

    await expect(client(remote, { tokens: flaky }).admit(REQUEST)).resolves.toMatchObject({ kind: "answered" });

    expect(flaky.requested).toBe(3);
    expect(remote.seen).toHaveLength(1);
  });

  it("waits for a token slower than markets' timeout: only the question to markets is timed by it", async () => {
    const remote = markets();
    const slow = { token: () => delay(80).then(() => ({ value: "slow-token", cached: false })), forget: () => undefined };

    await expect(client(remote, { tokens: slow, timeoutMs: 20, attempts: 1 }).admit(REQUEST)).resolves.toMatchObject({ kind: "answered" });

    expect(remote.seen[0]?.headers.get("authorization")).toBe("Bearer slow-token");
  });

  it("leaves markets' circuit closed when the token fails: Keycloak's failures count toward a circuit of its own", async () => {
    const remote = markets(problem(503));
    const shared = client(remote, { tokens: tokensFailing(1, () => new TypeError("fetch failed")), attempts: 1, breakerAfter: 2, breakerOpenMs: 60_000 });

    await expect(shared.admit(REQUEST)).resolves.toEqual({ kind: "no_service_token", reason: "TypeError" });
    await expect(shared.admit(REQUEST)).resolves.toEqual({ kind: "unavailable", reason: "markets answered 503" });
    // Two failures in a row would have opened a circuit shared by both.
    await expect(shared.admit(REQUEST)).resolves.toMatchObject({ kind: "answered" });
    expect(remote.seen).toHaveLength(2);
  });

  it("names an open circuit in front of Keycloak, and does not try that again", async () => {
    const remote = markets();
    const open = tokensFailing(Number.POSITIVE_INFINITY, () => new BrokenCircuitError());

    await expect(client(remote, { tokens: open }).admit(REQUEST)).resolves.toEqual({ kind: "no_service_token", reason: "the circuit to Keycloak is open" });
    expect(open.requested).toBe(1);
    expect(remote.seen).toHaveLength(0);
  });

  it("names a token request that timed out as Keycloak giving no answer in time", async () => {
    const timedOut = tokensFailing(Number.POSITIVE_INFINITY, () => new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    const outcome = await client(markets(), { tokens: timedOut, attempts: 2 }).admit(REQUEST);
    expect(outcome).toEqual({ kind: "no_service_token", reason: "Keycloak gave no answer in time" });
    expect(timedOut.requested).toBe(2);
  });

  it("names only the kind of an unexpected failure, not its text, and does not repeat it", async () => {
    const remote = markets(new RangeError(`odd failure with ${REQUEST.token}`));
    await expect(client(remote).admit(REQUEST)).resolves.toEqual({ kind: "unavailable", reason: "RangeError" });
    expect(remote.seen).toHaveLength(1);
  });
});

describe("parseAdmission", () => {
  it("accepts the three decisions and the three link types, with the ids in lower case", () => {
    for (const decision of ["join", "members_only", "denied"]) {
      for (const linkType of ["members", "profiles", "everyone"]) {
        const body = { decision, linkType, tenantId: TENANT.toUpperCase(), marketId: MARKET };
        expect(admissionErrors("AdmissionResponse", body)).toEqual([]);
        expect(parseAdmission(body)).toEqual({ kind: "answered", decision, linkType, tenantId: TENANT, marketId: MARKET });
      }
    }
  });

  it("refuses anything else", () => {
    for (const body of [null, [], "join", { ...JOIN, linkType: "friends" }, { ...JOIN, marketId: 7 }, { decision: "join" }]) {
      expect(parseAdmission(body), JSON.stringify(body)).toBeNull();
    }
  });
});
