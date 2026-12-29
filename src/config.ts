// Typed configuration, checked once at start: environment variables, and for the secrets the files of SECRETS_DIR, which
// a local run does without. A bad or missing setting stops the start with one message naming every problem; values are
// never printed (they may hold passwords).

import type { ResilienceSettings } from "./adapters/http/resilience.js";
import { DEFAULT_STREAM_MAX_AGE_DAYS, DEFAULT_STREAM_MAX_MIB } from "./adapters/retention.js";
import { SecretFilesError, withSecretFiles } from "./secret-files.js";

/** The files in RUNTIME_CONFIG_DIR: the runtime key LOG_LEVEL (ADR-037), and the feature flags (ADR-073) in flagd's format. */
export const RUNTIME_CONFIG_FILE_NAME = "runtime.json";
export const FLAGS_FILE_NAME = "flags.json";

export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"];

export interface AuthConfig {
  jwksUrl: string;
  issuer: string;
  audience: string;
  /** Dot path of the realm roles, e.g. "realm_access.roles". */
  rolesClaim: string;
  /** Dot path of the organization claim, e.g. "organization". */
  tenantClaim: string;
}

/** The service account that makes Keycloak follow the database. */
export interface KeycloakConfig {
  url: string;
  realm: string;
  clientId: string;
  clientSecret: string;
}

/**
 * The client of the calls to markets: one of its own (audience "chance", no Admin API role), never the admin client
 * above, whose token the Admin API accepts (ADR-059).
 */
export interface MarketsClientConfig {
  clientId: string;
  clientSecret: string;
}

export interface Config {
  /** "local" allows in-memory replacements; any other value (default "production") requires every setting. */
  appEnv: string;
  isLocal: boolean;
  /** The commit the image was built from, set by the image itself; "unknown" for any other build. */
  version: string;
  port: number;
  /** Where the listener of GET /metrics binds; never the API port. */
  metricsPort: number;
  logLevel: string;
  /** The environment set LOG_LEVEL, so the mounted file does not change it. */
  logLevelFixed: boolean;
  /** Where the traces go (OTLP over HTTP); null sends none. */
  tracesEndpoint: string | null;
  /** Null only with APP_ENV=local: the data then stays in memory. */
  databaseUrl: string | null;
  databasePoolMax: number;
  /** The longest one statement may take, waits for a lock included. */
  databaseStatementTimeoutMs: number;
  /** When the service refuses requests at the door: too many in progress, or an event loop that lags this much. */
  load: { maxInFlight: number; maxInFlightPerTenant: number; maxEventLoopDelayMs: number };
  /** Null only with APP_ENV=local: the events are then logged, not published. */
  natsUrl: string | null;
  auth: AuthConfig;
  /** Null only with APP_ENV=local: the identity provider is then a fake in memory. */
  keycloak: KeycloakConfig | null;
  /** The longest one call to Keycloak may take: an admin API call of the identity sync, the service token for markets. */
  keycloakTimeoutMs: number;
  /** markets, asked about share links. Null only with APP_ENV=local: share joins then answer 503. */
  marketsUrl: string | null;
  /** Null when Keycloak or markets is not configured, which only APP_ENV=local allows. */
  marketsClient: MarketsClientConfig | null;
  /** The longest one question to markets may take, its service token not included; a share join asks up to three times. */
  marketsTimeoutMs: number;
  /** How the calls to Keycloak and to markets are repeated and limited; each side counts for itself. */
  outgoing: Required<Pick<ResilienceSettings, "attempts" | "retryInitialMs" | "retryMaxMs" | "budgetMs" | "breakerOpenMs" | "maxConcurrent">>;
  /** How many tenants may be created (ADR-065): per user, per hour across the platform, and whether at all. */
  tenantCreation: { perUserMax: number; perHourMax: number; open: boolean };
  /** Invites one tenant may make in an hour. */
  invitesPerHourMax: number;
  /** Role changes one tenant may make in a day; each is an event that the broker and the audit log keep. */
  roleChangesPerDayMax: number;
  /** The mounted directory of runtime.json and flags.json; null: no file is read, and the flags keep their defaults. */
  runtimeConfigDir: string | null;
  /** The files are also read this often, since a ConfigMap update swaps a link that a watch can miss. */
  runtimeConfigPollMs: number;
  /** The relay's pause between two looks at an empty outbox. */
  outboxPollMs: number;
  /** The TENANTS stream's max age, and how long the outbox keeps a published row. */
  streamMaxAgeDays: number;
  /** The TENANTS stream's room in the broker's store, which all streams share. */
  streamMaxMib: number;
  /** The identity-sync worker's pause between two looks at a queue with nothing due. */
  identitySyncPollMs: number;
  /** How long the service keeps serving after SIGTERM, with readiness at 503, before it closes. */
  shutdownDelayMs: number;
}

