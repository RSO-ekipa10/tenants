import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NO_TENANT, UNMATCHED_ROUTE, createMetrics } from "../../src/adapters/metrics/metrics.js";
import type { Metrics } from "../../src/adapters/metrics/metrics.js";
import { tenantOfRequest } from "../../src/web/auth.js";
import { TEST_LIMITS, createHarness } from "../support/harness.js";
import { requestsCounted } from "../support/metrics.js";
import type { TokenOptions } from "../support/tokens.js";

// The request metrics in the whole application, wired the way src/main.ts wires them.

type Harness = Awaited<ReturnType<typeof createHarness>>;

let metrics: Metrics;
let h: Harness;
/** A tenant created through the API, and a token of its admin. */
let acme: string;
let ADMIN: TokenOptions;

beforeAll(async () => {
  metrics = createMetrics({ tenantOf: tenantOfRequest, version: "test" });
  h = await createHarness(TEST_LIMITS, { metrics });
  const headers = await h.bearer({ sub: "creator-1", claims: { email_verified: true } });
  const created = await h.app.inject({ method: "POST", url: "/v1/tenants", headers, payload: { name: "Acme", slug: "acme" } });
  acme = created.json<{ tenant: { id: string } }>().tenant.id;
  ADMIN = { sub: "creator-1", organization: [acme], roles: ["tenant-admin"] };
});
afterAll(async () => {
  await h.app.close();
});

describe("the request metrics of the application", () => {
  it("counted creating the tenant under none: the creator's token named no organization yet", async () => {
    expect(await requestsCounted(metrics.registry, { method: "POST", route: "/v1/tenants", status_code: "201", tenant: NO_TENANT })).toBe(1);
  });

  it("counts a tenant admin's request under the template of the route and the tenant of the token", async () => {
    const response = await h.app.inject({ method: "GET", url: `/v1/tenants/${acme}/members`, headers: await h.bearer(ADMIN) });

    expect(response.statusCode).toBe(200);
    expect(await requestsCounted(metrics.registry, { method: "GET", route: "/v1/tenants/:id/members", status_code: "200", tenant: acme })).toBe(1);
  });

  it("uses the template of a route with two parameters: the user id in the path is no label", async () => {
    const response = await h.app.inject({ method: "PUT", url: `/v1/tenants/${acme}/members/stranger-in-the-path/role`, headers: await h.bearer(ADMIN), payload: { role: "trader" } });

    expect(response.statusCode).toBe(404);
    expect(await requestsCounted(metrics.registry, { method: "PUT", route: "/v1/tenants/:id/members/:userId/role", status_code: "404", tenant: acme })).toBe(1);
    expect(await metrics.registry.metrics()).not.toContain("stranger-in-the-path");
  });

  it("counts a refusal under the tenant of the token that passed the check", async () => {
    const response = await h.app.inject({ method: "GET", url: "/v1/tenants", headers: await h.bearer(ADMIN) });

    expect(response.statusCode).toBe(403);
    expect(await requestsCounted(metrics.registry, { method: "GET", route: "/v1/tenants", status_code: "403", tenant: acme })).toBe(1);
  });

  it("counts a request without a token as a 401 of no tenant", async () => {
    expect((await h.app.inject({ method: "GET", url: "/v1/me" })).statusCode).toBe(401);

    expect(await requestsCounted(metrics.registry, { method: "GET", route: "/v1/me", status_code: "401", tenant: NO_TENANT })).toBe(1);
  });

  it("counts the probes under their own routes", async () => {
    expect((await h.app.inject({ method: "GET", url: "/health/live" })).statusCode).toBe(200);

    expect(await requestsCounted(metrics.registry, { method: "GET", route: "/health/live", status_code: "200", tenant: NO_TENANT })).toBe(1);
  });

  it("serves no /metrics on the API port: the path is a 404 like any other, counted as unmatched", async () => {
    const response = await h.app.inject({ method: "GET", url: "/metrics" });

    expect(response.statusCode).toBe(404);
    expect(response.headers["content-type"]).toContain("application/problem+json");
    expect(response.body).not.toContain("http_requests_total");
    expect(await requestsCounted(metrics.registry, { method: "GET", route: UNMATCHED_ROUTE, status_code: "404", tenant: NO_TENANT })).toBe(1);
  });

  it("answers the same when it records nothing", async () => {
    const plain = await createHarness();

    expect((await plain.app.inject({ method: "GET", url: "/health/live" })).statusCode).toBe(200);
    expect((await plain.app.inject({ method: "GET", url: "/metrics" })).statusCode).toBe(404);
    await plain.app.close();
  });
});
