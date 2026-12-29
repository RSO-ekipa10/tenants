import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, MAX_SHUTDOWN_DELAY_MS, loadConfig } from "../src/config.js";

// Every setting production requires.
const production = {
  DATABASE_URL: "postgres://tenants:secret@db:5432/tenants",
  NATS_URL: "nats://nats:4222",
  AUTH_JWKS_URL: "https://chance.example/realms/chance/protocol/openid-connect/certs",
  AUTH_ISSUER: "https://chance.example/realms/chance",
  AUTH_AUDIENCE: "chance",
  KEYCLOAK_URL: "http://identity:8080",
  KEYCLOAK_REALM: "chance",
  KEYCLOAK_CLIENT_ID: "tenants",
  KEYCLOAK_CLIENT_SECRET: "kc-secret-value",
  MARKETS_BASE_URL: "http://markets:8080",
  MARKETS_ADMISSION_CLIENT_ID: "tenants-markets",
  MARKETS_ADMISSION_CLIENT_SECRET: "markets-secret-value",
};

const problemsOf = (env: NodeJS.ProcessEnv): string[] => {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return [...error.problems];
    throw error;
  }
  return [];
};

describe("loadConfig", () => {
  it("reads a complete production configuration and applies the defaults", () => {
    const config = loadConfig(production);
    expect(config).toMatchObject({
      appEnv: "production",
      isLocal: false,
      port: 8080,
      metricsPort: 9464,
      logLevel: "info",
      logLevelFixed: false,
      databaseUrl: production.DATABASE_URL,
      databasePoolMax: 5,
      natsUrl: production.NATS_URL,
      runtimeConfigDir: null,
      runtimeConfigPollMs: 10_000,
      outboxPollMs: 300,
      streamMaxAgeDays: 30,
      identitySyncPollMs: 500,
      shutdownDelayMs: 5000,
      tenantCreation: { perUserMax: 3, perHourMax: 20, open: true },
      keycloak: { url: "http://identity:8080", realm: "chance", clientId: "tenants", clientSecret: "kc-secret-value" },
      keycloakTimeoutMs: 3000,
      marketsUrl: "http://markets:8080",
      marketsClient: { clientId: "tenants-markets", clientSecret: "markets-secret-value" },
      marketsTimeoutMs: 3000,
      outgoing: { attempts: 3, retryInitialMs: 250, retryMaxMs: 2000, budgetMs: 6000, breakerOpenMs: 10_000, maxConcurrent: 10 },
      auth: {
        jwksUrl: production.AUTH_JWKS_URL,
        issuer: production.AUTH_ISSUER,
        audience: production.AUTH_AUDIENCE,
        rolesClaim: "realm_access.roles",
        tenantClaim: "organization",
      },
    });
  });

  it("reads overrides", () => {
    const config = loadConfig({
      ...production,
      APP_ENV: "dev",
      PORT: "9000",
      METRICS_PORT: "9100",
      LOG_LEVEL: "debug",
      DATABASE_POOL_MAX: "12",
      DATABASE_STATEMENT_TIMEOUT_MS: "900",
      MAX_REQUESTS_IN_FLIGHT: "40",
      MAX_REQUESTS_IN_FLIGHT_PER_TENANT: "10",
      MAX_EVENT_LOOP_DELAY_MS: "250",
      AUTH_ROLES_CLAIM: "resource_access.chance.roles",
      AUTH_TENANT_CLAIM: "org",
      RUNTIME_CONFIG_DIR: "/etc/tenants/runtime",
      RUNTIME_CONFIG_POLL_MS: "5000",
      OUTBOX_POLL_MS: "1000",
      STREAM_MAX_AGE_DAYS: "45",
      STREAM_MAX_MIB: "64",
      IDENTITY_SYNC_POLL_MS: "250",
      KEYCLOAK_TIMEOUT_MS: "1500",
      MARKETS_TIMEOUT_MS: "800",
      OUTGOING_ATTEMPTS: "2",
      OUTGOING_RETRY_INITIAL_MS: "50",
      OUTGOING_RETRY_MAX_MS: "500",
      OUTGOING_BUDGET_MS: "0",
      OUTGOING_CIRCUIT_OPEN_MS: "5000",
      OUTGOING_CONCURRENCY: "4",
      SHUTDOWN_DELAY_MS: "0",
      TENANTS_PER_USER_MAX: "1",
      TENANT_CREATIONS_PER_HOUR_MAX: "500",
      TENANT_CREATION: "closed",
      INVITES_PER_HOUR_MAX: "9",
      ROLE_CHANGES_PER_DAY_MAX: "7",
    });
    expect(config).toMatchObject({
      appEnv: "dev",
      isLocal: false,
      port: 9000,
      metricsPort: 9100,
      logLevel: "debug",
      logLevelFixed: true,
      databasePoolMax: 12,
      databaseStatementTimeoutMs: 900,
      load: { maxInFlight: 40, maxInFlightPerTenant: 10, maxEventLoopDelayMs: 250 },
      runtimeConfigDir: "/etc/tenants/runtime",
      runtimeConfigPollMs: 5000,
      outboxPollMs: 1000,
      streamMaxAgeDays: 45,
      streamMaxMib: 64,
      identitySyncPollMs: 250,
      keycloakTimeoutMs: 1500,
      marketsTimeoutMs: 800,
      outgoing: { attempts: 2, retryInitialMs: 50, retryMaxMs: 500, budgetMs: 0, breakerOpenMs: 5000, maxConcurrent: 4 },
      shutdownDelayMs: 0,
      tenantCreation: { perUserMax: 1, perHourMax: 500, open: false },
      invitesPerHourMax: 9,
      roleChangesPerDayMax: 7,
      auth: expect.objectContaining({ rolesClaim: "resource_access.chance.roles", tenantClaim: "org" }),
    });
  });

  it("takes the version the image was built with, and calls an empty one unknown", () => {
    expect(loadConfig({ ...production, SERVICE_VERSION: "4f2e1b3" }).version).toBe("4f2e1b3");
    for (const env of [production, { ...production, SERVICE_VERSION: "" }]) expect(loadConfig(env).version).toBe("unknown");
  });

  it("sends traces nowhere unless it is told where, and takes http:// and https:// only", () => {
    for (const env of [production, { ...production, OTEL_EXPORTER_OTLP_ENDPOINT: "" }]) expect(loadConfig(env).tracesEndpoint).toBeNull();
    expect(loadConfig({ ...production, OTEL_EXPORTER_OTLP_ENDPOINT: "http://tempo:4318" }).tracesEndpoint).toBe("http://tempo:4318");
    const problems = problemsOf({ ...production, OTEL_EXPORTER_OTLP_ENDPOINT: "tempo:4318" });
    expect(problems).toEqual(["OTEL_EXPORTER_OTLP_ENDPOINT must be a URL starting with http:// or https://"]);
  });

  it("rejects bad values without printing them", () => {
    const problems = problemsOf({ ...production, PORT: "99999", LOG_LEVEL: "loud", STREAM_MAX_AGE_DAYS: "0", KEYCLOAK_TIMEOUT_MS: "99", MARKETS_TIMEOUT_MS: "60001" });
    expect(problems).toEqual([
      "LOG_LEVEL must be one of: fatal, error, warn, info, debug, trace, silent",
      "PORT must be an integer from 1 to 65535",
      "KEYCLOAK_TIMEOUT_MS must be an integer from 100 to 60000",
      "MARKETS_TIMEOUT_MS must be an integer from 100 to 60000",
      "STREAM_MAX_AGE_DAYS must be an integer from 1 to 365",
    ]);
    expect(problems.join("\n")).not.toMatch(/99999|loud|60001/);
  });

  it.each(["KEYCLOAK_TIMEOUT_MS", "MARKETS_TIMEOUT_MS"])("takes %s from 100 to 60000 ms", (name) => {
    for (const ms of ["99", "60001", "2.5", "soon"]) {
      expect(problemsOf({ ...production, [name]: ms })).toEqual([`${name} must be an integer from 100 to 60000`]);
    }
    expect(problemsOf({ ...production, [name]: "100" })).toEqual([]);
    expect(problemsOf({ ...production, [name]: "60000" })).toEqual([]);
  });

  it("takes the two timeouts without the URLs they belong to", () => {
    const config = loadConfig({ APP_ENV: "local", KEYCLOAK_TIMEOUT_MS: "250", MARKETS_TIMEOUT_MS: "400" });
    expect(config).toMatchObject({ keycloak: null, keycloakTimeoutMs: 250, marketsUrl: null, marketsTimeoutMs: 400 });
  });

  it("treats an empty value as missing and rejects a bad APP_ENV", () => {
    expect(problemsOf({ ...production, APP_ENV: "Prod Env" })).toEqual([expect.stringContaining("APP_ENV")]);
  });

  it("names every setting production lacks", () => {
    expect(problemsOf({})).toEqual([
      expect.stringContaining("DATABASE_URL is required"),
      expect.stringContaining("NATS_URL is required"),
      expect.stringContaining("AUTH_JWKS_URL is required"),
      expect.stringContaining("AUTH_ISSUER is required"),
      expect.stringContaining("AUTH_AUDIENCE is required"),
      expect.stringContaining("KEYCLOAK_URL is required"),
      expect.stringContaining("MARKETS_BASE_URL is required"),
    ]);
  });

  it("needs the realm, the client and its secret once KEYCLOAK_URL is set, also locally, and never prints the secret", () => {
    const { KEYCLOAK_REALM: _realm, KEYCLOAK_CLIENT_ID: _client, KEYCLOAK_CLIENT_SECRET: _secret, ...urlOnly } = production;
    const expected = ["KEYCLOAK_REALM", "KEYCLOAK_CLIENT_ID", "KEYCLOAK_CLIENT_SECRET"].map((name) => `${name} is required when KEYCLOAK_URL is set`);
    expect(problemsOf(urlOnly)).toEqual(expected);
    expect(problemsOf({ APP_ENV: "local", KEYCLOAK_URL: "http://localhost:8081" })).toEqual(expected);

    const problems = problemsOf({ ...production, KEYCLOAK_URL: "keycloak:8080" });
    expect(problems).toEqual([expect.stringContaining("KEYCLOAK_URL must be a URL starting with http:// or https://")]);
    expect(problems.join("\n")).not.toContain("kc-secret-value");
  });

  it("needs a client of its own for the calls to markets once Keycloak and markets are both set, never the admin client", () => {
    const { MARKETS_ADMISSION_CLIENT_ID: _id, MARKETS_ADMISSION_CLIENT_SECRET: _secret, ...withoutClient } = production;
    expect(problemsOf(withoutClient)).toEqual(
      ["MARKETS_ADMISSION_CLIENT_ID", "MARKETS_ADMISSION_CLIENT_SECRET"].map((name) => `${name} is required when KEYCLOAK_URL and MARKETS_BASE_URL are set`),
    );
    const problems = problemsOf({ ...production, MARKETS_ADMISSION_CLIENT_ID: "tenants" });
    expect(problems).toEqual([expect.stringContaining("MARKETS_ADMISSION_CLIENT_ID must name another client than KEYCLOAK_CLIENT_ID")]);
    expect(problems.join("\n")).not.toContain("secret-value");
    // A local run with markets but without Keycloak has no token to send, so it needs no client either.
    expect(loadConfig({ APP_ENV: "local", MARKETS_BASE_URL: "http://localhost:8082" })).toMatchObject({ marketsUrl: "http://localhost:8082", marketsClient: null });
  });

  it("takes MARKETS_BASE_URL with http:// or https:// only", () => {
    expect(problemsOf({ ...production, MARKETS_BASE_URL: "markets:8080" })).toEqual([expect.stringContaining("MARKETS_BASE_URL must be a URL starting with http:// or https://")]);
  });

  it("runs in memory with APP_ENV=local alone, and verifies tokens there too, against a Keycloak on port 8081", () => {
    expect(loadConfig({ APP_ENV: "local" })).toMatchObject({ isLocal: true, databaseUrl: null, natsUrl: null, keycloak: null, marketsUrl: null, marketsClient: null });
    expect(loadConfig({ APP_ENV: "local" }).auth).toMatchObject({
      jwksUrl: "http://localhost:8081/realms/chance/protocol/openid-connect/certs",
      issuer: "http://localhost:8081/realms/chance",
      audience: "chance",
    });
  });

  it.each(["ftp://keys.example/certs", "not a url"])("refuses the JWKS URL %j", (jwksUrl) => {
    expect(problemsOf({ ...production, AUTH_JWKS_URL: jwksUrl })).toEqual([expect.stringContaining("AUTH_JWKS_URL must be a URL")]);
  });

  it.each([
    ["TENANTS_PER_USER_MAX", "0"],
    ["TENANTS_PER_USER_MAX", "101"],
    ["TENANT_CREATIONS_PER_HOUR_MAX", "0"],
    ["TENANT_CREATIONS_PER_HOUR_MAX", "10001"],
    ["TENANT_CREATION", "paused"],
  ])("refuses %s=%s", (name, value) => {
    expect(problemsOf({ ...production, [name]: value })).toEqual([expect.stringContaining(name)]);
  });

  it("names a database URL that is no PostgreSQL URL without printing it", () => {
    const problems = problemsOf({ ...production, DATABASE_URL: "mysql://user:hunter2@db/tenants" });
    expect(problems).toEqual([expect.stringContaining("DATABASE_URL must be a URL starting with postgres:// or postgresql://")]);
    expect(problems.join("\n")).not.toContain("hunter2");
    expect(loadConfig({ ...production, DATABASE_URL: "postgresql://db/tenants" }).databaseUrl).toBe("postgresql://db/tenants");
  });

  it("limits a statement to 5 s and the service to 100 requests at a time when nothing is set", () => {
    expect(loadConfig(production)).toMatchObject({ databaseStatementTimeoutMs: 5000, load: { maxInFlight: 100, maxInFlightPerTenant: 50, maxEventLoopDelayMs: 500 } });
  });

  it.each(["DATABASE_STATEMENT_TIMEOUT_MS", "MAX_REQUESTS_IN_FLIGHT", "MAX_REQUESTS_IN_FLIGHT_PER_TENANT", "MAX_EVENT_LOOP_DELAY_MS"])("refuses %s=0, which would refuse everything", (name) => {
    expect(problemsOf({ ...production, [name]: "0" })).toEqual([expect.stringContaining(name)]);
  });

  it("gives a tenant half of the places, rounded up, and never more than there are", () => {
    expect(loadConfig({ ...production, MAX_REQUESTS_IN_FLIGHT: "7" }).load.maxInFlightPerTenant).toBe(4);
    expect(problemsOf({ ...production, MAX_REQUESTS_IN_FLIGHT: "7", MAX_REQUESTS_IN_FLIGHT_PER_TENANT: "8" })).toEqual([
      "MAX_REQUESTS_IN_FLIGHT_PER_TENANT must be an integer from 1 to 7",
    ]);
  });

  it.each(["0", "51", "many"])("refuses DATABASE_POOL_MAX=%s", (max) => {
    expect(problemsOf({ ...production, DATABASE_POOL_MAX: max })).toEqual([expect.stringContaining("DATABASE_POOL_MAX")]);
  });

  it.each(["49", "60001", "1.5", "soon"])("refuses OUTBOX_POLL_MS=%s", (ms) => {
    expect(problemsOf({ ...production, OUTBOX_POLL_MS: ms })).toEqual([expect.stringContaining("OUTBOX_POLL_MS")]);
  });

  it.each(["999", "3600001", "often"])("refuses RUNTIME_CONFIG_POLL_MS=%s", (ms) => {
    expect(problemsOf({ ...production, RUNTIME_CONFIG_POLL_MS: ms })).toEqual([expect.stringContaining("RUNTIME_CONFIG_POLL_MS")]);
  });

  it("keeps the stream 1 to 365 days", () => {
    expect(loadConfig({ ...production, STREAM_MAX_AGE_DAYS: "1" }).streamMaxAgeDays).toBe(1);
    expect(loadConfig({ ...production, STREAM_MAX_AGE_DAYS: "365" }).streamMaxAgeDays).toBe(365);
    for (const days of ["366", "7.5", "a month"]) {
      expect(problemsOf({ ...production, STREAM_MAX_AGE_DAYS: days })).toEqual(["STREAM_MAX_AGE_DAYS must be an integer from 1 to 365"]);
    }
  });

  it("gives the stream 128 MiB when nothing is set, and at most a gibibyte", () => {
    expect(loadConfig(production).streamMaxMib).toBe(128);
    for (const mib of ["0", "1025", "1.5", "1Gi"]) {
      expect(problemsOf({ ...production, STREAM_MAX_MIB: mib })).toEqual(["STREAM_MAX_MIB must be an integer from 1 to 1024"]);
    }
  });

  it("allows an organization 100 invites an hour and 100 role changes a day when nothing is set, and never none", () => {
    expect(loadConfig(production)).toMatchObject({ invitesPerHourMax: 100, roleChangesPerDayMax: 100 });
    for (const name of ["INVITES_PER_HOUR_MAX", "ROLE_CHANGES_PER_DAY_MAX"]) {
      for (const max of ["0", "10001", "many"]) expect(problemsOf({ ...production, [name]: max })).toEqual([`${name} must be an integer from 1 to 10000`]);
    }
  });

  it.each(["49", "60001", "now"])("refuses IDENTITY_SYNC_POLL_MS=%s", (ms) => {
    expect(problemsOf({ ...production, IDENTITY_SYNC_POLL_MS: ms })).toEqual([expect.stringContaining("IDENTITY_SYNC_POLL_MS")]);
  });

  it("takes a NATS URL with nats:// or tls:// only", () => {
    expect(loadConfig({ ...production, NATS_URL: "tls://nats.example:4222" }).natsUrl).toBe("tls://nats.example:4222");
    expect(problemsOf({ ...production, NATS_URL: "http://nats:4222" })).toEqual([expect.stringContaining("NATS_URL must be a URL starting with nats:// or tls://")]);
  });
});