/** The longest drain delay: with the 10 s the closing may then take, the shutdown ends inside the chart's 30 s. */
export const MAX_SHUTDOWN_DELAY_MS = 15_000;

export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid configuration:\n- ${problems.join("\n- ")}`);
    this.name = "ConfigError";
  }
}

// A local run verifies tokens as well, against a Keycloak on port 8081.
const LOCAL_AUTH: Readonly<Pick<AuthConfig, "jwksUrl" | "issuer" | "audience">> = {
  jwksUrl: "http://localhost:8081/realms/chance/protocol/openid-connect/certs",
  issuer: "http://localhost:8081/realms/chance",
  audience: "chance",
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const problems: string[] = [];
  let settings = env;
  try {
    settings = withSecretFiles(env);
  } catch (error) {
    if (!(error instanceof SecretFilesError)) throw error;
    problems.push(error.message);
  }
  const text = (name: string): string | undefined => {
    const value = settings[name]?.trim();
    return value ? value : undefined;
  };
  const integer = (name: string, fallback: number, min: number, max: number): number => {
    const raw = text(name);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      problems.push(`${name} must be an integer from ${min} to ${max}`);
      return fallback;
    }
    return value;
  };

  const appEnv = text("APP_ENV") ?? "production";
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(appEnv)) problems.push("APP_ENV must be lowercase letters, digits and dashes");
  const isLocal = appEnv === "local";
  /** Production needs the value; a local run may leave it out and gets null. */
  const unlessLocal = (name: string, what: string): string | null => {
    const value = text(name);
    if (value === undefined && !isLocal) problems.push(`${name} is required (${what}); only APP_ENV=local may leave it out`);
    return value ?? null;
  };
  /** Production needs the value; a local run falls back to `local`. */
  const required = (name: string, local: string, what: string): string => unlessLocal(name, what) ?? local;
  /** The value when its protocol is one of these; the problem is named, never the value (it may hold a password). */
  const urlOf = <T extends string | null>(name: string, value: T, protocols: readonly string[]): T => {
    const protocol = value !== null && URL.canParse(value) ? new URL(value).protocol : "";
    if (value !== null && !protocols.includes(protocol)) {
      problems.push(`${name} must be a URL starting with ${protocols.map((p) => `${p}//`).join(" or ")}`);
    }
    return value;
  };
  const httpUrl = (name: string, value: string): string => urlOf(name, value, ["http:", "https:"]);
  const databaseUrl = urlOf("DATABASE_URL", unlessLocal("DATABASE_URL", "the connection string of the service's PostgreSQL database"), [
    "postgres:",
    "postgresql:",
  ]);
  const natsUrl = urlOf("NATS_URL", unlessLocal("NATS_URL", "the NATS server"), ["nats:", "tls:"]);

  const logLevel = text("LOG_LEVEL") ?? "info";
  if (!LOG_LEVELS.includes(logLevel)) problems.push(`LOG_LEVEL must be one of: ${LOG_LEVELS.join(", ")}`);
  const tracesEndpoint = urlOf("OTEL_EXPORTER_OTLP_ENDPOINT", text("OTEL_EXPORTER_OTLP_ENDPOINT") ?? null, ["http:", "https:"]);

  const auth: AuthConfig = {
    jwksUrl: httpUrl("AUTH_JWKS_URL", required("AUTH_JWKS_URL", LOCAL_AUTH.jwksUrl, "the JWKS URL of the identity provider")),
    issuer: required("AUTH_ISSUER", LOCAL_AUTH.issuer, "the issuer (iss) of the tokens"),
    audience: required("AUTH_AUDIENCE", LOCAL_AUTH.audience, "the audience (aud) of the tokens"),
    rolesClaim: text("AUTH_ROLES_CLAIM") ?? "realm_access.roles",
    tenantClaim: text("AUTH_TENANT_CLAIM") ?? "organization",
  };

  // The other three are needed only with a URL, so a local run without Keycloak sets none of them.
  let keycloak: KeycloakConfig | null = null;
  const keycloakUrl = unlessLocal("KEYCLOAK_URL", "the Keycloak the identity sync writes to");
  if (keycloakUrl !== null) {
    const [realm, clientId, clientSecret] = ["KEYCLOAK_REALM", "KEYCLOAK_CLIENT_ID", "KEYCLOAK_CLIENT_SECRET"].map((name) => {
      const value = text(name);
      if (value === undefined) problems.push(`${name} is required when KEYCLOAK_URL is set`);
      return value;
    });
    const url = httpUrl("KEYCLOAK_URL", keycloakUrl);
    if (realm && clientId && clientSecret) keycloak = { url, realm, clientId, clientSecret };
  }

  const marketsUrl = unlessLocal("MARKETS_BASE_URL", "markets, asked about share links");
  if (marketsUrl !== null) httpUrl("MARKETS_BASE_URL", marketsUrl);
  // A client of its own: the admin client's token never goes to another service, where anyone who sees the request
  // would hold a bearer token the Admin API accepts.
  let marketsClient: MarketsClientConfig | null = null;
  if (keycloakUrl !== null && marketsUrl !== null) {
    const [clientId, clientSecret] = ["MARKETS_ADMISSION_CLIENT_ID", "MARKETS_ADMISSION_CLIENT_SECRET"].map((name) => {
      const value = text(name);
      if (value === undefined) problems.push(`${name} is required when KEYCLOAK_URL and MARKETS_BASE_URL are set`);
      return value;
    });
    if (clientId !== undefined && clientId === text("KEYCLOAK_CLIENT_ID")) {
      problems.push("MARKETS_ADMISSION_CLIENT_ID must name another client than KEYCLOAK_CLIENT_ID, whose token the Admin API accepts");
    } else if (clientId && clientSecret) {
      marketsClient = { clientId, clientSecret };
    }
  }

  const creation = text("TENANT_CREATION") ?? "open";
  if (creation !== "open" && creation !== "closed") problems.push("TENANT_CREATION must be open or closed");

  const port = integer("PORT", 8080, 1, 65535);
  const metricsPort = integer("METRICS_PORT", 9464, 1, 65535);
  // Two listeners cannot share a port, and the gateway routes to the API port: /metrics must not be there.
  if (metricsPort === port) problems.push("METRICS_PORT must differ from PORT (the API port never serves /metrics)");

  const maxInFlight = integer("MAX_REQUESTS_IN_FLIGHT", 100, 1, 10_000);
  const config: Config = {
    appEnv,
    isLocal,
    version: text("SERVICE_VERSION") ?? "unknown",
    port,
    metricsPort,
    logLevel,
    logLevelFixed: text("LOG_LEVEL") !== undefined,
    tracesEndpoint,
    databaseUrl,
    databasePoolMax: integer("DATABASE_POOL_MAX", 5, 1, 50),
    databaseStatementTimeoutMs: integer("DATABASE_STATEMENT_TIMEOUT_MS", 5000, 100, 60_000),
    load: {
      maxInFlight,
      maxInFlightPerTenant: integer("MAX_REQUESTS_IN_FLIGHT_PER_TENANT", Math.ceil(maxInFlight / 2), 1, maxInFlight),
      maxEventLoopDelayMs: integer("MAX_EVENT_LOOP_DELAY_MS", 500, 20, 10_000),
    },
    natsUrl,
    auth,
    keycloak,
    keycloakTimeoutMs: integer("KEYCLOAK_TIMEOUT_MS", 3000, 100, 60_000),
    marketsUrl,
    marketsClient,
    marketsTimeoutMs: integer("MARKETS_TIMEOUT_MS", 3000, 100, 60_000),
    outgoing: {
      attempts: integer("OUTGOING_ATTEMPTS", 3, 1, 10),
      retryInitialMs: integer("OUTGOING_RETRY_INITIAL_MS", 250, 1, 10_000),
      retryMaxMs: integer("OUTGOING_RETRY_MAX_MS", 2000, 1, 60_000),
      budgetMs: integer("OUTGOING_BUDGET_MS", 6000, 0, 60_000),
      breakerOpenMs: integer("OUTGOING_CIRCUIT_OPEN_MS", 10_000, 100, 600_000),
      maxConcurrent: integer("OUTGOING_CONCURRENCY", 10, 1, 1000),
    },
    tenantCreation: {
      perUserMax: integer("TENANTS_PER_USER_MAX", 3, 1, 100),
      perHourMax: integer("TENANT_CREATIONS_PER_HOUR_MAX", 20, 1, 10_000),
      open: creation !== "closed",
    },
    invitesPerHourMax: integer("INVITES_PER_HOUR_MAX", 100, 1, 10_000),
    roleChangesPerDayMax: integer("ROLE_CHANGES_PER_DAY_MAX", 100, 1, 10_000),
    runtimeConfigDir: text("RUNTIME_CONFIG_DIR") ?? null,
    runtimeConfigPollMs: integer("RUNTIME_CONFIG_POLL_MS", 10_000, 1000, 3_600_000),
    outboxPollMs: integer("OUTBOX_POLL_MS", 300, 50, 60_000),
    streamMaxAgeDays: integer("STREAM_MAX_AGE_DAYS", DEFAULT_STREAM_MAX_AGE_DAYS, 1, 365),
    streamMaxMib: integer("STREAM_MAX_MIB", DEFAULT_STREAM_MAX_MIB, 1, 1024),
    identitySyncPollMs: integer("IDENTITY_SYNC_POLL_MS", 500, 50, 60_000),
    // Locally nothing routes to the service, so nothing has to drain.
    shutdownDelayMs: integer("SHUTDOWN_DELAY_MS", isLocal ? 0 : 5000, 0, MAX_SHUTDOWN_DELAY_MS),
  };
  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
