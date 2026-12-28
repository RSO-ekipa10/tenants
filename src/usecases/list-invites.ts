import type { InviteCode } from "../domain/invite.js";
import type { Role } from "../domain/role.js";
import type { Clock, Store } from "./ports.js";
import { assertTenantAdmin, inviteCursorKey, readPage, tenantNotFound } from "./support.js";
import type { PageInput, PageOf } from "./support.js";

/** An invite as the tenant's admins see it: neither its code nor the hash. */
export interface OpenInvite {
  id: string;
  role: Role;
  usesLeft: number;
  expiresAt: Date;
  createdBy: string;
  createdAt: Date;
}

const openInvite = ({ id, role, maxUses, uses, expiresAt, createdBy, createdAt }: InviteCode): OpenInvite => ({
  id,
  role,
  usesLeft: maxUses - uses,
  expiresAt,
  createdBy,
  createdAt,
});

/** The invites that still let somebody in; those used up or expired are of no interest. */
export class ListInvites {
  constructor(private readonly deps: { store: Store; clock: Clock }) {}

  async execute(input: PageInput & { tenantId: string; callerId: string }): Promise<PageOf<OpenInvite>> {
    const { tenants, memberships, invites } = this.deps.store.repositories;
    if ((await tenants.findById(input.tenantId)) === null) throw tenantNotFound();
    await assertTenantAdmin(memberships, input.tenantId, input.callerId);
    const page = await readPage(input, {
      rows: (limit, after) => invites.listOpen(input.tenantId, this.deps.clock.now(), limit, after),
      positionOf: (invite) => ({ at: invite.createdAt, key: invite.id }),
      cursorKey: inviteCursorKey,
    });
    return { ...page, items: page.items.map(openInvite) };
  }
}