describe("SECRETS_DIR", () => {
  const SECRET_KEYS = ["DATABASE_URL", "KEYCLOAK_CLIENT_SECRET", "MARKETS_ADMISSION_CLIENT_SECRET"] as const;
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tenants-secrets-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("gives the secrets of its files, the other settings come from the environment", () => {
    const variables: NodeJS.ProcessEnv = { ...production, SECRETS_DIR: dir };
    for (const key of SECRET_KEYS) {
      writeFileSync(join(dir, key), `${production[key]}\n`);
      delete variables[key];
    }

    expect(loadConfig(variables)).toEqual(loadConfig(production));
  });

  it("puts a file before a variable of the same name", () => {
    writeFileSync(join(dir, "DATABASE_URL"), "postgres://tenants:rotated@db:5432/tenants");

    expect(loadConfig({ ...production, SECRETS_DIR: dir }).databaseUrl).toBe("postgres://tenants:rotated@db:5432/tenants");
  });

  it("is one more problem when it is not there or a file in it cannot be read, beside all the others", () => {
    const missing = join(dir, "missing");
    expect(problemsOf({ ...production, SECRETS_DIR: missing, PORT: "0" })).toEqual([
      `SECRETS_DIR: the directory ${missing} cannot be read (ENOENT)`,
      "PORT must be an integer from 1 to 65535",
    ]);

    symlinkSync("nowhere", join(dir, "DATABASE_URL"));
    expect(problemsOf({ ...production, SECRETS_DIR: dir })).toEqual([`SECRETS_DIR: the file ${join(dir, "DATABASE_URL")} cannot be read (ENOENT)`]);
  });

  it("does not show the value of a file that is no valid setting", () => {
    writeFileSync(join(dir, "DATABASE_URL"), "mysql://tenants:file-secret@db/tenants");

    const problems = problemsOf({ ...production, SECRETS_DIR: dir });
    expect(problems).toEqual(["DATABASE_URL must be a URL starting with postgres:// or postgresql://"]);
  });

  it("names what is missing when the Secret is, and its directory therefore empty", () => {
    const { DATABASE_URL: _url, ...withoutDatabase } = production;
    expect(problemsOf({ ...withoutDatabase, SECRETS_DIR: dir })).toEqual([expect.stringContaining("DATABASE_URL is required")]);
  });
});

