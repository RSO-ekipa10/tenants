import { join } from "node:path";
import type pg from "pg";
import { logLevelFile } from "./adapters/config/log-level-file.js";
import { startFeatureFlags } from "./adapters/flags/feature-flags.js";
import { IdentitySyncWorker } from "./adapters/identity-sync/worker.js";
import { KeycloakIdentityProvider } from "./adapters/keycloak/keycloak-identity-provider.js";
import { buildShareAdmission, unconfiguredShareAdmission } from "./adapters/markets/wiring.js";
import { FakeIdentityProvider } from "./adapters/memory/fake-identity-provider.js";
import { MemoryEventPublisher } from "./adapters/memory/memory-publisher.js";
import { MemoryStore } from "./adapters/memory/memory-store.js";
import { createMetrics, startMetricsServer } from "./adapters/metrics/metrics.js";
import { registerOutboxAge } from "./adapters/metrics/outbox-age.js";
import { createTenantCreationCounters } from "./adapters/metrics/tenant-creation.js";
import { NatsEventPublisher } from "./adapters/nats/nats-event-publisher.js";
import { OutboxRelay } from "./adapters/outbox/relay.js";
import { runMigrations } from "./adapters/postgres/migrate.js";
import { PostgresStore, createMigrationPool, createPool } from "./adapters/postgres/postgres-store.js";
import { databaseUnavailable } from "./adapters/postgres/unavailable.js";
import { DAY_MS } from "./adapters/retention.js";
import { randomIds, systemClock } from "./adapters/system.js";
import { traceDatabase } from "./adapters/tracing/database.js";
import { inSpan } from "./adapters/tracing/span.js";
import { startTracing } from "./adapters/tracing/tracing.js";
import { ConfigError, FLAGS_FILE_NAME, LOG_LEVELS, RUNTIME_CONFIG_FILE_NAME, loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { createShutdown, exitWhileStarting, registerShutdownSignals } from "./shutdown.js";
import { AcceptInvite } from "./usecases/accept-invite.js";
import { ChangeMemberRole } from "./usecases/change-member-role.js";
import { CreateInvite } from "./usecases/create-invite.js";
import { CreateTenant } from "./usecases/create-tenant.js";
import { ReactivateTenant, SuspendTenant } from "./usecases/tenant-status.js";
import { FLAG_DEFAULTS } from "./usecases/flags.js";
import { GetMe } from "./usecases/get-me.js";
import { ListInvites } from "./usecases/list-invites.js";
import { ListMembers } from "./usecases/list-members.js";
import { ListMyOrganizations } from "./usecases/list-my-organizations.js";
import { ListTenants } from "./usecases/list-tenants.js";
import { RevokeInvite } from "./usecases/revoke-invite.js";
import { ShareJoin } from "./usecases/share-join.js";
import type { EventPublisher, IdentityProvider, Store, UseCaseDeps } from "./usecases/ports.js";
import { ReconcileIdentity } from "./usecases/reconcile-identity.js";
import { buildApp } from "./web/app.js";
import { tenantOfRequest } from "./web/auth.js";
import { signingKeys } from "./web/signing-keys.js";

// Composition root: configuration -> adapters -> use cases -> web application. Nothing else wires things together.

// The database may come up after the service (a fresh cluster): migrations are tried for about 30 s.
const MIGRATION_ATTEMPTS = 10;
const MIGRATION_RETRY_MS = 3000;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function migrate(databaseUrl: string, logger: ReturnType<typeof createLogger>): Promise<void> {
  const pool = createMigrationPool(databaseUrl);
  pool.on("error", (error) => logger.warn({ err: error }, "The connection for the migrations failed while idle"));
  try {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await runMigrations(pool, logger);
        return;
      } catch (error) {
        if (attempt >= MIGRATION_ATTEMPTS) throw error;
        logger.warn({ attempt, err: error }, "The database is not ready for migrations, trying again");
        await sleep(MIGRATION_RETRY_MS);
      }
    }
  } finally {
    await pool.end();
  }
}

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
  const logger = createLogger(config.logLevel, config.version);
  const started = exitWhileStarting(process, logger, (code) => process.exit(code));
  logger.info({ appEnv: config.appEnv }, "Starting tenants");
  const tracing = await startTracing({ service: "tenants", version: config.version, endpoint: config.tracesEndpoint, tenantOf: tenantOfRequest, logger });

  // Two files of one mounted directory, followed while the service runs.
  const { runtimeConfigDir, runtimeConfigPollMs: pollMs } = config;
  const mounted = (file: string): string | null => (runtimeConfigDir === null ? null : join(runtimeConfigDir, file));
  const levelFile = logLevelFile({ path: config.logLevelFixed ? null : mounted(RUNTIME_CONFIG_FILE_NAME), pollMs, logger, levels: LOG_LEVELS });
  await levelFile.start();
  const flags = await startFeatureFlags({ path: mounted(FLAGS_FILE_NAME), pollMs, logger, defaults: FLAG_DEFAULTS });

  let store: Store;
  let pool: pg.Pool | null = null;
  if (config.databaseUrl !== null) {
    pool = createPool(config.databaseUrl, config.databasePoolMax, config.databaseStatementTimeoutMs);
    pool.on("error", (error) => logger.error({ err: error }, "An idle database connection failed"));
    traceDatabase(pool);
    await migrate(config.databaseUrl, logger);
    store = new PostgresStore(pool);
  } else {
    logger.warn({}, "DATABASE_URL is not set: all data stays in memory (APP_ENV=local)");
    store = new MemoryStore();
  }
  const deps: UseCaseDeps = { store, clock: systemClock, ids: randomIds, logger };
  let draining = false;

  // One value for both: a published row is kept exactly as long as the stream keeps its message.
  const retentionMs = config.streamMaxAgeDays * DAY_MS;
  let publisher: EventPublisher;
  let nats: NatsEventPublisher | null = null;
  if (config.natsUrl !== null) {
    nats = new NatsEventPublisher(config.natsUrl, logger, { maxAgeMs: retentionMs, maxMib: config.streamMaxMib });
    // Not awaited: the service starts without the broker, and the relay keeps trying.
    nats.ready().catch((error: unknown) => logger.warn({ err: error }, "NATS does not answer yet; the events wait in the outbox"));
    publisher = nats;
  } else {
    logger.warn({}, "NATS_URL is not set: events are only logged (APP_ENV=local)");
    publisher = new MemoryEventPublisher(logger);
  }

  let identity: IdentityProvider;
  if (config.keycloak) {
    identity = new KeycloakIdentityProvider({ ...config.outgoing, ...config.keycloak, timeoutMs: config.keycloakTimeoutMs });
  } else {
    logger.warn({}, "KEYCLOAK_URL is not set: the identity provider is a fake in memory (APP_ENV=local)");
    identity = new FakeIdentityProvider();
  }

  // Production always has one (loadConfig requires its settings); a local run may go without markets.
  const configured = buildShareAdmission(config);
  if (configured === null) logger.warn({}, "markets or Keycloak is not set: every share join answers 503 (APP_ENV=local)");
  const admission = configured ?? unconfiguredShareAdmission;

  // The pool's gauges come with a database; the memory store has no pool to report.
  const metrics = createMetrics({ tenantOf: tenantOfRequest, version: config.version, pool: pool ?? undefined });
  registerOutboxAge(metrics.registry, { outbox: store.repositories.outbox, clock: systemClock });

  const app = buildApp({
    logger,
    metrics,
    tracing,
    tenantCreation: createTenantCreationCounters(metrics.registry),
    isUnavailable: databaseUnavailable,
    load: config.load,
    useCases: {
      createTenant: new CreateTenant(deps, config.tenantCreation),
      listTenants: new ListTenants(store),
      suspendTenant: new SuspendTenant(deps),
      reactivateTenant: new ReactivateTenant(deps),
      getMe: new GetMe(store),
      listMyOrganizations: new ListMyOrganizations(store),
      createInvite: new CreateInvite(deps, config.invitesPerHourMax),
      listInvites: new ListInvites(deps),
      revokeInvite: new RevokeInvite(deps),
      acceptInvite: new AcceptInvite(deps),
      listMembers: new ListMembers(store),
      changeMemberRole: new ChangeMemberRole(deps, config.roleChangesPerDayMax),
      shareJoin: new ShareJoin(deps, admission, flags),
    },
    auth: {
      issuer: config.auth.issuer,
      audience: config.auth.audience,
      rolesClaim: config.auth.rolesClaim,
      tenantClaim: config.auth.tenantClaim,
      getKey: signingKeys(new URL(config.auth.jwksUrl), {
        onStale: (error) => logger.warn({ err: error }, "The signing keys cannot be fetched again; the last ones stand in"),
      }),
    },
    // Set by the shutdown; until the server closes, the requests are still served.
    health: { ping: () => store.ping(), isDraining: () => draining },
  });
  // Background loops: the relay publishes the outbox, the worker makes the identity provider follow the database.
  const relay = new OutboxRelay({ store, publisher, clock: systemClock, logger, pollMs: config.outboxPollMs, retentionMs });
  const reconcile = new ReconcileIdentity({ store, identity });
  const identitySync = new IdentitySyncWorker({
    queue: store,
    // A trace of its own for each item: one item may stand for the changes of several requests.
    reconcile: { execute: (item) => inSpan(`identity-sync ${item.kind}`, {}, () => reconcile.execute(item)) },
    clock: systemClock,
    logger,
    pollMs: config.identitySyncPollMs,
  });

  // A listener of its own: the API port, which the gateway routes to, never serves /metrics.
  const metricsServer = await startMetricsServer(metrics.registry, { port: config.metricsPort });
  logger.info({ port: metricsServer.port }, "Serving GET /metrics");

  const shutdown = createShutdown(
    {
      drain: () => {
        draining = true;
      },
      // The server first: the requests it finishes may still write outbox rows and sync items.
      steps: [
        { name: "server", run: () => app.close() },
        { name: "metrics listener", run: () => metricsServer.close() },
        { name: "outbox relay", run: () => relay.stop() },
        { name: "identity sync", run: () => identitySync.stop() },
        {
          name: "runtime files",
          run: () => {
            levelFile.stop();
            return flags.stop();
          },
        },
        { name: "NATS", run: async () => nats?.close() },
        { name: "database pool", run: async () => pool?.end() },
        // Last, with the spans of all of the above.
        { name: "traces", run: () => tracing.stop() },
      ],
    },
    { logger, delayMs: config.shutdownDelayMs, exit: (code) => process.exit(code) },
  );
  registerShutdownSignals(process, shutdown);
  started();

  await app.listen({ host: "0.0.0.0", port: config.port });
  relay.start();
  identitySync.start();
}

main().catch((error: unknown) => {
  console.error("tenants failed to start:", error instanceof Error ? error.message : error);
  process.exit(1);
});
