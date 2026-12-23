import { STATUS_CODES } from "node:http";
import { describe, expect, it } from "vitest";
import { memberJoinedEvent, memberRoleChangedEvent, natsSubject, tenantCreatedEvent } from "../../src/domain/events.js";
import type { EventName } from "../../src/domain/events.js";
import { asyncapi, describedBodies, eventErrors, marketsAdmission, openapi, schemaErrors } from "../support/contracts.js";
import { FakeMarkets, shareToken } from "../support/fake-markets.js";
import { caller, createCore, createHarness } from "../support/harness.js";

const METHODS = new Set(["get", "post", "put", "patch", "delete"]);

interface Operation {
  operationId?: string;
  security?: unknown[];
  deprecated?: boolean;
  responses: Record<string, { $ref?: string; content?: Record<string, unknown> }>;
}

/** The local references of a document ("#/...") that point at nothing. */
function danglingRefs(document: Record<string, unknown>): string[] {
  return [...JSON.stringify(document).matchAll(/"\$ref":"#\/([^"]+)"/g)]
    .map(([, pointer = ""]) => pointer)
    .filter((pointer) => pointer.split("/").reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], document) === undefined);
}

/** Every operation of the contract as [METHOD, path, operation]. */
const operations = (): [string, string, Operation][] =>
  Object.entries(openapi["paths"] as Record<string, Record<string, Operation>>).flatMap(([path, item]) =>
    Object.entries(item)
      .filter(([method]) => METHODS.has(method))
      .map(([method, operation]): [string, string, Operation] => [method.toUpperCase(), path, operation]),
  );

