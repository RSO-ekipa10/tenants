import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../src/adapters/postgres/migrate.js";
import { PostgresStore, createPool } from "../../src/adapters/postgres/postgres-store.js";
import { createLogger } from "../../src/logger.js";
import { AcceptInvite } from "../../src/usecases/accept-invite.js";
import { ChangeMemberRole } from "../../src/usecases/change-member-role.js";
import { CreateInvite } from "../../src/usecases/create-invite.js";
import { CreateTenant } from "../../src/usecases/create-tenant.js";
import { GetMe } from "../../src/usecases/get-me.js";
import { ListInvites } from "../../src/usecases/list-invites.js";
import { ListMembers } from "../../src/usecases/list-members.js";
import { ListMyOrganizations } from "../../src/usecases/list-my-organizations.js";
import { ListTenants } from "../../src/usecases/list-tenants.js";
import type { InviteRepository, UseCaseDeps } from "../../src/usecases/ports.js";
import { RevokeInvite } from "../../src/usecases/revoke-invite.js";
import { ShareJoin } from "../../src/usecases/share-join.js";
import { ReactivateTenant, SuspendTenant } from "../../src/usecases/tenant-status.js";
import { buildApp } from "../../src/web/app.js";
import { openapi } from "../support/contracts.js";
import { FakeMarkets, shareToken } from "../support/fake-markets.js";
import { NEVER_BUSY, RecordingLogger, SequentialIds, TEST_INVITES, TEST_LIMITS, TEST_ROLE_CHANGES, TestClock, TestFlags } from "../support/harness.js";
import { startPostgres } from "../support/postgres.js";
import { AUDIENCE, ISSUER, createTestKeys } from "../support/tokens.js";
import type { TokenOptions } from "../support/tokens.js";

// Needs a Docker daemon: "npm run test:integration", not part of "npm test". Every tenant's rows share the same tables
// here, so each query has to name its tenant; the in-memory store would say nothing about the SQL.

const METHODS = new Set(["get", "post", "put", "patch", "delete"]);
/** The operations that need a token, by operationId. */
const guarded = Object.values(openapi["paths"] as Record<string, Record<string, { operationId: string; security?: unknown[] }>>)
  .flatMap((item) => Object.entries(item).filter(([method]) => METHODS.has(method)))
  .map(([, operation]) => operation)
  .filter(({ security }) => security?.length !== 0)
  .map(({ operationId }) => operationId);

const UNKNOWN_ID = "018f3c1e-7a00-7000-8000-000000000404";
const MARKET = "018f3c1e-7a00-7000-8000-0000000000c1";

let database: Awaited<ReturnType<typeof startPostgres>>;
/** The superuser's: it sees every row, whatever the policies say. */
let pool: pg.Pool;
let app: FastifyInstance;
let keys: Awaited<ReturnType<typeof createTestKeys>>;
const markets = new FakeMarkets();
const flags = new TestFlags();
/** The ids of two tenants, founded by "admin-a" and "admin-b". */
let A: string;
let B: string;

beforeAll(async () => {
  database = await startPostgres();
  pool = database.admin;
  const logger = new RecordingLogger();
  await runMigrations(database.service, logger);
  const store = new PostgresStore(database.service);
  const deps: UseCaseDeps = { store, clock: new TestClock(), ids: new SequentialIds(), logger };
  keys = await createTestKeys();
  app = buildApp({
    logger: createLogger("silent", "test"),
    auth: { issuer: ISSUER, audience: AUDIENCE, getKey: keys.getKey, rolesClaim: "realm_access.roles", tenantClaim: "organization" },
    health: { ping: () => store.ping(), isDraining: () => false },
    useCases: {
      createTenant: new CreateTenant(deps, TEST_LIMITS),
      listTenants: new ListTenants(store),
      suspendTenant: new SuspendTenant(deps),
      reactivateTenant: new ReactivateTenant(deps),
      getMe: new GetMe(store),
      listMyOrganizations: new ListMyOrganizations(store),
      createInvite: new CreateInvite(deps, TEST_INVITES),
      listInvites: new ListInvites(deps),
      revokeInvite: new RevokeInvite(deps),
      acceptInvite: new AcceptInvite(deps),
      listMembers: new ListMembers(store),
      changeMemberRole: new ChangeMemberRole(deps, TEST_ROLE_CHANGES),
      shareJoin: new ShareJoin(deps, markets, flags),
    },
    load: NEVER_BUSY,
  });
  await app.ready();
  [A, B] = [await found("a"), await found("b")];
  // A member of both: a query that forgets its tenant meets two rows of this user.
  for (const [tenant, admin] of [[A, adminA()], [B, adminB()]] as const) {
    const invite = await call(admin, "POST", `/v1/tenants/${tenant}/invites`);
    expect((await call({ sub: "both" }, "POST", "/v1/invites/accept", { code: invite.body["code"] })).status).toBe(200);
  }
});

