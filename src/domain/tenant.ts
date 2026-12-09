import { DomainError } from "./errors.js";

export type TenantStatus = "active" | "suspended";

export interface Tenant {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly status: TenantStatus;
  /** The platform admin who created it, as the subject of the identity provider. */
  readonly createdBy: string;
  readonly createdAt: Date;
}

/** 3 to 40 lowercase letters, digits and dashes, with no dash at either end. */
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
export const NAME_MAX_LENGTH = 100;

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

/** The name without surrounding whitespace: 1 to 100 characters of text, no control characters. */
export function validateName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > NAME_MAX_LENGTH) {
    throw new DomainError("invalid_name", `Name must have 1 to ${NAME_MAX_LENGTH} characters`, "name");
  }
  if (CONTROL.test(trimmed)) throw new DomainError("invalid_name", "Name must not contain control characters", "name");
  if (HALF_SURROGATE.test(trimmed)) throw new DomainError("invalid_name", "Name must be valid text, without half of a surrogate pair", "name");
  return trimmed;
}

export function newTenant(input: { id: string; name: string; slug: string; createdBy: string; now: Date }): Tenant {
  return {
    id: input.id,
    name: validateName(input.name),
    slug: validateSlug(input.slug),
    status: "active",
    createdBy: input.createdBy,
    createdAt: input.now,
  };
}
