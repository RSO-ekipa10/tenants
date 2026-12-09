import type { Membership } from "./membership.js";
import type { Role } from "./role.js";
import type { Tenant } from "./tenant.js";

// Integration events: CloudEvents 1.0 in structured JSON, type "si.chance.tenants.<Event>.v1".
export const EVENT_SOURCE = "/chance/tenants";
export const SUBJECT_PREFIX = "chance.tenants";

export type EventName = "TenantCreated" | "MemberJoined" | "MemberRoleChanged" | "TenantSuspended" | "TenantReactivated";

export interface CloudEvent<TData> {
  specversion: "1.0";
  id: string;
  source: typeof EVENT_SOURCE;
  type: string;
  subject: string;
  time: string;
  datacontenttype: "application/json";
  tenantid: string;
  correlationid: string;
  causationid: string;
  data: TData;
}

/** What the use case writing the event knows about it. */
export interface EventContext {
  eventId: string;
  now: Date;
  correlationId: string;
  causationId: string;
}

export interface TenantCreatedData {
  tenantId: string;
  name: string;
  slug: string;
  createdAt: string;
}

export interface TenantSuspendedData {
  tenantId: string;
  reason: string;
  statusVersion: number;
  suspendedAt: string;
}

export interface TenantReactivatedData {
  tenantId: string;
  statusVersion: number;
  reactivatedAt: string;
}

/** How a user joined a tenant: "created" is the creator, its first tenant admin. */
export type JoinedVia = "invite" | "share_link" | "created";

export interface MemberJoinedData {
  tenantId: string;
  userId: string;
  role: Role;
  joinedAt: string;
  /** Optional in the contract: events written before it existed lack it. */
  via?: JoinedVia;
  /** The market whose share link was used; with via "share_link" only. */
  marketId?: string;
}

export interface MemberRoleChangedData {
  tenantId: string;
  userId: string;
  oldRole: Role;
  newRole: Role;
  /** Subject of the tenant admin who made the change. */
  changedBy: string;
  changedAt: string;
}

export const eventType = (name: EventName): string => `si.chance.tenants.${name}.v1`;

/** chance.tenants.<Event>.<tenantId>, so a consumer can subscribe per tenant. */
export const natsSubject = (name: EventName, tenantId: string): string => `${SUBJECT_PREFIX}.${name}.${tenantId}`;

function cloudEvent<TData>(name: EventName, subject: string, tenantId: string, ctx: EventContext, data: TData): CloudEvent<TData> {
  return {
    specversion: "1.0",
    id: ctx.eventId,
    source: EVENT_SOURCE,
    type: eventType(name),
    subject,
    time: ctx.now.toISOString(),
    datacontenttype: "application/json",
    tenantid: tenantId,
    correlationid: ctx.correlationId,
    causationid: ctx.causationId,
    data,
  };
}

export function tenantCreatedEvent(tenant: Pick<Tenant, "id" | "name" | "slug" | "createdAt">, ctx: EventContext): CloudEvent<TenantCreatedData> {
  const data = { tenantId: tenant.id, name: tenant.name, slug: tenant.slug, createdAt: tenant.createdAt.toISOString() };
  return cloudEvent("TenantCreated", `tenant/${tenant.id}`, tenant.id, ctx, data);
}

/** Ids and the role only: names and e-mails stay in the identity provider. */
export function memberJoinedEvent(
  membership: Pick<Membership, "tenantId" | "userId" | "role" | "joinedAt">,
  ctx: EventContext,
  how: { via: "invite" | "created" } | { via: "share_link"; marketId: string },
): CloudEvent<MemberJoinedData> {
  const data = { tenantId: membership.tenantId, userId: membership.userId, role: membership.role, joinedAt: membership.joinedAt.toISOString(), ...how };
  return cloudEvent("MemberJoined", `member/${membership.userId}`, membership.tenantId, ctx, data);
}

export interface RoleChange {
  tenantId: string;
  userId: string;
  oldRole: Role;
  newRole: Role;
  changedBy: string;
  changedAt: Date;
}

/** Both roles, so a consumer can follow a member's roles from the events alone. */
export function memberRoleChangedEvent(change: RoleChange, ctx: EventContext): CloudEvent<MemberRoleChangedData> {
  const { tenantId, userId, oldRole, newRole, changedBy, changedAt } = change;
  const data = { tenantId, userId, oldRole, newRole, changedBy, changedAt: changedAt.toISOString() };
  return cloudEvent("MemberRoleChanged", `member/${userId}`, tenantId, ctx, data);
}

/** A consumer applies it only with a statusVersion above the one it has; the reason is the platform admin's text. */
export function tenantSuspendedEvent(tenant: Tenant, ctx: EventContext): CloudEvent<TenantSuspendedData> {
  const data = { tenantId: tenant.id, reason: tenant.suspendedReason ?? "", statusVersion: tenant.statusVersion, suspendedAt: ctx.now.toISOString() };
  return cloudEvent("TenantSuspended", `tenant/${tenant.id}`, tenant.id, ctx, data);
}

export function tenantReactivatedEvent(tenant: Tenant, ctx: EventContext): CloudEvent<TenantReactivatedData> {
  const data = { tenantId: tenant.id, statusVersion: tenant.statusVersion, reactivatedAt: ctx.now.toISOString() };
  return cloudEvent("TenantReactivated", `tenant/${tenant.id}`, tenant.id, ctx, data);
}
