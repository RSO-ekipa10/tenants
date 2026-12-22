import { BrokenCircuitError } from "cockatiel";
import { describe, expect, it } from "vitest";
import { ClientCredentialsToken } from "../../src/adapters/http/client-credentials-token.js";
import { UnexpectedStatus, circuitPolicy, mayPassSoon } from "../../src/adapters/http/resilience.js";
import type { CallPolicy } from "../../src/adapters/http/resilience.js";
import { fakeFetch, unanswered } from "../support/fake-fetch.js";

interface TokenEndpoint {
  requests: { url: string; form: URLSearchParams }[];
  /** The answer to the n-th request, from 1. */
  answer: (n: number) => Response;
  fetch: typeof fetch;
}

/** A token endpoint that counts its requests and answers what the test puts into `answer`. */
function tokenEndpoint(): TokenEndpoint {
  const endpoint: TokenEndpoint = {
    requests: [],
    answer: (n) => Response.json({ access_token: `token-${n}`, expires_in: 300 }),
    fetch: fakeFetch(({ url, body }) => {
      endpoint.requests.push({ url, form: new URLSearchParams(body) });
      return Promise.resolve(endpoint.answer(endpoint.requests.length));
    }),
  };
  return endpoint;
}

function tokenWith(endpoint: Pick<TokenEndpoint, "fetch">, clock = { ms: 0 }, timeoutMs?: number, circuit?: CallPolicy) {
  return new ClientCredentialsToken({
    keycloakUrl: "http://identity:8080/",
    realm: "chance",
    clientId: "tenants-markets",
    clientSecret: "local-secret",
    fetch: endpoint.fetch,
    nowMs: () => clock.ms,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(circuit === undefined ? {} : { circuit }),
  });
}

describe("ClientCredentialsToken", () => {
  it("asks the realm's token endpoint with the client credentials in a form", async () => {
    const endpoint = tokenEndpoint();

    await expect(tokenWith(endpoint).token()).resolves.toEqual({ value: "token-1", cached: false });

    expect(endpoint.requests[0]?.url).toBe("http://identity:8080/realms/chance/protocol/openid-connect/token");
    expect(Object.fromEntries(endpoint.requests[0]?.form ?? [])).toEqual({ grant_type: "client_credentials", client_id: "tenants-markets", client_secret: "local-secret" });
  });

  it("keeps the token until 30 s before it expires, and says that it came from the cache", async () => {
    const endpoint = tokenEndpoint();
    const clock = { ms: 0 };
    const token = tokenWith(endpoint, clock);
    await token.token();

    clock.ms = 269_999;
    await expect(token.token()).resolves.toEqual({ value: "token-1", cached: true });
    clock.ms = 270_000;
    await expect(token.token()).resolves.toEqual({ value: "token-2", cached: false });
  });

  it("opens its circuit when Keycloak fails, however many tokens came from the cache before", async () => {
    const endpoint = tokenEndpoint();
    const clock = { ms: 0 };
    const token = tokenWith(endpoint, clock, undefined, circuitPolicy({ breakerAfter: 2, breakerOpenMs: 60_000 }));
    for (let n = 0; n < 50; n += 1) await token.token();
    endpoint.answer = () => new Response(null, { status: 503 });
    clock.ms = 270_000;

    for (let n = 0; n < 2; n += 1) await expect(token.token()).rejects.toMatchObject({ status: 503 });
    await expect(token.token()).rejects.toBeInstanceOf(BrokenCircuitError);
    expect(endpoint.requests).toHaveLength(3);
  });

  it("makes one request for callers that need a token at the same moment", async () => {
    const endpoint = tokenEndpoint();
    const token = tokenWith(endpoint);

    const values = await Promise.all([token.token(), token.token(), token.token()]);

    expect(values.map((value) => value.value)).toEqual(["token-1", "token-1", "token-1"]);
    expect(endpoint.requests).toHaveLength(1);
  });

  it("gets a new token after forget(), and assumes 60 s for an answer without a lifetime", async () => {
    const endpoint = tokenEndpoint();
    endpoint.answer = (n) => Response.json({ access_token: `token-${n}` });
    const clock = { ms: 0 };
    const token = tokenWith(endpoint, clock);
    await token.token();
    token.forget();
    await expect(token.token()).resolves.toMatchObject({ value: "token-2" });

    clock.ms = 30_000;
    await expect(token.token()).resolves.toMatchObject({ value: "token-3" });
  });

  it("throws the status of a refusal, never the secret, and asks again next time", async () => {
    const endpoint = tokenEndpoint();
    endpoint.answer = () => new Response("{}", { status: 401 });
    const token = tokenWith(endpoint);

    const refusal = await token.token().catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(UnexpectedStatus);
    expect(refusal).toMatchObject({ status: 401, message: "Keycloak answered 401" });
    expect(JSON.stringify(refusal)).not.toContain("local-secret");

    endpoint.answer = (n) => Response.json({ access_token: `token-${n}`, expires_in: 300 });
    await expect(token.token()).resolves.toMatchObject({ value: "token-2" });
  });

  it("gives up on a request that is not answered within its timeout, and asks again next time", async () => {
    let requests = 0;
    const fetch = fakeFetch(({ signal }) => {
      requests += 1;
      return requests === 1 ? unanswered(signal) : Promise.resolve(Response.json({ access_token: "token-2", expires_in: 300 }));
    });
    const token = tokenWith({ fetch }, { ms: 0 }, 20);

    const failure = await token.token().catch((error: unknown) => error);
    expect(failure).toMatchObject({ name: "TimeoutError" });
    expect(mayPassSoon(failure)).toBe(true);

    await expect(token.token()).resolves.toEqual({ value: "token-2", cached: false });
  });

  it("refuses an answer without an access token", async () => {
    const endpoint = tokenEndpoint();
    endpoint.answer = () => Response.json({ token_type: "Bearer" });
    await expect(tokenWith(endpoint).token()).rejects.toThrow("Keycloak's token answer has no access_token");
  });
});
