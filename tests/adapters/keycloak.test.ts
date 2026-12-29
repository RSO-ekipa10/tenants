import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KeycloakIdentityProvider } from "../../src/adapters/keycloak/keycloak-identity-provider.js";
import type { KeycloakSettings } from "../../src/adapters/keycloak/keycloak-identity-provider.js";
import { loadConfig } from "../../src/config.js";
import { IdentityProviderRejected, IdentityProviderUnavailable, IdentityUserGone } from "../../src/usecases/errors.js";
import { ReconcileIdentity } from "../../src/usecases/reconcile-identity.js";
import { caller, createCore } from "../support/harness.js";

const T1 = "00000000-0000-7000-8000-000000000001";
const T2 = "00000000-0000-7000-8000-000000000002";
const DELETED_USER = "deleted-user";

interface Organization {
  id: string;
  name: string;
  alias: string;
  description: string;
  enabled: boolean;
  attributes: Record<string, string[]>;
  members: Set<string>;
  /** Group id by name. */
  groups: Map<string, string>;
  /** User ids by group id. */
  groupMembers: Map<string, Set<string>>;
}

/** Keycloak's token endpoint and the admin calls the adapter makes, in memory, with ways to make them misbehave. */
class FakeKeycloak {
  readonly organizations: Organization[] = [];
  /** "METHOD /path" of every admin call, without the realm prefix and the query. */
  readonly calls: string[] = [];
  readonly queries: URLSearchParams[] = [];
  tokensIssued = 0;
  tokenLifetimeS = 300;
  /** What the token endpoint answers instead of a token. */
  tokenStatus = 200;
  /** Admin calls answer these statuses, one each, before anything else happens. */
  failures: number[] = [];
  /** The Retry-After of those failures, and of a tokenStatus other than 200. */
  retryAfter: string | null = null;
  /** Admin calls get no answer at all. */
  hang = false;
  /** Tokens issued before this count are refused with 401. */
  validFrom = 0;
  /** A group join answers this instead of joining. */
  joinStatus: number | null = null;
  /** The next group join is beaten by another run: the user is put in the group, and the answer is 409. */
  loseNextJoin = false;
  /** Reads, by route, that miss what exists, as if another instance created it just after the read. */
  blindReads = new Map<string, number>();
  url = "";
  private readonly server = createServer((request, response) => void this.handle(request, response));
  private lastId = 0;

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  reset(): void {
    Object.assign(this, { tokensIssued: 0, tokenLifetimeS: 300, tokenStatus: 200, retryAfter: null, hang: false, validFrom: 0, joinStatus: null, loseNextJoin: false, blindReads: new Map() });
    this.organizations.length = 0;
    this.calls.length = 0;
    this.queries.length = 0;
    this.failures = [];
  }

  /** An organization as an earlier version or a person left it: no role groups, only the given attributes. */
  addOrganization(alias: string, attributes: Record<string, string[]> = {}): Organization {
    const organization = { id: this.newId("org"), name: alias, alias, description: "", enabled: true, attributes, members: new Set<string>(), groups: new Map(), groupMembers: new Map() };
    this.organizations.push(organization);
    return organization;
  }

  /** The role group names a user is in, in the organization of the alias. */
  rolesOf(alias: string, userId: string): string[] {
    const organization = this.organizations.find((candidate) => candidate.alias === alias);
    if (!organization) return [];
    return [...organization.groups].filter(([, id]) => organization.groupMembers.get(id)?.has(userId)).map(([name]) => name);
  }

