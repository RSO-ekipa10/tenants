import { readFileSync } from "node:fs";
import type { FastifyRequest } from "fastify";
import { describe, expect, it } from "vitest";
import { tenantOfRequest } from "../../src/web/auth.js";

// tests/outages.test.ts starts src/main.ts but never scrapes it, so what only it decides about the metrics is read from
// its text: where the tenant and the version come from, the port of the listener, and that the listener closes. So are
// the limits it hands on, whose settings would otherwise do nothing without anybody noticing.

const main = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8").replace(/\s+/g, " ");

const request = (parts: Record<string, unknown>): FastifyRequest => parts as unknown as FastifyRequest;

describe("tenantOfRequest", () => {
  it("gives the tenant of the verified token", () => {
    expect(tenantOfRequest(request({ auth: { userId: "user-1", tenantId: "acme" } }))).toBe("acme");
  });

  it("gives null for a token without a tenant and for a request whose token was not verified", () => {
    expect(tenantOfRequest(request({ auth: { userId: "user-1", tenantId: null } }))).toBeNull();
    expect(tenantOfRequest(request({ auth: null }))).toBeNull();
  });

  it("looks at nothing the caller wrote: headers, query, parameters, body", () => {
    const claimed = { "x-tenant-id": "acme", tenant: "acme", tenantId: "acme", id: "acme" };
    expect(tenantOfRequest(request({ auth: null, headers: claimed, query: claimed, params: claimed, body: claimed }))).toBeNull();
  });
});

describe("src/main.ts", () => {
  it("labels the tenant with tenantOfRequest, reports the version and the store's pool and hands the metrics to the application", () => {
    expect(main).toContain("const metrics = createMetrics({ tenantOf: tenantOfRequest, version: config.version, pool: pool ?? undefined });");
    // The pool that is reported is the one the store works on.
    expect(main).toMatch(/pool = createPool\(config\.databaseUrl, config\.databasePoolMax, config\.databaseStatementTimeoutMs\);.*store = new PostgresStore\(pool\);/);
    expect(main).toMatch(/buildApp\(\{ logger, metrics, /);
  });

  it("puts the counters of created tenants on the registry that the listener serves", () => {
    expect(main).toContain("tenantCreation: createTenantCreationCounters(metrics.registry),");
  });

  it("reports the age of the oldest event of the store's outbox, which an alert watches", () => {
    expect(main).toContain("registerOutboxAge(metrics.registry, { outbox: store.repositories.outbox, clock: systemClock });");
  });

  it("hands every limit of the settings to the use case it is for", () => {
    expect(main).toContain("createTenant: new CreateTenant(deps, config.tenantCreation),");
    expect(main).toContain("createInvite: new CreateInvite(deps, config.invitesPerHourMax),");
    expect(main).toContain("changeMemberRole: new ChangeMemberRole(deps, config.roleChangesPerDayMax),");
  });

  it("serves the metrics on METRICS_PORT, before the API starts to listen", () => {
    const listener = main.indexOf("startMetricsServer(metrics.registry, { port: config.metricsPort })");
    expect(listener).toBeGreaterThan(-1);
    expect(listener).toBeLessThan(main.indexOf("app.listen("));
  });

  it("closes the listener in the shutdown, right after the server", () => {
    expect(main).toContain('{ name: "server", run: () => app.close() }, { name: "metrics listener", run: () => metricsServer.close() },');
  });
});
