import type { FastifyRequest } from "fastify";
import type { AcceptInvite } from "../usecases/accept-invite.js";
import type { ChangeMemberRole } from "../usecases/change-member-role.js";
import type { CreateInvite } from "../usecases/create-invite.js";
import type { CreateTenant } from "../usecases/create-tenant.js";
import type { GetMe } from "../usecases/get-me.js";
import type { ListInvites } from "../usecases/list-invites.js";
import type { ListMembers } from "../usecases/list-members.js";
import type { ListMyOrganizations } from "../usecases/list-my-organizations.js";
import type { ListTenants } from "../usecases/list-tenants.js";
import type { RevokeInvite } from "../usecases/revoke-invite.js";
import type { ShareJoin } from "../usecases/share-join.js";
import type { ReactivateTenant, SuspendTenant } from "../usecases/tenant-status.js";
import type { Caller } from "../usecases/ports.js";
import { requireAuth } from "./auth.js";

export interface UseCases {
  createTenant: CreateTenant;
  listTenants: ListTenants;
  suspendTenant: SuspendTenant;
  reactivateTenant: ReactivateTenant;
  getMe: GetMe;
  listMyOrganizations: ListMyOrganizations;
  createInvite: CreateInvite;
  listInvites: ListInvites;
  revokeInvite: RevokeInvite;
  acceptInvite: AcceptInvite;
  listMembers: ListMembers;
  changeMemberRole: ChangeMemberRole;
  shareJoin: ShareJoin;
}

/** The caller and the request, as the use cases write them into their events. */
export const callerOf = (request: FastifyRequest): Caller => ({
  userId: requireAuth(request).userId,
  correlationId: request.correlationId,
  causationId: request.id,
});
