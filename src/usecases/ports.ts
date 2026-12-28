import type { CloudEvent } from "../domain/events.js";
import type { InviteCode } from "../domain/invite.js";
import type { Membership } from "../domain/membership.js";
import type { Role } from "../domain/role.js";
import type { Tenant, TenantStatus } from "../domain/tenant.js";
import type { FlagName } from "./flags.js";

// What the use cases need from outside; the adapters implement it (ADR-001).

/** Who acts, and in which request: the events of a use case carry it. */
export interface Caller {
  userId: string;
  correlationId: string;
  /** The request that caused the work; it becomes "causationid" of the events. */
  causationId: string;
}

/** A position in a list ordered by (at, key); the next page starts after it. */
export interface Keyset {
  at: Date;
  key: string;
}

export interface TenantRepository {
  /** Rejects with Conflict("slug_taken") when the slug exists. */
  insert(tenant: Tenant): Promise<void>;
  /**
   * With lock, the tenant row stays locked to the end of the transaction (SELECT ... FOR UPDATE): the changes of one
   * tenant's members that take it run one after the other.
   */
  findById(id: string, options?: { lock: boolean }): Promise<Tenant | null>;
  findBySlug(slug: string): Promise<Tenant | null>;
  /** Oldest first, by (createdAt, id), each with its number of members; only one status when it is given. */
  list(limit: number, after: Keyset | null, status: TenantStatus | null): Promise<TenantSummary[]>;
  /** Writes the status fields of the tenant (status, statusVersion, suspendedAt, suspendedReason); the rest stays. */
  updateStatus(tenant: Tenant): Promise<void>;
  /**
   * Inside a transaction: waits until no other transaction holds this user's creation lock, then holds it to the end
   * of this one, so the count below and the insert of one user's creations run one after the other.
   */
  lockCreator(userId: string): Promise<void>;
  /** The tenants this user created, whatever their status now. */
  countCreatedBy(userId: string): Promise<number>;
  /** How many tenants were created after `since`, and when the oldest of them was (null: none). */
  countCreatedSince(since: Date): Promise<{ count: number; oldest: Date | null }>;
}

/** A tenant as the platform admin's list shows it. */
export interface TenantSummary {
  tenant: Tenant;
  memberCount: number;
}

/** A membership of a user and its tenant. */
export interface UserOrganization {
  membership: Membership;
  tenant: Tenant;
}

export interface MembershipRepository {
  find(tenantId: string, userId: string): Promise<Membership | null>;
  /** A user's memberships with their tenants, oldest first, by (joinedAt, tenantId). */
  listByUser(userId: string, limit: number, after: Keyset | null): Promise<UserOrganization[]>;
  /** A tenant's members, oldest first, by (joinedAt, userId); only those of one role when it is given. */
  list(tenantId: string, limit: number, after: Keyset | null, role: Role | null): Promise<Membership[]>;
  countAdmins(tenantId: string): Promise<number>;
  /** Rejects with Conflict("already_member") when the user is in this tenant already. */
  insert(membership: Membership): Promise<void>;
  /** Returns the changed row; rejects with NotFound("member_not_found") when there is none. */
  updateRole(tenantId: string, userId: string, role: Role, now: Date): Promise<Membership>;
}

export interface InviteRepository {
  insert(invite: InviteCode): Promise<void>;
  /** With lock, the row stays locked to the end of the transaction (SELECT ... FOR UPDATE). */
  findByHash(codeHash: string, options?: { lock: boolean }): Promise<InviteCode | null>;
  incrementUses(codeHash: string): Promise<void>;
  /** A tenant's invites that still let somebody in at `now`, oldest first, by (createdAt, id). */
  listOpen(tenantId: string, now: Date, limit: number, after: Keyset | null): Promise<InviteCode[]>;
  /** The tenant's invites made after `since`, whether or not they still let somebody in, and when the oldest was made. */
  countSince(tenantId: string, since: Date): Promise<{ count: number; oldest: Date | null }>;
  /** Deletes the tenant's invite with this id; does nothing when it has none. */
  revoke(tenantId: string, id: string): Promise<void>;
  /** Deletes the tenant-admin invites of the tenant that this user made and that still let somebody in at `now`. */
  revokeAdminInvitesOf(tenantId: string, createdBy: string, now: Date): Promise<void>;
  /** Deletes the invites that expired before `olderThan`, used or not; returns how many went. */
  purgeExpired(olderThan: Date): Promise<number>;
}

