import { DomainError } from "./errors.js";

// The roles of a membership. platform-admin is a realm role of the identity provider, never a membership role, and
// this service never hands it out.
export const ROLES = ["trader", "tenant-admin"] as const;
export type Role = (typeof ROLES)[number];

const KNOWN: ReadonlySet<unknown> = new Set(ROLES);

export const isRole = (value: unknown): value is Role => KNOWN.has(value);

export function parseRole(value: unknown, field = "role"): Role {
  if (isRole(value)) return value;
  throw new DomainError("invalid_role", `Role must be one of: ${ROLES.join(", ")}`, field);
}
