import type { InjectOptions } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NO_TENANT, UNMATCHED_ROUTE, createMetrics } from "../../src/adapters/metrics/metrics.js";
import type { Metrics } from "../../src/adapters/metrics/metrics.js";
import { tenantOfRequest } from "../../src/web/auth.js";
import { TEST_LIMITS, createHarness } from "../support/harness.js";
import { requestsCounted, scraped } from "../support/metrics.js";

// Fastify runs no hook for these answers, so a burst of them would be missing from the request rate and the errors.

const ACME = "00000000-0000-7000-8000-0000000000a1";
const ADMIN = { sub: "ana", organization: [ACME], roles: ["tenant-admin"] };
const TOO_LONG = "x".repeat(5000);

const BROKEN_ENCODING: InjectOptions = { method: "GET", url: "/v1/tenants/%zz/members" };
const LONG_PARAMETER: InjectOptions = { method: "PUT", url: `/v1/tenants/${ACME}/members/${TOO_LONG}/role`, payload: { role: "trader" } };

let metrics: Metrics;
let h: Awaited<ReturnType<typeof createHarness>>;

beforeEach(async () => {
  metrics = createMetrics({ tenantOf: tenantOfRequest, version: "test" });
  h = await createHarness(TEST_LIMITS, { metrics });
});
afterEach(async () => {
  await h.app.close();
});

describe("an answer that Fastify gives before it looks for a route", () => {
  it.each([
    ["a URL that does not decode", BROKEN_ENCODING, 400],
    ["a path parameter that is too long", LONG_PARAMETER, 414],
  ])("is counted once for %s, as unmatched and of no tenant although the token names one", async (_case, request, status) => {
    const answer = await h.app.inject({ ...request, headers: await h.bearer(ADMIN) });

    expect(answer.statusCode).toBe(status);
    expect(await scraped(metrics.registry, "http_requests_total")).toEqual([
      { name: "http_requests_total", labels: { method: request.method, route: UNMATCHED_ROUTE, status_code: String(status), tenant: NO_TENANT }, value: 1 },
    ]);
  });

  it("is in the histogram with a duration of 0: Fastify takes no time for it", async () => {
    await h.app.inject(BROKEN_ENCODING);

    const labels = { method: "GET", route: UNMATCHED_ROUTE, status_code: "400" };
    expect(await scraped(metrics.registry, "http_request_duration_seconds_count")).toEqual([{ name: "http_request_duration_seconds_count", labels, value: 1 }]);
    expect((await scraped(metrics.registry, "http_request_duration_seconds_sum", labels))[0]?.value).toBe(0);
  });

  it("puts nothing of the URL into a label", async () => {
    await h.app.inject(BROKEN_ENCODING);
    await h.app.inject(LONG_PARAMETER);

    const text = await metrics.registry.metrics();
    expect(text).not.toContain("%zz");
    expect(text).not.toContain("xxxx");
  });

  it("leaves the count of the requests that found their route as it was", async () => {
    const members = { method: "GET", url: `/v1/tenants/${ACME}/members`, headers: await h.bearer(ADMIN) } as const;
    await h.app.inject(members);
    await h.app.inject(BROKEN_ENCODING);
    await h.app.inject(members);

    expect(await requestsCounted(metrics.registry, { route: "/v1/tenants/:id/members", tenant: ACME })).toBe(2);
    expect(await requestsCounted(metrics.registry, { route: UNMATCHED_ROUTE })).toBe(1);
  });

  it("is the same without the metrics", async () => {
    const plain = await createHarness();

    expect((await plain.app.inject(BROKEN_ENCODING)).statusCode).toBe(400);
    expect((await plain.app.inject(LONG_PARAMETER)).statusCode).toBe(414);
    await plain.app.close();
  });
});