export interface OutboxMessage {
  /** The event id, which the broker also uses to drop duplicates. */
  id: string;
  aggregateId: string;
  /** NATS subject. */
  subject: string;
  type: string;
  /** The whole CloudEvent. */
  payload: CloudEvent<unknown>;
  createdAt: Date;
}

export interface OutboxRow extends OutboxMessage {
  /** The trace of the request that wrote the row, which the store notes by itself; null when there was none. */
  traceparent: string | null;
  publishedAt: Date | null;
  attempts: number;
  lastError: string | null;
}

export interface OutboxRepository {
  add(message: OutboxMessage): Promise<void>;
  /**
   * Unpublished rows, oldest first, locked until the transaction ends; none while another transaction has a claim, so
   * only one relay publishes at a time. Call it inside a transaction: outside one the locks are gone as soon as the
   * rows are read.
   */
  claimBatch(limit: number): Promise<OutboxRow[]>;
  markPublished(id: string, at: Date): Promise<void>;
  /** Counts a failed attempt and keeps its error; the row stays unpublished. */
  markFailed(id: string, error: string): Promise<void>;
  /**
   * How many events were written under this subject after `since`, and when the oldest of them was (null: none). For a
   * time well within the retention: older rows may be gone.
   */
  countSince(subject: string, since: Date): Promise<{ count: number; oldest: Date | null }>;
  /** When the oldest unpublished event was written; null when none waits. */
  oldestWaiting(): Promise<Date | null>;
  /** Deletes the rows published before `olderThan`, never an unpublished one; returns how many went. */
  purgePublished(olderThan: Date): Promise<number>;
}

export type IdentitySyncKind = "tenant" | "member";

/** Something the identity provider has to be made to match: an organization, or one user's memberships and roles. */
export interface IdentitySyncItem {
  /** "tenant/<tenantId>" or "member/<userId>"; one item per user covers all of that user's memberships. */
  key: string;
  kind: IdentitySyncKind;
  /** The tenant id or the user id of the key. */
  target: string;
  /**
   * From one counter for all keys, so never issued twice, also not after the key was finished and queued again: it says
   * whether the change that was worked on is still the newest.
   */
  version: number;
  /** A new one with every claim, never issued twice: it says whether the claim is still the last one. */
  leaseToken: number;
  /** Failed attempts so far; the worker's backoff grows with them. */
  attempts: number;
  /** Queued by the daily check, not by a change; a change of the same key makes it one. */
  routine: boolean;
}

/** What a worker shows to finish or fail an item it claimed. */
export type IdentitySyncClaim = Pick<IdentitySyncItem, "key" | "version" | "leaseToken">;

export interface IdentitySyncRepository {
  /**
   * Queues the key, due at once, under a version higher than any issued before. A key already queued keeps its row
   * with the new version, no failed attempts and no error, so a change made while the old version is being worked on
   * is never lost. A lease stays as it is: the new version waits until that work is done, never runs beside it. It is a
   * change from then on, also when the daily check had queued the key.
   */
  enqueue(kind: IdentitySyncKind, target: string, now: Date): Promise<void>;
}

export interface Repositories {
  tenants: TenantRepository;
  memberships: MembershipRepository;
  invites: InviteRepository;
  outbox: OutboxRepository;
  identitySync: IdentitySyncRepository;
}

/**
 * The identity-sync queue as the worker sees it. Every call stands on its own, outside a transaction. Completing and
 * failing change nothing with the lease token of an earlier claim and answer false: another worker has had the item
 * since, or has it now.
 */
export interface IdentitySyncQueue {
  /**
   * Leases up to `limit` items that are due at `now` and not leased at `now`, changes before routine checks and each
   * oldest first, until `leaseUntil`, in one statement: two workers never get the same item. The due time stays. An item neither completed nor failed can be
   * claimed again once its lease has ended.
   */
  claimIdentitySync(limit: number, leaseUntil: Date, now: Date): Promise<IdentitySyncItem[]>;
  /**
   * Deletes the item if it still has the version of the claim. A row with a newer version (a change came in during the
   * work) stays and loses its lease, so the next poll takes it.
   */
  completeIdentitySync(claim: IdentitySyncClaim): Promise<boolean>;
  /**
   * If the item still has the version of the claim: counts the failure, keeps the error and makes it due at `retryAt`.
   * Either way the lease ends; a newer version keeps its own state.
   */
  failIdentitySync(claim: IdentitySyncClaim, error: string, retryAt: Date): Promise<boolean>;
  /** Queues the item's key once more, as a change of it would (IdentitySyncRepository.enqueue). */
  requeueIdentitySync(item: Pick<IdentitySyncItem, "kind" | "target">, now: Date): Promise<void>;
  /** True while a change of the key is queued: the identity provider may not match the database yet. */
  isIdentitySyncPending(key: string): Promise<boolean>;
  /**
   * Queues every tenant and every user with a membership as a routine check, each due at some moment within `spreadMs`
   * from `now`, unless that was done after `since`: of several instances that ask, one does it. Keys that are queued
   * already stay as they are. Returns how many it queued.
   */
  queueRoutineChecks(since: Date, now: Date, spreadMs: number): Promise<number>;
}

