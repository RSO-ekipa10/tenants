import { memberJoinedEvent } from "../domain/events.js";
import { newMembership } from "../domain/membership.js";
import type { Role } from "../domain/role.js";
import type { Tenant } from "../domain/tenant.js";
import { DependencyUnavailable, Forbidden, NotFound } from "./errors.js";
import type { Caller, FeatureFlags, ShareAdmission, UseCaseDeps } from "./ports.js";
import { eventContext, outboxMessage } from "./support.js";
import { assertJoinable } from "./tenant-status.js";

export interface ShareJoinInput {
  /** The share-link token, a secret: it goes to markets in a request body and into nothing else (no log, error or event). */
  token: string;
  /** The e-mail claims of the caller's token. */
  email: string | null;
  emailVerified: boolean;
  caller: Caller;
}

export interface ShareJoinResult {
  /** What the sign-in scope names after "chance-organization:"; the organization's alias is the tenant id. */
  alias: string;
  tenantId: string;
  name: string;
  marketId: string;
  role: Role;
  /** This call added the membership. */
  joined: boolean;
}

// A link lets people trade; it never makes anyone an admin.
const SHARE_JOIN_ROLE: Role = "trader";

// One answer for every link that cannot be used, so the endpoint tells a guesser nothing.
const linkNotFound = (): NotFound => new NotFound("share_link_not_found", "No valid share link has this token");

/**
 * A signed-in user presents a market's share link (POST /v1/share-joins). markets says what the link lets the caller do
 * (contracts/markets-admission.openapi.yaml), outside any transaction, so nothing is held while it answers; this use
 * case adds the trader membership when the answer is "join".
 *
 * Repeating it is safe: a member of the market's organization gets the membership back and nothing is written (also
 * for a link meant for members only). A new membership is stored like an invite's, with MemberJoined (via
 * "share_link" and the market) and the identity-sync item in one transaction.
 *
 * While the flag "share-links" is off for the market's organization, nobody new joins it this way.
 */
export class ShareJoin {
  constructor(
    private readonly deps: UseCaseDeps,
    private readonly admission: ShareAdmission,
    private readonly flags: FeatureFlags,
  ) {}

  async execute(input: ShareJoinInput): Promise<ShareJoinResult> {
    const { store, logger } = this.deps;
    const answer = await this.admission.admit({ token: input.token, userEmail: input.email, emailVerified: input.emailVerified });
    // The reasons are built from statuses and error names, never from the token.
    if (answer.kind === "unavailable") {
      logger.warn({ reason: answer.reason }, "markets could not be asked about a share link");
      throw new DependencyUnavailable("market_service_unavailable", "The market service cannot be asked right now; try again shortly");
    }
    if (answer.kind === "no_service_token") {
      // Answered like signing keys that cannot be fetched: Keycloak is out of reach, markets may be fine.
      logger.warn({ reason: answer.reason }, "No service token for markets could be had from the identity provider");
      throw new DependencyUnavailable("identity_provider_unavailable", "The identity provider cannot issue the token to ask the market service right now; try again shortly");
    }
    if (answer.kind === "not_found") throw linkNotFound();

    const tenant = await store.repositories.tenants.findById(answer.tenantId);
    if (tenant === null) {
      // markets names an organization this registry does not have: a fault between the two services, not the caller's.
      logger.error({ tenantId: answer.tenantId, marketId: answer.marketId }, "A share link names a tenant that does not exist");
      throw linkNotFound();
    }
    const result = (role: Role, joined: boolean): ShareJoinResult => ({ alias: tenant.id, tenantId: tenant.id, name: tenant.name, marketId: answer.marketId, role, joined });

    const existing = await store.repositories.memberships.find(tenant.id, input.caller.userId);
    if (existing !== null) return result(existing.role, false);
    assertJoinable(tenant);
    if (answer.decision === "members_only") throw new Forbidden("share_link_members_only", "This link is for members of the organization only");
    if (answer.decision === "denied") throw new Forbidden("share_link_not_permitted", "This link is not meant for this account");
    // Last: the reasons above stay true once the flag is on. The organization is the link's, never the token's.
    if (!(await this.flags.isOn("share-links", { tenantId: tenant.id, userId: input.caller.userId }))) {
      throw new Forbidden("share_links_not_enabled", "This organization does not use share links yet");
    }

    return this.join(tenant, answer.marketId, input.caller).then(
      () => result(SHARE_JOIN_ROLE, true),
      async (error: unknown) => {
        // The same user joined this organization at the same moment (another request, link or invite), and the primary
        // key refused the second membership: the one that exists now is the answer.
        const current = await store.repositories.memberships.find(tenant.id, input.caller.userId).catch(() => null);
        if (current !== null) return result(current.role, false);
        throw error;
      },
    );
  }

  private join(tenant: Tenant, marketId: string, caller: Caller): Promise<void> {
    return this.deps.store.transaction(async (repositories) => {
      // The lock that suspensions take: one that committed since the first check is seen.
      const current = await repositories.tenants.findById(tenant.id, { lock: true });
      if (current !== null) assertJoinable(current);
      const now = this.deps.clock.now();
      const membership = newMembership({ tenantId: tenant.id, userId: caller.userId, role: SHARE_JOIN_ROLE, now });
      await repositories.memberships.insert(membership);
      const event = memberJoinedEvent(membership, eventContext(this.deps, caller, now), { via: "share_link", marketId });
      await repositories.outbox.add(outboxMessage("MemberJoined", event, caller.userId, now));
      await repositories.identitySync.enqueue("member", caller.userId, now);
    });
  }
}
