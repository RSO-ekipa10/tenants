import { randomInt } from "node:crypto";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer as createTcpServer } from "node:net";
import type { Server, Socket } from "node:net";
import pg from "pg";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as KeycloakModule from "../src/adapters/keycloak/keycloak-identity-provider.js";
import { shareToken } from "./support/fake-markets.js";
import { flagsFile, onFor } from "./support/flags.js";
import { mountedDirectory } from "./support/mounted-directory.js";
import { AUDIENCE, ISSUER, createTestKeys } from "./support/tokens.js";
import { startTraceStore } from "./support/traces.js";

// src/main.ts as it runs, with neighbours that fail: what the modules do is tested next to them, and here that the
// service really uses them, with the settings it was given. No Docker: the neighbours are small servers of this file, and
// the database is a port where nobody answers, so the migrations are left out.
vi.mock("../src/adapters/postgres/migrate.js", () => ({ runMigrations: () => Promise.resolve([]) }));

// The settings of each identity provider that is made: from outside, more attempts at Keycloak look like the worker's own.
const keycloakSettings = vi.hoisted((): unknown[] => []);
vi.mock("../src/adapters/keycloak/keycloak-identity-provider.js", async (original) => {
  const actual = await original<typeof KeycloakModule>();
  return {
    ...actual,
    KeycloakIdentityProvider: class extends actual.KeycloakIdentityProvider {
      constructor(settings: KeycloakModule.KeycloakSettings) {
        super(settings);
        keycloakSettings.push(settings);
      }
    },
  };
});

// A busy machine, not the service, decides how long these take; only a test that hangs gets this far.
const PATIENT = { timeout: 15_000, interval: 10 };
vi.setConfig({ testTimeout: 40_000 });

type Answer = (request: IncomingMessage, response: ServerResponse) => void;

interface Asked {
  path: string;
  /** How long the caller waited before it hung up; null while it waits, or when it got its answer. */
  leftAfterMs: number | null;
}
/** Before the 3 s an attempt has when no timeout is set. */
const leftSoon = ({ leftAfterMs }: Asked) => leftAfterMs !== null && leftAfterMs < 2900;

const given = new Set<number>();

/**
 * On a port below those the system hands out by itself (from 32768 on Linux), and never on the same one twice. One of the
 * system's is anybody's as soon as it is closed: another run on the machine then answers in place of the neighbour that
 * went down, or sits on the service's.
 */
async function listen(server: Server): Promise<number> {
  for (;;) {
    const port = randomInt(20_000, 32_000);
    if (given.has(port)) continue;
    given.add(port);
    const taken = await new Promise<boolean>((resolve) => {
      server.once("error", () => resolve(true));
      server.listen(port, "127.0.0.1", () => resolve(false));
    });
    server.removeAllListeners("error");
    if (!taken) return port;
  }
}
const closed = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

const cleanups: (() => Promise<unknown> | void)[] = [];

/** An HTTP neighbour that keeps what it was asked. */
async function neighbour(answer: Answer) {
  const asked: Asked[] = [];
  const server = createServer((request, response) => {
    const entry: Asked = { path: request.url ?? "", leftAfterMs: null };
    const at = performance.now();
    asked.push(entry);
    response.on("close", () => {
      if (!response.writableFinished) entry.leftAfterMs = performance.now() - at;
    });
    answer(request, response);
  });
  const url = `http://127.0.0.1:${await listen(server)}`;
  const goDown = async () => {
    server.closeAllConnections();
    await closed(server);
  };
  cleanups.push(() => (server.listening ? goDown() : undefined));
  return { url, asked, goDown };
}

/** A database port that takes connections and says nothing, until it is taken away. */
async function silentDatabase() {
  const sockets: Socket[] = [];
  const server = createTcpServer((socket) => sockets.push(socket.on("error", () => undefined)));
  const port = await listen(server);
  const goDown = async () => {
    sockets.forEach((socket) => socket.destroy());
    await closed(server);
  };
  cleanups.push(() => (server.listening ? goDown() : undefined));
  return { url: `postgres://user@127.0.0.1:${port}/tenants`, goDown };
}

async function freePort(): Promise<string> {
  const server = createTcpServer();
  const port = await listen(server);
  await closed(server);
  return String(port);
}

