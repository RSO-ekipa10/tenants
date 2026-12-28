import { createHash } from "node:crypto";
import { DomainError } from "./errors.js";
import type { Role } from "./role.js";

export const INVITE_MAX_USES = 100;
export const INVITE_MAX_TTL_HOURS = 720;
const HOUR_MS = 3_600_000;
/** How long an expired invite stays, to tell whoever still has the code that it is too late and not wrong. */
export const INVITE_KEPT_AFTER_EXPIRY_MS = 30 * 24 * HOUR_MS;

export interface InviteCode {
  /** What the tenant's admins call it by; it lets nobody in. */
  readonly id: string;
  /** SHA-256 hex of the code. The code itself is shown once, when it is created, and never stored. */
  readonly codeHash: string;
  readonly tenantId: string;
  readonly role: Role;
  readonly maxUses: number;
  readonly uses: number;
  readonly expiresAt: Date;
  readonly createdBy: string;
  readonly createdAt: Date;
}

export const hashInviteCode = (code: string): string => createHash("sha256").update(code, "utf8").digest("hex");

function withinLimit(field: "maxUses" | "expiresInHours", value: number, max: number): number {
  if (Number.isInteger(value) && value >= 1 && value <= max) return value;
  throw new DomainError("invalid_limit", `${field} must be an integer from 1 to ${max}`, field);
}

export function newInvite(input: {
  id: string;
  code: string;
  tenantId: string;
  role: Role;
  maxUses: number;
  expiresInHours: number;
  createdBy: string;
  now: Date;
}): InviteCode {
  const maxUses = withinLimit("maxUses", input.maxUses, INVITE_MAX_USES);
  const hours = withinLimit("expiresInHours", input.expiresInHours, INVITE_MAX_TTL_HOURS);
  return {
    id: input.id,
    codeHash: hashInviteCode(input.code),
    tenantId: input.tenantId,
    role: input.role,
    maxUses,
    uses: 0,
    expiresAt: new Date(input.now.getTime() + hours * HOUR_MS),
    createdBy: input.createdBy,
    createdAt: input.now,
  };
}

/** Whether the invite still lets somebody in. */
export const isInviteOpen = (invite: InviteCode, now: Date): boolean => now.getTime() < invite.expiresAt.getTime() && invite.uses < invite.maxUses;

/** Refuses an invite that has expired (its expiry instant included) or has no use left. */
export function assertInviteUsable(invite: InviteCode, now: Date): void {
  if (now.getTime() >= invite.expiresAt.getTime()) throw new DomainError("invite_expired", "The invite has expired");
  if (invite.uses >= invite.maxUses) throw new DomainError("invite_used_up", "The invite is used up");
}
