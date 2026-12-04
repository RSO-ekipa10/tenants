import { BrokenCircuitError, TaskCancelledError } from "cockatiel";
import type { ShareAdmission, ShareAdmissionOutcome, ShareAdmissionRequest, ShareLinkType } from "../../usecases/ports.js";
import type { ServiceToken } from "../http/client-credentials-token.js";
import { StaleToken, UnexpectedStatus, isObject, parseJson, resiliencePolicy } from "../http/resilience.js";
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

/**
 * markets' admission check of share links (contracts/markets-admission.openapi.yaml), with this service's token for
 * markets. The share-link token is a secret: it goes into the request body only, and no reason or error of this class
 * holds it (they are built from error names and statuses).
 *
 * The call only asks, so repeating it is always safe: timeout per attempt, retries on what may pass soon, one circuit
 * for all calls (REL-04). It never throws. 404 and markets' answer are outcomes; everything else (markets out of reach,
 * 400, 403, a fresh token refused, an answer nobody agreed on) is "unavailable": nothing is known and nothing changed.
 */
export class MarketsClient implements ShareAdmission {
  private readonly url: string;
  private readonly http: typeof fetch;
  private readonly policy;

  constructor(private readonly settings: MarketsClientSettings) {
    this.url = `${settings.baseUrl.replace(/\/+$/, "")}/v1/internal/share-links/admission`;
    this.http = settings.fetch ?? fetch;
    this.policy = resiliencePolicy(settings);
  }

  async admit(request: ShareAdmissionRequest): Promise<ShareAdmissionOutcome> {
    try {
      return await this.policy.execute(({ signal }) => this.ask(request, signal));
    } catch (error) {
      if (error instanceof BrokenCircuitError) return { kind: "unavailable", reason: "the circuit to markets is open" };
      if (error instanceof TaskCancelledError) return { kind: "unavailable", reason: "markets gave no answer in time" };
      if (error instanceof UnexpectedStatus) return { kind: "unavailable", reason: error.message };
      return { kind: "unavailable", reason: error instanceof Error ? error.name : "unknown failure" };
    }
  }

  private async ask(request: ShareAdmissionRequest, signal: AbortSignal): Promise<ShareAdmissionOutcome> {
    const token = await this.settings.tokens.token();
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
      await response.body?.cancel();
      throw new UnexpectedStatus("markets", response.status);
    }
    return parseAdmission(parseJson(await response.text())) ?? { kind: "unavailable", reason: "markets answered something else than an admission" };
  }
}