afterAll(async () => {
  await app?.close();
  await database?.stop();
});

type Method = "GET" | "POST" | "PUT" | "DELETE";

async function call(token: TokenOptions, method: Method, url: string, body?: object) {
  const authorization = `Bearer ${await keys.sign(token)}`;
  const response = await app.inject({ method, url, headers: { authorization }, ...(body === undefined ? {} : { payload: body }) });
  return { status: response.statusCode, body: response.body === "" ? {} : response.json<Record<string, any>>() };
}

/** A new tenant "tenant-<name>" of the user "admin-<name>". */
async function found(name: string): Promise<string> {
  const created = await call({ sub: `admin-${name}`, claims: { email_verified: true } }, "POST", "/v1/tenants", { name: `Tenant ${name}`, slug: `tenant-${name}` });
  expect(created.status).toBe(201);
  return created.body["tenant"].id as string;
}

const adminOf = (tenant: string, sub: string): TokenOptions => ({ sub, roles: ["tenant-admin"], organization: [tenant] });
const adminA = () => adminOf(A, "admin-a");
const adminB = () => adminOf(B, "admin-b");
const PLATFORM: TokenOptions = { sub: "platform-1", roles: ["platform-admin"] };

/** Everything the database holds about one tenant. */
async function rowsOf(tenant: string) {
  const [tenants, members, invites] = await Promise.all([
    pool.query("SELECT * FROM shared.tenants WHERE id = $1", [tenant]),
    pool.query("SELECT * FROM shared.memberships WHERE tenant_id = $1 ORDER BY user_id", [tenant]),
    pool.query("SELECT * FROM shared.invite_codes WHERE tenant_id = $1 ORDER BY code_hash", [tenant]),
  ]);
  return { tenants: tenants.rows, members: members.rows, invites: invites.rows };
}

/** B's admin gets for A's id the answer an id nobody has gets, and A's rows stay as they were. */
async function hiddenFromB(method: Method, urlOf: (tenant: string) => string, body?: object) {
  const before = await rowsOf(A);

  const foreign = await call(adminB(), method, urlOf(A), body);
  const unknown = await call(adminB(), method, urlOf(UNKNOWN_ID), body);

  expect(foreign.status).toBe(404);
  expect({ ...foreign.body, instance: null, correlationId: null }).toEqual({ ...unknown.body, instance: null, correlationId: null });
  expect(await rowsOf(A)).toEqual(before);
}

/** The platform's operations: a tenant admin is refused before the id is looked at, their own tenant's included. */
async function platformOnly(method: Method, urls: string[], body?: object) {
  const before = [await rowsOf(A), await rowsOf(B)];
  for (const url of urls) expect((await call(adminB(), method, url, body)).status, url).toBe(403);
  expect([await rowsOf(A), await rowsOf(B)]).toEqual(before);
}

/** What the right caller does to A changes A's rows and none of B's. */
async function changesOnlyA(token: TokenOptions, method: Method, url: string, body?: object) {
  const before = [await rowsOf(A), await rowsOf(B)];
  expect((await call(token, method, url, body)).status).toBeLessThan(300);
  expect(await rowsOf(A)).not.toEqual(before[0]);
  expect(await rowsOf(B)).toEqual(before[1]);
}

