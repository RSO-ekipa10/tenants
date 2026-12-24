import Fastify from "fastify";
import type { FastifyBaseLogger, FastifyInstance, FastifyServerOptions } from "fastify";
import type { Logger as PinoLogger } from "pino";
import { v7 as uuidv7 } from "uuid";
import { authenticate, tenantOfRequest } from "./auth.js";
import type { AuthOptions } from "./auth.js";
import type { UseCases } from "./context.js";
import { USER_ID_MAX_LENGTH } from "../usecases/support.js";
import { registerLoadShedding } from "./load-shedding.js";
import type { LoadLimits } from "./load-shedding.js";
import { frameworkErrorHandler, registerProblemHandlers } from "./problems.js";
import { registerHealthRoutes } from "./routes/health.js";
import type { HealthChecks } from "./routes/health.js";
import { registerInviteRoutes } from "./routes/invites.js";
import { registerMeRoutes } from "./routes/me.js";
import { registerShareJoinRoutes } from "./routes/share-joins.js";
import { registerTenantRoutes } from "./routes/tenants.js";
import type { TenantCreationRecorder } from "./routes/tenants.js";

export interface WebDeps {
  logger: PinoLogger;
  useCases: UseCases;
  auth: AuthOptions;
  health: HealthChecks;
  /** Records the request metrics; left out, the application records none (most tests). */
  metrics?: { attach(app: FastifyInstance): void };
  /** Traces the requests; optional like the metrics. */
  tracing?: { fastifyOptions: Pick<FastifyServerOptions, "childLoggerFactory" | "logController">; attach(app: FastifyInstance): void };
  /** Counts created tenants and refusals; optional like the request metrics. */
  tenantCreation?: TenantCreationRecorder;
  /** Whether an error of a use case is the store out of reach or too busy: a 503 then, not a 500. */
  isUnavailable?: (error: unknown) => boolean;
  /** When to refuse requests at the door. */
  load?: LoadLimits;
}

export interface RegisteredRoute {
  method: string;
  url: string;
}

declare module "fastify" {
  interface FastifyInstance {
    /** Every registered route, for the contract tests. */
    registeredRoutes: RegisteredRoute[];
  }
}

// What a caller may send as X-Correlation-Id: nothing that could break a log line or a header.
const CORRELATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

const correlationIdOf = (sent: string | string[] | undefined): string => (typeof sent === "string" && CORRELATION_ID.test(sent) ? sent : uuidv7());

// Fastify answers a path parameter longer than this with a bare 414 before any schema runs. A user id may have 255 code
// points, and one outside the first plane is up to 12 characters percent-encoded, so the limit lets every id through
// to the schema, which answers 400 for one that is too long.
const MAX_PARAM_LENGTH = 12 * USER_ID_MAX_LENGTH;

/** Builds the Fastify application without starting it; the tests drive it with app.inject. */
export function buildApp(deps: WebDeps): FastifyInstance {
  const logger: FastifyBaseLogger = deps.logger;
  const app: FastifyInstance = Fastify({
    ...deps.tracing?.fastifyOptions,
    loggerInstance: logger,
    genReqId: () => uuidv7(),
    exposeHeadRoutes: false,
    bodyLimit: 16 * 1024,
    routerOptions: { maxParamLength: MAX_PARAM_LENGTH },
    frameworkErrors: frameworkErrorHandler,
    ajv: { customOptions: { allErrors: true, removeAdditional: false, coerceTypes: "array" } },
  });

  const registeredRoutes: RegisteredRoute[] = [];
  app.decorate("registeredRoutes", registeredRoutes);
  app.addHook("onRoute", ({ method, url }) => {
    for (const one of [method].flat()) registeredRoutes.push({ method: one, url });
  });

  app.decorateRequest("auth", null);
  app.decorateRequest("correlationId", "");

  // Before every other hook: what they do belongs to the trace too.
  deps.tracing?.attach(app);

  // The caller's correlation id when it is acceptable, a new one otherwise; it goes back in the answer and into
  // every log line of the request.
  app.addHook("onRequest", (request, reply, done) => {
    const correlationId = correlationIdOf(request.headers["x-correlation-id"]);
    request.correlationId = correlationId;
    reply.header("x-correlation-id", correlationId);
    request.log = reply.log = request.log.child({ correlationId });
    done();
  });

  // One hook for every answer, the 404 of a path no route matches included.
  deps.metrics?.attach(app);

  registerProblemHandlers(app, deps.isUnavailable);
  registerLoadShedding(app, deps.load, tenantOfRequest);

  const authHook = authenticate(deps.auth);
  registerHealthRoutes(app, deps.health);
  registerMeRoutes(app, deps.useCases, authHook);
  registerTenantRoutes(app, deps.useCases, authHook, deps.tenantCreation);
  registerInviteRoutes(app, deps.useCases, authHook);
  registerShareJoinRoutes(app, deps.useCases, authHook);

  return app;
}
