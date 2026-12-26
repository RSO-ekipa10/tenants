import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { responseErrors } from "../support/contracts.js";
import { caller, createHarness } from "../support/harness.js";
import { shareToken } from "../support/fake-markets.js";
import type { TokenOptions } from "../support/tokens.js";

type Harness = Awaited<ReturnType<typeof createHarness>>;

let h: Harness;
const tenantIds: string[] = [];

async function call(method: "GET" | "POST", url: string, token: TokenOptions | null = { sub: "multi" }, body?: object) {
  const response = await h.app.inject({ method, url, headers: token === null ? {} : await h.bearer(token), ...(body === undefined ? {} : { payload: body }) });
  return { status: response.statusCode, headers: response.headers, body: JSON.parse(response.body) as Record<string, any> };
}

beforeAll(async () => {
  h = await createHarness();
  // "multi" is the admin of the first organization and a trader in the second, joined a millisecond later.
  for (const [slug, role] of [
    ["alpha", "tenant-admin"],
    ["beta", "trader"],
  ] as const) {
    const creator = role === "tenant-admin" ? "multi" : "x";
    const { tenant } = await h.useCases.createTenant.execute({ name: slug.toUpperCase(), slug, emailVerified: true, caller: caller(creator) });
    if (role === "trader") {
      const invite = await h.useCases.createInvite.execute({ tenantId: tenant.id, role, maxUses: 1, expiresInHours: 1, caller: caller("x") });
      await h.useCases.acceptInvite.execute({ code: invite.code, caller: caller("multi") });
    }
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

describe("POST /v1/share-joins", () => {
  const MARKET = "018f3c1e-7a00-7000-8000-0000000000bb";
  const join = (token: string, claims: TokenOptions = { sub: "guest" }) => call("POST", "/v1/share-joins", claims, { token });
  const expectContract = (answer: Awaited<ReturnType<typeof join>>) =>
    expect(responseErrors("/v1/share-joins", "post", answer.status, answer.body)).toEqual([]);

  beforeAll(() => {
    h.markets.links.set(shareToken(1), { linkType: "everyone", tenantId: tenantIds[0] ?? "", marketId: MARKET });
    h.markets.links.set(shareToken(2), { linkType: "members", tenantId: tenantIds[0] ?? "", marketId: MARKET });
    h.markets.links.set(shareToken(3), { linkType: "profiles", tenantId: tenantIds[1] ?? "", marketId: MARKET, emails: ["vip@example.com"] });
  });

  it("joins the market's organization as a trader, and answers a repeat with joined false", async () => {
    const first = await join(shareToken(1));
    expect(first).toMatchObject({ status: 200, body: { alias: tenantIds[0], tenantId: tenantIds[0], name: "ALPHA", marketId: MARKET, role: "trader", joined: true } });
    expectContract(first);

    expect((await join(shareToken(1))).body).toMatchObject({ role: "trader", joined: false });
  });

  it("reads the e-mail claims of the token for a link to chosen profiles", async () => {
    const vip = { sub: "vip", claims: { email: "vip@example.com", email_verified: true } };
    expect((await join(shareToken(3), vip)).body).toMatchObject({ tenantId: tenantIds[1], joined: true });
    expect(h.markets.requests.at(-1)).toMatchObject({ userEmail: "vip@example.com", emailVerified: true });

    // A verified claim that is not the boolean true is no verification.
    const unverified = await join(shareToken(3), { sub: "other", claims: { email: "vip@example.com", email_verified: "true" } });
    expect(unverified).toMatchObject({ status: 403, body: { code: "share_link_not_permitted" } });
    expectContract(unverified);
  });

  it("answers 403 to a link for members only, 404 to an unknown token and 503 with Retry-After when markets is out of reach", async () => {
    const membersOnly = await join(shareToken(2), { sub: "outsider" });
    expect(membersOnly).toMatchObject({ status: 403, body: { code: "share_link_members_only" } });
    // "guest" joined through the link for everyone above, so the members' link lets them in.
    expect((await join(shareToken(2))).body).toMatchObject({ role: "trader", joined: false });

    const unknown = await join(shareToken(404));
    expect(unknown).toMatchObject({ status: 404, body: { code: "share_link_not_found" } });
    expectContract(unknown);

    h.markets.failWith = { kind: "unavailable", reason: "markets answered 502" };
    try {
      const unavailable = await join(shareToken(1), { sub: "late" });
      expect(unavailable).toMatchObject({ status: 503, headers: { "retry-after": "5" }, body: { code: "market_service_unavailable" } });
      expectContract(unavailable);
    } finally {
      h.markets.failWith = null;
    }
  });

  it("answers 403 share_links_not_enabled where the organization has no share links yet, and a member as before", async () => {
    h.flags.turn("share-links", "off", tenantIds[0]);
    try {
      const refused = await join(shareToken(1), { sub: "late" });
      expect(refused).toMatchObject({ status: 403, body: { code: "share_links_not_enabled", detail: "This organization does not use share links yet", instance: "/v1/share-joins" } });
      expect(refused.headers).not.toHaveProperty("retry-after");
      expectContract(refused);
      expect((await join(shareToken(1))).body).toMatchObject({ tenantId: tenantIds[0], role: "trader", joined: false });
    } finally {
      h.flags.turn("share-links", "on", tenantIds[0]);
    }
  });

  it("answers 503 identity_provider_unavailable with Retry-After when no service token for markets can be had", async () => {
    h.markets.failWith = { kind: "no_service_token", reason: "Keycloak gave no answer in time" };
    try {
      const unavailable = await join(shareToken(1), { sub: "late" });
      expect(unavailable).toMatchObject({ status: 503, headers: { "retry-after": "5" }, body: { code: "identity_provider_unavailable" } });
      expectContract(unavailable);
    } finally {
      h.markets.failWith = null;
    }
  });

  it("answers 400 to a token of the wrong shape or an extra field, and 401 without a bearer token", async () => {
    for (const body of [{ token: "short" }, { token: shareToken(1), tenantId: tenantIds[0] }, {}]) {
      const answer = await call("POST", "/v1/share-joins", { sub: "guest" }, body);
      expect(answer.status, JSON.stringify(body)).toBe(400);
      expectContract(answer);
    }
    expect((await call("POST", "/v1/share-joins", null, { token: shareToken(1) })).status).toBe(401);
  });

  it("never writes the link's token into a log line", () => {
    expect(h.logLines.join("")).not.toContain(shareToken(1));
  });
});
