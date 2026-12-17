import { Counter } from "prom-client";
import type { Registry } from "prom-client";

/** The refusals worth counting, by the code of their answer: the limits on creating tenants (ADR-065) and a taken slug. */
export const CREATION_REFUSALS = ["email_not_verified", "tenant_creation_paused", "tenant_creation_busy", "tenant_limit_reached", "slug_taken"] as const;

export interface TenantCreationCounters {
  created(): void;
  /** Counts `code` when it is one of CREATION_REFUSALS; anything else, a validation error for one, is no refusal. */
  refused(code: string): void;
}

const isRefusal = (code: string): code is (typeof CREATION_REFUSALS)[number] => (CREATION_REFUSALS as readonly string[]).includes(code);

/**
 * This service's own counters, on the registry of the request metrics (the shared module stays as every service has
 * it): tenants_created_total and tenant_creation_refused_total by reason. Every reason starts at 0, so a rate over
 * the series is defined before the first refusal.
 */
export function createTenantCreationCounters(registry: Registry): TenantCreationCounters {
  const created = new Counter({ name: "tenants_created_total", help: "Tenants created.", registers: [registry] });
  const refused = new Counter({
    name: "tenant_creation_refused_total",
    help: "Refused attempts to create a tenant, by the code of the answer.",
    labelNames: ["reason"],
    registers: [registry],
  });
  for (const reason of CREATION_REFUSALS) refused.inc({ reason }, 0);

  return {
    created: () => created.inc(),
    // Only the known codes: a label value must never come from whatever an error happens to carry.
    refused: (code) => {
      if (isRefusal(code)) refused.inc({ reason: code });
    },
  };
}
