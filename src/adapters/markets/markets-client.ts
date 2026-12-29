import { BrokenCircuitError, BulkheadRejectedError, TaskCancelledError, wrap } from "cockatiel";
import type { ShareAdmission, ShareAdmissionOutcome, ShareAdmissionRequest, ShareLinkType } from "../../usecases/ports.js";
import type { ServiceToken } from "../http/client-credentials-token.js";
import {
  StaleToken,
  UnexpectedStatus,
  attemptTimeout,
  circuitPolicy,
  concurrencyLimit,
  isObject,
  mayPassSoon,
  parseJson,
  retryAfterMs,
  retryPolicy,
} from "../http/resilience.js";
import type { ResilienceSettings } from "../http/resilience.js";

/** Where the calls get their service token; ClientCredentialsToken in production. */
export interface ServiceTokenSource {
  token(): Promise<ServiceToken>;
  forget(): void;
}

export interface MarketsClientSettings extends ResilienceSettings {
  /** markets' base URL, e.g. http://markets:8080. */
  baseUrl: string;
  tokens: ServiceTokenSource;
  fetch?: typeof fetch;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DECISIONS = ["join", "members_only", "denied"] as const;
const LINK_TYPES: readonly ShareLinkType[] = ["members", "profiles", "everyone"];

type Answered = Extract<ShareAdmissionOutcome, { kind: "answered" }>;

/** markets' answer as contracts/markets-admission.openapi.yaml has it, or null when it is anything else. */
export function parseAdmission(body: unknown): Answered | null {
  if (!isObject(body)) return null;
  const decision = DECISIONS.find((known) => known === body["decision"]);
  const linkType = LINK_TYPES.find((known) => known === body["linkType"]);
  const { tenantId, marketId } = body;
  if (decision === undefined || linkType === undefined) return null;
  if (typeof tenantId !== "string" || !UUID.test(tenantId) || typeof marketId !== "string" || !UUID.test(marketId)) return null;
  return { kind: "answered", decision, linkType, tenantId: tenantId.toLowerCase(), marketId: marketId.toLowerCase() };
}

/** The service token could not be had, so markets was not asked. */
class NoServiceToken extends Error {
  constructor(cause: unknown) {
    super("No service token for markets", { cause });
    this.name = "NoServiceToken";
  }
}

/** A failure in a few words, from its kind and status only: a message may hold what was sent. */
function reasonOf(error: unknown, service: string): string {
  if (error instanceof BrokenCircuitError) return `the circuit to ${service} is open`;
  if (error instanceof BulkheadRejectedError) return `too many calls to ${service} are under way`;
  if (error instanceof TaskCancelledError || (error instanceof Error && error.name === "TimeoutError")) return `${service} gave no answer in time`;
  if (error instanceof UnexpectedStatus) return error.message;
  return error instanceof Error ? error.name : "unknown failure";
}

/**
 * markets' admission check of share links (contracts/markets-admission.openapi.yaml), with this service's token for
 * markets. The share-link token is a secret: it goes into the request body only, and no reason or error of this class
 * holds it (they are built from error names and statuses).
 *
 * The call only asks, so repeating it is always safe: retries on what may pass soon, and in each attempt first the
 * service token, then markets. Only the question to markets runs under markets' circuit and timeout; the token request
 * has Keycloak's, so a slow or failing Keycloak never opens markets' circuit.
 * It never throws. 404 and markets' answer are outcomes; no token is "no_service_token"; everything else (markets out
 * of reach, too many questions under way, 400, 403, a fresh token refused, an answer nobody agreed on) is "unavailable":
 * nothing is known and nothing changed.
 */
export class MarketsClient implements ShareAdmission {
  private readonly url: string;
  private readonly http: typeof fetch;
  private readonly limit;
  private readonly retry;
  private readonly markets;

  constructor(private readonly settings: MarketsClientSettings) {
    this.url = `${settings.baseUrl.replace(/\/+$/, "")}/v1/internal/share-links/admission`;
    this.http = settings.fetch ?? fetch;
    this.limit = concurrencyLimit(settings);
    this.retry = retryPolicy(settings, (error) => mayPassSoon(error instanceof NoServiceToken ? error.cause : error));
    this.markets = wrap(circuitPolicy(settings), attemptTimeout(settings));
  }

  async admit(request: ShareAdmissionRequest): Promise<ShareAdmissionOutcome> {
    try {
      return await this.limit.execute(() =>
        this.retry.execute(async () => {
          const token = await this.serviceToken();
          return this.markets.execute(({ signal }) => this.ask(request, token, signal));
        }),
      );
    } catch (error) {
      if (error instanceof NoServiceToken) return { kind: "no_service_token", reason: reasonOf(error.cause, "Keycloak") };
      return { kind: "unavailable", reason: reasonOf(error, "markets") };
    }
  }

  // The token request has a timeout and a circuit of its own (wiring.ts) and is shared by the calls that need a token at that moment.
  private async serviceToken(): Promise<ServiceToken> {
    try {
      return await this.settings.tokens.token();
    } catch (error) {
      throw new NoServiceToken(error);
    }
  }

  private async ask(request: ShareAdmissionRequest, token: ServiceToken, signal: AbortSignal): Promise<ShareAdmissionOutcome> {
    const response = await this.http(this.url, {
      method: "POST",
      headers: { authorization: `Bearer ${token.value}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ token: request.token, userEmail: request.userEmail, emailVerified: request.emailVerified }),
      signal,
    }).catch((error: unknown) => {
      // fetch rejects with whatever reason the timeout aborted it with; it is a timeout all the same.
      throw signal.aborted ? new TaskCancelledError() : error;
    });
    if (response.status === 404) {
      await response.body?.cancel();
      return { kind: "not_found" };
    }
    if (response.status === 401) {
      await response.body?.cancel();
      this.settings.tokens.forget();
      throw token.cached ? new StaleToken("markets", 401) : new UnexpectedStatus("markets", 401);
    }
    if (!response.ok) {
      const body = parseJson(await response.text().catch(() => ""));
      const problem = isObject(body) && typeof body["code"] === "string" ? body["code"] : null;
      throw new UnexpectedStatus("markets", response.status, retryAfterMs(response.headers), problem);
    }
    return parseAdmission(parseJson(await response.text())) ?? { kind: "unavailable", reason: "markets answered something else than an admission" };
  }
}
