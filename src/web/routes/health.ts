import type { FastifyInstance } from "fastify";
import { HttpError } from "../problems.js";
import { schemas } from "../schemas.js";

export interface HealthChecks {
  /** Resolves when the service's own database answers; rejects otherwise. */
  ping(): Promise<void>;
}

/** Kubernetes probes. No token needed; the gateway does not route them. */
export function registerHealthRoutes(app: FastifyInstance, checks: HealthChecks): void {
  // Probes come every few seconds: log only their problems.
  const options = { schema: schemas.health, logLevel: "warn" } as const;

  // Up as soon as the service listens.
  app.get("/health/startup", options, () => ({ status: "up" }));

  // Ready = the own database answers, nothing more: an outage of a dependency must not take this pod out.
  app.get("/health/ready", options, async (request) => {
    try {
      await checks.ping();
    } catch (error) {
      request.log.warn({ err: error }, "The database does not answer");
      throw new HttpError(503, "not_ready", "The database does not answer");
    }
    return { status: "up" };
  });

  // Live = the process runs and the event loop answers. Never touches the database: a database outage must not
  // restart the pod.
  app.get("/health/live", options, () => ({ status: "up" }));
}