const json = (response: ServerResponse, body: unknown) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
const hang: Answer = () => undefined;

const EVERY_SETTING = ["DATABASE_URL", "NATS_URL", "KEYCLOAK_URL", "KEYCLOAK_REALM", "KEYCLOAK_CLIENT_ID", "KEYCLOAK_CLIENT_SECRET", "MARKETS_BASE_URL", "MARKETS_ADMISSION_CLIENT_ID", "MARKETS_ADMISSION_CLIENT_SECRET", "RUNTIME_CONFIG_DIR", "OTEL_EXPORTER_OTLP_ENDPOINT"];

describe("the running service while its neighbours fail", () => {
  let keys: Awaited<ReturnType<typeof createTestKeys>>;
  const exits: unknown[] = [];

  beforeAll(async () => {
    keys = await createTestKeys();
  });
  beforeEach(() => {
    exits.length = 0;
    vi.spyOn(process, "exit").mockImplementation((code) => {
      exits.push(code);
      return undefined as never;
    });
  });
  afterEach(async () => {
    // The service first: it still talks to the neighbours.
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  }, 2 * PATIENT.timeout);

  /** Imports main.ts, which starts the service, and stops it with SIGTERM after the test. */
  async function start(settings: Record<string, string>) {
    const port = await freePort();
    const env = { APP_ENV: "local", LOG_LEVEL: "silent", MAX_EVENT_LOOP_DELAY_MS: "10000", PORT: port, METRICS_PORT: await freePort(), AUTH_ISSUER: ISSUER, AUTH_AUDIENCE: AUDIENCE, ...settings };
    for (const name of EVERY_SETTING) vi.stubEnv(name, "");
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const signals = ["SIGTERM", "SIGINT"] as const;
    const before = signals.map((signal) => process.listeners(signal));
    const stop = async () => {
      process.emit("SIGTERM");
      await vi.waitFor(() => expect(exits).toEqual([0]), PATIENT);
      signals.forEach((signal, index) => {
        for (const listener of process.listeners(signal)) if (!before[index]?.includes(listener)) process.off(signal, listener);
      });
    };

    vi.resetModules();
    await import("../src/main.js");
    const base = `http://127.0.0.1:${port}`;
    await vi.waitFor(async () => expect((await fetch(`${base}/health/startup`)).status).toBe(200), PATIENT);
    cleanups.push(stop);

    const tokenOf = (user: string) => keys.sign({ sub: user, expiresIn: 3600, claims: { email: `${user}@example.com`, email_verified: true } });
    const tokens = { ana: await tokenOf("ana"), bo: await tokenOf("bo") };
    return async (path: string, body?: unknown, user: keyof typeof tokens = "ana") => {
      const response = await fetch(`${base}${path}`, {
        headers: { authorization: `Bearer ${tokens[user]}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      });
      const answer = (await response.json()) as { code?: string; tenant?: { id: string }; joined?: boolean };
      return { status: response.status, code: answer.code, retryAfter: response.headers.get("retry-after"), tenantId: answer.tenant?.id, joined: answer.joined };
    };
  }

  /** The identity provider: the signing keys, the token endpoint, and `admin` for the calls to its admin API. */
  const identityProvider = (admin: Answer = hang) =>
    neighbour((request, response) => {
      if (request.url === "/certs") void keys.jwks().then((set) => json(response, set));
      else if (request.url?.endsWith("/token")) json(response, { access_token: "service-token", expires_in: 300 });
      else admin(request, response);
    });

  it("goes on verifying tokens when the signing keys are due and the identity provider is down", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const identity = await identityProvider();
    const ask = await start({ AUTH_JWKS_URL: `${identity.url}/certs` });
    expect(await ask("/v1/me")).toMatchObject({ status: 200 });

    await identity.goDown();
    vi.setSystemTime(Date.now() + 11 * 60_000);

    expect(await ask("/v1/me")).toMatchObject({ status: 200 });
    expect(identity.asked).toHaveLength(1);
  });

  it("answers 503 while the database is silent or gone, refuses what is over the limit at once, and never a probe", async () => {
    const [identity, database] = [await identityProvider(), await silentDatabase()];
    const ask = await start({ AUTH_JWKS_URL: `${identity.url}/certs`, DATABASE_URL: database.url, MAX_REQUESTS_IN_FLIGHT: "2" });

    // Two get a place and wait 3 s for a connection. The third, whichever that is, hears at once that it is one too many.
    let waiting = 3;
    const answers = Array.from({ length: 3 }, () => ask("/v1/me").finally(() => (waiting -= 1)));
    expect(await Promise.race(answers)).toEqual({ status: 503, code: "overloaded", retryAfter: "2" });
    expect(await ask("/health/live")).toMatchObject({ status: 200 });
    expect(waiting).toBe(2);
    const late = (await Promise.all(answers)).filter(({ code }) => code !== "overloaded");
    expect(late).toEqual(Array.from({ length: 2 }, () => ({ status: 503, code: "database_unavailable", retryAfter: "5" })));

    await database.goDown();
    expect(await ask("/v1/me")).toMatchObject({ status: 503, code: "database_unavailable" });
    expect(await ask("/health/ready")).toMatchObject({ status: 503, code: "not_ready" });
    expect(await ask("/health/live")).toMatchObject({ status: 200 });
    expect(exits).toEqual([]);
  });

  it("outlives an idle database connection that fails", async () => {
    const [identity, database] = [await identityProvider(), await silentDatabase()];
    await database.goDown();
    const queries = vi.spyOn(pg.Pool.prototype, "query");
    const ask = await start({ AUTH_JWKS_URL: `${identity.url}/certs`, DATABASE_URL: database.url });
    await ask("/health/ready");

    const pool = queries.mock.contexts.at(-1) as pg.Pool;
    // An error event nobody listens to throws.
    expect(() => pool.emit("error", new Error("terminating connection due to administrator command"))).not.toThrow();
  });

  it("limits the questions to markets as OUTGOING_* and MARKETS_TIMEOUT_MS say, and answers 503", async () => {
    const [identity, markets] = [await identityProvider(), await neighbour(hang)];
    const ask = await start({
      AUTH_JWKS_URL: `${identity.url}/certs`,
      ...keycloakAt(identity.url),
      ...marketsAt(markets.url),
      MARKETS_TIMEOUT_MS: "1000",
      ...FAST_RETRIES,
      OUTGOING_ATTEMPTS: "2",
      OUTGOING_CONCURRENCY: "1",
    });

    const first = ask("/v1/share-joins", { token: shareToken(1) });
    await vi.waitFor(() => expect(markets.asked).toHaveLength(1), PATIENT);
    const second = await ask("/v1/share-joins", { token: shareToken(2) });

    expect(second).toMatchObject({ status: 503, code: "market_service_unavailable", retryAfter: "5" });
    // Refused while the first one still waits, and markets never heard of it.
    expect(markets.asked).toHaveLength(1);
    expect(await first).toMatchObject({ status: 503, code: "market_service_unavailable" });
    expect(markets.asked).toHaveLength(2);
    await vi.waitFor(() => expect(markets.asked.every(leftSoon)).toBe(true), PATIENT);
  });

  it("lets people join by a share link as soon as the mounted file says so for that organization, without a restart", async () => {
    const mounted = await mountedDirectory();
    cleanups.push(() => rm(mounted.dir, { recursive: true, force: true }));
    await mounted.swap({ "flags.json": flagsFile() });
    const link = { decision: "join", linkType: "everyone", tenantId: "", marketId: "018f3c1e-7a00-7000-8000-0000000000bb" };
    const markets = await neighbour((_request, response) => json(response, link));
    const identity = await identityProvider();
    const ask = await start({ AUTH_JWKS_URL: `${identity.url}/certs`, ...keycloakAt(identity.url), ...marketsAt(markets.url), RUNTIME_CONFIG_DIR: mounted.dir });
    link.tenantId = (await ask("/v1/tenants", { name: "Acme", slug: "acme" })).tenantId ?? "";
    const join = (user: "ana" | "bo") => ask("/v1/share-joins", { token: shareToken(1) }, user);

    expect(await join("bo")).toMatchObject({ status: 403, code: "share_links_not_enabled", retryAfter: null });
    expect(await join("ana")).toMatchObject({ status: 200, joined: false });

    await mounted.swap({ "flags.json": flagsFile(onFor(link.tenantId)) });
    await vi.waitFor(async () => expect(await join("bo")).toMatchObject({ status: 200, joined: true }), PATIENT);
  });

  it("calls Keycloak as OUTGOING_* and KEYCLOAK_TIMEOUT_MS say, and creates a tenant although it does not answer", async () => {
    const identity = await identityProvider();
    const ask = await start({ AUTH_JWKS_URL: `${identity.url}/certs`, ...keycloakAt(identity.url), KEYCLOAK_TIMEOUT_MS: "100", ...FAST_RETRIES, OUTGOING_ATTEMPTS: "5" });
    expect(keycloakSettings.at(-1)).toMatchObject({ timeoutMs: 100, attempts: 5, retryInitialMs: 1, retryMaxMs: 2, budgetMs: 6000, breakerOpenMs: 10_000, maxConcurrent: 10 });

    expect(await ask("/v1/tenants", { name: "Acme", slug: "acme" })).toMatchObject({ status: 201 });

    const calls = () => identity.asked.filter(({ path }) => path.startsWith("/admin/"));
    await vi.waitFor(() => expect(calls().filter(leftSoon).length).toBeGreaterThan(1), PATIENT);
    expect(await ask("/v1/me/organizations")).toMatchObject({ status: 200 });
  });

  it("goes on, and ends in time, while the store for its traces hangs", async () => {
    const [identity, store] = [await identityProvider(), await neighbour(hang)];
    const ask = await start({ AUTH_JWKS_URL: `${identity.url}/certs`, OTEL_EXPORTER_OTLP_ENDPOINT: store.url });

    expect(await ask("/v1/tenants", { name: "Acme", slug: "acme" })).toMatchObject({ status: 201 });
    await vi.waitFor(() => expect(store.asked).toEqual([expect.objectContaining({ path: "/v1/traces" })]), PATIENT);
    expect(await ask("/v1/me/organizations")).toMatchObject({ status: 200 });
    // The cleanup sends SIGTERM and wants exit code 0.
  });

  it("sends the traces of its requests and of the identity sync to OTEL_EXPORTER_OTLP_ENDPOINT", async () => {
    const store = await startTraceStore();
    cleanups.push(() => store.close());
    const identity = await identityProvider((_request, response) => response.writeHead(403).end("{}"));
    const ask = await start({ AUTH_JWKS_URL: `${identity.url}/certs`, ...keycloakAt(identity.url), OTEL_EXPORTER_OTLP_ENDPOINT: store.url, SERVICE_VERSION: "c0ffee" });
    expect(await ask("/v1/tenants", { name: "Acme", slug: "acme" })).toMatchObject({ status: 201 });

    const named = (name: string) => store.spans().find((span) => span.name === name);
    await vi.waitFor(() => expect([named("POST /v1/tenants"), named("identity-sync tenant")]).not.toContain(undefined), PATIENT);

    const [request, sync] = [named("POST /v1/tenants"), named("identity-sync tenant")];
    const callsOf = (parent: typeof request) => store.spans().filter((span) => span.kind === "client" && span.parentSpanId === parent?.spanId);
    // The signing keys, for the first token.
    expect(callsOf(request).map(({ name }) => name)).toEqual(["GET 127.0.0.1"]);
    // The admin API, which refuses. The service token came with the item before, the member's.
    expect(callsOf(sync).map(({ name, failed }) => [name, failed])).toEqual([["GET 127.0.0.1", true]]);
    expect(sync).toMatchObject({ parentSpanId: null, failed: true });
    expect(store.resources()).toContainEqual(expect.objectContaining({ "service.name": "tenants", "service.version": "c0ffee" }));
  });
});

const FAST_RETRIES = { OUTGOING_RETRY_INITIAL_MS: "1", OUTGOING_RETRY_MAX_MS: "2" };
const marketsAt = (url: string) => ({ MARKETS_BASE_URL: url, MARKETS_ADMISSION_CLIENT_ID: "tenants-markets", MARKETS_ADMISSION_CLIENT_SECRET: "local" });
const keycloakAt = (url: string) => ({ KEYCLOAK_URL: url, KEYCLOAK_REALM: "chance", KEYCLOAK_CLIENT_ID: "tenants", KEYCLOAK_CLIENT_SECRET: "local" });