describe("contracts/openapi.yaml", () => {
  it("lists exactly the routes the application registers", async () => {
    const harness = await createHarness();
    const registered = harness.app.registeredRoutes.map(({ method, url }) => `${method} ${url.replace(/:(\w+)/g, "{$1}")}`).sort();
    await harness.app.close();

    expect(registered).toEqual(operations().map(([method, path]) => `${method} ${path}`).sort());
  });

  it("is OpenAPI 3.1 with a bearer scheme, unique operation ids and references that resolve", () => {
    expect(openapi["openapi"]).toMatch(/^3\.1\./);
    expect(openapi["components"].securitySchemes.bearerAuth).toMatchObject({ type: "http", scheme: "bearer", bearerFormat: "JWT" });
    expect(openapi["security"]).toEqual([{ bearerAuth: [] }]);

    const ids = operations().map(([, , operation]) => operation.operationId);
    expect(ids.every(Boolean)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);

    expect(danglingRefs(openapi)).toEqual([]);
  });

  it("takes an invite code in the body and deprecates the route with the code in its path", () => {
    const accepting = operations().filter(([, path]) => path.startsWith("/v1/invites/"));
    expect(accepting.map(([method, path, { deprecated }]) => [method, path, deprecated ?? false])).toEqual([
      ["POST", "/v1/invites/accept", false],
      ["POST", "/v1/invites/{code}/accept", true],
    ]);
  });

  it("asks for a token everywhere except on the health probes", () => {
    const open = operations()
      .filter(([, , operation]) => Array.isArray(operation.security) && operation.security.length === 0)
      .map(([, path]) => path);
    expect(open.sort()).toEqual(["/health/live", "/health/ready", "/health/startup"]);
  });

  it("documents 503 with Retry-After on every operation that needs a token, through one shared response", () => {
    const withToken = operations().filter(([, , operation]) => !(Array.isArray(operation.security) && operation.security.length === 0));

    expect(withToken.length).toBeGreaterThan(0);
    for (const [method, path, operation] of withToken) {
      expect(operation.responses["503"], `${method} ${path}`).toEqual({ $ref: "#/components/responses/ServiceUnavailable" });
    }
    expect(Object.keys(openapi["components"].responses.ServiceUnavailable.headers)).toEqual(["Retry-After"]);
  });

  it("documents the 429 of a busy organization, with Retry-After, on every operation that needs a token", () => {
    const { TooManyRequests } = openapi["components"].responses;
    for (const [method, path, operation] of operations().filter(([, , { security }]) => security?.length !== 0)) {
      const declared = operation.responses["429"];
      const response = declared?.$ref === "#/components/responses/TooManyRequests" ? TooManyRequests : declared;
      expect(response, `${method} ${path}`).toMatchObject({ description: expect.stringContaining("`tenant_busy`"), headers: { "Retry-After": expect.anything() } });
    }
  });

  it("documents 413 and 415 on every operation whose method carries a body, and on no other", () => {
    for (const [method, path, operation] of operations()) {
      const reads = method === "POST" || method === "PUT";
      expect(operation.responses["413"], `${method} ${path}`).toEqual(reads ? { $ref: "#/components/responses/PayloadTooLarge" } : undefined);
      expect(operation.responses["415"], `${method} ${path}`).toEqual(reads ? { $ref: "#/components/responses/UnsupportedMediaType" } : undefined);
    }
  });

  it("answers every error status with application/problem+json", () => {
    const shared = openapi["components"].responses as Record<string, { content: Record<string, unknown> }>;
    for (const [method, path, operation] of operations()) {
      for (const [status, response] of Object.entries(operation.responses)) {
        if (Number(status) < 400) continue;
        const resolved = response.$ref ? shared[response.$ref.split("/").at(-1) ?? ""] : response;
        expect(Object.keys(resolved?.content ?? {}), `${method} ${path} ${status}`).toEqual(["application/problem+json"]);
      }
    }
  });

  it("shows an example of every body, valid against its schema", () => {
    for (const [where, , schema, examples] of describedBodies()) {
      expect(examples.length, where).toBeGreaterThan(0);
      for (const example of examples) expect(schemaErrors(schema, example), where).toEqual([]);
    }
  });

  it("shows error examples as the service words them", () => {
    for (const [where, status, , examples] of describedBodies().filter(([, status]) => status >= 400)) {
      for (const example of examples as { code: string; detail: string }[]) {
        const type = `urn:chance:problem:${example.code.replaceAll("_", "-")}`;
        expect(example, where).toMatchObject({ type, title: STATUS_CODES[status], status, instance: expect.stringMatching(/^\//) });
        expect(example.detail, where).not.toBe("");
      }
    }
  });
});

describe("contracts/asyncapi.yaml", () => {
  const ctx = { eventId: "018f3c1e-7a00-7000-8000-000000000001", now: new Date("2026-11-01T10:00:00.000Z"), correlationId: "corr-1", causationId: "req-1" };
  const tenantId = "018f3c1e-7a00-7000-8000-0000000000aa";
  const created = () => tenantCreatedEvent({ id: tenantId, name: "Acme", slug: "acme", createdAt: ctx.now }, ctx);

  it("is AsyncAPI 3.0 with a channel and a send operation per event, and references that resolve", () => {
    expect(asyncapi["asyncapi"]).toMatch(/^3\.0\./);
    const events: EventName[] = ["TenantCreated", "MemberJoined", "MemberRoleChanged", "TenantSuspended", "TenantReactivated"];
    const addresses = Object.values(asyncapi["channels"] as Record<string, { address: string }>).map((channel) => channel.address);
    expect(addresses.sort()).toEqual(events.map((name) => natsSubject(name, "{tenantId}")).sort());
    const actions = Object.values(asyncapi["operations"] as Record<string, { action: string }>).map((operation) => operation.action);
    expect(actions).toEqual(events.map(() => "send"));
    expect(danglingRefs(asyncapi)).toEqual([]);
  });

  it("accepts what the event builders write", () => {
    const membership = { tenantId, userId: "u-1", role: "trader", joinedAt: ctx.now } as const;
    const joined = memberJoinedEvent(membership, ctx, { via: "invite" });
    const shared = memberJoinedEvent(membership, ctx, { via: "share_link", marketId: "018f3c1e-7a00-7000-8000-0000000000bb" });
    const change = { tenantId, userId: "u-1", oldRole: "trader", newRole: "tenant-admin", changedBy: "a-1", changedAt: ctx.now } as const;

    expect(eventErrors("TenantCreatedEvent", created())).toEqual([]);
    expect(eventErrors("MemberJoinedEvent", joined)).toEqual([]);
    expect(eventErrors("MemberJoinedEvent", shared)).toEqual([]);
    // Events written before "via" existed stay valid.
    const { via: _via, ...older } = joined.data;
    expect(eventErrors("MemberJoinedEvent", { ...joined, data: older })).toEqual([]);
    expect(eventErrors("MemberRoleChangedEvent", memberRoleChangedEvent(change, ctx))).toEqual([]);
  });

  it("accepts every event the use cases put into the outbox", async () => {
    const { useCases, store } = createCore();
    const { tenant } = await useCases.createTenant.execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller("founder") });
    const invite = await useCases.createInvite.execute({ tenantId: tenant.id, role: "trader", maxUses: 1, expiresInHours: 1, caller: caller("founder") });
    await useCases.acceptInvite.execute({ code: invite.code, caller: caller("user-1") });
    await useCases.changeMemberRole.execute({ tenantId: tenant.id, userId: "user-1", role: "tenant-admin", caller: caller("founder") });
    await useCases.suspendTenant.execute({ tenantId: tenant.id, reason: "Spam", caller: caller("platform-1") });
    await useCases.reactivateTenant.execute({ tenantId: tenant.id, caller: caller("platform-1") });

    const rows = store.snapshot().outbox;
    expect(rows.map((row) => row.type)).toEqual([
      "si.chance.tenants.TenantCreated.v1",
      "si.chance.tenants.MemberJoined.v1",
      "si.chance.tenants.MemberJoined.v1",
      "si.chance.tenants.MemberRoleChanged.v1",
      "si.chance.tenants.TenantSuspended.v1",
      "si.chance.tenants.TenantReactivated.v1",
    ]);
    for (const row of rows) {
      const schema = `${row.type.split(".")[3] ?? ""}Event`;
      expect(eventErrors(schema, row.payload), row.type).toEqual([]);
      expect(row.id).toBe(row.payload.id);
    }
  });

  it("refuses an event that breaks it", () => {
    const good = created();
    const { tenantid: _dropped, ...withoutTenant } = good;
    const broken: unknown[] = [
      withoutTenant,
      { ...good, specversion: "0.3" },
      { ...good, id: "not-a-uuid" },
      { ...good, type: "si.chance.tenants.MemberJoined.v1" },
      // Personal data must not creep into an event as an extra field.
      { ...good, data: { ...good.data, email: "someone@example.test" } },
    ];
    for (const event of broken) expect(eventErrors("TenantCreatedEvent", event)).not.toEqual([]);
  });
});

describe("contracts/markets-admission.openapi.yaml", () => {
  const TENANT = "018f3c1e-7a00-7000-8000-0000000000aa";
  const MARKET = "018f3c1e-7a00-7000-8000-0000000000bb";

  it("is one internal operation behind the service token, with the answers markets gives, and references that resolve", () => {
    expect(marketsAdmission["openapi"]).toMatch(/^3\.1\./);
    expect(Object.keys(marketsAdmission["paths"])).toEqual(["/v1/internal/share-links/admission"]);
    expect(Object.keys(marketsAdmission["paths"]["/v1/internal/share-links/admission"].post.responses).sort()).toEqual(["200", "400", "401", "403", "404"]);
    expect(marketsAdmission["security"]).toEqual([{ serviceToken: [] }]);
    expect(danglingRefs(marketsAdmission)).toEqual([]);
  });

  it("holds the fake markets to it: a request or an answer the file does not allow fails the test", async () => {
    const markets = new FakeMarkets();
    markets.links.set(shareToken(1), { linkType: "profiles", tenantId: TENANT, marketId: MARKET, emails: ["Ana@example.com"] });
    markets.links.set(shareToken(2), { linkType: "everyone", tenantId: "acme", marketId: MARKET });

    await expect(markets.admit({ token: shareToken(1), userEmail: "ana@example.com", emailVerified: true })).resolves.toEqual({
      kind: "answered",
      decision: "join",
      linkType: "profiles",
      tenantId: TENANT,
      marketId: MARKET,
    });
    // An address on the list counts only when it is verified.
    await expect(markets.admit({ token: shareToken(1), userEmail: "ana@example.com", emailVerified: false })).resolves.toMatchObject({ decision: "denied" });
    expect(() => markets.admit({ token: "short", userEmail: null, emailVerified: false })).toThrow("Not an admission request");
    expect(() => markets.admit({ token: shareToken(1), userEmail: null, emailVerified: false, extra: 1 } as never)).toThrow("Not an admission request");
    expect(() => markets.admit({ token: shareToken(2), userEmail: null, emailVerified: false })).toThrow("Not an admission answer");
  });
});
