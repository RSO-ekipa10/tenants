import { ROLES, isRole } from "../../domain/role.js";
import type { Role } from "../../domain/role.js";
import type { TenantStatus } from "../../domain/tenant.js";
import { IdentityProviderRejected, IdentityProviderUnavailable, IdentityUserGone } from "../../usecases/errors.js";
import type { IdentityProvider } from "../../usecases/ports.js";
import { ClientCredentialsToken } from "../http/client-credentials-token.js";
import { StaleToken, UnexpectedStatus, isObject, mayPassSoon, parseJson, refusedAtOnce, resiliencePolicy, retryAfterMs } from "../http/resilience.js";
import type { ResilienceSettings } from "../http/resilience.js";

export interface KeycloakSettings extends ResilienceSettings {
  /** Where Keycloak answers, e.g. http://identity:8080 (no /admin, no realm). */
  url: string;
  realm: string;
  /** A confidential client whose service account may manage the realm's organizations. */
  clientId: string;
  clientSecret: string;
  fetch?: typeof fetch;
  nowMs?: () => number;
}

interface Request {
  query?: Record<string, string>;
  body?: unknown;
  /** Statuses outside 2xx that are a fine answer, e.g. 409 for something that is there already. */
  accept?: readonly number[];
}

const listOf = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter(isObject) : []);
const segment = encodeURIComponent;

type Attributes = Record<string, string[]>;

interface FoundOrganization {
  id: string;
  enabled: boolean;
  attributes: Record<string, unknown>;
}

/** For the sign-in page's organization picker: its template sees only an organization's name, alias, domains and attributes. */
const pickerAttributes = (name: string, status: TenantStatus): Attributes => ({ displayName: [name], status: [status] });

const hasAttributes = (actual: Record<string, unknown>, wanted: Attributes): boolean =>
  Object.entries(wanted).every(([key, values]) => {
    const current = actual[key];
    return Array.isArray(current) && current.length === values.length && values.every((value, index) => current[index] === value);
  });

/**
 * The identity provider over Keycloak's admin REST API (Keycloak 26.8 with Organizations, ADR-033). A tenant is an
 * organization whose name and alias are the tenant id: the alias is what a token's "organization" claim carries, and
 * the exact search finds an organization by name. The tenant's own name, which need not be unique, is the description
 * and the attribute "displayName"; the attribute "status" is the tenant's ("active" or "suspended"). The organization
 * stays enabled while the tenant is suspended (ADR-066): a disabled one drops out of the tokens' "organization" claim,
 * which would lock its members out of reads and withdrawals too.
 * A role is a membership in one of the organization's two top-level groups, "tenant-admin" and "trader" (token
 * contract v2, ADR-059); the groups never get role mappings, since Keycloak would copy those into every token.
 *
 * Every HTTP call has a timeout, retries with backoff and jitter (only for what may pass soon) and goes through one
 * circuit breaker shared by all calls, so an outage costs a fast failure instead of a timeout per item.
 * What is left after the retries comes out as IdentityProviderUnavailable (no answer, a timeout, an open circuit,
 * 429, 5xx) or IdentityProviderRejected with the status (any other refusal); the identity-sync worker retries the
 * first soon and the second slowly. Every operation can be repeated.
 */
export class KeycloakIdentityProvider implements IdentityProvider {
  private readonly adminBase: string;
  private readonly http: typeof fetch;
  private readonly policy;
  private readonly serviceToken: ClientCredentialsToken;

  constructor(settings: KeycloakSettings) {
    const root = settings.url.replace(/\/+$/, "");
    this.adminBase = `${root}/admin/realms/${segment(settings.realm)}`;
    this.http = settings.fetch ?? fetch;
    this.policy = resiliencePolicy(settings);
    this.serviceToken = new ClientCredentialsToken({ ...settings, keycloakUrl: root });
  }

