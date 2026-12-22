import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import { createRemoteJWKSet, errors } from "jose";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createLogger } from "../../src/logger.js";
import { buildApp } from "../../src/web/app.js";
import { responseErrors } from "../support/contracts.js";
import { NEVER_BUSY, createCore, createHarness } from "../support/harness.js";
import { AUDIENCE, ISSUER, createTestKeys } from "../support/tokens.js";

// Signing keys that cannot be fetched are the identity provider's outage, not a bad token: 503 with Retry-After, so a
// client does not throw a good token away. A token that is wrong stays 401.

describe("a key lookup that fails", () => {
  let h: Awaited<ReturnType<typeof createHarness>>;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(() => h.app.close());
  afterEach(() => h.failKeys(null));

  const get = async (url: string, token: string | null) => {
    const response = await h.app.inject({ method: "GET", url, headers: token === null ? {} : { authorization: `Bearer ${token}` } });
    return { status: response.statusCode, headers: response.headers, body: response.json<Record<string, unknown>>() };
  };

  it.each<[string, unknown]>([
    ["a timeout", new errors.JWKSTimeout()],
    ["a key set that is no key set", new errors.JWKSInvalid("JSON Web Key Set malformed")],
    ["a status other than 200", new errors.JOSEError("Expected 200 OK from the JSON Web Key Set HTTP response")],
    ["a body that is no JSON", new errors.JOSEError("Failed to parse the JSON Web Key Set HTTP response as JSON")],
    ["a network failure", new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED 127.0.0.1:8081") })],
    ["a name that does not resolve", Object.assign(new Error("getaddrinfo ENOTFOUND identity"), { code: "ENOTFOUND" })],
    ["a rejection that is no error at all", "broken"],
  ])("answers 503 problem details with Retry-After for %s", async (_case, failure) => {
    const token = await h.keys.sign({ roles: ["platform-admin"] });
    h.failKeys(failure);

    for (const [url, path] of [["/v1/me", "/v1/me"], ["/v1/tenants?limit=1", "/v1/tenants"]] as const) {
      const answer = await get(url, token);
      expect(answer.status, url).toBe(503);
      expect(answer.headers["content-type"]).toContain("application/problem+json");
      expect(answer.headers["retry-after"]).toBe("5");
      expect(answer.headers["www-authenticate"]).toBeUndefined();
      expect(answer.body).toMatchObject({ type: "urn:chance:problem:identity-provider-unavailable", title: "Service Unavailable", code: "identity_provider_unavailable", instance: path });
      expect(responseErrors(path, "get", 503, answer.body)).toEqual([]);
    }

    h.failKeys(null);
    expect((await get("/v1/me", token)).status).toBe(200);
  });

  it("logs the cause as a warning, and neither the cause nor the token reaches the answer or the log", async () => {
    const token = await h.keys.sign({ sub: "logged" });
    h.failKeys(new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED 10.0.0.7:8081") }));
    const before = h.logLines.length;

    const answer = await get("/v1/me", token);

    expect(JSON.stringify(answer.body)).not.toContain("ECONNREFUSED");
    const logged = h.logLines.slice(before).join("");
    expect(logged).toContain("The signing keys of the identity provider cannot be fetched");
    expect(logged).toContain('"level":40');
    expect(logged).not.toContain(token);
  });

  it("answers 401 when the key set is there but lacks the token's key id, or holds it twice", async () => {
    const token = await h.keys.sign({});
    for (const failure of [new errors.JWKSNoMatchingKey(), new errors.JWKSMultipleMatchingKeys()]) {
      h.failKeys(failure);
      const answer = await get("/v1/me", token);
      expect(answer.status, failure.code).toBe(401);
      expect(answer.headers["www-authenticate"]).toContain("invalid_token");
      expect(answer.headers["retry-after"]).toBeUndefined();
    }
  });

  it("does not look for a key without a token: still 401", async () => {
    h.failKeys(new TypeError("fetch failed"));

    expect((await get("/v1/me", null)).status).toBe(401);
  });
});

describe("jose's remote key set against a key server", () => {
  type Handler = (request: IncomingMessage, response: ServerResponse) => void;
  let answer: Handler = (_request, response) => response.writeHead(404).end();
  const server = createServer((request, response) => answer(request, response));
  let url = "";
  const keys = createTestKeys();

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/certs`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const publishing: Handler = (_request, response) =>
    void keys.then(async (k) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(await k.jwks())));

  /** GET /v1/me with a token, through a new application and key set each time: jose caches a key set it has. */
  async function meThrough(handler: Handler, options: { jwksUrl?: string; timeoutMs?: number; token?: string } = {}) {
    answer = handler;
    const core = createCore();
    const app = buildApp({
      logger: createLogger("silent", new Writable({ write: (_chunk, _encoding, done) => done() })),
      useCases: core.useCases,
      auth: {
        issuer: ISSUER,
        audience: AUDIENCE,
        getKey: createRemoteJWKSet(new URL(options.jwksUrl ?? url), { timeoutDuration: options.timeoutMs ?? 1000 }),
        rolesClaim: "realm_access.roles",
        tenantClaim: "organization",
      },
      health: { ping: () => core.store.ping(), isDraining: () => false },
      load: NEVER_BUSY,
    });
    try {
      const token = options.token ?? (await (await keys).sign({ sub: "remote" }));
      const response = await app.inject({ method: "GET", url: "/v1/me", headers: { authorization: `Bearer ${token}` } });
      return { status: response.statusCode, headers: response.headers, body: response.json<Record<string, unknown>>() };
    } finally {
      await app.close();
    }
  }

  it("accepts a token signed with a key the server publishes", async () => {
    await expect(meThrough(publishing)).resolves.toMatchObject({ status: 200, body: { userId: "remote" } });
  });

  it.each([500, 502, 503, 404, 302])("answers 503 when the key server answers %i", async (status) => {
    const answer = await meThrough((_request, response) => response.writeHead(status, status === 302 ? { location: "/moved" } : {}).end("no"));
    expect(answer).toMatchObject({ status: 503, headers: { "retry-after": "5" }, body: { code: "identity_provider_unavailable" } });
  });

  it.each(["<html>maintenance</html>", '{"keys":"none"}', '{"keys":[1]}', "[]", "null"])("answers 503 when the key server sends %s", async (body) => {
    expect((await meThrough((_request, response) => response.writeHead(200, { "content-type": "application/json" }).end(body))).status).toBe(503);
  });

  it("answers 503 when the key server does not answer in time", async () => {
    expect((await meThrough(() => undefined, { timeoutMs: 100 })).status).toBe(503);
  });

  it("answers 503 when nothing listens where the key server should be", async () => {
    const gone = createServer();
    await new Promise<void>((resolve) => gone.listen(0, "127.0.0.1", resolve));
    const { port } = gone.address() as AddressInfo;
    await new Promise((resolve) => gone.close(resolve));

    expect((await meThrough(publishing, { jwksUrl: `http://127.0.0.1:${port}/certs` })).status).toBe(503);
  });

  it("answers 401 to wrong tokens while the key server works", async () => {
    const k = await keys;
    const wrong: [string, string][] = [
      ["expired", await k.sign({ expiresIn: -60 })],
      ["signed by another key", await k.signWithOtherKey()],
      ["a key id the server does not publish", await k.sign({ kid: "retired-key" })],
      ["another issuer", await k.sign({ issuer: "http://localhost:8081/realms/other" })],
      ["another audience", await k.sign({ audience: "elsewhere" })],
      ["no JWT", "not.a.jwt"],
    ];
    for (const [label, token] of wrong) {
      const answer = await meThrough(publishing, { token });
      expect(answer.status, label).toBe(401);
      expect(answer.headers["retry-after"], label).toBeUndefined();
    }
  });
});
