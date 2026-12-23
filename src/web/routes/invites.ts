import type { FastifyInstance } from "fastify";
import type { RequestHook } from "../auth.js";
import { callerOf } from "../context.js";
import type { UseCases } from "../context.js";
import { schemas } from "../schemas.js";

export function registerInviteRoutes(app: FastifyInstance, useCases: UseCases, authenticate: RequestHook): void {
  // Any valid token: the tenant is the invite's, so a token without a tenant works.
  app.post<{ Body: { code: string } }>("/v1/invites/accept", { schema: schemas.acceptInviteCode, onRequest: authenticate }, (request) =>
    useCases.acceptInvite.execute({ code: request.body.code, caller: callerOf(request) }),
  );
  // Deprecated: a path ends up in access logs. Goes once no client calls it any more.
  app.post<{ Params: { code: string } }>("/v1/invites/:code/accept", { schema: schemas.acceptInvite, onRequest: authenticate }, (request) =>
    useCases.acceptInvite.execute({ code: request.params.code, caller: callerOf(request) }),
  );
}
