import type { Config } from "../../config.js";
import type { ShareAdmission } from "../../usecases/ports.js";
import { ClientCredentialsToken } from "../http/client-credentials-token.js";
import { circuitPolicy } from "../http/resilience.js";
import { MarketsClient } from "./markets-client.js";

type AdmissionConfig = Pick<Config, "keycloak" | "keycloakTimeoutMs" | "marketsUrl" | "marketsClient" | "marketsTimeoutMs" | "outgoing">;

/**
 * markets' admission check, or null when markets or Keycloak is not configured (APP_ENV=local only). Its token comes
 * from MARKETS_ADMISSION_CLIENT_ID, never from the admin client of the identity sync.
 */
export function buildShareAdmission(config: AdmissionConfig, options: { fetch?: typeof fetch } = {}): ShareAdmission | null {
  if (config.keycloak === null || config.marketsUrl === null || config.marketsClient === null) return null;
  const http = options.fetch === undefined ? {} : { fetch: options.fetch };
  const tokens = new ClientCredentialsToken({
    keycloakUrl: config.keycloak.url,
    realm: config.keycloak.realm,
    ...config.marketsClient,
    // Keycloak answers this request, so it gets Keycloak's timeout, not markets'.
    timeoutMs: config.keycloakTimeoutMs,
    circuit: circuitPolicy(config.outgoing),
    ...http,
  });
  return new MarketsClient({ ...config.outgoing, baseUrl: config.marketsUrl, tokens, timeoutMs: config.marketsTimeoutMs, ...http });
}

/** Stands in where markets is not configured: every link answers "unavailable", so a share join is a 503, not a guess. */
export const unconfiguredShareAdmission: ShareAdmission = {
  admit: () => Promise.resolve({ kind: "unavailable", reason: "MARKETS_BASE_URL is not set" }),
};