/** A guest whose token names B accepts an invite of A: the code decides the tenant, and B's rows stay as they were. */
async function joinsOnlyA(guest: string, requestOf: (code: string) => [url: string, body?: object]) {
  const invite = await call(adminA(), "POST", `/v1/tenants/${A}/invites`);
  const before = await rowsOf(B);

  const accepted = await call({ sub: guest, roles: ["trader"], organization: [B] }, "POST", ...requestOf(invite.body["code"] as string));

  expect(accepted).toMatchObject({ status: 200, body: { tenantId: A } });
  expect((await rowsOf(A)).members.map((row) => row.user_id)).toContain(guest);
  expect(await rowsOf(B)).toEqual(before);
}

const cases: Record<string, () => Promise<void>> = {
  async createTenant() {
    const before = [await rowsOf(A), await rowsOf(B)];
    const taken = await call({ ...adminB(), claims: { email_verified: true } }, "POST", "/v1/tenants", { name: "Again", slug: "tenant-a" });
    expect(taken.status).toBe(409);
    expect(JSON.stringify(taken.body)).not.toContain(A);
    expect([await rowsOf(A), await rowsOf(B)]).toEqual(before);
  },
  listTenants: () => platformOnly("GET", ["/v1/tenants"]),

  async suspendTenant() {
    await platformOnly("POST", [A, B, UNKNOWN_ID].map((id) => `/v1/tenants/${id}/suspend`), { reason: "because" });
    await changesOnlyA(PLATFORM, "POST", `/v1/tenants/${A}/suspend`, { reason: "because" });
  },

  async reactivateTenant() {
    await platformOnly("POST", [A, B, UNKNOWN_ID].map((id) => `/v1/tenants/${id}/reactivate`));
    await changesOnlyA(PLATFORM, "POST", `/v1/tenants/${A}/reactivate`);
  },

  async getMe() {
    expect((await call(adminB(), "GET", "/v1/me")).body).toMatchObject({ tenantId: B, role: "tenant-admin" });
    // A token that names a tenant its user is no member of makes nobody a member.
    expect((await call(adminOf(A, "admin-b"), "GET", "/v1/me")).body).toMatchObject({ tenantId: null, role: null, tenantStatus: null });
    // Nor does an organization that somebody made in the provider's console, whose alias PostgreSQL could not even read.
    expect(await call(adminOf("acme", "admin-b"), "GET", "/v1/me")).toMatchObject({ status: 200, body: { tenantId: null, role: null, tokenTenantId: "acme" } });
  },

  async listMyOrganizations() {
    const own = await call(adminOf(A, "admin-b"), "GET", "/v1/me/organizations");
    expect(own.body["items"].map((item: { tenantId: string }) => item.tenantId)).toEqual([B]);
  },

  async createInvite() {
    await hiddenFromB("POST", (tenant) => `/v1/tenants/${tenant}/invites`, { role: "tenant-admin" });
    await changesOnlyA(adminA(), "POST", `/v1/tenants/${A}/invites`);
  },

  async listInvites() {
    await hiddenFromB("GET", (tenant) => `/v1/tenants/${tenant}/invites`);
    const issued = [await call(adminA(), "POST", `/v1/tenants/${A}/invites`), await call(adminB(), "POST", `/v1/tenants/${B}/invites`)];
    const own = await call(adminB(), "GET", `/v1/tenants/${B}/invites`);
    const ids = own.body["items"].map((item: { id: string }) => item.id);
    expect(ids).toContain(issued[1]?.body["id"]);
    expect(ids).not.toContain(issued[0]?.body["id"]);
  },

  async revokeInvite() {
    const { body: invite } = await call(adminA(), "POST", `/v1/tenants/${A}/invites`);
    await hiddenFromB("DELETE", (tenant) => `/v1/tenants/${tenant}/invites/${invite["id"]}`);
    // Under B's own id it is no invite of B's.
    const before = await rowsOf(A);
    expect((await call(adminB(), "DELETE", `/v1/tenants/${B}/invites/${invite["id"]}`)).status).toBe(204);
    expect(await rowsOf(A)).toEqual(before);
    await changesOnlyA(adminA(), "DELETE", `/v1/tenants/${A}/invites/${invite["id"]}`);
  },

  async listMembers() {
    await hiddenFromB("GET", (tenant) => `/v1/tenants/${tenant}/members`);
    const own = await call(adminB(), "GET", `/v1/tenants/${B}/members`);
    expect(own.body["items"].map((item: { userId: string }) => item.userId)).toEqual(["admin-b", "both"]);
  },

  async changeMemberRole() {
    await hiddenFromB("PUT", (tenant) => `/v1/tenants/${tenant}/members/both/role`, { role: "tenant-admin" });
    await changesOnlyA(adminA(), "PUT", `/v1/tenants/${A}/members/both/role`, { role: "tenant-admin" });
    // A has two admins now; B still has one, who cannot step down.
    expect(await call(adminB(), "PUT", `/v1/tenants/${B}/members/admin-b/role`, { role: "trader" })).toMatchObject({ status: 409, body: { code: "last_admin" } });
  },

  async acceptInviteCode() {
    await joinsOnlyA("guest", (code) => ["/v1/invites/accept", { code }]);
  },

  async joinByShareLink() {
    markets.links.set(shareToken(1), { linkType: "everyone", tenantId: A, marketId: MARKET });
    markets.links.set(shareToken(2), { linkType: "members", tenantId: A, marketId: MARKET });
    // The visitor's token names B, whose flag says nothing about joining A.
    flags.turn("share-links", "off", B);
    const before = await rowsOf(B);

    const joined = await call({ sub: "visitor", roles: ["tenant-admin"], organization: [B] }, "POST", "/v1/share-joins", { token: shareToken(1) });
    const refused = await call(adminB(), "POST", "/v1/share-joins", { token: shareToken(2) });

    expect(joined).toMatchObject({ status: 200, body: { tenantId: A, role: "trader" } });
    expect(refused.status).toBe(403);
    expect((await rowsOf(A)).members.map((row) => row.user_id)).not.toContain("admin-b");
    expect(await rowsOf(B)).toEqual(before);
  },
};

