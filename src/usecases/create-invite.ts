import { newInvite } from "../domain/invite.js";
import type { Role } from "../domain/role.js";
import { guardDomain } from "./errors.js";
import type { Caller, UseCaseDeps } from "./ports.js";
import { tenantNotFound } from "./support.js";
import { assertActive } from "./tenant-status.js";

export interface IssuedInvite {
  /** Only in this answer: the store keeps the hash. */
  code: string;
  role: Role;
  maxUses: number;
  expiresAt: Date;
}

export interface CreateInviteInput {
  tenantId: string;
  role: Role;
  maxUses: number;
  expiresInHours: number;
  caller: Caller;
}

export class CreateInvite {
  constructor(private readonly deps: UseCaseDeps) {}

  async execute(input: CreateInviteInput): Promise<IssuedInvite> {
    const { store, clock, ids } = this.deps;
    const tenant = await store.repositories.tenants.findById(input.tenantId);
    if (tenant === null) throw tenantNotFound();
    assertActive(tenant);
    const code = ids.newInviteCode();
    const { tenantId, role, maxUses, expiresInHours } = input;
    const invite = guardDomain(() =>
      newInvite({ code, tenantId, role, maxUses, expiresInHours, createdBy: input.caller.userId, now: clock.now() }),
    );
    await store.transaction((repositories) => repositories.invites.insert(invite));
    return { code, role: invite.role, maxUses: invite.maxUses, expiresAt: invite.expiresAt };
  }
}
