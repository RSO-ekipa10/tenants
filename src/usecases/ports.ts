import type { CloudEvent } from "../domain/events.js";
import type { InviteCode } from "../domain/invite.js";
import type { Membership } from "../domain/membership.js";
import type { Role } from "../domain/role.js";
import type { Tenant } from "../domain/tenant.js";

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
  /** Oldest first, by (createdAt, id). */
  list(limit: number, after: Keyset | null): Promise<Tenant[]>;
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
  /** A tenant's members, oldest first, by (joinedAt, userId). */
  list(tenantId: string, limit: number, after: Keyset | null): Promise<Membership[]>;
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
  publishedAt: Date | null;
  attempts: number;
  lastError: string | null;
}

export interface OutboxRepository {
  add(message: OutboxMessage): Promise<void>;
  /**
   * Unpublished rows, oldest first, locked until the transaction ends. Call it inside a transaction: outside one the
   * locks are gone as soon as the rows are read.
   */
  claimBatch(limit: number): Promise<OutboxRow[]>;
  markPublished(id: string, at: Date): Promise<void>;
  /** Counts a failed attempt and keeps its error; the row stays unpublished. */
  markFailed(id: string, error: string): Promise<void>;
}

export interface Repositories {
  tenants: TenantRepository;
  memberships: MembershipRepository;
  invites: InviteRepository;
  outbox: OutboxRepository;
}

export interface Store {
  /** Outside a transaction: every call stands on its own. */
  readonly repositories: Repositories;
  /** All the work done through the given repositories commits together, or none of it does. */
  transaction<T>(work: (repositories: Repositories) => Promise<T>): Promise<T>;
  /** Cheap check that the store answers (readiness). */
  ping(): Promise<void>;
}

/** The message broker. The message id lets the broker drop a repeated publish of the same event. */
export interface EventPublisher {
  publish(subject: string, event: CloudEvent<unknown>, messageId: string): Promise<void>;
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

export interface UseCaseDeps {
  store: Store;
  clock: Clock;
  ids: IdGenerator;
  logger: Logger;
}
