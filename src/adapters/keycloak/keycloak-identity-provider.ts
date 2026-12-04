import {
  BrokenCircuitError,
  ConsecutiveBreaker,
  ExponentialBackoff,
  TaskCancelledError,
  TimeoutStrategy,
  circuitBreaker,
  handleWhen,
  retry,
  timeout,
  wrap,
} from "cockatiel";
import { ROLES, isRole } from "../../domain/role.js";
import type { Role } from "../../domain/role.js";
import { IdentityProviderRejected, IdentityProviderUnavailable } from "../../usecases/errors.js";
import type { IdentityProvider } from "../../usecases/ports.js";

export interface KeycloakSettings {
  /** Where Keycloak answers, e.g. http://identity:8080 (no /admin, no realm). */
  url: string;
  realm: string;
  /** A confidential client whose service account may manage the realm's organizations. */
  clientId: string;
  clientSecret: string;
  /** One HTTP attempt, token requests included. */
  timeoutMs?: number;
  /** Attempts per call, the first one included. */
  attempts?: number;
  /** The first wait before another attempt and the longest one (exponential, with jitter). */
  retryInitialMs?: number;
  retryMaxMs?: number;
  /** Failures in a row that open the circuit, and how long it stays open before one trial call. */
  breakerAfter?: number;
  breakerOpenMs?: number;
  fetch?: typeof fetch;
  nowMs?: () => number;
}

/** An answer with a status the call does not accept. */
class KeycloakStatusError extends Error {
  constructor(readonly status: number) {
    super(`Keycloak answered ${status}`);
    this.name = "KeycloakStatusError";
  }
}

/** A 401 to a cached token (revoked, or Keycloak restarted with new keys): worth one more try with a new token. */
class StaleTokenError extends KeycloakStatusError {}

/** The same call may well pass a moment later: the network failed, an attempt timed out, Keycloak is busy or down. */
function mayPassSoon(error: unknown): boolean {
  if (error instanceof StaleTokenError || error instanceof TaskCancelledError) return true;
  if (error instanceof KeycloakStatusError) return error.status === 429 || error.status >= 500;
  // fetch: a TypeError when the network fails; AbortError or TimeoutError when its signal fires.
  return error instanceof TypeError || (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"));
}

// A stale token says nothing about Keycloak's health, so it is retried without counting toward the circuit.
const countsAgainstKeycloak = (error: unknown): boolean => mayPassSoon(error) && !(error instanceof StaleTokenError);

interface Request {
  query?: Record<string, string>;
  body?: unknown;
  /** Statuses outside 2xx that are a fine answer, e.g. 409 for something that is there already. */
  accept?: readonly number[];
}

// A token is renewed this long before Keycloak says it expires, so it never runs out on the way.
const TOKEN_MARGIN_MS = 30_000;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const listOf = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter(isObject) : []);
const segment = encodeURIComponent;

/**
 * The identity provider over Keycloak's admin REST API (Keycloak 26.8 with Organizations, ADR-033). A tenant is an
 * organization whose name and alias are the tenant id: the alias is what a token's "organization" claim carries, and
 * the exact search finds an organization by name. The tenant's own name, which need not be unique, is the description.
 * A role is a membership in one of the organization's two top-level groups, "tenant-admin" and "trader" (token
 * contract v2, ADR-059); the groups never get role mappings, since Keycloak would copy those into every token.
 *
 * Every HTTP call has a timeout, retries with backoff and jitter (only for what may pass soon) and goes through one
 * circuit breaker shared by all calls, so an outage costs a fast failure instead of a timeout per item (REL-04).
 * What is left after the retries comes out as IdentityProviderUnavailable (no answer, a timeout, an open circuit,
 * 429, 5xx) or IdentityProviderRejected with the status (any other refusal); the identity-sync worker retries the
 * first soon and the second slowly. Every operation can be repeated.
 */
export class KeycloakIdentityProvider implements IdentityProvider {
  private readonly adminBase: string;
  private readonly tokenUrl: string;
  private readonly http: typeof fetch;
  private readonly nowMs: () => number;
  private readonly timeoutMs: number;
  private readonly policy;
  private token: { value: string; renewAtMs: number } | null = null;
  private pendingToken: Promise<string> | null = null;

  constructor(private readonly settings: KeycloakSettings) {
    const root = settings.url.replace(/\/+$/, "");
    this.adminBase = `${root}/admin/realms/${segment(settings.realm)}`;
    this.tokenUrl = `${root}/realms/${segment(settings.realm)}/protocol/openid-connect/token`;
    this.http = settings.fetch ?? fetch;
    this.nowMs = settings.nowMs ?? Date.now;
    this.timeoutMs = settings.timeoutMs ?? 3000;
    // The retry is outermost, so every attempt passes the breaker and has a timeout of its own.
    this.policy = wrap(
      retry(handleWhen(mayPassSoon), {
        maxAttempts: Math.max(0, (settings.attempts ?? 3) - 1),
        backoff: new ExponentialBackoff({ initialDelay: settings.retryInitialMs ?? 250, maxDelay: settings.retryMaxMs ?? 2000 }),
      }),
      circuitBreaker(handleWhen(countsAgainstKeycloak), {
        halfOpenAfter: settings.breakerOpenMs ?? 10_000,
        breaker: new ConsecutiveBreaker(settings.breakerAfter ?? 5),
      }),
      timeout(this.timeoutMs, TimeoutStrategy.Aggressive),
    );
  }

