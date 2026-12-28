import type { FastifyInstance } from "fastify";
import type { Membership } from "../../domain/membership.js";
import type { Role } from "../../domain/role.js";
import type { Tenant, TenantStatus } from "../../domain/tenant.js";
import type { IssuedInvite } from "../../usecases/create-invite.js";
import type { OpenInvite } from "../../usecases/list-invites.js";
import { UseCaseError } from "../../usecases/errors.js";
import { platformAdminHook, requireAuth, requireTenantAdmin, tenantAdminHook } from "../auth.js";
import type { RequestHook } from "../auth.js";
import { callerOf } from "../context.js";
import type { UseCases } from "../context.js";
import { schemas } from "../schemas.js";

// The defaults of contracts/openapi.yaml's CreateInviteRequest.
const INVITE_DEFAULTS = { role: "trader" as Role, maxUses: 1, expiresInHours: 168 };

const tenantBody = ({ id, name, slug, status, createdBy, createdAt, statusVersion, suspendedAt, suspendedReason }: Tenant) => ({
  id,
  name,
  slug,
  status,
  createdBy,
  createdAt: createdAt.toISOString(),
  statusVersion,
  suspendedAt: suspendedAt?.toISOString() ?? null,
  suspendedReason,
});

const inviteBody = ({ id, code, role, maxUses, expiresAt }: IssuedInvite) => ({ id, code, role, maxUses, expiresAt: expiresAt.toISOString() });

const openInviteBody = (invite: OpenInvite) => ({ ...invite, expiresAt: invite.expiresAt.toISOString(), createdAt: invite.createdAt.toISOString() });

// A page of members carries ids and roles only; the whole row comes back from a role change.
const memberBody = ({ userId, role, joinedAt }: Membership) => ({ userId, role, joinedAt: joinedAt.toISOString() });

const membershipBody = ({ tenantId, userId, role, joinedAt, updatedAt }: Membership) => ({
  tenantId,
  userId,
  role,
  joinedAt: joinedAt.toISOString(),
  updatedAt: updatedAt.toISOString(),
});

// All fields of the invite body have defaults: an empty POST validates as {}.
const emptyBodyAsObject: RequestHook = (request) => {
  request.body ??= {};
  return Promise.resolve();
};

interface PageQuery {
  limit?: number;
  cursor?: string;
}

interface TenantPageQuery extends PageQuery {
  status?: TenantStatus;
}

interface MemberPageQuery extends PageQuery {
  role?: Role;
}

interface InviteBody {
  role?: Role;
  maxUses?: number;
  expiresInHours?: number;
}

/** Hears how each attempt to create a tenant ended; the service's counters in production. */
export interface TenantCreationRecorder {
  created(): void;
  /** `code` is the code of the use case's refusal. */
  refused(code: string): void;
}

/**
 * The registry's routes. The token is checked onRequest (401 first), role and tenant in preValidation, so a caller
 * without the rights learns nothing from the validation of the body.
 */
export function registerTenantRoutes(app: FastifyInstance, useCases: UseCases, authenticate: RequestHook, creation?: TenantCreationRecorder): void {
  // Any signed-in user, also one without an organization: creating one is how a user gets one.
  app.post<{ Body: { name: string; slug: string } }>("/v1/tenants", { schema: schemas.createTenant, onRequest: authenticate }, async (request, reply) => {
    const { name, slug } = request.body;
    const { emailVerified } = requireAuth(request);
    // Counted once the use case has answered: what the token check or the schema turned away never got that far.
    const { tenant, membership } = await useCases.createTenant.execute({ name, slug, emailVerified, caller: callerOf(request) }).catch((error: unknown) => {
      if (error instanceof UseCaseError) creation?.refused(error.code);
      throw error;
    });
    creation?.created();
    return reply.code(201).send({ tenant: tenantBody(tenant), membership: membershipBody(membership) });
  });

  app.get<{ Querystring: TenantPageQuery }>(
    "/v1/tenants",
    { schema: schemas.listTenants, onRequest: authenticate, preValidation: platformAdminHook },
    async (request) => {
      const page = await useCases.listTenants.execute(request.query);
      return { items: page.items.map(({ tenant, memberCount }) => ({ ...tenantBody(tenant), memberCount })), nextCursor: page.nextCursor };
    },
  );

  // The gateway lets only a platform admin through too, by the path; this check does not depend on how it is spelled.
  app.post<{ Params: { id: string }; Body: { reason: string } }>(
    "/v1/tenants/:id/suspend",
    { schema: schemas.suspendTenant, onRequest: authenticate, preValidation: platformAdminHook },
    async (request) => tenantBody(await useCases.suspendTenant.execute({ tenantId: request.params.id, reason: request.body.reason, caller: callerOf(request) })),
  );

  app.post<{ Params: { id: string } }>(
    "/v1/tenants/:id/reactivate",
    { schema: schemas.reactivateTenant, onRequest: authenticate, preValidation: platformAdminHook },
    async (request) => tenantBody(await useCases.reactivateTenant.execute({ tenantId: request.params.id, caller: callerOf(request) })),
  );

  app.post<{ Params: { id: string }; Body?: InviteBody }>(
    "/v1/tenants/:id/invites",
    { schema: schemas.createInvite, onRequest: authenticate, preValidation: [emptyBodyAsObject, tenantAdminHook] },
    async (request, reply) => {
      const invite = await useCases.createInvite.execute({
        ...INVITE_DEFAULTS,
        ...request.body,
        tenantId: requireTenantAdmin(request),
        caller: callerOf(request),
      });
      return reply.code(201).send(inviteBody(invite));
    },
  );

  app.get<{ Params: { id: string }; Querystring: PageQuery }>(
    "/v1/tenants/:id/invites",
    { schema: schemas.listInvites, onRequest: authenticate, preValidation: tenantAdminHook },
    async (request) => {
      const page = await useCases.listInvites.execute({ ...request.query, tenantId: requireTenantAdmin(request), callerId: requireAuth(request).userId });
      return { items: page.items.map(openInviteBody), nextCursor: page.nextCursor };
    },
  );

  app.delete<{ Params: { id: string; inviteId: string } }>(
    "/v1/tenants/:id/invites/:inviteId",
    { schema: schemas.revokeInvite, onRequest: authenticate, preValidation: tenantAdminHook },
    async (request, reply) => {
      await useCases.revokeInvite.execute({ tenantId: requireTenantAdmin(request), inviteId: request.params.inviteId, callerId: requireAuth(request).userId });
      return reply.code(204).send();
    },
  );

  app.get<{ Params: { id: string }; Querystring: MemberPageQuery }>(
    "/v1/tenants/:id/members",
    { schema: schemas.listMembers, onRequest: authenticate, preValidation: tenantAdminHook },
    async (request) => {
      const page = await useCases.listMembers.execute({ ...request.query, tenantId: requireTenantAdmin(request), callerId: requireAuth(request).userId });
      return { items: page.items.map(memberBody), nextCursor: page.nextCursor };
    },
  );

  app.put<{ Params: { id: string; userId: string }; Body: { role: Role } }>(
    "/v1/tenants/:id/members/:userId/role",
    { schema: schemas.changeMemberRole, onRequest: authenticate, preValidation: tenantAdminHook },
    async (request) => {
      const membership = await useCases.changeMemberRole.execute({
        tenantId: requireTenantAdmin(request),
        userId: request.params.userId,
        role: request.body.role,
        caller: callerOf(request),
      });
      return membershipBody(membership);
    },
  );
}
