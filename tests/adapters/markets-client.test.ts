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

const problem = (status: number) => Response.json({ type: "about:blank", title: "x", status }, { status });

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

  it("answers unavailable when no service token can be had, and never names the share token", async () => {
    const remote = markets();
    const failing = { token: () => Promise.reject(new UnexpectedStatus("Keycloak", 401)), forget: () => undefined };

    const outcome = await client(remote, { tokens: failing }).admit(REQUEST);

    expect(outcome).toEqual({ kind: "unavailable", reason: "Keycloak answered 401" });
    expect(remote.seen).toHaveLength(0);
    expect(JSON.stringify(outcome)).not.toContain(REQUEST.token);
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