describe("a tenant never reaches another one's data", () => {
  it("has a case for every operation behind a token", () => {
    expect(Object.keys(cases).sort()).toEqual([...guarded].sort());
  });

  it.each(Object.entries(cases))("%s", (_operation, isolated) => isolated());
});

describe("the statements on a tenant's invites are held to it twice, each lock without the other", () => {
  const LONG_AGO = new Date(0);

  it("by their own condition: the superuser's, which no policy binds, touch no other tenant's", async () => {
    const issued = await call(adminA(), "POST", `/v1/tenants/${A}/invites`, { role: "tenant-admin" });
    const id = issued.body["id"] as string;
    const { invites } = new PostgresStore(pool).repositories;
    const before = await rowsOf(A);
    const ofB = (await rowsOf(B)).invites.length;

    expect((await invites.listOpen(B, LONG_AGO, 100, null)).map((invite) => invite.tenantId)).not.toContain(A);
    await expect(invites.nthNewestSince(B, ofB + 1, LONG_AGO)).resolves.toBeNull();
    await invites.revoke(B, id);
    await invites.revokeAdminInvitesOf(B, "admin-a", LONG_AGO);

    expect(await rowsOf(A)).toEqual(before);
  });

  it.each<[string, (invites: InviteRepository) => Promise<unknown>]>([
    ["listOpen", (invites) => invites.listOpen(A, LONG_AGO, 1, null)],
    ["nthNewestSince", (invites) => invites.nthNewestSince(A, 1, LONG_AGO)],
    ["revoke", (invites) => invites.revoke(A, UNKNOWN_ID)],
    ["revokeAdminInvitesOf", (invites) => invites.revokeAdminInvitesOf(A, "nobody", LONG_AGO)],
  ])("by the scope of the policies: %s", async (_name, run) => {
    const single = createPool(database.superuserUrl, 1);
    let client: pg.PoolClient | undefined;
    single.on("connect", (connected) => void (client = connected));
    try {
      const scope = await new PostgresStore(single).transaction(async ({ invites }) => {
        await run(invites);
        const names = ["tenant_id", "user_id", "invite_code", "platform"].map((name) => `current_setting('app.${name}') AS ${name}`);
        return (await client?.query(`SELECT ${names.join(", ")}`))?.rows[0];
      });

      expect(scope).toEqual({ tenant_id: A, user_id: "", invite_code: "", platform: "" });
    } finally {
      await single.end();
    }
  });
});
