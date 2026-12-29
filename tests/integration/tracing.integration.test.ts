import { trace } from "@opentelemetry/api";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MemoryEventPublisher } from "../../src/adapters/memory/memory-publisher.js";
import { OutboxRelay } from "../../src/adapters/outbox/relay.js";
import { runMigrations } from "../../src/adapters/postgres/migrate.js";
import { PostgresStore, createPool } from "../../src/adapters/postgres/postgres-store.js";
import { traceDatabase } from "../../src/adapters/tracing/database.js";
import { inSpan } from "../../src/adapters/tracing/span.js";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import type { Tracing } from "../../src/adapters/tracing/tracing.js";
import { CreateTenant } from "../../src/usecases/create-tenant.js";
import { RecordingLogger, SequentialIds, TEST_LIMITS, TestClock, caller } from "../support/harness.js";
import { startPostgres } from "../support/postgres.js";
import { startTraceStore } from "../support/traces.js";

// The spans of a real pool against a real server.

let database: Awaited<ReturnType<typeof startPostgres>>;
let traces: Awaited<ReturnType<typeof startTraceStore>>;
let tracing: Tracing;
const logger = new RecordingLogger();

beforeAll(async () => {
  database = await startPostgres();
  traceDatabase(database.service);
  await runMigrations(database.service, logger);
});
afterAll(async () => {
  await database?.stop();
});
beforeEach(async () => {
  await database.admin.query("TRUNCATE shared.outbox, shared.invite_codes, shared.memberships, shared.tenants, shared.identity_sync");
  traces = await startTraceStore();
  tracing = await startTracing({ service: "tenants", version: "test", endpoint: traces.url, tenantOf: () => null, logger });
});
afterEach(async () => {
  await tracing.stop();
  await traces.close();
});

const createTenant = () => {
  const deps = { store: new PostgresStore(database.service), clock: new TestClock(), ids: new SequentialIds(), logger };
  return new CreateTenant(deps, TEST_LIMITS).execute({ name: "Private Name", slug: "private-slug", emailVerified: true, caller: caller("private-user") });
};

describe("the database work of a request", () => {
  it("has a span for each statement and for the wait for a connection, in order, all children of the request's", async () => {
    await inSpan("request", {}, createTenant);
    await tracing.stop();

    const spans = traces.spans();
    const request = spans.at(-1);
    expect(spans.map(({ name }) => name)).toEqual([
      "SELECT shared.tenants",
      "SELECT shared.tenants",
      "SELECT shared.tenants",
      "pool.connect",
      "BEGIN",
      "SELECT pg_advisory_xact_lock",
      "SELECT shared.tenants",
      "SELECT shared.tenants",
      "INSERT shared.tenants",
      "SELECT set_config",
      "INSERT shared.memberships",
      "INSERT shared.outbox",
      "INSERT shared.outbox",
      "INSERT shared.identity_sync",
      "INSERT shared.identity_sync",
      "COMMIT",
      "request",
    ]);
    expect(new Set(spans.slice(0, -1).map(({ traceId, parentSpanId }) => `${traceId} ${parentSpanId}`))).toEqual(new Set([`${request?.traceId} ${request?.spanId}`]));
    expect(spans.find(({ name }) => name === "INSERT shared.tenants")).toMatchObject({
      kind: "client",
      failed: false,
      attributes: { "db.system.name": "postgresql", "db.operation.name": "INSERT", "db.collection.name": "shared.tenants" },
    });
  });

  it("leaves the request's span with each event, for the relay to publish it in the same trace", async () => {
    await inSpan("request", {}, createTenant);
    const publisher = new MemoryEventPublisher();
    const relay = new OutboxRelay({ store: new PostgresStore(database.service), publisher, clock: new TestClock(), logger, pollMs: 10 });
    await expect(relay.runOnce()).resolves.toEqual({ published: 2, failed: false });
    await tracing.stop();

    const spans = traces.spans();
    const request = spans.find(({ name }) => name === "request");
    const { rows } = await database.admin.query<{ traceparent: string }>("SELECT traceparent FROM shared.outbox");
    expect(rows).toEqual([1, 2].map(() => ({ traceparent: `00-${request?.traceId}-${request?.spanId}-01` })));
    const publishing = spans.filter(({ kind }) => kind === "producer");
    expect(publishing.map(({ traceId, parentSpanId }) => [traceId, parentSpanId])).toEqual([1, 2].map(() => [request?.traceId, request?.spanId]));
    expect(publisher.published.map(({ headers }) => headers["traceparent"])).toEqual(publishing.map(({ traceId, spanId }) => `00-${traceId}-${spanId}-01`));
  });

  it("shows no value, no statement and no message of the server, also when a statement fails", async () => {
    await inSpan("request", {}, createTenant);
    const readsNoUuid = inSpan("request", {}, () => database.service.query("SELECT * FROM shared.tenants WHERE id = $1", ["private-input"]));
    await expect(readsNoUuid).rejects.toThrow("private-input");
    await tracing.stop();

    expect(traces.spans().filter(({ failed }) => failed)).toEqual([
      expect.objectContaining({ name: "SELECT shared.tenants", attributes: expect.objectContaining({ "error.type": "22P02" }) }),
      expect.objectContaining({ name: "request", attributes: { "error.type": "22P02" } }),
    ]);
    expect(traces.raw()).not.toMatch(/private|WHERE|VALUES|\$1/i);
  });

  it("stays with its own request when requests wait for the one connection of the pool", async () => {
    const pool = createPool(database.superuserUrl, 1);
    traceDatabase(pool);
    try {
      const requests = ["a", "b", "c", "d"].map((name) =>
        inSpan(`request ${name}`, {}, async () => {
          await pool.query("SELECT pg_sleep(0.02)");
          const client = await pool.connect();
          await client.query("SELECT pg_sleep(0.01)").finally(() => client.release());
          await pool.query("SELECT * FROM shared.tenants");
        }),
      );
      await Promise.all(requests);
    } finally {
      await pool.end();
    }
    await tracing.stop();

    const spans = traces.spans();
    for (const request of spans.filter(({ name }) => name.startsWith("request"))) {
      const children = spans.filter(({ parentSpanId }) => parentSpanId === request.spanId);
      expect(children.map(({ name }) => name)).toEqual(["SELECT pg_sleep", "pool.connect", "SELECT pg_sleep", "SELECT shared.tenants"]);
      expect(children.every(({ traceId }) => traceId === request.traceId)).toBe(true);
    }
  });

  it("is not where a connection reports its end, although the request opened it", async () => {
    const pool = createPool(database.superuserUrl, 1);
    traceDatabase(pool);
    try {
      const reported = new Promise((resolve) => pool.on("error", () => resolve(trace.getActiveSpan())));
      await inSpan("request", {}, () => pool.query("SELECT 1"));
      await database.admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1 AND query = 'SELECT 1' AND pid <> pg_backend_pid()", [new URL(database.superuserUrl).username]);
      expect(await reported).toBeUndefined();
    } finally {
      await pool.end();
    }
  });

  it("makes no span outside a request, as in the polls of the background loops", async () => {
    await new PostgresStore(database.service).ping();
    await new PostgresStore(database.service).transaction(({ outbox }) => outbox.claimBatch(10));
    await tracing.stop();

    expect(traces.spans()).toEqual([]);
  });
});
