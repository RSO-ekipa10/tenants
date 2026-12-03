import { createRemoteJWKSet } from "jose";
import { MemoryStore } from "./adapters/memory/memory-store.js";
import { randomIds, systemClock } from "./adapters/system.js";
import { ConfigError, loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { AcceptInvite } from "./usecases/accept-invite.js";
import { CreateInvite } from "./usecases/create-invite.js";
import { CreateTenant } from "./usecases/create-tenant.js";
import { GetMe } from "./usecases/get-me.js";
import { ListTenants } from "./usecases/list-tenants.js";
import type { Store, UseCaseDeps } from "./usecases/ports.js";
import { buildApp } from "./web/app.js";

// Composition root: configuration -> adapters -> use cases -> web application. Nothing else wires things together.

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
  const logger = createLogger(config.logLevel);
  logger.info({ appEnv: config.appEnv }, "Starting tenants");

  const store: Store = new MemoryStore();
  const deps: UseCaseDeps = { store, clock: systemClock, ids: randomIds, logger };

  const app = buildApp({
    logger,
    useCases: {
      createTenant: new CreateTenant(deps, config.adminInviteTtlHours),
      listTenants: new ListTenants(store),
      getMe: new GetMe(store),
      createInvite: new CreateInvite(deps),
      acceptInvite: new AcceptInvite(deps),
    },
    auth: {
      issuer: config.auth.issuer,
      audience: config.auth.audience,
      rolesClaim: config.auth.rolesClaim,
      tenantClaim: config.auth.tenantClaim,
      // Fetched on first use and cached; jose fetches again for a key id it does not know.
      getKey: createRemoteJWKSet(new URL(config.auth.jwksUrl)),
    },
    health: { ping: () => store.ping() },
  });
  await app.listen({ host: "0.0.0.0", port: config.port });
}

main().catch((error: unknown) => {
  console.error("tenants failed to start:", error instanceof Error ? error.message : error);
  process.exit(1);
});
