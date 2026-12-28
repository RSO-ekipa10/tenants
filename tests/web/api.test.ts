import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { responseErrors } from "../support/contracts.js";
import { TEST_INVITES, TEST_LIMITS, TEST_ROLE_CHANGES, caller, createHarness } from "../support/harness.js";
import type { TokenOptions } from "../support/tokens.js";

type Harness = Awaited<ReturnType<typeof createHarness>>;

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.app.close();
});

const PLATFORM: TokenOptions = { sub: "platform-1", roles: ["platform-admin"] };
/** Any signed-in user with a verified address may create a tenant. */
const VERIFIED = { email_verified: true };
const CREATOR: TokenOptions = { sub: "creator-1", claims: VERIFIED };

interface Answer {
  status: number;
  headers: Record<string, unknown>;
  body: Record<string, any> | null;
}

/** One request with a token of these claims (null: no Authorization header), the answer parsed. */
async function call(
  method: "GET" | "POST" | "PUT" | "DELETE",
  url: string,
  { token = {}, body, headers = {} }: { token?: TokenOptions | null; body?: unknown; headers?: Record<string, string> } = {},
): Promise<Answer> {
  const auth = token === null ? {} : await h.bearer(token);
  const response = await h.app.inject({ method, url, headers: { ...auth, ...headers }, ...(body === undefined ? {} : { payload: body as object }) });
  return { status: response.statusCode, headers: response.headers, body: response.body ? (JSON.parse(response.body) as Record<string, any>) : null };
}

/** The real answer has the shape contracts/openapi.yaml gives it. */
function expectContract(path: string, method: string, answer: Answer): void {
  expect(responseErrors(path, method, answer.status, answer.body)).toEqual([]);
}

/** Accepts an invite with the code in the body. */
const accept = (code: unknown, token: TokenOptions): Promise<Answer> => call("POST", "/v1/invites/accept", { token, body: { code } });

const fieldsOf = (answer: Answer): string[] => ((answer.body?.["errors"] ?? []) as { field: string }[]).map((error) => error.field).sort();

