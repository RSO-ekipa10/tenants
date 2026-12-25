import type { FastifyInstance } from "fastify";
import type { RequestHook } from "../auth.js";
import { callerOf } from "../context.js";
import type { UseCases } from "../context.js";
import { schemas } from "../schemas.js";

export function registerInviteRoutes(app: FastifyInstance, useCases: UseCases, authenticate: RequestHook): void {
  // Any valid token: the tenant is the invite's, so a token without a tenant works. The code is never part of a path, which
  // access logs keep.
  app.post<{ Body: { code: string } }>("/v1/invites/accept", { schema: schemas.acceptInviteCode, onRequest: authenticate }, (request) =>
    useCases.acceptInvite.execute({ code: request.body.code, caller: callerOf(request) }),
  );
}