  ensureOrganization(tenantId: string, name: string): Promise<void> {
    return this.named("ensureOrganization", async () => {
      let organizationId = await this.findOrganization(tenantId);
      if (organizationId === null) {
        // 409: another instance created it a moment ago. The answer has no body to rely on, so it is read back.
        await this.send("POST", "/organizations", { body: { name: tenantId, alias: tenantId, description: name, enabled: true }, accept: [409] });
        organizationId = await this.organizationOf(tenantId);
      }
      // Also for an organization that was there: one of its groups may have been deleted by hand.
      await this.roleGroups(organizationId);
    });
  }

  addMember(tenantId: string, userId: string): Promise<void> {
    return this.named("addMember", async () => {
      const organizationId = await this.organizationOf(tenantId);
      // The body is the user id as a JSON string; 409: a member already.
      await this.send("POST", `/organizations/${segment(organizationId)}/members`, { body: userId, accept: [409] });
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

  private async findOrganization(tenantId: string): Promise<string | null> {
    const { json } = await this.send("GET", "/organizations", { query: { search: tenantId, exact: "true", max: "5" } });
    const found = listOf(json).find((organization) => organization["alias"] === tenantId);
    return typeof found?.["id"] === "string" ? found["id"] : null;
  }

  /** A missing organization is neither an outage nor a refusal: the tenant item has not run yet, or someone removed it. */
  private async organizationOf(tenantId: string): Promise<string> {
    const id = await this.findOrganization(tenantId);
    if (id === null) throw new Error(`Keycloak has no organization for the tenant ${tenantId}`);
    return id;
  }

  /** Runs an operation and turns what failed into the port's two errors; anything else (a bug, an odd answer) stays. */
  private async named(operation: string, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (mayPassSoon(error) || error instanceof BrokenCircuitError) {
        throw new IdentityProviderUnavailable(`Keycloak is unavailable for ${operation}: ${detail}`, { cause: error });
      }
      if (error instanceof KeycloakStatusError) {
        throw new IdentityProviderRejected(error.status, `Keycloak refused ${operation}: ${detail}`, { cause: error });
      }
      throw error;
    }
  }

  /** One admin API call under the timeout, retry and breaker. */
  private send(method: string, path: string, request: Request = {}): Promise<{ status: number; json: unknown }> {
    return this.policy.execute(async ({ signal }) => {
      const cached = this.token !== null && this.nowMs() < this.token.renewAtMs;
      const query = request.query ? `?${new URLSearchParams(request.query).toString()}` : "";
      const hasBody = request.body !== undefined;
      const response = await this.http(`${this.adminBase}${path}${query}`, {
        method,
        headers: { authorization: `Bearer ${await this.accessToken()}`, accept: "application/json", ...(hasBody ? { "content-type": "application/json" } : {}) },
        ...(hasBody ? { body: JSON.stringify(request.body) } : {}),
        signal,
      });
      if (response.status === 401) {
        await response.body?.cancel();
        this.token = null;
        // A token fetched for this very call that is refused: the client lacks something, a new token will not help.
        throw cached ? new StaleTokenError(401) : new KeycloakStatusError(401);
      }
      if (!response.ok && !(request.accept ?? []).includes(response.status)) {
        await response.body?.cancel();
        throw new KeycloakStatusError(response.status);
      }
      const text = await response.text();
      return { status: response.status, json: parseJson(text) };
    });
  }

  /**
   * The service account's token (client credentials), kept until shortly before it expires. Calls that need one at the
   * same time share one request, which has its own timeout: it must not fail with the attempt that happened to start it.
   */
  private accessToken(): Promise<string> {
    if (this.token !== null && this.nowMs() < this.token.renewAtMs) return Promise.resolve(this.token.value);
    this.pendingToken ??= this.fetchToken().finally(() => {
      this.pendingToken = null;
    });
    return this.pendingToken;
  }

  private async fetchToken(): Promise<string> {
    const response = await this.http(this.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: this.settings.clientId, client_secret: this.settings.clientSecret }).toString(),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new KeycloakStatusError(response.status);
    }
    const body: unknown = await response.json();
    if (!isObject(body) || typeof body["access_token"] !== "string") throw new Error("Keycloak's token answer has no access_token");
    const lifetimeMs = (typeof body["expires_in"] === "number" ? body["expires_in"] : 60) * 1000;
    this.token = { value: body["access_token"], renewAtMs: this.nowMs() + lifetimeMs - TOKEN_MARGIN_MS };
    return this.token.value;
  }
}

function parseJson(text: string): unknown {
  if (text.length === 0) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
