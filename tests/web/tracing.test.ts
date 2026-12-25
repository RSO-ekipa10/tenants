import { once } from "node:events";
import { connect } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import type { InjectOptions } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMetrics } from "../../src/adapters/metrics/metrics.js";
import { inSpan } from "../../src/adapters/tracing/span.js";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import type { Tracing } from "../../src/adapters/tracing/tracing.js";
import { tenantOfRequest } from "../../src/web/auth.js";
import { RecordingLogger, TEST_LIMITS, caller, createHarness } from "../support/harness.js";
import { requestsCounted, scraped } from "../support/metrics.js";
import { startTraceStore } from "../support/traces.js";

// The traces of the whole application, wired the way src/main.ts wires them.

let store: Awaited<ReturnType<typeof startTraceStore>>;
let tracing: Tracing;
let h: Awaited<ReturnType<typeof createHarness>>;

beforeEach(async () => {
  store = await startTraceStore();
  tracing = await startTracing({ service: "tenants", version: "test", endpoint: store.url, tenantOf: tenantOfRequest, logger: new RecordingLogger() });
  h = await createHarness(TEST_LIMITS, { tracing });
});
afterEach(async () => {
  await tracing.stop();
  await store.close();
});

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const CALLER = "b7ad6b7169203331";
const TRACEPARENT = `00-${TRACE}-${CALLER}-01`;
/** The span of an answer given before a route was found: the method is all its name can say. */
const REFUSED = { name: "POST", kind: "server", traceId: TRACE, parentSpanId: CALLER };

const creator = { sub: "ana", claims: { email: "ana@example.com", email_verified: true } };

async function acme(): Promise<string> {
  const created = await h.app.inject({ method: "POST", url: "/v1/tenants", headers: await h.bearer(creator), payload: { name: "Acme", slug: "acme" } });
  return created.json<{ tenant: { id: string } }>().tenant.id;
}

