import type { FastifyReply, FastifyRequest } from "fastify";
import { beforeAll, describe, expect, it } from "vitest";
import { authenticate } from "../../src/web/auth.js";
import type { AuthContext, AuthOptions } from "../../src/web/auth.js";
import { HttpError } from "../../src/web/problems.js";
import { AUDIENCE, ISSUER, createTestKeys } from "../support/tokens.js";
import type { TokenOptions } from "../support/tokens.js";

// Token contract v2, the cases every service checks the same way: one organization per token; the tenant role is that
// organization's group "/trader" or "/tenant-admin"; platform-admin is a realm role; a tenant role among the realm
// roles counts for nothing. The hook runs on a stand-in request, without a server.

let keys: Awaited<ReturnType<typeof createTestKeys>>;
beforeAll(async () => {
  keys = await createTestKeys();
});

const ALIAS = "acme";

/** The caller the hook puts on the request, or the HttpError it throws. */
async function verify(token: TokenOptions, claimPaths: Partial<Pick<AuthOptions, "rolesClaim" | "tenantClaim">> = {}): Promise<AuthContext | HttpError> {
  const hook = authenticate({ issuer: ISSUER, audience: AUDIENCE, getKey: keys.getKey, rolesClaim: "realm_access.roles", tenantClaim: "organization", ...claimPaths });
  const log: Record<string, unknown> = { info: () => undefined, warn: () => undefined };
  log["child"] = () => log;
  const request = { headers: { authorization: `Bearer ${await keys.sign(token)}` }, log, auth: null } as unknown as FastifyRequest;
  try {
    await hook(request, { log } as unknown as FastifyReply);
  } catch (error) {
    if (error instanceof HttpError) return error;
    throw error;
  }
  if (request.auth === null) throw new Error("The hook put no caller on the request");
  return request.auth;
}

async function callerOf(token: TokenOptions): Promise<AuthContext> {
  const verified = await verify(token);
  if (verified instanceof HttpError) throw verified;
  return verified;
}

const groups = (...names: unknown[]) => ({ [ALIAS]: { groups: names } });

describe("the tenant role is the group of the token's one organization", () => {
  it.each<[string, Record<string, unknown>, string[]]>([
    ["/trader", groups("/trader"), ["trader"]],
    ["/tenant-admin", groups("/tenant-admin"), ["tenant-admin"]],
    ["both groups, which name no role", groups("/trader", "/tenant-admin"), []],
    ["one group twice", groups("/trader", "/trader"), ["trader"]],
    ["other groups next to a role group", groups("/staff", "/other/tenant-admin", "trader", "/trader"), ["trader"]],
    ["no groups key", { [ALIAS]: { id: "1" } }, []],
    ["no groups", groups(), []],
    ["groups that are no list", { [ALIAS]: { groups: "/trader" } }, []],
    ["an entry that is no object", { [ALIAS]: "/trader" }, []],
    ["groups of other types", groups(1, null, { path: "/trader" }), []],
    ["names without the slash", groups("trader", "tenant-admin"), []],
    ["a group named /platform-admin", groups("/platform-admin"), []],
  ])("%s", async (_case, organization, roles) => {
    await expect(callerOf({ organization })).resolves.toMatchObject({ roles, tenantId: ALIAS });
  });

  it("reads the claims at the paths it is given", async () => {
    const caller = await verify({ claims: { roles: ["platform-admin", "trader"], orgs: groups("/tenant-admin") } }, { rolesClaim: "roles", tenantClaim: "orgs" });
    expect(caller).toMatchObject({ roles: ["platform-admin", "tenant-admin"], tenantId: ALIAS });
  });
});

describe("the realm roles", () => {
  it.each(["trader", "tenant-admin"])("give no %s role, with or without an organization", async (role) => {
    await expect(callerOf({ realmAccessRoles: [role], organization: groups() })).resolves.toMatchObject({ roles: [] });
    await expect(callerOf({ realmAccessRoles: [role] })).resolves.toMatchObject({ roles: [], tenantId: null });
  });

  it("cannot stand in for the group: the group's role is the one that counts", async () => {
    await expect(callerOf({ realmAccessRoles: ["tenant-admin"], organization: groups("/trader") })).resolves.toMatchObject({ roles: ["trader"] });
  });

  it("carry platform-admin, next to the group's role and without any organization", async () => {
    await expect(callerOf({ realmAccessRoles: ["platform-admin", "trader"], organization: groups("/tenant-admin") })).resolves.toMatchObject({
      roles: ["platform-admin", "tenant-admin"],
    });
    await expect(callerOf({ realmAccessRoles: ["platform-admin"] })).resolves.toMatchObject({ roles: ["platform-admin"], tenantId: null });
  });
});

describe("the organization claim", () => {
  it("refuses a token of two organizations with 401, whatever their groups", async () => {
    for (const organization of [{ a: { groups: ["/trader"] }, b: { groups: [] } }, { a: { groups: ["/trader"] }, b: { groups: ["/tenant-admin"] } }, ["a", "b"]]) {
      await expect(verify({ organization }), JSON.stringify(organization)).resolves.toMatchObject({
        status: 401,
        code: "unauthorized",
        message: "The token belongs to more than one organization",
      });
    }
  });

  it("accepts a token of no organization: no tenant and no tenant role", async () => {
    await expect(callerOf({})).resolves.toEqual({ userId: "user-1", roles: [], tenantId: null, email: null, emailVerified: false });
    await expect(callerOf({ organization: {} })).resolves.toMatchObject({ roles: [], tenantId: null });
  });

  it("takes an alias written as a list or as text, which carries no groups and so no tenant role", async () => {
    await expect(callerOf({ claims: { organization: [ALIAS] } })).resolves.toMatchObject({ roles: [], tenantId: ALIAS });
    await expect(callerOf({ claims: { organization: ALIAS } })).resolves.toMatchObject({ roles: [], tenantId: ALIAS });
  });

  it("is what the test tokens' shorthand roles build", async () => {
    await expect(callerOf({ roles: ["tenant-admin"], organization: [ALIAS] })).resolves.toMatchObject({ roles: ["tenant-admin"], tenantId: ALIAS });
  });
});

describe("the e-mail claims", () => {
  it.each<[string, Record<string, unknown>, { email: string | null; emailVerified: boolean }]>([
    ["a verified address", { email: "a@example.com", email_verified: true }, { email: "a@example.com", emailVerified: true }],
    ["a verified flag that is text", { email: "a@example.com", email_verified: "true" }, { email: "a@example.com", emailVerified: false }],
    ["no verified flag", { email: "a@example.com" }, { email: "a@example.com", emailVerified: false }],
    ["an empty address", { email: "", email_verified: true }, { email: null, emailVerified: true }],
    ["an address that is no text", { email: 5 }, { email: null, emailVerified: false }],
  ])("%s", async (_case, claims, expected) => {
    await expect(callerOf({ claims })).resolves.toMatchObject(expected);
  });
});
