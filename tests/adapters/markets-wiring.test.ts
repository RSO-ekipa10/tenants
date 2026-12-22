import { afterEach, describe, expect, it, vi } from "vitest";
import { buildShareAdmission, unconfiguredShareAdmission } from "../../src/adapters/markets/wiring.js";
import { fakeFetch, unanswered } from "../support/fake-fetch.js";
import { shareToken } from "../support/fake-markets.js";

const CONFIG = {
  keycloak: { url: "http://identity:8080", realm: "chance", clientId: "tenants", clientSecret: "admin-secret" },
  keycloakTimeoutMs: 3000,
  marketsUrl: "http://markets:8080",
  marketsClient: { clientId: "tenants-markets", clientSecret: "markets-secret" },
  marketsTimeoutMs: 3000,
  outgoing: { attempts: 3, retryInitialMs: 250, retryMaxMs: 2000, budgetMs: 6000, breakerOpenMs: 10_000, maxConcurrent: 10 },
};
const REQUEST = { token: shareToken(1), userEmail: null, emailVerified: false };
const serviceToken = () => Response.json({ access_token: "markets-client-token", expires_in: 300 });
const join = () => Response.json({ decision: "join", linkType: "everyone", tenantId: "00000000-0000-7000-8000-0000000000aa", marketId: "00000000-0000-7000-8000-0000000000bb" });

describe("buildShareAdmission", () => {
  afterEach(() => vi.useRealTimers());

  it("logs in with the client of its own, and the admin client's credentials and token go nowhere", async () => {
    const sent: { url: string; body: string; authorization: string | null }[] = [];
    const fetch = fakeFetch(({ url, body, headers }) => {
      sent.push({ url, body, authorization: headers.get("authorization") });
      return Promise.resolve(url.endsWith("/token") ? serviceToken() : join());
    });

    const outcome = await buildShareAdmission(CONFIG, { fetch })?.admit(REQUEST);

    expect(outcome).toMatchObject({ kind: "answered", decision: "join" });
    expect(sent.map((request) => request.url)).toEqual([
      "http://identity:8080/realms/chance/protocol/openid-connect/token",
      "http://markets:8080/v1/internal/share-links/admission",
    ]);
    expect(new URLSearchParams(sent[0]?.body).get("client_id")).toBe("tenants-markets");
    expect(sent[1]?.authorization).toBe("Bearer markets-client-token");
    expect(JSON.stringify(sent)).not.toContain("admin-secret");
  });

  it("gives every attempt at markets MARKETS_TIMEOUT_MS, then answers unavailable", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const waited: number[] = [];
    let asked = (): void => undefined;
    const firstAttempt = new Promise<void>((resolve) => (asked = resolve));
    const fetch = fakeFetch(({ url, signal }) => {
      if (url.endsWith("/token")) return Promise.resolve(serviceToken());
      const since = Date.now();
      asked();
      return unanswered(signal, () => waited.push(Date.now() - since));
    });

    const outcome = buildShareAdmission({ ...CONFIG, marketsTimeoutMs: 150 }, { fetch })?.admit(REQUEST);
    // The token is fetched outside the fake clock; the attempts and the pauses between them run on it.
    await firstAttempt;
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(outcome).resolves.toEqual({ kind: "unavailable", reason: "markets gave no answer in time" });
    expect(waited).toEqual([150, 150, 150]);
  });

  it("gives the token request KEYCLOAK_TIMEOUT_MS, whatever markets' timeout is", async () => {
    // Only the pause before the second attempt is faked: AbortSignal.timeout keeps real time.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let tokenRequests = 0;
    let waitedMs = Number.NaN;
    let aborted = (): void => undefined;
    const gaveUp = new Promise<void>((resolve) => (aborted = resolve));
    const fetch = fakeFetch(({ url, signal }) => {
      if (!url.endsWith("/token")) return Promise.resolve(join());
      tokenRequests += 1;
      if (tokenRequests > 1) return Promise.resolve(serviceToken());
      const since = performance.now();
      return unanswered(signal, () => {
        waitedMs = performance.now() - since;
        aborted();
      });
    });

    const outcome = buildShareAdmission({ ...CONFIG, keycloakTimeoutMs: 100 }, { fetch })?.admit(REQUEST);
    await gaveUp;
    await vi.advanceTimersByTimeAsync(5000);

    await expect(outcome).resolves.toMatchObject({ kind: "answered", decision: "join" });
    expect(tokenRequests).toBe(2);
    expect(waitedMs).toBeGreaterThanOrEqual(90);
    expect(waitedMs).toBeLessThan(2000);
  });

  it("waits for a token slower than MARKETS_TIMEOUT_MS as long as it comes within KEYCLOAK_TIMEOUT_MS", async () => {
    const asked: string[] = [];
    const fetch = fakeFetch(({ url, signal }) => {
      asked.push(url.endsWith("/token") ? "token" : "markets");
      if (!url.endsWith("/token")) return Promise.resolve(join());
      return new Promise((resolve, reject) => {
        const answered = setTimeout(() => resolve(serviceToken()), 150);
        signal?.addEventListener("abort", () => {
          clearTimeout(answered);
          reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
        });
      });
    });

    const outcome = await buildShareAdmission({ ...CONFIG, keycloakTimeoutMs: 2000, marketsTimeoutMs: 50 }, { fetch })?.admit(REQUEST);

    expect(outcome).toMatchObject({ kind: "answered", decision: "join" });
    expect(asked).toEqual(["token", "markets"]);
  });

  it("puts a circuit in front of the token endpoint: a Keycloak that is down is soon not asked any more", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let tokenRequests = 0;
    const fetch = fakeFetch(() => {
      tokenRequests += 1;
      return Promise.reject(new TypeError("fetch failed"));
    });
    const admission = buildShareAdmission(CONFIG, { fetch });
    const outcomes: unknown[] = [];
    for (let join = 0; join < 4; join += 1) {
      const outcome = admission?.admit(REQUEST).then((result) => outcomes.push(result));
      await vi.advanceTimersByTimeAsync(10_000);
      await outcome;
    }

    expect(tokenRequests).toBe(5);
    expect(outcomes.at(-1)).toEqual({ kind: "no_service_token", reason: "the circuit to Keycloak is open" });
  });

  it("is not built without Keycloak, markets or the client of its own (local runs only)", () => {
    expect(buildShareAdmission({ ...CONFIG, keycloak: null })).toBeNull();
    expect(buildShareAdmission({ ...CONFIG, marketsUrl: null })).toBeNull();
    expect(buildShareAdmission({ ...CONFIG, marketsClient: null })).toBeNull();
  });

  it("is stood in for by an admission that answers every link as unavailable", async () => {
    await expect(unconfiguredShareAdmission.admit(REQUEST)).resolves.toEqual({
      kind: "unavailable",
      reason: "MARKETS_BASE_URL is not set",
    });
  });
});
