import type { FastifyInstance } from "fastify";
import { requireAuth } from "../auth.js";
import type { RequestHook } from "../auth.js";
import type { UseCases } from "../context.js";
import { schemas } from "../schemas.js";

export function registerMeRoutes(app: FastifyInstance, useCases: UseCases, authenticate: RequestHook): void {
  app.get("/v1/me", { schema: schemas.getMe, onRequest: authenticate }, (request) => {
    const { userId, tenantId, roles } = requireAuth(request);
    return useCases.getMe.execute({ userId, tokenTenantId: tenantId, tokenRoles: roles });
  });

  // Any valid token, also one without an organization: this is where a user finds the organizations to sign in to.
  app.get<{ Querystring: { limit?: number; cursor?: string } }>(
    "/v1/me/organizations",
    { schema: schemas.listMyOrganizations, onRequest: authenticate },
    async (request) => {
      const { limit, cursor } = request.query;
      const page = await useCases.listMyOrganizations.execute({ userId: requireAuth(request).userId, limit, cursor });
      return { ...page, items: page.items.map((item) => ({ ...item, joinedAt: item.joinedAt.toISOString() })) };
    },
  );
}
