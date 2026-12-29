import { DomainError } from "./errors.js";

export type TenantStatus = "active" | "suspended";

export interface Tenant {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly status: TenantStatus;
  /** The user who created it and became its first tenant admin, as the subject of the identity provider. */
  readonly createdBy: string;
  readonly createdAt: Date;
  /** Counts the status changes; the events carry it so a consumer can drop one older than what it knows. */
  readonly statusVersion: number;
  /** Set while suspended, null while active. */
  readonly suspendedAt: Date | null;
  readonly suspendedReason: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isTenantId = (text: string): boolean => UUID.test(text);

/** 3 to 40 lowercase letters, digits and dashes, with no dash at either end. */
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
export const NAME_MAX_LENGTH = 100;
export const REASON_MAX_LENGTH = 500;

/**
 * Slugs nobody may create: names of the product or of pages that a tenant could pass itself off as. Creating one is
 * answered like a taken slug, so the list is not advertised.
 */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  "admin",
  "api",
  "app",
  "auth",
  "chance",
  "help",
  "login",
  "platform",
  "root",
  "status",
  "support",
  "system",
  "www",
]);

// Category Cc: C0 and C1 controls, tab, line breaks and NUL, which a PostgreSQL text column cannot hold at all.
const CONTROL = /\p{Cc}/u;
// Category Cs: with the u flag only half of a surrogate pair matches (JSON can carry "\ud800" alone); a whole pair is
// one code point and passes. Half a pair is no text: the database would refuse it or store a replacement character.
const HALF_SURROGATE = /\p{Cs}/u;

export function validateSlug(slug: string): string {
  if (SLUG_PATTERN.test(slug)) return slug;
  throw new DomainError("invalid_slug", "Slug must be 3 to 40 lowercase letters, digits and dashes, with no dash at either end", "slug");
}

/** Without surrounding whitespace: 1 to `max` characters of text, no control characters. */
function validText(value: string, max: number, code: "invalid_name" | "invalid_reason", field: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > max) throw new DomainError(code, `${label} must have 1 to ${max} characters`, field);
  if (CONTROL.test(trimmed)) throw new DomainError(code, `${label} must not contain control characters`, field);
  if (HALF_SURROGATE.test(trimmed)) throw new DomainError(code, `${label} must be valid text, without half of a surrogate pair`, field);
  return trimmed;
}

/** The name without surrounding whitespace: 1 to 100 characters of text, no control characters. */
export const validateName = (name: string): string => validText(name, NAME_MAX_LENGTH, "invalid_name", "name", "Name");

/** Why a tenant is suspended, as the name: 1 to 500 characters of text on one line. */
export const validateReason = (reason: string): string => validText(reason, REASON_MAX_LENGTH, "invalid_reason", "reason", "Reason");

export function newTenant(input: { id: string; name: string; slug: string; createdBy: string; now: Date }): Tenant {
  return {
    id: input.id,
    name: validateName(input.name),
    slug: validateSlug(input.slug),
    status: "active",
    createdBy: input.createdBy,
    createdAt: input.now,
    statusVersion: 0,
    suspendedAt: null,
    suspendedReason: null,
  };
}

/** The suspended tenant, or null when it is suspended already: suspending twice changes nothing. */
export function suspendTenant(tenant: Tenant, reason: string, now: Date): Tenant | null {
  const checked = validateReason(reason);
  if (tenant.status === "suspended") return null;
  return { ...tenant, status: "suspended", statusVersion: tenant.statusVersion + 1, suspendedAt: now, suspendedReason: checked };
}

/** The active tenant, or null when it is active already. */
export function reactivateTenant(tenant: Tenant): Tenant | null {
  if (tenant.status === "active") return null;
  return { ...tenant, status: "active", statusVersion: tenant.statusVersion + 1, suspendedAt: null, suspendedReason: null };
}