describe("authentication", () => {
  it.each([
    ["no header", {}],
    ["another scheme", { authorization: "Basic dXNlcjpwYXNz" }],
    ["no token", { authorization: "Bearer" }],
    ["a second word", { authorization: "Bearer abc def" }],
    ["a token that is no JWT", { authorization: "Bearer not.a.jwt" }],
  ])("answers 401 with a Bearer challenge for %s", async (_case, headers) => {
    const response = await h.app.inject({ method: "GET", url: "/v1/me", headers });
    expect(response.statusCode).toBe(401);
    expect(response.headers["content-type"]).toContain("application/problem+json");
    expect(response.headers["www-authenticate"]).toMatch(/^Bearer/);
  });

  it("answers 401 to a wrong issuer, a wrong audience, a foreign key and an expired token", async () => {
    const tokens = [
      await h.keys.sign({ issuer: "http://localhost:8081/realms/other" }),
      await h.keys.sign({ audience: "another-service" }),
      await h.keys.signWithOtherKey(),
      await h.keys.sign({ expiresIn: -60 }),
    ];
    for (const token of tokens) {
      const response = await h.app.inject({ method: "GET", url: "/v1/me", headers: { authorization: `Bearer ${token}` } });
      expect(response.statusCode).toBe(401);
      expect(response.headers["www-authenticate"]).toBe('Bearer error="invalid_token"');
    }
  });

  it("answers 401 to an unsigned token and to one without a subject", async () => {
    const unsigned = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from('{"sub":"x"}').toString("base64url")}.`;
    expect((await h.app.inject({ method: "GET", url: "/v1/me", headers: { authorization: `Bearer ${unsigned}` } })).statusCode).toBe(401);
    const noSubject = await call("GET", "/v1/me", { token: { sub: "" } });
    expect(noSubject).toMatchObject({ status: 401, body: { detail: "The token has no subject" } });
  });

  it("refuses a token with two organizations and reads each shape of the claim", async () => {
    expect((await call("GET", "/v1/me", { token: { organization: ["a", "b"] } })).status).toBe(401);
    expect((await call("GET", "/v1/me", { token: { organization: { a: {}, b: {} } } })).status).toBe(401);
    const shapes: [TokenOptions["organization"], string][] = [
      [{ "org-one": { id: "1" } }, "org-one"],
      [["org-two"], "org-two"],
      ["org-three", "org-three"],
    ];
    for (const [organization, alias] of shapes) {
      expect((await call("GET", "/v1/me", { token: { organization } })).body).toMatchObject({ tokenTenantId: alias });
    }
  });

  it("writes neither a good nor a broken token into the logs", async () => {
    const token = await h.keys.sign({ sub: "log-check" });
    await h.app.inject({ method: "GET", url: "/v1/me", headers: { authorization: `Bearer ${token}` } });
    await h.app.inject({ method: "GET", url: "/v1/me", headers: { authorization: "Bearer broken.token.value" } });
    const logs = h.logLines.join("");
    expect(logs).toContain("log-check");
    expect(logs).not.toContain(token);
    expect(logs).not.toContain("broken.token.value");
  });
});

describe("roles (token contract v2)", () => {
  it("answers 403 to a caller without the role", async () => {
    expect(await call("GET", "/v1/tenants", { token: { roles: ["trader"] } })).toMatchObject({ status: 403, body: { code: "forbidden" } });
  });

  it("checks the role before it looks at the body", async () => {
    const tenantId = "00000000-0000-7000-8000-0000000000ab";
    const token = { roles: ["trader"], organization: [tenantId] };
    expect((await call("POST", `/v1/tenants/${tenantId}/invites`, { token, body: { nonsense: true } })).status).toBe(403);
  });

  it("takes platform-admin from the realm roles", async () => {
    expect((await call("GET", "/v1/tenants", { token: { realmAccessRoles: ["platform-admin"] } })).status).toBe(200);
  });

  it("gives no tenant role for a realm role, for both groups at once, or for an unknown group", async () => {
    const tenantId = "00000000-0000-7000-8000-0000000000aa";
    for (const token of [
      { realmAccessRoles: ["tenant-admin"], organization: [tenantId] },
      { roles: ["tenant-admin", "trader"], organization: [tenantId] },
      { groups: ["/auditors"], organization: [tenantId] },
    ]) {
      expect((await call("POST", `/v1/tenants/${tenantId}/invites`, { token })).status).toBe(403);
    }
  });
});

describe("creating and listing tenants", () => {
  it("lets a verified user create a tenant as its tenant admin, and the platform admin list it", async () => {
    const created = await call("POST", "/v1/tenants", { token: CREATOR, body: { name: "Acme Ltd", slug: "acme" } });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      tenant: { name: "Acme Ltd", slug: "acme", status: "active", createdBy: "creator-1" },
      membership: { userId: "creator-1", role: "tenant-admin" },
    });
    expect(created.body?.["membership"].tenantId).toBe(created.body?.["tenant"].id);
    expect(created.body).not.toHaveProperty("adminInvite");
    expectContract("/v1/tenants", "post", created);

    const list = await call("GET", "/v1/tenants?limit=10", { token: PLATFORM });
    expect(list.body).toEqual({ items: [expect.objectContaining({ slug: "acme" })], nextCursor: null });
    expectContract("/v1/tenants", "get", list);
  });

  it("answers 403 email_not_verified to a token whose address is not verified, whatever its roles", async () => {
    for (const token of [{ sub: "u1" }, { sub: "u2", claims: { email_verified: "true" } }, { ...PLATFORM, claims: { email_verified: false } }]) {
      const refused = await call("POST", "/v1/tenants", { token, body: { name: "Unverified", slug: "unverified" } });
      expect(refused).toMatchObject({ status: 403, body: { code: "email_not_verified" } });
      expectContract("/v1/tenants", "post", refused);
    }
    expect((await call("POST", "/v1/tenants", { token: { ...PLATFORM, claims: VERIFIED }, body: { name: "Ops", slug: "ops" } })).status).toBe(201);
  });

  it("answers 409 problem details for a slug that is taken", async () => {
    const again = await call("POST", "/v1/tenants", { token: CREATOR, body: { name: "Other", slug: "acme" } });
    expect(again.headers["content-type"]).toContain("application/problem+json");
    expect(again).toMatchObject({
      status: 409,
      body: {
        type: "urn:chance:problem:slug-taken",
        title: "Conflict",
        status: 409,
        detail: 'The slug "acme" is already taken',
        instance: "/v1/tenants",
        code: "slug_taken",
      },
    });
    expectContract("/v1/tenants", "post", again);
  });

  it.each([
    ["a control character", "Acme\u0000Corp"],
    ["a line break", "Acme\nCorp"],
    ["half of a surrogate pair", "Acme \ud83d"],
  ])("answers 400 for a name with %s, before it reaches the store", async (_case, name) => {
    const refused = await call("POST", "/v1/tenants", { token: CREATOR, body: { name, slug: "bad-name" } });
    expect(refused).toMatchObject({ status: 400, body: { code: "validation_failed", errors: [{ field: "name" }] } });
    expectContract("/v1/tenants", "post", refused);
    expect(h.store.snapshot().tenants.some((tenant) => tenant.slug === "bad-name")).toBe(false);
  });

  it.each([
    ["/v1/tenants", { name: "Acme", slug: false }, "slug"],
    ["/v1/tenants", { name: 2026, slug: "acme-2026" }, "name"],
    ["/v1/tenants", { name: ["Acme"], slug: "acme-list" }, "name"],
    ["/v1/invites/accept", { code: 1234567890123456 }, "code"],
  ])("answers 400 for a %s body with a value of another type, and converts none", async (path, body, field) => {
    const before = h.store.snapshot().tenants.length;
    const refused = await call("POST", path, { token: CREATOR, body });
    expect(refused).toMatchObject({ status: 400, body: { code: "validation_failed", errors: [{ field }] } });
    expectContract(path, "post", refused);
    expect(h.store.snapshot().tenants).toHaveLength(before);
  });

  it("answers 400 naming every invalid field, whether the schema or the domain finds it", async () => {
    const bySchema = await call("POST", "/v1/tenants", { token: CREATOR, body: { name: "", slug: "Bad Slug", extra: 1 } });
    expect(bySchema).toMatchObject({ status: 400, body: { code: "validation_failed" } });
    expect(fieldsOf(bySchema)).toEqual(["extra", "name", "slug"]);
    expectContract("/v1/tenants", "post", bySchema);

    const missing = await call("POST", "/v1/tenants", { token: CREATOR, body: {} });
    expect(fieldsOf(missing)).toEqual(["name", "slug"]);

    // Only blanks: long enough for the schema, empty once trimmed.
    const byDomain = await call("POST", "/v1/tenants", { token: CREATOR, body: { name: "   ", slug: "blanks" } });
    expect(byDomain).toMatchObject({ status: 400, body: { errors: [{ field: "name" }] } });
  });

  it("answers malformed JSON, an unknown route and an unexpected failure as problem details", async () => {
    const malformed = await h.app.inject({
      method: "POST",
      url: "/v1/tenants",
      headers: { ...(await h.bearer(PLATFORM)), "content-type": "application/json" },
      payload: "{not json",
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json()).toMatchObject({ code: "bad_request" });

    const unknown = await h.app.inject({ method: "GET", url: "/v1/nothing-here?secret=1" });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toMatchObject({ code: "not_found", instance: "/v1/nothing-here" });

    const { tenants } = h.store.repositories;
    const list = tenants.list.bind(tenants);
    tenants.list = () => Promise.reject(new Error("disk on fire"));
    const failed = await call("GET", "/v1/tenants", { token: PLATFORM });
    tenants.list = list;
    expect(failed).toMatchObject({ status: 500, body: { code: "internal_error", detail: "The service failed to handle the request" } });
    expect(JSON.stringify(failed.body)).not.toContain("disk on fire");
    expect(h.logLines.join("")).toContain("disk on fire");
  });

  it("answers a body over the limit with 413 and one that is no JSON with 415, each with a code of its own", async () => {
    const oversized = { name: "x".repeat(17 * 1024), slug: "too-large" };
    const tooLarge = await call("POST", "/v1/tenants", { token: CREATOR, body: oversized });
    expect(tooLarge).toMatchObject({ status: 413, body: { code: "payload_too_large", type: "urn:chance:problem:payload-too-large" } });
    expect(tooLarge.headers["content-type"]).toContain("application/problem+json");
    expectContract("/v1/tenants", "post", tooLarge);
    // The token comes first: nobody without one gets a body read.
    expect((await call("POST", "/v1/tenants", { token: null, body: oversized })).status).toBe(401);

    const form = await call("POST", "/v1/tenants", { token: CREATOR, body: "name=Form&slug=form", headers: { "content-type": "application/x-www-form-urlencoded" } });
    expect(form).toMatchObject({ status: 415, body: { code: "unsupported_media_type", type: "urn:chance:problem:unsupported-media-type" } });
    expectContract("/v1/tenants", "post", form);
    expect(h.store.snapshot().tenants.some((tenant) => ["too-large", "form"].includes(tenant.slug))).toBe(false);

    // A POST that declares no body still has one parsed.
    const reactivate = await call("POST", "/v1/tenants/00000000-0000-7000-8000-0000000000fe/reactivate", { token: PLATFORM, body: { pad: "x".repeat(17 * 1024) } });
    expect(reactivate).toMatchObject({ status: 413, body: { code: "payload_too_large" } });
    expectContract("/v1/tenants/{id}/reactivate", "post", reactivate);
    const formAccept = await call("POST", "/v1/invites/accept", { token: CREATOR, body: "a=b", headers: { "content-type": "application/x-www-form-urlencoded" } });
    expect(formAccept).toMatchObject({ status: 415, body: { code: "unsupported_media_type" } });
    expectContract("/v1/invites/accept", "post", formAccept);
  });

  it("answers a method that a path does not have like an unknown path", async () => {
    const response = await h.app.inject({ method: "DELETE", url: "/v1/tenants", headers: await h.bearer(PLATFORM) });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: "not_found" });
  });

  it("pages through tenants with the cursor of the answer", async () => {
    await call("POST", "/v1/tenants", { token: CREATOR, body: { name: "Second", slug: "second" } });
    const first = await call("GET", "/v1/tenants?limit=1", { token: PLATFORM });
    expect(first.body?.["nextCursor"]).toEqual(expect.any(String));
    const second = await call("GET", `/v1/tenants?limit=1&cursor=${first.body?.["nextCursor"]}`, { token: PLATFORM });
    expect(second.body?.["items"][0].id).not.toBe(first.body?.["items"][0].id);
    expect((await call("GET", "/v1/tenants?cursor=garbage", { token: PLATFORM })).body).toMatchObject({ errors: [{ field: "cursor" }] });
    expect((await call("GET", "/v1/tenants?limit=0", { token: PLATFORM })).status).toBe(400);
  });
});

describe("suspending tenants", () => {
  it("lets only the platform admin suspend and reactivate, and a suspended tenant refuses its admin's changes", async () => {
    const created = await call("POST", "/v1/tenants", { token: { sub: "boss", claims: VERIFIED }, body: { name: "Pied Piper", slug: "pied-piper" } });
    const id = created.body?.["tenant"].id as string;
    const owner: TokenOptions = { sub: "boss", roles: ["tenant-admin"], organization: [id] };

    expect(await call("POST", `/v1/tenants/${id}/suspend`, { token: owner, body: { reason: "Mine" } })).toMatchObject({ status: 403, body: { code: "forbidden" } });
    const invite = await call("POST", `/v1/tenants/${id}/invites`, { token: owner });

    const suspended = await call("POST", `/v1/tenants/${id}/suspend`, { token: PLATFORM, body: { reason: "Spam" } });
    expect(suspended).toMatchObject({ status: 200, body: { id, status: "suspended", statusVersion: 1, suspendedReason: "Spam" } });
    expectContract("/v1/tenants/{id}/suspend", "post", suspended);

    const refused = await call("POST", `/v1/tenants/${id}/invites`, { token: owner });
    expect(refused).toMatchObject({ status: 403, body: { code: "tenant_suspended" } });
    expectContract("/v1/tenants/{id}/invites", "post", refused);
    expect((await call("GET", `/v1/tenants/${id}/members`, { token: owner })).status).toBe(200);
    const join = await accept(invite.body?.["code"], { sub: "newcomer" });
    expect(join).toMatchObject({ status: 403, body: { code: "tenant_suspended", detail: expect.stringMatching(/takes no new members/) } });
    expect(join.body?.["detail"]).not.toMatch(/can be read/);
    expectContract("/v1/invites/accept", "post", join);

    const reactivated = await call("POST", `/v1/tenants/${id}/reactivate`, { token: PLATFORM });
    expect(reactivated).toMatchObject({ status: 200, body: { status: "active", statusVersion: 2, suspendedAt: null, suspendedReason: null } });
    expectContract("/v1/tenants/{id}/reactivate", "post", reactivated);
    expect((await call("POST", `/v1/tenants/${id}/invites`, { token: owner })).status).toBe(201);
  });

  it("lists tenants with their member count, filtered by status, and members filtered by role", async () => {
    const created = await call("POST", "/v1/tenants", { token: { sub: "lister", claims: VERIFIED }, body: { name: "Massive Dynamic", slug: "massive" } });
    const id = created.body?.["tenant"].id as string;
    await call("POST", `/v1/tenants/${id}/suspend`, { token: PLATFORM, body: { reason: "Checked" } });

    const suspended = await call("GET", "/v1/tenants?status=suspended&limit=100", { token: PLATFORM });
    expect(suspended.body?.["items"]).toContainEqual(expect.objectContaining({ id, status: "suspended", memberCount: 1, createdBy: "lister" }));
    expect((suspended.body?.["items"] as { status: string }[]).every((item) => item.status === "suspended")).toBe(true);
    expectContract("/v1/tenants", "get", suspended);
    expect(fieldsOf(await call("GET", "/v1/tenants?status=gone", { token: PLATFORM }))).toEqual(["status"]);

    const owner: TokenOptions = { sub: "lister", roles: ["tenant-admin"], organization: [id] };
    const admins = await call("GET", `/v1/tenants/${id}/members?role=tenant-admin&limit=2`, { token: owner });
    expect(admins.body).toEqual({ items: [{ userId: "lister", role: "tenant-admin", joinedAt: expect.any(String) }], nextCursor: null });
    expectContract("/v1/tenants/{id}/members", "get", admins);
    expect((await call("GET", `/v1/tenants/${id}/members?role=trader`, { token: owner })).body).toEqual({ items: [], nextCursor: null });
    expect((await call("GET", "/v1/me", { token: owner })).body).toMatchObject({ tenantStatus: "suspended" });
  });

  it("answers 400 for a missing or empty reason and 404 for an unknown tenant", async () => {
    const unknown = "00000000-0000-7000-8000-0000000000fe";
    expect(fieldsOf(await call("POST", `/v1/tenants/${unknown}/suspend`, { token: PLATFORM, body: {} }))).toEqual(["reason"]);
    expect((await call("POST", `/v1/tenants/${unknown}/suspend`, { token: PLATFORM, body: { reason: "" } })).status).toBe(400);
    const missing = await call("POST", `/v1/tenants/${unknown}/suspend`, { token: PLATFORM, body: { reason: "Spam" } });
    expect(missing).toMatchObject({ status: 404, body: { code: "tenant_not_found" } });
    expectContract("/v1/tenants/{id}/suspend", "post", missing);
    expect((await call("POST", `/v1/tenants/${unknown}/reactivate`, { token: PLATFORM })).status).toBe(404);
  });
});

describe("limits on creating tenants", () => {
  let limited: Harness;
  const post = async (sub: string, slug: string) => {
    const auth = await limited.bearer({ sub, claims: VERIFIED });
    const response = await limited.app.inject({ method: "POST", url: "/v1/tenants", headers: auth, payload: { name: slug, slug } });
    return { status: response.statusCode, headers: response.headers, body: JSON.parse(response.body) as Record<string, any> };
  };

  afterEach(async () => {
    await limited.app.close();
  });

  it("answers 409 tenant_limit_reached with the limit once a user has created that many", async () => {
    limited = await createHarness({ perUserMax: 1, perHourMax: 100, open: true });
    expect((await post("u1", "first")).status).toBe(201);

    const refused = await post("u1", "second");
    expect(refused).toMatchObject({ status: 409, body: { code: "tenant_limit_reached", limit: 1 } });
    expect(responseErrors("/v1/tenants", "post", refused.status, refused.body)).toEqual([]);
  });

  it("answers 429 tenant_creation_busy with Retry-After once the hour's cap is reached", async () => {
    limited = await createHarness({ perUserMax: 5, perHourMax: 1, open: true });
    expect((await post("u1", "first")).status).toBe(201);
    limited.clock.advanceMs(15 * 60_000);

    const refused = await post("u2", "second");
    expect(refused).toMatchObject({ status: 429, headers: { "retry-after": "2700" }, body: { code: "tenant_creation_busy" } });
    expect(responseErrors("/v1/tenants", "post", refused.status, refused.body)).toEqual([]);
  });

  it("answers 503 tenant_creation_paused with Retry-After while creation is closed", async () => {
    limited = await createHarness({ perUserMax: 5, perHourMax: 100, open: false });

    const refused = await post("u1", "first");
    expect(refused).toMatchObject({ status: 503, headers: { "retry-after": "300" }, body: { code: "tenant_creation_paused" } });
    expect(responseErrors("/v1/tenants", "post", refused.status, refused.body)).toEqual([]);
  });
});

describe("an id in a path", () => {
  it("is refused with 400 in the form urn:uuid, which PostgreSQL does not read", async () => {
    const own = await createHarness();
    const { tenant } = await own.useCases.createTenant.execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller("founder") });
    const invite = await own.useCases.createInvite.execute({ tenantId: tenant.id, role: "trader", maxUses: 1, expiresInHours: 1, caller: caller("founder") });
    const admin = await own.bearer({ sub: "founder", roles: ["tenant-admin"], organization: [tenant.id] });
    const platform = await own.bearer({ sub: "platform-1", roles: ["platform-admin"] });
    const send = (method: "POST" | "DELETE", url: string, headers: Record<string, string>, payload?: object) =>
      own.app.inject({ method, url, headers, ...(payload && { payload }) });

    const answers = [
      await send("DELETE", `/v1/tenants/${tenant.id}/invites/urn:uuid:${invite.id}`, admin),
      await send("POST", `/v1/tenants/urn:uuid:${tenant.id}/suspend`, platform, { reason: "because" }),
      await send("POST", `/v1/tenants/urn:uuid:${tenant.id}/reactivate`, platform),
    ];
    const upperCase = await send("DELETE", `/v1/tenants/${tenant.id}/invites/${invite.id.toUpperCase()}`, admin);
    await own.app.close();

    expect(answers.map((answer) => [answer.statusCode, answer.json<{ code: string }>().code])).toEqual(answers.map(() => [400, "validation_failed"]));
    expect(upperCase.statusCode).toBe(204);
  });
});

describe("the limit on invites", () => {
  it("answers 429 invite_creation_busy with Retry-After once the organization's hour is used up", async () => {
    const own = await createHarness();
    const { tenant } = await own.useCases.createTenant.execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller("founder") });
    const headers = await own.bearer({ sub: "founder", roles: ["tenant-admin"], organization: [tenant.id] });
    const create = () => own.app.inject({ method: "POST", url: `/v1/tenants/${tenant.id}/invites`, headers });
    for (let n = 0; n < TEST_INVITES; n += 1) expect((await create()).statusCode).toBe(201);

    const refused = await create();
    await own.app.close();

    expect(refused.statusCode).toBe(429);
    expect(refused.headers["retry-after"]).toBe("3600");
    expect(refused.json()).toMatchObject({ code: "invite_creation_busy" });
    expect(responseErrors("/v1/tenants/{id}/invites", "post", 429, refused.json())).toEqual([]);
  });
});

describe("the limit on role changes", () => {
  it("answers 429 role_change_busy with Retry-After once the organization's day is used up", async () => {
    const own = await createHarness();
    const { tenant } = await own.useCases.createTenant.execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller("founder") });
    const invite = await own.useCases.createInvite.execute({ tenantId: tenant.id, role: "trader", maxUses: 1, expiresInHours: 1, caller: caller("founder") });
    await own.useCases.acceptInvite.execute({ code: invite.code, caller: caller("member") });
    const headers = await own.bearer({ sub: "founder", roles: ["tenant-admin"], organization: [tenant.id] });
    const change = (n: number) =>
      own.app.inject({ method: "PUT", url: `/v1/tenants/${tenant.id}/members/member/role`, headers, payload: { role: n % 2 === 0 ? "tenant-admin" : "trader" } });
    for (let n = 0; n < TEST_ROLE_CHANGES; n += 1) expect((await change(n)).statusCode).toBe(200);

    const refused = await change(TEST_ROLE_CHANGES);
    await own.app.close();

    expect(refused.statusCode).toBe(429);
    expect(refused.headers["retry-after"]).toBe("86400");
    expect(refused.json()).toMatchObject({ code: "role_change_busy" });
    expect(responseErrors("/v1/tenants/{id}/members/{userId}/role", "put", 429, refused.json())).toEqual([]);
  });
});

describe("a tenant's own endpoints", () => {
  let tenantId = "";
  const admin = (): TokenOptions => ({ sub: "founder", roles: ["tenant-admin"], organization: [tenantId] });

  beforeAll(async () => {
    const created = await call("POST", "/v1/tenants", { token: { sub: "founder", claims: VERIFIED }, body: { name: "Globex", slug: "globex" } });
    tenantId = created.body?.["tenant"].id;
  });

  it("makes the creator its tenant admin, and /v1/me says the token is behind", async () => {
    const stale = await call("GET", "/v1/me", { token: { sub: "founder" } });
    expect(stale.body).toEqual({ userId: "founder", tenantId, role: "tenant-admin", tenantStatus: "active", tokenTenantId: null, tokenNeedsRefresh: true, identityPending: true });
    expectContract("/v1/me", "get", stale);

    const renewed = await call("GET", "/v1/me", { token: admin() });
    expect(renewed.body).toMatchObject({ tokenTenantId: tenantId, tokenNeedsRefresh: false });
  });

  it("creates an invite with the defaults, with explicit values, and refuses bad values", async () => {
    const plain = await call("POST", `/v1/tenants/${tenantId}/invites`, { token: admin() });
    expect(plain).toMatchObject({ status: 201, body: { role: "trader", maxUses: 1 } });
    expect(new Date(plain.body?.["expiresAt"]).getTime() - h.clock.now().getTime()).toBe(168 * 3_600_000);
    expectContract("/v1/tenants/{id}/invites", "post", plain);

    const explicit = await call("POST", `/v1/tenants/${tenantId}/invites`, { token: admin(), body: { role: "tenant-admin", maxUses: 3, expiresInHours: 2 } });
    expect(explicit.body).toMatchObject({ role: "tenant-admin", maxUses: 3 });

    const invalid = await call("POST", `/v1/tenants/${tenantId}/invites`, { token: admin(), body: { maxUses: 101, role: "owner" } });
    expect(invalid.status).toBe(400);
    expect(fieldsOf(invalid)).toEqual(["maxUses", "role"]);
  });

  it("lists the open invites in pages, without any code, and revokes one by its id", async () => {
    const created = await call("POST", "/v1/tenants", { token: { sub: "owner", claims: VERIFIED }, body: { name: "Aviato", slug: "aviato" } });
    const id = created.body?.["tenant"].id as string;
    const owner: TokenOptions = { sub: "owner", roles: ["tenant-admin"], organization: [id] };
    const invites = `/v1/tenants/${id}/invites`;
    const issued: Record<string, any>[] = [];
    for (const body of [{ maxUses: 3 }, { role: "tenant-admin", expiresInHours: 2 }, {}]) {
      h.clock.tick();
      issued.push((await call("POST", invites, { token: owner, body })).body ?? {});
    }
    const [first, second, third] = issued;
    await accept(first?.["code"], { sub: "aviato-1" });
    await accept(third?.["code"], { sub: "aviato-2" });

    const page = await call("GET", `${invites}?limit=1`, { token: owner });
    expect(page).toMatchObject({ status: 200, body: { items: [{ id: first?.["id"], role: "trader", usesLeft: 2, createdBy: "owner" }], nextCursor: expect.any(String) } });
    expectContract("/v1/tenants/{id}/invites", "get", page);
    const rest = await call("GET", `${invites}?cursor=${page.body?.["nextCursor"]}`, { token: owner });
    // The third one is used up.
    expect(rest.body).toEqual({
      items: [{ id: second?.["id"], role: "tenant-admin", usesLeft: 1, expiresAt: second?.["expiresAt"], createdBy: "owner", createdAt: expect.any(String) }],
      nextCursor: null,
    });

    const revoked = await call("DELETE", `${invites}/${first?.["id"]}`, { token: owner });
    expect(revoked).toMatchObject({ status: 204, body: null });
    expectContract("/v1/tenants/{id}/invites/{inviteId}", "delete", revoked);
    expect(await accept(first?.["code"], { sub: "aviato-3" })).toMatchObject({ status: 404, body: { code: "invite_not_found" } });
    // Gone already, or never there: the same answer.
    expect((await call("DELETE", `${invites}/${first?.["id"]}`, { token: owner })).status).toBe(204);
    expect((await call("GET", invites, { token: owner })).body?.["items"].map((item: { id: string }) => item.id)).toEqual([second?.["id"]]);

    const malformed = await call("DELETE", `${invites}/not-a-uuid`, { token: owner });
    expect(malformed).toMatchObject({ status: 400, body: { code: "validation_failed", errors: [{ field: "inviteId" }] } });
    expectContract("/v1/tenants/{id}/invites/{inviteId}", "delete", malformed);
  });

  it("answers 404, never 403, for another tenant's id, and 403 for the own one without the role", async () => {
    const other = await call("POST", "/v1/tenants", { token: CREATOR, body: { name: "Initech", slug: "initech" } });
    const response = await call("POST", `/v1/tenants/${other.body?.["tenant"].id}/invites`, { token: admin() });
    expect(response).toMatchObject({ status: 404, body: { code: "not_found", title: "Not Found" } });
    // A platform admin belongs to no tenant.
    expect((await call("POST", `/v1/tenants/${tenantId}/invites`, { token: PLATFORM })).status).toBe(404);
    // The id compares without case.
    expect((await call("POST", `/v1/tenants/${tenantId.toUpperCase()}/invites`, { token: admin() })).status).toBe(201);
    expect((await call("POST", `/v1/tenants/${tenantId}/invites`, { token: { sub: "t", roles: ["trader"], organization: [tenantId] } })).status).toBe(403);
    expect((await call("POST", `/v1/tenants/${tenantId}/invites`, { token: null })).status).toBe(401);
    expect((await call("POST", "/v1/tenants/not-a-uuid/invites", { token: admin() })).status).toBe(404);
  });

  it("answers the accept endpoint's 404, 400, 401 and 410", async () => {
    const unknown = await accept("this-code-was-never-issued", { sub: "u" });
    expect(unknown).toMatchObject({ status: 404, body: { code: "invite_not_found", instance: "/v1/invites/accept" } });
    expectContract("/v1/invites/accept", "post", unknown);
    for (const code of [undefined, null, "", "x".repeat(15), "x".repeat(129)]) {
      const refused = await accept(code, { sub: "u" });
      expect(refused, String(code)).toMatchObject({ status: 400, body: { code: "validation_failed", errors: [{ field: "code" }] } });
      expectContract("/v1/invites/accept", "post", refused);
    }
    const extra = await call("POST", "/v1/invites/accept", { token: { sub: "u" }, body: { code: "x".repeat(16), role: "tenant-admin" } });
    expect(extra).toMatchObject({ status: 400, body: { errors: [{ field: "role" }] } });
    expect((await call("POST", "/v1/invites/accept", { token: { sub: "u" } })).status).toBe(400);
    expect((await call("POST", "/v1/invites/accept", { token: null, body: { code: "x".repeat(16) } })).status).toBe(401);

    const single = await call("POST", `/v1/tenants/${tenantId}/invites`, { token: admin() });
    const joined = await accept(single.body?.["code"], { sub: "one" });
    expect(joined).toMatchObject({ status: 200, body: { tenantId, role: "trader" } });
    expectContract("/v1/invites/accept", "post", joined);
    const usedUp = await accept(single.body?.["code"], { sub: "two" });
    expect(usedUp).toMatchObject({ status: 410, body: { code: "invite_used_up" } });
    expectContract("/v1/invites/accept", "post", usedUp);
  });

  it("takes no code in the path", async () => {
    const invite = await call("POST", `/v1/tenants/${tenantId}/invites`, { token: admin() });

    const inPath = await call("POST", `/v1/invites/${invite.body?.["code"]}/accept`, { token: { sub: "path-1" } });

    expect(inPath).toMatchObject({ status: 404, body: { code: "not_found" } });
  });

  it("lets a member of one tenant join another, and answers a repeat the same", async () => {
    const other = await call("POST", "/v1/tenants", { token: CREATOR, body: { name: "Umbrella", slug: "umbrella" } });
    const otherId = other.body?.["tenant"].id as string;
    const invite = await call("POST", `/v1/tenants/${otherId}/invites`, {
      token: { sub: "creator-1", roles: ["tenant-admin"], organization: [otherId] },
      body: { role: "tenant-admin" },
    });
    const code = invite.body?.["code"] as string;

    const joined = await accept(code, { sub: "founder", roles: ["tenant-admin"], organization: [tenantId] });
    expect(joined.body).toEqual({ tenantId: other.body?.["tenant"].id, role: "tenant-admin" });
    expect((await accept(code, { sub: "founder" })).body).toEqual(joined.body);
  });

  it("lists the members and changes a role, answering with the whole membership", async () => {
    const invite = await call("POST", `/v1/tenants/${tenantId}/invites`, { token: admin() });
    await accept(invite.body?.["code"], { sub: "member-a" });
    const members = `/v1/tenants/${tenantId}/members`;

    const listed = await call("GET", members, { token: admin() });
    expect(listed.status).toBe(200);
    expect(listed.body?.["items"]).toContainEqual({ userId: "member-a", role: "trader", joinedAt: expect.any(String) });
    expectContract("/v1/tenants/{id}/members", "get", listed);

    const promoted = await call("PUT", `${members}/member-a/role`, { token: admin(), body: { role: "tenant-admin" } });
    expect(promoted).toMatchObject({ status: 200, body: { tenantId, userId: "member-a", role: "tenant-admin" } });
    expectContract("/v1/tenants/{id}/members/{userId}/role", "put", promoted);

    const back = await call("PUT", `${members}/member-a/role`, { token: admin(), body: { role: "trader" } });
    expect(back.body).toMatchObject({ role: "trader" });
    expect(Date.parse(back.body?.["updatedAt"])).toBeGreaterThanOrEqual(Date.parse(back.body?.["joinedAt"]));
  });

  it("answers 404 for someone who is not a member, 409 for the last admin and 400 for a bad role or user id", async () => {
    const roleOf = (userId: string, body: unknown) => call("PUT", `/v1/tenants/${tenantId}/members/${userId}/role`, { token: admin(), body });

    expect(await roleOf("nobody", { role: "trader" })).toMatchObject({ status: 404, body: { code: "member_not_found" } });
    const last = await roleOf("founder", { role: "trader" });
    expect(last).toMatchObject({ status: 409, body: { code: "last_admin" } });
    expectContract("/v1/tenants/{id}/members/{userId}/role", "put", last);

    expect(fieldsOf(await roleOf("member-a", { role: "owner" }))).toEqual(["role"]);
    expect((await roleOf("member-a", {})).status).toBe(400);
    expect((await roleOf("%07", { role: "trader" })).status).toBe(400);
  });

  it("answers 400, never a database error, for a user id in the path that no user can have", async () => {
    const roleOf = (userId: string) => call("PUT", `/v1/tenants/${tenantId}/members/${userId}/role`, { token: admin(), body: { role: "trader" } });

    for (const userId of ["%00", "a%0Ab", "x".repeat(256), encodeURIComponent("😀".repeat(256))]) {
      const answer = await roleOf(userId);
      expect(answer, userId.slice(0, 12)).toMatchObject({ status: 400, body: { code: "validation_failed" } });
    }
    // The longest id there can be still reaches the use case, also with every character percent-encoded.
    expect((await roleOf("x".repeat(255))).body).toMatchObject({ code: "member_not_found" });
    expect((await roleOf(encodeURIComponent("😀".repeat(255)))).body).toMatchObject({ code: "member_not_found" });
  });

  it("answers a path parameter far over the limit, and a URL that does not decode, as problem details", async () => {
    const tooLong = await call("PUT", `/v1/tenants/${tenantId}/members/${"x".repeat(5000)}/role`, { token: admin(), body: { role: "trader" } });
    expect(tooLong.headers["content-type"]).toContain("application/problem+json");
    expect(tooLong).toMatchObject({ status: 414, body: { code: "uri_too_long", detail: "A path parameter is too long" } });

    const undecodable = await call("GET", `/v1/tenants/${tenantId}/members/%E0%A4%A`, { token: admin() });
    expect(undecodable.headers["content-type"]).toContain("application/problem+json");
    expect(undecodable).toMatchObject({ status: 400, body: { code: "bad_request", detail: "The request URL is invalid" } });
  });

  it("answers 404, never 403, on the members of another tenant", async () => {
    const other = await call("POST", "/v1/tenants", { token: CREATOR, body: { name: "Hooli", slug: "hooli" } });
    const otherId = other.body?.["tenant"].id as string;
    const trader: TokenOptions = { sub: "member-a", roles: ["trader"], organization: [tenantId] };

    expect((await call("GET", `/v1/tenants/${otherId}/members`, { token: admin() })).status).toBe(404);
    expect((await call("PUT", `/v1/tenants/${otherId}/members/founder/role`, { token: admin(), body: { role: "trader" } })).status).toBe(404);
    expect((await call("GET", `/v1/tenants/${tenantId}/members`, { token: trader })).status).toBe(403);
    expect((await call("PUT", `/v1/tenants/${tenantId}/members/member-a/role`, { token: trader, body: { role: "tenant-admin" } })).status).toBe(403);
  });

  it("answers 403 to an admin demoted after the token was issued, while the admin who did it carries on", async () => {
    const invite = await call("POST", `/v1/tenants/${tenantId}/invites`, { token: admin(), body: { role: "tenant-admin" } });
    await accept(invite.body?.["code"], { sub: "demoted" });
    const members = `/v1/tenants/${tenantId}/members`;
    // Still says tenant-admin: issued before the demotion and not renewed yet.
    const stale: TokenOptions = { sub: "demoted", roles: ["tenant-admin"], organization: [tenantId] };
    expect((await call("GET", members, { token: stale })).status).toBe(200);
    expect((await call("PUT", `${members}/demoted/role`, { token: admin(), body: { role: "trader" } })).body).toMatchObject({ role: "trader" });

    const backUp = await call("PUT", `${members}/demoted/role`, { token: stale, body: { role: "tenant-admin" } });
    expect(backUp).toMatchObject({ status: 403, body: { code: "forbidden", type: "urn:chance:problem:forbidden", detail: "The tenant-admin role is required" } });
    expectContract("/v1/tenants/{id}/members/{userId}/role", "put", backUp);
    const otherDown = await call("PUT", `${members}/founder/role`, { token: stale, body: { role: "trader" } });
    expect(otherDown).toMatchObject({ status: 403, body: { code: "forbidden" } });
    const newInvite = await call("POST", `/v1/tenants/${tenantId}/invites`, { token: stale, body: { role: "tenant-admin" } });
    expect(newInvite).toMatchObject({ status: 403, body: { code: "forbidden" } });
    expectContract("/v1/tenants/{id}/invites", "post", newInvite);
    const listed = await call("GET", members, { token: stale });
    expect(listed).toMatchObject({ status: 403, body: { code: "forbidden" } });
    expectContract("/v1/tenants/{id}/members", "get", listed);

    expect(h.store.snapshot().memberships.filter((row) => row.tenantId === tenantId && ["demoted", "founder"].includes(row.userId))).toEqual([
      expect.objectContaining({ userId: "founder", role: "tenant-admin" }),
      expect.objectContaining({ userId: "demoted", role: "trader" }),
    ]);
    expect((await call("GET", members, { token: admin() })).status).toBe(200);
    expect((await call("POST", `/v1/tenants/${tenantId}/invites`, { token: admin() })).status).toBe(201);
  });

  it("answers 403 to a token that names the tenant-admin role for someone who is no member", async () => {
    const outsider: TokenOptions = { sub: "never-joined", roles: ["tenant-admin"], organization: [tenantId] };

    for (const answer of [
      await call("GET", `/v1/tenants/${tenantId}/members`, { token: outsider }),
      await call("POST", `/v1/tenants/${tenantId}/invites`, { token: outsider }),
      await call("PUT", `/v1/tenants/${tenantId}/members/founder/role`, { token: outsider, body: { role: "trader" } }),
    ]) {
      expect(answer).toMatchObject({ status: 403, body: { code: "forbidden" } });
    }
  });
});

describe("crafted cursors", () => {
  const forged = (content: unknown) => Buffer.from(JSON.stringify(content), "utf8").toString("base64url");
  const at = "2026-11-01T10:00:00.000Z";

  it.each([
    ["a key that is no tenant id", { a: at, k: "acme" }],
    ["a key with a quote", { a: at, k: "' OR 1=1 --" }],
    ["a time that is no time", { a: "now", k: "00000000-0000-7000-8000-000000000001" }],
  ])("answers 400 on the tenant list for %s", async (_case, content) => {
    const answer = await call("GET", `/v1/tenants?cursor=${forged(content)}`, { token: PLATFORM });
    expect(answer).toMatchObject({ status: 400, body: { errors: [{ field: "cursor" }] } });
  });

  it("answers 400 on the member list for a key that no user id can be", async () => {
    const created = await call("POST", "/v1/tenants", { token: CREATOR, body: { name: "Cursors", slug: "cursors" } });
    const tenantId = created.body?.["tenant"].id as string;
    const admin: TokenOptions = { sub: "creator-1", roles: ["tenant-admin"], organization: [tenantId] };

    for (const key of ["", "nul\u0000", "x".repeat(256)]) {
      const answer = await call("GET", `/v1/tenants/${tenantId}/members?cursor=${forged({ a: at, k: key })}`, { token: admin });
      expect(answer, JSON.stringify(key).slice(0, 12)).toMatchObject({ status: 400, body: { errors: [{ field: "cursor" }] } });
    }
  });
});

describe("identity sync", () => {
  /** Runs the worker until nothing is due; what fails stays queued for later. */
  async function drain(): Promise<void> {
    while ((await h.identitySync.runOnce()).claimed > 0);
  }

  afterEach(() => {
    h.identity.available = true;
  });

  it("keeps answering while the identity provider is down, and /v1/me shows when it has caught up", async () => {
    h.identity.available = false;
    const created = await call("POST", "/v1/tenants", { token: { sub: "art", claims: VERIFIED }, body: { name: "Vandelay", slug: "vandelay" } });
    expect(created.status).toBe(201);
    const tenantId = created.body?.["tenant"].id as string;

    await drain();
    expect((await call("GET", "/v1/me", { token: { sub: "art" } })).body).toMatchObject({ tenantId, identityPending: true });
    expect(h.identity.organizations.has(tenantId)).toBe(false);

    h.identity.available = true;
    // Past every retry wait.
    h.clock.advanceMs(300_000);
    await drain();

    const me = await call("GET", "/v1/me", { token: { sub: "art" } });
    expect(me.body).toMatchObject({ tenantId, identityPending: false });
    expectContract("/v1/me", "get", me);
    expect(h.identity.roleOf(tenantId, "art")).toBe("tenant-admin");
  });
});

describe("correlation", () => {
  it("answers with the caller's correlation id and carries it in the event all the way to the broker", async () => {
    const created = await call("POST", "/v1/tenants", { token: CREATOR, body: { name: "Correlated", slug: "correlated" }, headers: { "x-correlation-id": "trace-abc.123" } });
    expect(created.headers["x-correlation-id"]).toBe("trace-abc.123");
    const tenantId = created.body?.["tenant"].id as string;

    await h.relay.runOnce();
    const message = h.publisher.published.find((published) => published.subject === `chance.tenants.TenantCreated.${tenantId}`);
    expect(message?.event).toMatchObject({ correlationid: "trace-abc.123", tenantid: tenantId });
    expect(message?.event.causationid).toMatch(/^[0-9a-f-]{36}$/);
    expect(message?.messageId).toBe(message?.event.id);
  });

  it("makes a UUIDv7 when none is sent or the one sent is not acceptable", async () => {
    const uuidv7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    expect((await call("GET", "/v1/me")).headers["x-correlation-id"]).toMatch(uuidv7);
    for (const sent of ["with spaces", "x".repeat(129), "semi;colon"]) {
      expect((await call("GET", "/v1/me", { headers: { "x-correlation-id": sent } })).headers["x-correlation-id"]).toMatch(uuidv7);
    }
  });

  it("binds the correlation id, the user and the tenant to the request's log lines", async () => {
    await call("GET", "/v1/me", { token: { sub: "log-user", organization: ["log-tenant"] }, headers: { "x-correlation-id": "log-corr-1" } });
    const lines = h.logLines
      .join("")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toContainEqual(expect.objectContaining({ correlationId: "log-corr-1", userId: "log-user", tenantId: "log-tenant" }));
  });
});

describe("health", () => {
  it("answers the three probes without a token", async () => {
    for (const probe of ["startup", "ready", "live"]) {
      const response = await h.app.inject({ method: "GET", url: `/health/${probe}` });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ status: "up" });
    }
  });

  it("is not ready when the store does not answer, and still alive", async () => {
    const ping = h.store.ping.bind(h.store);
    h.store.ping = () => Promise.reject(new Error("db down"));
    const ready = await h.app.inject({ method: "GET", url: "/health/ready" });
    const live = await h.app.inject({ method: "GET", url: "/health/live" });
    h.store.ping = ping;

    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toMatchObject({ code: "not_ready" });
    expect(live.statusCode).toBe(200);
  });

  it("is not ready while draining, without asking the store, and still serves requests and stays alive", async () => {
    const ping = h.store.ping.bind(h.store);
    let pinged = false;
    h.store.ping = () => {
      pinged = true;
      return ping();
    };
    h.setDraining(true);
    try {
      const ready = await h.app.inject({ method: "GET", url: "/health/ready" });
      expect(ready.statusCode).toBe(503);
      expect(ready.headers["content-type"]).toContain("application/problem+json");
      expect(ready.json()).toMatchObject({ code: "shutting_down" });
      expect(pinged).toBe(false);

      expect((await h.app.inject({ method: "GET", url: "/health/live" })).statusCode).toBe(200);
      expect((await call("GET", "/v1/me", { token: { sub: "late-caller" } })).status).toBe(200);
    } finally {
      h.setDraining(false);
      h.store.ping = ping;
    }
  });

  it("is ready again when the drain flag is off", async () => {
    h.setDraining(true);
    h.setDraining(false);
    expect((await h.app.inject({ method: "GET", url: "/health/ready" })).statusCode).toBe(200);
  });
});

describe("an organization with its share of the requests in progress", () => {
  it("is answered 429, while other organizations and users without one are served", async () => {
    const small = await createHarness(TEST_LIMITS, { load: { maxInFlight: 3, maxInFlightPerTenant: 1 } });
    const me = async (organization?: string) =>
      small.app.inject({ method: "GET", url: "/v1/me", headers: await small.bearer({ sub: "ana", ...(organization === undefined ? {} : { organization: [organization] }) }) });
    const pending = small.store.isIdentitySyncPending.bind(small.store);
    let finish: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => {
      small.store.isIdentitySyncPending = async (key) => {
        small.store.isIdentitySyncPending = pending;
        resolve();
        await new Promise<void>((end) => (finish = end));
        return pending(key);
      };
    });
    const running = me("acme");
    await reached;
    try {
      const refused = await me("acme");
      expect(refused.statusCode).toBe(429);
      expect(refused.headers["retry-after"]).toBe("2");
      expect(refused.json()).toMatchObject({ code: "tenant_busy" });
      expect(responseErrors("/v1/me", "get", 429, refused.json())).toEqual([]);
      expect((await me("globex")).statusCode).toBe(200);
      expect((await me()).statusCode).toBe(200);
    } finally {
      finish();
      expect((await running).statusCode).toBe(200);
      await small.app.close();
    }
  });
});
