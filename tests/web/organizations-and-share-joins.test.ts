import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { responseErrors } from "../support/contracts.js";
import { caller, createHarness } from "../support/harness.js";
import type { TokenOptions } from "../support/tokens.js";

type Harness = Awaited<ReturnType<typeof createHarness>>;

let h: Harness;
const tenantIds: string[] = [];

async function call(method: "GET" | "POST", url: string, token: TokenOptions | null = { sub: "multi" }) {
  const response = await h.app.inject({ method, url, headers: token === null ? {} : await h.bearer(token) });
  return { status: response.statusCode, body: JSON.parse(response.body) as Record<string, any> };
}

beforeAll(async () => {
  h = await createHarness();
  // "multi" is the admin of the first organization and a trader in the second, joined a millisecond later.
  for (const [slug, role] of [
    ["alpha", "tenant-admin"],
    ["beta", "trader"],
  ] as const) {
    const { tenant, adminInvite } = await h.useCases.createTenant.execute({ name: slug.toUpperCase(), slug, caller: caller("platform-1") });
    const invite = role === "trader" ? await h.useCases.createInvite.execute({ tenantId: tenant.id, role, maxUses: 1, expiresInHours: 1, caller: caller("x") }) : adminInvite;
    await h.useCases.acceptInvite.execute({ code: invite.code, caller: caller("multi") });
    tenantIds.push(tenant.id);
    h.clock.tick();
  }
});

afterAll(async () => {
  await h.app.close();
});

describe("GET /v1/me/organizations", () => {
  it("lists the caller's organizations, oldest membership first, to a token without an organization", async () => {
    const answer = await call("GET", "/v1/me/organizations");

    expect(answer.status).toBe(200);
    expect(answer.body["items"]).toEqual([
      expect.objectContaining({ alias: tenantIds[0], tenantId: tenantIds[0], name: "ALPHA", slug: "alpha", role: "tenant-admin" }),
      expect.objectContaining({ alias: tenantIds[1], tenantId: tenantIds[1], name: "BETA", slug: "beta", role: "trader" }),
    ]);
    expect(answer.body).toMatchObject({ nextCursor: null, identityPending: true });
    expect(responseErrors("/v1/me/organizations", "get", answer.status, answer.body)).toEqual([]);
  });

  it("gives the same list to a token of one of them", async () => {
    const answer = await call("GET", "/v1/me/organizations", { sub: "multi", roles: ["trader"], organization: [tenantIds[1] ?? ""] });
    expect(answer.body["items"].map((item: { tenantId: string }) => item.tenantId)).toEqual(tenantIds);
  });

  it("pages with limit and the cursor of the answer", async () => {
    const first = await call("GET", "/v1/me/organizations?limit=1");
    const second = await call("GET", `/v1/me/organizations?limit=1&cursor=${first.body["nextCursor"] as string}`);

    expect([...first.body["items"], ...second.body["items"]].map((item: { tenantId: string }) => item.tenantId)).toEqual(tenantIds);
    expect(second.body["nextCursor"]).toBeNull();
  });

  it("says when the identity provider has caught up", async () => {
    await h.identitySync.runOnce();
    expect((await call("GET", "/v1/me/organizations")).body["identityPending"]).toBe(false);
  });

  it("answers an empty list to a user of no organization", async () => {
    expect((await call("GET", "/v1/me/organizations", { sub: "newcomer" })).body).toEqual({ items: [], nextCursor: null, identityPending: false });
  });

  it("answers 400 to a limit out of range or a crafted cursor, and 401 without a token", async () => {
    for (const query of ["limit=0", "limit=101", "cursor=bm90LWEtY3Vyc29y"]) {
      const answer = await call("GET", `/v1/me/organizations?${query}`);
      expect(answer.status, query).toBe(400);
      expect(responseErrors("/v1/me/organizations", "get", answer.status, answer.body), query).toEqual([]);
    }
    expect((await call("GET", "/v1/me/organizations", null)).status).toBe(401);
  });
});
