import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { KeycloakIdentityProvider } from "../../src/adapters/keycloak/keycloak-identity-provider.js";

// Against a real Keycloak with the chance realm of the identity repository, so it runs only when one is up and named:
//   (in identity/) docker compose up -d --build
//   KEYCLOAK_TEST_URL=http://localhost:8081 KEYCLOAK_TEST_CLIENT_SECRET=... \
//   KEYCLOAK_TEST_ADMIN_USERNAME=... KEYCLOAK_TEST_ADMIN_PASSWORD=... npm run test:integration
// The client secret is the tenants client's; the admin is the bootstrap admin of the master realm, used to make a test
// user and to look at the result from outside the adapter. identity/compose.yaml has the local values.
const env = {
  url: process.env["KEYCLOAK_TEST_URL"] ?? "",
  clientSecret: process.env["KEYCLOAK_TEST_CLIENT_SECRET"] ?? "",
  adminUser: process.env["KEYCLOAK_TEST_ADMIN_USERNAME"] ?? "",
  adminPassword: process.env["KEYCLOAK_TEST_ADMIN_PASSWORD"] ?? "",
};
const runs = Object.values(env).every((value) => value !== "");

type Row = Record<string, unknown>;

/** One admin call as the bootstrap admin. */
async function asAdmin(method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown; location: string | null }> {
  const login = await fetch(`${env.url}/realms/master/protocol/openid-connect/token`, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "password", client_id: "admin-cli", username: env.adminUser, password: env.adminPassword }),
  });
  const { access_token: token } = (await login.json()) as { access_token: string };
  const response = await fetch(`${env.url}/admin/realms/chance${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, json: text === "" ? null : (JSON.parse(text) as unknown), location: response.headers.get("location") };
}

const organizationsNamed = async (tenantId: string): Promise<Row[]> =>
  ((await asAdmin("GET", `/organizations?search=${tenantId}&exact=true&briefRepresentation=false`)).json as Row[]).filter((organization) => organization["alias"] === tenantId);

describe.runIf(runs)("KeycloakIdentityProvider against Keycloak", () => {
  /** "METHOD path" of every call the adapter made, the token requests included. */
  const sent: string[] = [];
  const recording: typeof fetch = (input, init) => {
    sent.push(`${init?.method ?? "GET"} ${new URL(input instanceof Request ? input.url : input).pathname}`);
    return fetch(input, init);
  };
  const identity = new KeycloakIdentityProvider({ url: env.url, realm: "chance", clientId: "tenants", clientSecret: env.clientSecret, fetch: recording });
  // Noted before they are made, so a test that stops half-way still leaves nothing behind.
  const tenants: string[] = [];
  const users: string[] = [];

  afterAll(async () => {
    const left: string[] = [];
    for (const tenantId of tenants) {
      for (const organization of await organizationsNamed(tenantId)) {
        const { status } = await asAdmin("DELETE", `/organizations/${String(organization["id"])}`);
        if (status !== 204) left.push(`organization ${tenantId}: ${status}`);
      }
    }
    for (const userId of users) {
      const { status } = await asAdmin("DELETE", `/users/${userId}`);
      if (status !== 204 && status !== 404) left.push(`user ${userId}: ${status}`);
    }
    // A failed cleanup fails the run: test data left in a shared realm must not go unnoticed.
    if (left.length > 0) throw new Error(`Keycloak still holds test data: ${left.join(", ")}`);
  });

  it("creates the organization and its groups once, adds the member once and moves the role between the groups", async () => {
    const tenantId = randomUUID();
    tenants.push(tenantId);
    const tag = tenantId.slice(0, 8);
    const created = await asAdmin("POST", "/users", { username: `sync-${tag}`, email: `sync-${tag}@example.com`, firstName: "Sync", lastName: "Test", enabled: true });
    expect(created.status).toBe(201);
    const userId = created.location?.split("/").at(-1) ?? "";
    users.push(userId);

    await identity.ensureOrganization(tenantId, "Acme", "active");
    await identity.ensureOrganization(tenantId, "Acme", "active");
    const organizations = await organizationsNamed(tenantId);
    expect(organizations).toEqual([
      expect.objectContaining({ name: tenantId, alias: tenantId, description: "Acme", attributes: { displayName: ["Acme"], status: ["active"] } }),
    ]);
    const organizationId = String(organizations[0]?.["id"]);
    // The search gave the adapter the attributes it wrote, so the second run found nothing to change.
    expect(sent.filter((call) => call === `PUT /admin/realms/chance/organizations/${organizationId}`)).toEqual([]);
    const groups = (await asAdmin("GET", `/organizations/${organizationId}/groups`)).json as Row[];
    expect(groups.map((group) => group["name"]).sort()).toEqual(["tenant-admin", "trader"]);

    await identity.addMember(tenantId, userId);
    await identity.addMember(tenantId, userId);
    expect((await asAdmin("GET", `/organizations/${organizationId}/members/${userId}`)).status).toBe(200);

    const rolesOfUser = async () => ((await asAdmin("GET", `/organizations/${organizationId}/members/${userId}/groups`)).json as Row[]).map((group) => group["name"]).sort();
    await identity.setRole(tenantId, userId, "trader");
    expect(await rolesOfUser()).toEqual(["trader"]);
    await identity.setRole(tenantId, userId, "tenant-admin");
    await identity.setRole(tenantId, userId, "tenant-admin");
    expect(await rolesOfUser()).toEqual(["tenant-admin"]);

    // Tenant roles live only in the groups, never as realm roles of the user.
    const realmRoles = ((await asAdmin("GET", `/users/${userId}/role-mappings/realm`)).json as Row[]).map((role) => role["name"]);
    expect(realmRoles).not.toContain("tenant-admin");
    expect(realmRoles).not.toContain("trader");
  });

  it("keeps the organization of a suspended tenant enabled, marks it suspended and active again, keeping its groups and fields", async () => {
    const tenantId = randomUUID();
    tenants.push(tenantId);

    await identity.ensureOrganization(tenantId, "Initech", "active");
    const [before] = await organizationsNamed(tenantId);
    await identity.ensureOrganization(tenantId, "Initech", "suspended");
    const [suspended] = await organizationsNamed(tenantId);
    expect(suspended).toMatchObject({ id: before?.["id"], enabled: true, description: "Initech", attributes: { displayName: ["Initech"], status: ["suspended"] } });
    const groups = (await asAdmin("GET", `/organizations/${String(suspended?.["id"])}/groups`)).json as Row[];
    expect(groups.map((group) => group["name"]).sort()).toEqual(["tenant-admin", "trader"]);

    await identity.ensureOrganization(tenantId, "Initech", "active");
    expect((await organizationsNamed(tenantId))[0]).toMatchObject({ enabled: true, alias: tenantId, attributes: { status: ["active"] } });
  });

  it("enables an organization that was disabled for a suspension before", async () => {
    const tenantId = randomUUID();
    tenants.push(tenantId);
    await identity.ensureOrganization(tenantId, "Hooli", "suspended");
    const [organization] = await organizationsNamed(tenantId);
    const path = `/organizations/${String(organization?.["id"])}`;
    const whole = (await asAdmin("GET", path)).json as Row;
    expect((await asAdmin("PUT", path, { ...whole, enabled: false })).status).toBe(204);

    await identity.ensureOrganization(tenantId, "Hooli", "suspended");
    expect((await organizationsNamed(tenantId))[0]).toMatchObject({ enabled: true, attributes: { displayName: ["Hooli"], status: ["suspended"] } });
  });

  it("gives an organization made without the attributes both of them and keeps what else it has", async () => {
    const tenantId = randomUUID();
    tenants.push(tenantId);
    const body = { name: tenantId, alias: tenantId, description: "Hooli", enabled: true, attributes: { theme: ["dark"] } };
    expect((await asAdmin("POST", "/organizations", body)).status).toBe(201);

    await identity.ensureOrganization(tenantId, "Hooli", "active");

    expect((await organizationsNamed(tenantId))[0]).toMatchObject({ description: "Hooli", attributes: { theme: ["dark"], displayName: ["Hooli"], status: ["active"] } });
  });
});
