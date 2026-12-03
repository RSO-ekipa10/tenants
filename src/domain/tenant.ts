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

export function validateSlug(slug: string): string {
  if (SLUG_PATTERN.test(slug)) return slug;
  throw new DomainError("invalid_slug", "Slug must be 3 to 40 lowercase letters, digits and dashes, with no dash at either end", "slug");
}

/** The name without surrounding whitespace, 1 to 100 characters. */
export function validateName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length >= 1 && trimmed.length <= NAME_MAX_LENGTH) return trimmed;
  throw new DomainError("invalid_name", `Name must have 1 to ${NAME_MAX_LENGTH} characters`, "name");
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
