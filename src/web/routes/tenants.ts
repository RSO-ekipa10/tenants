import type { FastifyInstance } from "fastify";
import type { Role } from "../../domain/role.js";
import type { Tenant } from "../../domain/tenant.js";
import type { IssuedInvite } from "../../usecases/create-tenant.js";
import { platformAdminHook, requireTenantAdmin, tenantAdminHook } from "../auth.js";
import type { RequestHook } from "../auth.js";
import { callerOf } from "../context.js";
import type { UseCases } from "../context.js";
import { schemas } from "../schemas.js";

// The defaults of contracts/openapi.yaml's CreateInviteRequest.
const INVITE_DEFAULTS = { role: "trader" as Role, maxUses: 1, expiresInHours: 168 };

const tenantBody = ({ id, name, slug, status, createdBy, createdAt }: Tenant) => ({ id, name, slug, status, createdBy, createdAt: createdAt.toISOString() });

const inviteBody = ({ code, role, maxUses, expiresAt }: IssuedInvite) => ({ code, role, maxUses, expiresAt: expiresAt.toISOString() });

// All fields of the invite body have defaults: an empty POST validates as {}.
const emptyBodyAsObject: RequestHook = (request) => {
  request.body ??= {};
  return Promise.resolve();
};

interface PageQuery {
  limit?: number;
  cursor?: string;
}

interface InviteBody {
  role?: Role;
  maxUses?: number;
  expiresInHours?: number;
}

/**
 * The registry's routes. The token is checked onRequest (401 first), role and tenant in preValidation, so a caller
 * without the rights learns nothing from the validation of the body.
 */
export function registerTenantRoutes(app: FastifyInstance, useCases: UseCases, authenticate: RequestHook): void {
  app.post<{ Body: { name: string; slug: string } }>(
    "/v1/tenants",
    { schema: schemas.createTenant, onRequest: authenticate, preValidation: platformAdminHook },
    async (request, reply) => {
      const { name, slug } = request.body;
      const { tenant, adminInvite } = await useCases.createTenant.execute({ name, slug, caller: callerOf(request) });
      return reply.code(201).send({ tenant: tenantBody(tenant), adminInvite: inviteBody(adminInvite) });
    },
  );

  app.get<{ Querystring: PageQuery }>(
    "/v1/tenants",
    { schema: schemas.listTenants, onRequest: authenticate, preValidation: platformAdminHook },
    async (request) => {
      const page = await useCases.listTenants.execute(request.query);
      return { items: page.items.map(tenantBody), nextCursor: page.nextCursor };
    },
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
}