  private newId(prefix: string): string {
    return `${prefix}-${++this.lastId}`;
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    const url = new URL(request.url ?? "/", "http://fake");
    const send = (status: number, json?: unknown): void => {
      const wait = this.retryAfter !== null && status >= 400 ? { "retry-after": this.retryAfter } : {};
      response.writeHead(status, json === undefined ? wait : { ...wait, "content-type": "application/json" });
      response.end(json === undefined ? undefined : JSON.stringify(json));
    };

    if (request.method === "POST" && url.pathname === "/realms/chance/protocol/openid-connect/token") {
      const form = new URLSearchParams(body);
      if (form.get("grant_type") !== "client_credentials" || form.get("client_id") !== "tenants" || form.get("client_secret") !== "s3cret") {
        return send(401, { error: "unauthorized_client" });
      }
      if (this.tokenStatus !== 200) return send(this.tokenStatus);
      return send(200, { access_token: `token-${++this.tokensIssued}`, expires_in: this.tokenLifetimeS });
    }

    const prefix = "/admin/realms/chance";
    if (!url.pathname.startsWith(prefix)) return send(404);
    const path = url.pathname.slice(prefix.length);
    this.calls.push(`${request.method ?? ""} ${path}`);
    this.queries.push(url.searchParams);
    const token = /^Bearer token-(\d+)$/.exec(request.headers.authorization ?? "");
    if (!token || Number(token[1]) <= this.validFrom) return send(401);
    if (this.hang) return;
    const failure = this.failures.shift();
    if (failure !== undefined) return send(failure);

    const blind = (route: string): boolean => {
      const left = this.blindReads.get(route) ?? 0;
      if (left > 0) this.blindReads.set(route, left - 1);
      return left > 0;
    };
    const parts = path.split("/").filter(Boolean).map(decodeURIComponent);
    const organization = this.organizations.find((candidate) => candidate.id === parts[1]);
    const route = `${request.method ?? ""} ${parts.map((part, index) => (index % 2 === 1 ? "*" : part)).join("/")}`;
    if (blind(route)) return send(200, []);
    switch (route) {
      case "GET organizations": {
        const search = url.searchParams.get("search");
        const exact = url.searchParams.get("exact") === "true";
        const found = this.organizations.filter((candidate) => (exact ? candidate.name === search : candidate.name.includes(search ?? "")));
        // Like Keycloak, the brief representation (the default) has no attributes.
        const brief = url.searchParams.get("briefRepresentation") !== "false";
        return send(200, found.map(({ id, name, alias, description, enabled, attributes }) => ({ id, name, alias, description, enabled, ...(brief ? {} : { attributes }) })));
      }
      case "POST organizations": {
        const fields = JSON.parse(body) as { name: string; alias: string; description: string; enabled?: boolean; attributes?: Record<string, string[]> };
        if (this.organizations.some((candidate) => candidate.name === fields.name || candidate.alias === fields.alias)) return send(409);
        const created = { ...fields, enabled: fields.enabled ?? true, attributes: fields.attributes ?? {} };
        this.organizations.push({ ...created, id: this.newId("org"), members: new Set(), groups: new Map(), groupMembers: new Map() });
        return send(201);
      }
    }
    if (!organization) return send(404);
    const [, , , groupOrUser, , userId] = parts;
    switch (route) {
      case "GET organizations/*": {
        const { id, name, alias, description, enabled, attributes } = organization;
        return send(200, { id, name, alias, description, enabled, attributes, domains: [{ name: `${alias}.example` }] });
      }
      case "PUT organizations/*": {
        const fields = JSON.parse(body) as { name?: string; alias?: string; enabled?: boolean; attributes?: Record<string, string[]>; domains?: unknown[] };
        // Keycloak's PUT replaces the representation: a body without the name, alias or domains would lose them.
        if (fields.name !== organization.name || fields.alias !== organization.alias || !Array.isArray(fields.domains)) return send(400);
        organization.enabled = fields.enabled ?? true;
        organization.attributes = fields.attributes ?? {};
        return send(204);
      }
      case "POST organizations/*/members": {
        const user = JSON.parse(body) as string;
        if (user === DELETED_USER) return send(404);
        if (organization.members.has(user)) return send(409);
        organization.members.add(user);
        return send(201);
      }
      case "GET organizations/*/groups":
        return send(200, [...organization.groups].map(([name, id]) => ({ id, name, path: `/${name}` })));
      case "POST organizations/*/groups": {
        const { name } = JSON.parse(body) as { name: string };
        if (organization.groups.has(name)) return send(409);
        organization.groups.set(name, this.newId("group"));
        return send(201);
      }
      case "GET organizations/*/members/*/groups": {
        if (!organization.members.has(groupOrUser ?? "")) return send(404);
        const ids = [...organization.groupMembers].filter(([, users]) => users.has(groupOrUser ?? "")).map(([id]) => id);
        return send(200, [...organization.groups].filter(([, id]) => ids.includes(id)).map(([name, id]) => ({ id, name })));
      }
      case "PUT organizations/*/groups/*/members/*":
      case "DELETE organizations/*/groups/*/members/*": {
        const users = organization.groupMembers.get(groupOrUser ?? "") ?? new Set<string>();
        organization.groupMembers.set(groupOrUser ?? "", users);
        const user = userId ?? "";
        if (request.method === "DELETE") return send(users.delete(user) ? 204 : 400);
        if (this.joinStatus !== null) return send(this.joinStatus);
        if (this.loseNextJoin) {
          this.loseNextJoin = false;
          users.add(user);
          return send(409);
        }
        if (users.has(user)) return send(409);
        users.add(user);
        return send(204);
      }
    }
    return send(404);
  }
}

