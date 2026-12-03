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
}