  ensureOrganization(tenantId: string, name: string, status: TenantStatus): Promise<void> {
    return this.named("ensureOrganization", async () => {
      const attributes = pickerAttributes(name, status);
      const found = await this.foundOrCreated(tenantId, name, attributes);
      // On their next sync, organizations from before the attributes get them, and one that an earlier version disabled
      // for a suspension is enabled again.
      if (!found.enabled || !hasAttributes(found.attributes, attributes)) await this.update(found.id, attributes);
      // Also for an organization that was there: one of its groups may have been deleted by hand.
      await this.roleGroups(found.id);
    });
  }

  createOrganizationIfMissing(tenantId: string, name: string, status: TenantStatus): Promise<void> {
    return this.named("createOrganizationIfMissing", async () => {
      const { id } = await this.foundOrCreated(tenantId, name, pickerAttributes(name, status));
      await this.roleGroups(id);
    });
  }

  addMember(tenantId: string, userId: string): Promise<void> {
    return this.named("addMember", async () => {
      const organizationId = await this.organizationOf(tenantId);
      // The body is the user id as a JSON string; 409: a member already; 404: no such user, as the organization was there.
      const { status } = await this.send("POST", `/organizations/${segment(organizationId)}/members`, { body: userId, accept: [409, 404] });
      if (status === 404) throw new IdentityUserGone();
    });
  }

  setRole(tenantId: string, userId: string, role: Role): Promise<void> {
    return this.named("setRole", async () => {
      const organizationId = await this.organizationOf(tenantId);
      const groups = await this.roleGroups(organizationId);
      const groupMember = (groupId: string) => `/organizations/${segment(organizationId)}/groups/${segment(groupId)}/members/${segment(userId)}`;
      // Joining a group the user is in answers 409 and leaving one the user is not in answers 400, so only what differs
      // is changed. The new group comes first: the user is never without a role in between. A 409 on the join means
      // another run got there first.
      const current = await this.groupsOfMember(organizationId, userId);
      const wanted = groups.get(role);
      if (wanted !== undefined && !current.has(wanted)) await this.send("PUT", groupMember(wanted), { accept: [409] });
      for (const [other, groupId] of groups) {
        if (other !== role && current.has(groupId)) await this.send("DELETE", groupMember(groupId));
      }
    });
  }

  /** The organization's two role groups by role, created when missing (409: another instance was first). */
  private async roleGroups(organizationId: string): Promise<Map<Role, string>> {
    const path = `/organizations/${segment(organizationId)}/groups`;
    const read = async (): Promise<Map<Role, string>> => {
      // Without a search the answer is the organization's top-level groups, which is where the role groups live.
      const { json } = await this.send("GET", path, { query: { briefRepresentation: "true", max: "100" } });
      const groups = new Map<Role, string>();
      for (const group of listOf(json)) {
        if (isRole(group["name"]) && typeof group["id"] === "string") groups.set(group["name"], group["id"]);
      }
      return groups;
    };
    const groups = await read();
    const missing = ROLES.filter((role) => !groups.has(role));
    if (missing.length === 0) return groups;
    for (const role of missing) await this.send("POST", path, { body: { name: role }, accept: [409] });
    const created = await read();
    const absent = ROLES.filter((role) => !created.has(role));
    if (absent.length > 0) throw new Error(`The organization groups ${absent.join(", ")} are missing right after their creation`);
    return created;
  }

  /** The ids of the organization's groups the user is in; 404 when the user is no member. */
  private async groupsOfMember(organizationId: string, userId: string): Promise<Set<string>> {
    const path = `/organizations/${segment(organizationId)}/members/${segment(userId)}/groups`;
    const { json } = await this.send("GET", path, { query: { briefRepresentation: "true", max: "100" } });
    return new Set(listOf(json).flatMap((group) => (typeof group["id"] === "string" ? [group["id"]] : [])));
  }

  /** The organization's id, whether it is enabled and its attributes; a representation without `enabled` counts as enabled. */
  private async findOrganization(tenantId: string): Promise<FoundOrganization | null> {
    // The brief representation, the search's default, leaves the attributes out.
    const query = { search: tenantId, exact: "true", briefRepresentation: "false", max: "5" };
    const { json } = await this.send("GET", "/organizations", { query });
    const found = listOf(json).find((organization) => organization["alias"] === tenantId);
    if (typeof found?.["id"] !== "string") return null;
    const attributes = found["attributes"];
    return { id: found["id"], enabled: found["enabled"] !== false, attributes: isObject(attributes) ? attributes : {} };
  }