describe("the traces of the application", () => {
  it("name the tenant of the checked token, not the one of the path", async () => {
    const id = await acme();
    await h.app.inject({ method: "GET", url: `/v1/tenants/${id}/members`, headers: await h.bearer({ sub: "ana", roles: ["tenant-admin"], organization: [id] }) });
    await h.app.inject({ method: "GET", url: `/v1/tenants/${id}/members`, headers: await h.bearer({ sub: "eve", roles: ["tenant-admin"], organization: ["globex"] }) });
    await h.app.inject({ method: "GET", url: `/v1/tenants/${id}/members`, headers: { authorization: "Bearer forged" } });
    await tracing.stop();

    const members = store.spans().filter(({ name }) => name === "GET /v1/tenants/:id/members");
    expect(members.map(({ attributes }) => [attributes["http.response.status_code"], attributes["tenant.id"]])).toEqual([
      [200, id],
      [404, "globex"],
      [401, undefined],
    ]);
  });

  it("are named once in every log line of their request, the first and the last one included", async () => {
    const lines = async (request: InjectOptions) => {
      const from = h.logLines.length;
      await h.app.inject(request);
      return h.logLines.slice(from);
    };
    const created = await lines({ method: "POST", url: "/v1/tenants", headers: await h.bearer(creator), payload: { name: "Acme", slug: "acme" } });
    const refused = await lines({ method: "GET", url: "/v1/me", headers: { authorization: "Bearer forged" } });
    const unmatched = await lines({ method: "GET", url: "/nowhere" });
    await tracing.stop();

    const messages = (of: string[]) => of.map((line) => (JSON.parse(line) as { msg: string }).msg);
    expect([messages(created), messages(refused), messages(unmatched)]).toEqual([
      ["incoming request", "request completed"],
      ["incoming request", "A token was rejected", "request completed"],
      ["incoming request", "request completed"],
    ]);
    const spans = store.spans();
    [created, refused, unmatched].forEach((of, index) => {
      for (const line of of) {
        expect(JSON.parse(line)).toMatchObject({ trace_id: spans[index]?.traceId, span_id: spans[index]?.spanId });
        expect(line.match(/"trace_id"/g)).toHaveLength(1);
      }
    });
  });

  // Fastify runs no hook for these.
  it.each([
    ["a URL that does not decode", "/v1/tenants/%zz", 400],
    ["a path parameter that is too long", `/v1/tenants/${"x".repeat(5000)}/invites`, 414],
  ])("have a finished span for %s", async (_case, url, status) => {
    const answer = await h.app.inject({ method: "POST", url, headers: { traceparent: TRACEPARENT } });
    await tracing.stop();

    expect(answer.statusCode).toBe(status);
    const [span, ...others] = store.spans();
    expect(span).toMatchObject({ ...REFUSED, attributes: { "http.request.method": "POST", "http.response.status_code": status }, failed: false });
    expect(others).toEqual([]);
    expect(h.logLines.map((line) => JSON.parse(line) as object)).toEqual([expect.objectContaining({ msg: "incoming request", trace_id: TRACE, span_id: span?.spanId })]);
  });

  it("have a finished span for a request that comes in while the service closes", async () => {
    let answerFirst = (): void => undefined;
    const waiting = new Promise<void>((resolve) => (answerFirst = resolve));
    const first = vi.spyOn(h.useCases.getMe, "execute").mockImplementation(() => waiting.then(() => Promise.reject(new Error("over"))));
    await h.app.listen({ host: "127.0.0.1", port: 0 });
    const socket = connect((h.app.server.address() as AddressInfo).port, "127.0.0.1");
    let answers = "";
    socket.on("data", (chunk: Buffer) => (answers += chunk.toString()));
    const { authorization } = await h.bearer({ sub: "ana" });
    socket.write(`GET /v1/me HTTP/1.1\r\nhost: x\r\nauthorization: ${authorization}\r\n\r\n`);
    await vi.waitFor(() => expect(first).toHaveBeenCalled());

    // The first request keeps its connection open, and the second one comes in over it.
    const closing = h.app.close();
    await vi.waitFor(() => expect(h.app.server.listening).toBe(false));
    socket.write(`DELETE /v1/me HTTP/1.1\r\nhost: x\r\ntraceparent: ${TRACEPARENT}\r\n\r\n`);
    await vi.waitFor(() => expect(h.logLines.join("")).toContain("server is closing"));
    answerFirst();
    await Promise.all([once(socket, "close"), closing]);
    await tracing.stop();

    expect(answers.match(/HTTP\/1\.1 \d+/g)).toEqual(["HTTP/1.1 500", "HTTP/1.1 503"]);
    const [span, ...others] = store.spans().filter(({ traceId }) => traceId === TRACE);
    expect(span).toMatchObject({ ...REFUSED, name: "DELETE", attributes: { "http.request.method": "DELETE", "http.response.status_code": 503, "error.type": "503" }, failed: true });
    expect(others).toEqual([]);
    const line = h.logLines.find((written) => written.includes("server is closing"));
    expect(JSON.parse(line ?? "")).toMatchObject({ trace_id: TRACE, span_id: span?.spanId });
  });

  it("say the same as the metrics about answered requests and about clients that hung up", async () => {
    const metrics = createMetrics({ tenantOf: tenantOfRequest, version: "test" });
    const both = await createHarness(TEST_LIMITS, { tracing, metrics });
    let answer = (): void => undefined;
    const waiting = new Promise<void>((resolve) => (answer = resolve));
    vi.spyOn(both.useCases.getMe, "execute").mockImplementation(() => waiting.then(() => Promise.reject(new Error("over"))));
    const creating = vi.spyOn(both.useCases.createTenant, "execute").mockImplementation(() => waiting.then(() => Promise.reject(new Error("over"))));
    await both.app.listen({ host: "127.0.0.1", port: 0 });
    const { authorization } = await both.bearer(creator);
    const send = (head: string, body = ""): Socket => {
      const socket = connect((both.app.server.address() as AddressInfo).port, "127.0.0.1");
      socket.write(`${head} HTTP/1.1\r\nhost: x\r\nauthorization: ${authorization}\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`);
      return socket;
    };

    const givenUp = [send("GET /v1/me"), send("POST /v1/tenants", JSON.stringify({ name: "Acme", slug: "acme" }))];
    await vi.waitFor(() => expect(creating).toHaveBeenCalled());
    await vi.waitFor(() => expect(both.logLines.filter((line) => line.includes("incoming request"))).toHaveLength(2));
    givenUp.forEach((socket) => socket.destroy());
    await vi.waitFor(async () => expect(await requestsCounted(metrics.registry)).toBe(2));
    await both.app.inject({ method: "GET", url: "/v1/me" });
    answer();
    await both.app.close();
    await tracing.stop();

    const ends = store.spans().map(({ name, attributes, failed }) => [name, attributes["http.response.status_code"] ?? attributes["error.type"], failed]);
    expect(ends.sort()).toEqual([
      ["GET /v1/me", 401, false],
      ["GET /v1/me", "aborted", true],
      ["POST /v1/tenants", "aborted", true],
    ]);
    const counted = (await scraped(metrics.registry, "http_requests_total")).map(({ labels, value }) => [`${labels["method"]} ${labels["route"]}`, labels["status_code"], value]);
    expect(counted.sort()).toEqual([
      ["GET /v1/me", "401", 1],
      ["GET /v1/me", "499", 1],
      ["POST /v1/tenants", "499", 1],
    ]);
  });

  it("go on with the events of the request, published later by the relay, and through the message's header to whoever reads it", async () => {
    await acme();
    // The relay's own work belongs to some other trace, to show that it does not count.
    await inSpan("elsewhere", {}, () => h.relay.runOnce());
    await tracing.stop();

    const [request, created, joined, elsewhere] = store.spans();
    expect(elsewhere).toMatchObject({ name: "elsewhere", parentSpanId: null });
    expect(created).toEqual({
      name: "publish si.chance.tenants.TenantCreated.v1",
      kind: "producer",
      traceId: request?.traceId,
      spanId: expect.any(String),
      parentSpanId: request?.spanId,
      attributes: {
        "messaging.system": "nats",
        "messaging.operation.name": "publish",
        "messaging.operation.type": "send",
        "messaging.destination.name": h.publisher.published[0]?.subject,
        "messaging.message.id": h.publisher.published[0]?.messageId,
      },
      failed: false,
    });
    expect(joined).toMatchObject({ name: "publish si.chance.tenants.MemberJoined.v1", traceId: request?.traceId, parentSpanId: request?.spanId });
    expect(h.publisher.published.map(({ headers }) => headers)).toEqual([created, joined].map((span) => ({ traceparent: `00-${request?.traceId}-${span?.spanId}-01` })));
    // The contract of the event stays as it is.
    expect(JSON.stringify(h.publisher.published.map(({ event }) => event))).not.toContain("traceparent");
  });

  it("show a publish that failed, and the one that then passed", async () => {
    await acme();
    h.publisher.failNext = 1;
    await h.relay.runOnce();
    await h.relay.runOnce();
    await tracing.stop();

    const publishing = store.spans().filter(({ kind }) => kind === "producer");
    expect(publishing.map(({ name, failed }) => [name.split(".").at(-2), failed])).toEqual([
      ["TenantCreated", true],
      ["TenantCreated", false],
      ["MemberJoined", false],
    ]);
    expect(new Set(publishing.map(({ traceId }) => traceId)).size).toBe(1);
  });

  it("leave an event without a trace as it is: no span, no header", async () => {
    await h.useCases.createTenant.execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller() });
    await expect(h.relay.runOnce()).resolves.toEqual({ published: 2, failed: false });
    await tracing.stop();

    expect(h.publisher.published.map(({ headers }) => headers)).toEqual([{}, {}]);
    expect(store.spans()).toEqual([]);
  });

  it("hold no token, invite code, e-mail address, user id or query string", async () => {
    const id = await acme();
    const admin = await h.bearer({ sub: "ana", roles: ["tenant-admin"], organization: [id] });
    const invite = await h.app.inject({ method: "POST", url: `/v1/tenants/${id}/invites`, headers: admin, payload: { role: "trader", maxUses: 1, expiresInHours: 1 } });
    const { code } = invite.json<{ code: string }>();
    const joining = await h.bearer({ sub: "private-user", claims: { email: "bor@example.com" } });
    expect((await h.app.inject({ method: "POST", url: "/v1/invites/accept?from=mail", headers: joining, payload: { code } })).statusCode).toBeLessThan(300);
    await h.app.inject({ method: "PUT", url: `/v1/tenants/${id}/members/private-user/role`, headers: admin, payload: { role: "tenant-admin" } });
    await h.app.inject({ method: "GET", url: `/v1/tenants/${id}/members?cursor=forged-cursor`, headers: admin });
    await tracing.stop();

    expect(store.spans().map(({ name }) => name)).toEqual([
      "POST /v1/tenants",
      "POST /v1/tenants/:id/invites",
      "POST /v1/invites/accept",
      "PUT /v1/tenants/:id/members/:userId/role",
      "GET /v1/tenants/:id/members",
    ]);
    for (const secret of [code, admin.authorization.slice("Bearer ".length), "example.com", "private-user", "forged-cursor", "from=", "Bearer"]) expect(store.raw()).not.toContain(secret);
  });
});
