import { UnexpectedStatus, isObject, retryAfterMs } from "./resilience.js";
import type { CallPolicy } from "./resilience.js";

export interface ClientCredentialsSettings {
  /** Keycloak's base URL, e.g. http://identity:8080 (no realm). */
  keycloakUrl: string;
  realm: string;
  clientId: string;
  clientSecret: string;
  /** The token request's own timeout. Default 3000. */
  timeoutMs?: number;
  /** The circuit of the token endpoint, for a caller whose own circuit belongs to another service. */
  circuit?: CallPolicy;
  fetch?: typeof fetch;
  nowMs?: () => number;
}

export interface ServiceToken {
  value: string;
  /** Taken from the cache: a 401 to it may be cured by a new one, a 401 to a fresh one will not be. */
  cached: boolean;
}

// Renewed this long before Keycloak says it expires, so it never runs out on the way.
const RENEW_MARGIN_MS = 30_000;
// Keycloak always names the lifetime; this is for an answer that does not.
const ASSUMED_LIFETIME_S = 60;

/**
 * A client-credentials token of one client, kept until shortly before it expires. Calls that need one at the same time
 * share one request, which has a timeout of its own: it must not fail with the attempt that happened to start it.
 * Failures are thrown as they are (a network error, UnexpectedStatus, an open circuit); the caller's resilience policy
 * decides. The circuit sees requests only: tokens from the cache would count as successes and keep it closed while
 * Keycloak is down.
 */
export class ClientCredentialsToken {
  private readonly tokenUrl: string;
  private readonly http: typeof fetch;
  private readonly nowMs: () => number;
  private current: { value: string; renewAtMs: number } | null = null;
  private pending: Promise<string> | null = null;

  constructor(private readonly settings: ClientCredentialsSettings) {
    this.tokenUrl = `${settings.keycloakUrl.replace(/\/+$/, "")}/realms/${encodeURIComponent(settings.realm)}/protocol/openid-connect/token`;
    this.http = settings.fetch ?? fetch;
    this.nowMs = settings.nowMs ?? Date.now;
  }

  async token(): Promise<ServiceToken> {
    if (this.current !== null && this.nowMs() < this.current.renewAtMs) return { value: this.current.value, cached: true };
    const { circuit } = this.settings;
    this.pending ??= (circuit === undefined ? this.fetchToken() : circuit.execute(() => this.fetchToken())).finally(() => {
      this.pending = null;
    });
    return { value: await this.pending, cached: false };
  }

  /** The other side refused the token: the next call gets a new one. */
  forget(): void {
    this.current = null;
  }

  private async fetchToken(): Promise<string> {
    const response = await this.http(this.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: this.settings.clientId, client_secret: this.settings.clientSecret }).toString(),
      signal: AbortSignal.timeout(this.settings.timeoutMs ?? 3000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new UnexpectedStatus("Keycloak", response.status, retryAfterMs(response.headers));
    }
    const body: unknown = await response.json();
    if (!isObject(body) || typeof body["access_token"] !== "string") throw new Error("Keycloak's token answer has no access_token");
    const lifetimeMs = (typeof body["expires_in"] === "number" ? body["expires_in"] : ASSUMED_LIFETIME_S) * 1000;
    this.current = { value: body["access_token"], renewAtMs: this.nowMs() + lifetimeMs - RENEW_MARGIN_MS };
    return this.current.value;
  }
}
