import type { FastifyRequest } from "fastify";
import type { AcceptInvite } from "../usecases/accept-invite.js";
import type { CreateInvite } from "../usecases/create-invite.js";
import type { CreateTenant } from "../usecases/create-tenant.js";
import type { GetMe } from "../usecases/get-me.js";
import type { ListTenants } from "../usecases/list-tenants.js";
import type { Caller } from "../usecases/ports.js";
import { requireAuth } from "./auth.js";

export interface UseCases {
  createTenant: CreateTenant;
  listTenants: ListTenants;
  getMe: GetMe;
  createInvite: CreateInvite;
  acceptInvite: AcceptInvite;
}

/** The caller and the request, as the use cases write them into their events. */
export const callerOf = (request: FastifyRequest): Caller => ({
  userId: requireAuth(request).userId,
  correlationId: request.correlationId,
  causationId: request.id,
});