describe("METRICS_PORT", () => {
  it("is 9464 by default, in production and locally", () => {
    expect(loadConfig(production).metricsPort).toBe(9464);
    expect(loadConfig({ APP_ENV: "local" }).metricsPort).toBe(9464);
  });

  it.each(["0", "65536", "9464.5", "metrics"])("refuses %s", (port) => {
    expect(problemsOf({ ...production, METRICS_PORT: port })).toEqual(["METRICS_PORT must be an integer from 1 to 65535"]);
  });

  it("has to differ from PORT, whichever of the two was moved", () => {
    const same = ["METRICS_PORT must differ from PORT (the API port never serves /metrics)"];
    expect(problemsOf({ ...production, METRICS_PORT: "8080" })).toEqual(same);
    expect(problemsOf({ ...production, PORT: "9464" })).toEqual(same);
    expect(problemsOf({ ...production, PORT: "7000", METRICS_PORT: "7000" })).toEqual(same);
    expect(loadConfig({ ...production, PORT: "9464", METRICS_PORT: "8080" })).toMatchObject({ port: 9464, metricsPort: 8080 });
  });
});

describe("SHUTDOWN_DELAY_MS", () => {
  it("is 5 s by default, and 0 in a local run that nothing routes to", () => {
    expect(loadConfig(production).shutdownDelayMs).toBe(5000);
    expect(loadConfig({ APP_ENV: "local" }).shutdownDelayMs).toBe(0);
    expect(loadConfig({ APP_ENV: "local", SHUTDOWN_DELAY_MS: "2000" }).shutdownDelayMs).toBe(2000);
  });

  it("takes 0 up to the limit that keeps the shutdown inside the 30 s of the chart", () => {
    expect(loadConfig({ ...production, SHUTDOWN_DELAY_MS: String(MAX_SHUTDOWN_DELAY_MS) }).shutdownDelayMs).toBe(15_000);
    // With the 10 s the steps may take, the hard limit still comes before Kubernetes' SIGKILL.
    expect(MAX_SHUTDOWN_DELAY_MS + 10_000).toBeLessThan(30_000);
  });

  it.each(["15001", "-1", "1.5", "soon"])("refuses %s", (ms) => {
    expect(problemsOf({ ...production, SHUTDOWN_DELAY_MS: ms })).toEqual([expect.stringContaining("SHUTDOWN_DELAY_MS")]);
  });
});