export interface Store extends IdentitySyncQueue {
  /** Outside a transaction: every call stands on its own. */
  readonly repositories: Repositories;
  /** All the work done through the given repositories commits together, or none of it does. */
  transaction<T>(work: (repositories: Repositories) => Promise<T>): Promise<T>;
  /** Cheap check that the store answers (readiness). */
  ping(): Promise<void>;
}

/**
 * The identity provider holds what the tokens say about tenants and roles. Only the identity-sync worker calls it, never
 * a request. Every method is idempotent, so calling it again is safe. It fails with IdentityProviderUnavailable (try
 * again soon) or IdentityProviderRejected (the provider answered no: trying again helps only once someone fixed why).
 */
export interface IdentityProvider {
  /**
   * The organization of the tenant exists, is enabled, holds its two groups, "tenant-admin" and "trader", and carries
   * the tenant's name and status. A suspended tenant's organization stays enabled (ADR-066): tokens keep naming it, so
   * its members can still read and withdraw, and the services refuse its changes themselves from TenantSuspended on.
   */
  ensureOrganization(tenantId: string, name: string, status: TenantStatus): Promise<void>;
  /** The same for an organization that is missing; one that is there keeps its name and its status. */
  createOrganizationIfMissing(tenantId: string, name: string, status: TenantStatus): Promise<void>;
  /** Fails with IdentityUserGone when the provider does not know the user. */
  addMember(tenantId: string, userId: string): Promise<void>;
  /**
   * The user is in exactly one of the organization's two role groups, the one of `role` (token contract v2: the tenant
   * role is a group of the token's organization). Other organizations and the realm roles stay as they are. The user
   * has to be a member already.
   */
  setRole(tenantId: string, userId: string, role: Role): Promise<void>;
}

/**
 * The message broker. The message id lets the broker drop a repeated publish of the same event; `headers` go with the
 * message, beside the event.
 */
export interface EventPublisher {
  publish(subject: string, event: CloudEvent<unknown>, messageId: string, headers?: Readonly<Record<string, string>>): Promise<void>;
}

/** The kinds of share link markets knows (contracts/markets-admission.openapi.yaml). */
export type ShareLinkType = "members" | "profiles" | "everyone";

export interface ShareAdmissionRequest {
  /** The share-link token: a secret, never logged and never put into a URL. */
  token: string;
  userEmail: string | null;
  emailVerified: boolean;
}

export type ShareAdmissionOutcome =
  | { kind: "answered"; decision: "join" | "members_only" | "denied"; linkType: ShareLinkType; tenantId: string; marketId: string }
  /** No valid link has this token. */
  | { kind: "not_found" }
  /** Markets could not be asked, or answered something else than agreed: nothing is known and nothing changed. */
  | { kind: "unavailable"; reason: string }
  /** The identity provider gave no service token for markets, so markets was not asked; nothing changed. */
  | { kind: "no_service_token"; reason: string };

/** Markets' admission check of share links. It never throws: a failure is an outcome too. */
export interface ShareAdmission {
  admit(request: ShareAdmissionRequest): Promise<ShareAdmissionOutcome>;
}

/** Whom a flag is asked for: the organization the request is about, which need not be the token's, and the token's user. */
export interface FlagSubject {
  tenantId: string;
  userId: string;
}

/** The switches of the service (ADR-073), asked anew each time they are needed. */
export interface FeatureFlags {
  /** Is it on for this user in this organization? Never rejects: what cannot be decided is the flag's default. */
  isOn(flag: FlagName, subject: FlagSubject): Promise<boolean>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  /** A UUIDv7. */
  newId(): string;
  /** At least 16 random bytes, base64url. */
  newInviteCode(): string;
}

export interface Logger {
  info(fields: object, message?: string): void;
  warn(fields: object, message?: string): void;
  error(fields: object, message?: string): void;
}

/** What the requests' use cases need. The identity provider is not part of it: no request calls it. */
export interface UseCaseDeps {
  store: Store;
  clock: Clock;
  ids: IdGenerator;
  logger: Logger;
}