const keycloak = new FakeKeycloak();
beforeAll(async () => {
  await keycloak.start();
  // A worker's first fetch sets up its HTTP client; in a busy run that outlasts the 100 ms timeout below, and the
  // retried token request would count twice.
  await (await fetch(keycloak.url)).arrayBuffer();
});
afterAll(() => keycloak.stop());
beforeEach(() => keycloak.reset());

let now = 0;
const provider = (settings: Partial<KeycloakSettings> = {}) =>
  new KeycloakIdentityProvider({
    url: `${keycloak.url}/`,
    realm: "chance",
    clientId: "tenants",
    clientSecret: "s3cret",
    timeoutMs: 5000,
    retryInitialMs: 1,
    retryMaxMs: 5,
    breakerOpenMs: 50,
    nowMs: () => now,
    ...settings,
  });

/** The calls that change group memberships, as "PUT <group name>" or "DELETE <group name>". */
function groupChanges(): string[] {
  const names = new Map(keycloak.organizations.flatMap((organization) => [...organization.groups].map(([name, id]) => [id, name] as const)));
  return keycloak.calls
    .filter((call) => /\/groups\/[^/]+\/members\//.test(call))
    .map((call) => `${call.split(" ")[0] ?? ""} ${names.get(call.split("/groups/")[1]?.split("/")[0] ?? "") ?? "?"}`);
}

/** A tenant whose organization exists and has "user-1" as a member. */
async function memberOf(tenantId = T1) {
  const identity = provider();
  await identity.ensureOrganization(tenantId, "Acme", "active");
  await identity.addMember(tenantId, "user-1");
  keycloak.calls.length = 0;
  return identity;
}

describe("KeycloakIdentityProvider", () => {
  it("gets a client-credentials token once and keeps it until 30 s before it expires", async () => {
    const identity = provider();
    await identity.ensureOrganization(T1, "Acme", "active");
    await identity.ensureOrganization(T1, "Acme", "active");
    expect(keycloak.tokensIssued).toBe(1);

    now += 270_000;
    await identity.ensureOrganization(T1, "Acme", "active");
    expect(keycloak.tokensIssued).toBe(2);
  });

  it("shares one token request among the calls that need one at the same time", async () => {
    const identity = provider();
    await Promise.all([identity.ensureOrganization(T1, "Acme", "active"), identity.ensureOrganization(T2, "Globex", "active")]);
    expect(keycloak.tokensIssued).toBe(1);
  });

  it("gets a new token when the cached one is refused, and repeats the call", async () => {
    const identity = provider();
    await identity.ensureOrganization(T1, "Acme", "active");
    keycloak.validFrom = keycloak.tokensIssued;

    await identity.addMember(T1, "user-1");

    expect(keycloak.tokensIssued).toBe(2);
    expect(keycloak.organizations[0]?.members.has("user-1")).toBe(true);
  });

  it("creates an organization named and aliased by the tenant id after an exact search, and only once", async () => {
    const identity = provider();

    await identity.ensureOrganization(T1, "Acme Inc.", "active");
    await identity.ensureOrganization(T1, "Acme Inc.", "active");

    expect(keycloak.organizations).toEqual([
      expect.objectContaining({ name: T1, alias: T1, description: "Acme Inc.", attributes: { displayName: ["Acme Inc."], status: ["active"] } }),
    ]);
    expect(keycloak.calls.filter((call) => call === "POST /organizations")).toHaveLength(1);
    expect(Object.fromEntries(keycloak.queries[0] ?? [])).toMatchObject({ search: T1, exact: "true", briefRepresentation: "false" });
  });

  it("creates the organization of a suspended tenant enabled, marked suspended", async () => {
    await provider().ensureOrganization(T1, "Acme Inc.", "suspended");

    expect(keycloak.organizations).toEqual([expect.objectContaining({ alias: T1, enabled: true, attributes: { displayName: ["Acme Inc."], status: ["suspended"] } })]);
    expect(keycloak.calls.filter((call) => call.startsWith("PUT /organizations/") && call.split("/").length === 3)).toEqual([]);
  });

  it("marks an existing organization suspended and active again in one PUT from its whole representation, keeps it enabled, and leaves it alone when it matches", async () => {
    const identity = provider();
    await identity.ensureOrganization(T1, "Acme Inc.", "active");
    const id = keycloak.organizations[0]?.id ?? "";
    const puts = () => keycloak.calls.filter((call) => call === `PUT /organizations/${id}`);

    await identity.ensureOrganization(T1, "Acme Inc.", "active");
    expect(puts()).toEqual([]);

    await identity.ensureOrganization(T1, "Acme Inc.", "suspended");
    expect(keycloak.organizations[0]).toMatchObject({ enabled: true, alias: T1, attributes: { displayName: ["Acme Inc."], status: ["suspended"] } });
    expect(keycloak.calls).toContain(`GET /organizations/${id}`);
    expect(puts()).toHaveLength(1);

    await identity.ensureOrganization(T1, "Acme Inc.", "suspended");
    await identity.ensureOrganization(T1, "Acme Inc.", "active");
    expect(keycloak.organizations[0]).toMatchObject({ enabled: true, attributes: { status: ["active"] } });
    expect(puts()).toHaveLength(2);
  });

  it("leaves the name and the status of an organization alone when it only has to be there", async () => {
    const identity = provider();
    await identity.ensureOrganization(T1, "Acme", "suspended");

    await identity.createOrganizationIfMissing(T1, "Older", "active");

    expect(keycloak.organizations[0]?.attributes).toEqual({ displayName: ["Acme"], status: ["suspended"] });
  });

  it("enables an organization that a suspension disabled before, in the one PUT that also writes its attributes", async () => {
    const organization = keycloak.addOrganization(T1, { displayName: ["Acme"], status: ["suspended"] });
    organization.enabled = false;
    const identity = provider();

    await identity.ensureOrganization(T1, "Acme", "suspended");
    await identity.ensureOrganization(T1, "Acme", "suspended");

    expect(organization).toMatchObject({ enabled: true, attributes: { displayName: ["Acme"], status: ["suspended"] } });
    expect(keycloak.calls.filter((call) => call === `PUT /organizations/${organization.id}`)).toHaveLength(1);
  });

  it("gives an organization from before the attributes both of them, keeps the attributes of others, and then leaves it alone", async () => {
    const organization = keycloak.addOrganization(T1, { theme: ["dark"], status: ["unknown"] });
    const identity = provider();

    await identity.ensureOrganization(T1, "Acme", "active");
    await identity.ensureOrganization(T1, "Acme", "active");

    expect(organization).toMatchObject({ enabled: true, attributes: { theme: ["dark"], displayName: ["Acme"], status: ["active"] } });
    expect(keycloak.calls.filter((call) => call === `PUT /organizations/${organization.id}`)).toHaveLength(1);
  });

  it("gives an organization its two role groups, also one that was there without them, and creates them once", async () => {
    keycloak.addOrganization(T1);
    const identity = provider();

    await identity.ensureOrganization(T1, "Acme", "active");
    await identity.ensureOrganization(T1, "Acme", "active");

    expect([...(keycloak.organizations[0]?.groups.keys() ?? [])].sort()).toEqual(["tenant-admin", "trader"]);
    expect(keycloak.calls.filter((call) => call.startsWith("POST") && call.endsWith("/groups"))).toHaveLength(2);
    expect(keycloak.calls.filter((call) => call === "POST /organizations")).toHaveLength(0);
  });

  it("takes an organization and groups that another instance created after the read as created (409)", async () => {
    const identity = provider();
    await identity.ensureOrganization(T1, "Acme", "active");
    keycloak.calls.length = 0;
    // The search and the group list miss what is there, so both creates run into a 409.
    keycloak.blindReads = new Map([
      ["GET organizations", 1],
      ["GET organizations/*/groups", 1],
    ]);

    await expect(identity.ensureOrganization(T1, "Acme", "active")).resolves.toBeUndefined();

    expect(keycloak.organizations).toHaveLength(1);
    expect(keycloak.organizations[0]?.groups.size).toBe(2);
    expect(keycloak.calls.filter((call) => call.startsWith("POST"))).toHaveLength(3);
  });

  it("calls an organization that somebody renamed a refusal, which only a person can end", async () => {
    const identity = await memberOf();
    const [organization] = keycloak.organizations;
    if (organization) organization.name = "Acme";

    for (const attempt of [() => identity.ensureOrganization(T1, "Acme", "active"), () => identity.createOrganizationIfMissing(T1, "Acme", "active")]) {
      await expect(attempt()).rejects.toMatchObject({ name: "IdentityProviderRejected", status: 409, message: expect.stringContaining("under another name") });
    }
    expect(keycloak.organizations).toHaveLength(1);
  });

  it("takes a member who is a member already as a success", async () => {
    const identity = await memberOf();

    await expect(identity.addMember(T1, "user-1")).resolves.toBeUndefined();
    expect(keycloak.organizations[0]?.members.size).toBe(1);
  });

  it("fails addMember for a missing organization with a plain error: neither an outage nor a refusal", async () => {
    const failure = await provider()
      .addMember(T1, "user-1")
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(IdentityProviderUnavailable);
    expect(failure).not.toBeInstanceOf(IdentityProviderRejected);
  });

  it("puts a member in exactly the group of the role: joins the new one, then leaves the old one", async () => {
    const identity = await memberOf();

    await identity.setRole(T1, "user-1", "trader");
    await identity.setRole(T1, "user-1", "tenant-admin");

    expect(keycloak.rolesOf(T1, "user-1")).toEqual(["tenant-admin"]);
    expect(groupChanges()).toEqual(["PUT trader", "PUT tenant-admin", "DELETE trader"]);
  });

  it("changes nothing when the member has the role already", async () => {
    const identity = await memberOf();
    await identity.setRole(T1, "user-1", "trader");
    keycloak.calls.length = 0;

    await identity.setRole(T1, "user-1", "trader");

    expect(groupChanges()).toEqual([]);
    expect(keycloak.rolesOf(T1, "user-1")).toEqual(["trader"]);
  });

  it("takes a 409 on the join as a success: another run put the user in the group in between", async () => {
    const identity = await memberOf();
    keycloak.loseNextJoin = true;

    await expect(identity.setRole(T1, "user-1", "trader")).resolves.toBeUndefined();
    expect(keycloak.rolesOf(T1, "user-1")).toEqual(["trader"]);
  });

  it("reports any other refusal of the join, and a member who is none", async () => {
    const identity = await memberOf();
    keycloak.joinStatus = 403;

    await expect(identity.setRole(T1, "user-1", "trader")).rejects.toMatchObject({ name: "IdentityProviderRejected", status: 403 });
    await expect(identity.setRole(T1, "stranger", "trader")).rejects.toMatchObject({ status: 404 });
  });

  it("leaves the groups of the user's other organizations alone", async () => {
    const identity = await memberOf(T1);
    await identity.ensureOrganization(T2, "Globex", "active");
    await identity.addMember(T2, "user-1");
    await identity.setRole(T2, "user-1", "tenant-admin");

    await identity.setRole(T1, "user-1", "trader");

    expect(keycloak.rolesOf(T1, "user-1")).toEqual(["trader"]);
    expect(keycloak.rolesOf(T2, "user-1")).toEqual(["tenant-admin"]);
  });

  it("serves the reconciler: a user in two tenants, reconciled again after a role change, comes out right", async () => {
    const core = createCore();
    const identity = provider();
    const reconcile = new ReconcileIdentity({ store: core.store, identity });
    const tenants: string[] = [];
    for (const slug of ["acme", "globex"]) {
      const { tenant } = await core.useCases.createTenant.execute({ name: slug, slug, emailVerified: true, caller: caller("founder") });
      tenants.push(tenant.id);
    }
    const [first = "", second = ""] = tenants;
    const invite = await core.useCases.createInvite.execute({ tenantId: first, role: "trader", maxUses: 1, expiresInHours: 1, caller: caller("founder") });
    await core.useCases.acceptInvite.execute({ code: invite.code, caller: caller("user-2") });

    await reconcile.execute({ kind: "member", target: "founder" });
    await reconcile.execute({ kind: "member", target: "user-2" });
    await core.useCases.changeMemberRole.execute({ tenantId: first, userId: "user-2", role: "tenant-admin", caller: caller("founder") });
    await core.useCases.changeMemberRole.execute({ tenantId: first, userId: "founder", role: "trader", caller: caller("user-2") });
    await reconcile.execute({ kind: "member", target: "founder" });
    await reconcile.execute({ kind: "member", target: "user-2" });

    expect(keycloak.rolesOf(first, "founder")).toEqual(["trader"]);
    expect(keycloak.rolesOf(second, "founder")).toEqual(["tenant-admin"]);
    expect(keycloak.rolesOf(first, "user-2")).toEqual(["tenant-admin"]);
  });

  it("tells a user it does not know from every other refusal", async () => {
    const identity = provider();
    await identity.ensureOrganization(T1, "Acme", "active");

    await expect(identity.addMember(T1, DELETED_USER)).rejects.toBeInstanceOf(IdentityUserGone);
    keycloak.failures = [403];
    await expect(identity.addMember(T1, "user-1")).rejects.not.toBeInstanceOf(IdentityUserGone);
  });

  it("retries a 503 and a 429 and then succeeds", async () => {
    const identity = provider();
    keycloak.failures = [503, 429];

    await identity.ensureOrganization(T1, "Acme", "active");

    expect(keycloak.organizations).toHaveLength(1);
  });

  it.each([400, 403, 404])("does not retry a %i, and reports it as a refusal with its status", async (status) => {
    const identity = provider();
    keycloak.failures = [status];

    await expect(identity.ensureOrganization(T1, "Acme", "active")).rejects.toMatchObject({ name: "IdentityProviderRejected", status });
    expect(keycloak.calls).toHaveLength(1);
  });

  it("names the operation in every refusal", async () => {
    const identity = await memberOf();
    for (const [operation, run] of [
      ["ensureOrganization", () => identity.ensureOrganization(T1, "Acme", "active")],
      ["addMember", () => identity.addMember(T1, "user-1")],
      ["setRole", () => identity.setRole(T1, "user-1", "trader")],
    ] as const) {
      keycloak.failures = [403];
      await expect(run()).rejects.toThrow(new RegExp(`refused ${operation}`));
    }
  });

  it("reports a 401 that a new token does not cure as a refusal", async () => {
    const identity = provider();
    keycloak.validFrom = 1_000;

    await expect(identity.ensureOrganization(T1, "Acme", "active")).rejects.toMatchObject({ name: "IdentityProviderRejected", status: 401 });
    expect(keycloak.calls).toHaveLength(1);
  });

  it("reports a client secret the token endpoint refuses as a refusal", async () => {
    const identity = provider({ clientSecret: "wrong" });

    await expect(identity.ensureOrganization(T1, "Acme", "active")).rejects.toMatchObject({ name: "IdentityProviderRejected", status: 401 });
    expect(keycloak.calls).toEqual([]);
  });

  it("gives up after three attempts and reports 5xx and 429 as unavailable", async () => {
    const identity = provider();
    keycloak.failures = [502, 503, 429];

    await expect(identity.ensureOrganization(T1, "Acme", "active")).rejects.toBeInstanceOf(IdentityProviderUnavailable);
    expect(keycloak.calls).toHaveLength(3);
  });

  it("opens the circuit after five failures in a row and then fails without asking Keycloak", async () => {
    const identity = provider({ attempts: 1, breakerOpenMs: 60_000 });
    keycloak.failures = [500, 500, 500, 500, 500];
    for (let n = 0; n < 5; n += 1) await expect(identity.ensureOrganization(T1, "Acme", "active")).rejects.toBeInstanceOf(IdentityProviderUnavailable);

    await expect(identity.ensureOrganization(T1, "Acme", "active")).rejects.toThrow(/unavailable for ensureOrganization/);
    expect(keycloak.calls).toHaveLength(5);
  });

  it("does not come back before the Retry-After of the admin API or of the token endpoint", async () => {
    // Longer than the budget, so a call that heeds it gives up at once instead of trying again.
    keycloak.retryAfter = "60";
    keycloak.failures = [503];
    await expect(provider().ensureOrganization(T1, "Acme", "active")).rejects.toBeInstanceOf(IdentityProviderUnavailable);
    expect(keycloak.calls).toHaveLength(1);

    keycloak.tokenStatus = 503;
    const asked = vi.fn(fetch);
    await expect(provider({ fetch: asked }).ensureOrganization(T1, "Acme", "active")).rejects.toBeInstanceOf(IdentityProviderUnavailable);
    expect(asked).toHaveBeenCalledOnce();
  });

  it("reports one call more than may be under way as unavailable, without asking Keycloak", async () => {
    const identity = provider({ attempts: 1, maxConcurrent: 1, timeoutMs: 300 });
    keycloak.hang = true;
    const running = identity.ensureOrganization(T1, "Acme", "active").catch(() => undefined);

    await expect(identity.ensureOrganization(T1, "Acme", "active")).rejects.toBeInstanceOf(IdentityProviderUnavailable);
    await running;
    expect(keycloak.calls.length).toBeLessThanOrEqual(1);
  });

  it("lets trial calls through after the open time, and closes the circuit when they pass", async () => {
    const identity = provider({ attempts: 1 });
    keycloak.failures = [500, 500, 500, 500, 500];
    for (let n = 0; n < 5; n += 1) await identity.ensureOrganization(T1, "Acme", "active").catch(() => undefined);

    await new Promise((resolve) => setTimeout(resolve, 60));

    await expect(identity.ensureOrganization(T1, "Acme", "active")).resolves.toBeUndefined();
    await expect(identity.ensureOrganization(T1, "Acme", "active")).resolves.toBeUndefined();
  });

  it("does not let refusals open the circuit", async () => {
    const identity = provider({ attempts: 1 });
    keycloak.failures = [403, 403, 403, 403, 403, 403];
    for (let n = 0; n < 6; n += 1) await identity.ensureOrganization(T1, "Acme", "active").catch(() => undefined);

    await expect(identity.ensureOrganization(T1, "Acme", "active")).resolves.toBeUndefined();
  });

  it("does not count a stale token toward the circuit, even right after real failures", async () => {
    const identity = provider({ attempts: 1 });
    await identity.ensureOrganization(T1, "Acme", "active");
    keycloak.failures = [500, 500, 500, 500];
    for (let n = 0; n < 4; n += 1) await identity.ensureOrganization(T1, "Acme", "active").catch(() => undefined);
    keycloak.validFrom = keycloak.tokensIssued;
    await expect(identity.ensureOrganization(T1, "Acme", "active")).rejects.toBeInstanceOf(IdentityProviderUnavailable);

    // A fifth failure in a row would have opened the circuit; the new token is used instead.
    await expect(identity.ensureOrganization(T1, "Acme", "active")).resolves.toBeUndefined();
  });

  it("gives a call KEYCLOAK_TIMEOUT_MS to answer, each attempt anew, and then reports Keycloak as unavailable", async () => {
    const { keycloakTimeoutMs } = loadConfig({ APP_ENV: "local", KEYCLOAK_TIMEOUT_MS: "100" });
    const identity = provider({ attempts: 2, timeoutMs: keycloakTimeoutMs });
    keycloak.hang = true;
    const started = Date.now();

    await expect(identity.ensureOrganization(T1, "Acme", "active")).rejects.toBeInstanceOf(IdentityProviderUnavailable);
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(190);
    // The default is 3 s for one attempt alone.
    expect(waited).toBeLessThan(3000);
    expect(keycloak.calls).toHaveLength(2);
  });

  it("reports a Keycloak that cannot be reached as unavailable", async () => {
    const identity = provider({ url: "http://127.0.0.1:9" });

    await expect(identity.ensureOrganization(T1, "Acme", "active")).rejects.toBeInstanceOf(IdentityProviderUnavailable);
  });

  it("reports a token endpoint that is down as unavailable", async () => {
    const identity = provider();
    keycloak.tokenStatus = 503;

    await expect(identity.addMember(T1, "user-1")).rejects.toBeInstanceOf(IdentityProviderUnavailable);
  });
});