  /** A missing organization is neither an outage nor a refusal: the tenant item has not run yet, or someone removed it. */
  private async foundOrganization(tenantId: string): Promise<FoundOrganization> {
    const found = await this.findOrganization(tenantId);
    if (found === null) throw new Error(`Keycloak has no organization for the tenant ${tenantId}`);
    return found;
  }

  private async foundOrCreated(tenantId: string, name: string, attributes: Attributes): Promise<FoundOrganization> {
    const found = await this.findOrganization(tenantId);
    if (found !== null) return found;
    const body = { name: tenantId, alias: tenantId, description: name, enabled: true, attributes };
    const { status } = await this.send("POST", "/organizations", { body, accept: [409] });
    // The answer has no body to rely on, so it is read back. 409: another instance created it a moment ago.
    const made = await this.findOrganization(tenantId);
    if (made !== null) return made;
    // Or the alias is there under another name: somebody renamed the organization in the admin console.
    if (status === 409) throw new IdentityProviderRejected(409, `Keycloak has the organization with the alias ${tenantId} under another name; its name has to be the alias`);
    throw new Error(`Keycloak has no organization for the tenant ${tenantId} right after its creation`);
  }

  private async organizationOf(tenantId: string): Promise<string> {
    return (await this.foundOrganization(tenantId)).id;
  }

  /**
   * Sets the attributes and enables the organization in one PUT. PUT replaces the whole representation (domains,
   * attributes), so it starts from the one Keycloak has, and attributes set by someone else stay.
   */
  private async update(organizationId: string, attributes: Attributes): Promise<void> {
    const path = `/organizations/${segment(organizationId)}`;
    const { json } = await this.send("GET", path);
    if (!isObject(json)) throw new Error(`Keycloak answered no organization for ${organizationId}`);
    const existing = isObject(json["attributes"]) ? json["attributes"] : {};
    await this.send("PUT", path, { body: { ...json, enabled: true, attributes: { ...existing, ...attributes } } });
  }

  /** Runs an operation and turns what failed into the port's two errors; anything else (a bug, an odd answer) stays. */
  private async named(operation: string, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      if (error instanceof IdentityUserGone) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      if (mayPassSoon(error) || refusedAtOnce(error)) {
        throw new IdentityProviderUnavailable(`Keycloak is unavailable for ${operation}: ${detail}`, { cause: error });
      }
      if (error instanceof UnexpectedStatus) {
        throw new IdentityProviderRejected(error.status, `Keycloak refused ${operation}: ${detail}`, { cause: error });
      }
      throw error;
    }
  }

  /** One admin API call under the timeout, retry and breaker. */
  private send(method: string, path: string, request: Request = {}): Promise<{ status: number; json: unknown }> {
    return this.policy.execute(async ({ signal }) => {
      const token = await this.serviceToken.token();
      const query = request.query ? `?${new URLSearchParams(request.query).toString()}` : "";
      const hasBody = request.body !== undefined;
      const response = await this.http(`${this.adminBase}${path}${query}`, {
        method,
        headers: { authorization: `Bearer ${token.value}`, accept: "application/json", ...(hasBody ? { "content-type": "application/json" } : {}) },
        ...(hasBody ? { body: JSON.stringify(request.body) } : {}),
        signal,
      });
      if (response.status === 401) {
        await response.body?.cancel();
        this.serviceToken.forget();
        // A token fetched for this very call that is refused: the client lacks something, a new token will not help.
        throw token.cached ? new StaleToken("Keycloak", 401) : new UnexpectedStatus("Keycloak", 401);
      }
      if (!response.ok && !(request.accept ?? []).includes(response.status)) {
        await response.body?.cancel();
        throw new UnexpectedStatus("Keycloak", response.status, retryAfterMs(response.headers));
      }
      const text = await response.text();
      return { status: response.status, json: parseJson(text) };
    });
  }
}
