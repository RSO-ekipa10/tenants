import type { FastifyInstance } from "fastify";
import { requireAuth } from "../auth.js";
import type { RequestHook } from "../auth.js";
import { callerOf } from "../context.js";
import type { UseCases } from "../context.js";
import { schemas } from "../schemas.js";

/**
 * Joining the organization of a shared market. Any valid token, with or without an organization: the organization comes
 * from the link. The link's token is in the body, which the request log never holds.
 */
export function registerShareJoinRoutes(app: FastifyInstance, useCases: UseCases, authenticate: RequestHook): void {
  app.post<{ Body: { token: string } }>("/v1/share-joins", { schema: schemas.shareJoin, onRequest: authenticate }, (request) => {
    const { email, emailVerified } = requireAuth(request);
    return useCases.shareJoin.execute({ token: request.body.token, email, emailVerified, caller: callerOf(request) });
  });
}
