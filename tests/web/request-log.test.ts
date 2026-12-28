import { once } from "node:events";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newInvite } from "../../src/domain/invite.js";
import { loggedUrl } from "../../src/logger.js";
import { TEST_LIMITS, createHarness, insertBareTenant } from "../support/harness.js";

const ID = "0193f1c2-7a4e-7c3b-9d51-2f6a8b0c4e11";
const CODE = "Zk3vQ8sT-nYw6RbXc0LdHp5_fMu2JaEi";
const encoded = (text: string): string => [...Buffer.from(text)].map((byte) => `%${byte.toString(16).padStart(2, "0")}`).join("");

type Harness = Awaited<ReturnType<typeof createHarness>>;

let h: Harness;
let port: number;
let authorization: string;
beforeAll(async () => {
  h = await createHarness(TEST_LIMITS, {}, "trace");
  const tenant = await insertBareTenant(h);
  const invite = newInvite({ id: h.ids.newId(), code: CODE, tenantId: tenant.id, role: "trader", maxUses: 100, expiresInHours: 1, createdBy: "admin-1", now: h.clock.now() });
  await h.store.transaction(({ invites }) => invites.insert(invite));
  await h.app.listen({ port: 0, host: "127.0.0.1" });
  port = (h.app.server.address() as AddressInfo).port;
  ({ authorization } = await h.bearer({ sub: "guest" }));
});
afterAll(async () => {
  await h.app.close();
});

/** Writes these bytes to the service, past every client that would tidy up the URL; the status of the answer and the log lines. */
async function send(request: string): Promise<{ status: number; lines: string[] }> {
  h.logLines.length = 0;
  const socket = connect(port, "127.0.0.1");
  let answer = "";
  socket.setEncoding("utf8").on("data", (chunk: string) => (answer += chunk));
  socket.write(request);
  await once(socket, "close");
  return { status: Number(answer.split(" ", 2)[1]), lines: [...h.logLines] };
}

function post(url: string, body = "", type = "application/json") {
  const headers = [`Host: localhost`, `Authorization: ${authorization}`, "Connection: close", ...(body ? [`Content-Type: ${type}`, `Content-Length: ${Buffer.byteLength(body)}`] : [])];
  return send(`POST ${url} HTTP/1.1\r\n${headers.join("\r\n")}\r\n\r\n${body}`);
}

const urlOf = (lines: string[]) => lines.map((line) => JSON.parse(line) as { req?: { url: string } }).find(({ req }) => req)?.req?.url;

/** Whether a line holds a piece of the code: as it is, percent-encoded or as the bytes of a buffer. */
function leaks(line: string): boolean {
  const decoded = line.replace(/%([0-9a-f]{2})/gi, (_escape, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
  const pieces = [0, 8, 16, 24].map((start) => CODE.slice(start, start + 8));
  return pieces.some((piece) => line.includes(piece) || decoded.includes(piece) || line.includes([...Buffer.from(piece)].join(",")));
}

describe("the request log", () => {
  it.each([
    ["the code in the path", `/v1/invites/${CODE}/accept`, 404, "/v1/invites/:code/accept"],
    ["a query string", `/v1/invites/${CODE}/accept?from=${CODE}`, 404, "/v1/invites/:code/accept"],
    ["a code that is partly encoded", `/v1/invites/${encoded(CODE.slice(0, 5))}${CODE.slice(5)}/accept`, 404, "/v1/invites/:code/accept"],
    ["a code that is encoded as a whole", `/v1/invites/${encoded(CODE)}/accept`, 404, "/v1/invites/:code/accept"],
    ["an encoded route", `/v1/${encoded("invites")}/${CODE}/accept`, 404, `/v1/:hidden/:hidden/accept`],
    ["an absolute URL", `http://localhost/v1/invites/${CODE}/accept`, 404, "http://localhost/v1/invites/:code/accept"],
    ["upper case", `/V1/INVITES/${CODE}/ACCEPT`, 404, "/V1/INVITES/:hidden/ACCEPT"],
    ["a trailing slash", `/v1/invites/${CODE}/accept/`, 404, "/v1/invites/:code/accept/"],
    ["doubled slashes", `/v1//invites//${CODE}/accept`, 404, "/v1//invites/:code/:hidden/accept"],
    ["encoded slashes", `/v1/invites%2F${CODE}%2Faccept`, 404, "/v1/:hidden"],
    ["no verb after the code", `/v1/invites/${CODE}`, 404, "/v1/invites/:code"],
    ["a typo after the code", `/v1/invites/${CODE}/acept`, 404, "/v1/invites/:code/acept"],
    ["the code after the verb", `/v1/invites/accept/${CODE}`, 404, "/v1/invites/accept/:hidden"],
    ["a path that does not exist", `/join/${CODE}`, 404, "/join/:hidden"],
    ["the code alone", `/${CODE}`, 404, "/:hidden"],
    ["the code instead of a tenant id", `/v1/tenants/${CODE}/invites`, 404, "/v1/tenants/:hidden/invites"],
    ["a query on the route with a body", `/v1/invites/accept?code=${CODE}`, 400, "/v1/invites/accept"],
    ["a broken escape", `/v1/invites/${CODE}%zz/accept`, 400, "/v1/invites/:code/accept"],
    ["a parameter that is far too long", `/v1/tenants/${CODE.repeat(100)}/invites`, 414, "/v1/tenants/:hidden/invites"],
  ])("holds no code: %s", async (_case, url, status, logged) => {
    const answer = await post(url);

    expect(answer.status).toBe(status);
    expect(urlOf(answer.lines)).toBe(logged);
    expect(answer.lines.filter(leaks)).toEqual([]);
  });

  it.each([
    ["the code", JSON.stringify({ code: CODE }), 200],
    ["a field too many", JSON.stringify({ code: CODE, again: CODE }), 400],
    ["the code as a field", JSON.stringify({ [CODE]: CODE }), 400],
    ["a code that is too long", JSON.stringify({ code: CODE.repeat(5) }), 400],
    ["the bare code", CODE, 400],
    ["a form", `code=${CODE}`, 415, "application/x-www-form-urlencoded"],
    ["a body that is too large", JSON.stringify({ code: CODE.repeat(1000) }), 413],
  ])("holds no code of a body: %s", async (_case, body, status, type?: string) => {
    const answer = await post("/v1/invites/accept", body, type);

    expect(answer.status).toBe(status);
    expect(urlOf(answer.lines)).toBe("/v1/invites/accept");
    expect(answer.lines.filter(leaks)).toEqual([]);
  });

  it.each([
    ["a header that is none", `POST /v1/invites/${CODE}/accept HTTP/1.1\r\nHost localhost\r\n\r\n`],
    ["a space in the URL", `POST /v1/invites/ ${CODE}/accept HTTP/1.1\r\nHost: localhost\r\n\r\n`],
  ])("holds no code of a request that is no HTTP: %s", async (_case, request) => {
    const { status, lines } = await send(request);

    expect(status).toBe(400);
    expect(lines.map((line) => (JSON.parse(line) as { msg: string }).msg)).toEqual(["client error"]);
    expect(lines.filter(leaks)).toEqual([]);
  });

  it("names every route and the ids in it", () => {
    const urls = h.app.registeredRoutes.map(({ url }) => url.replace(/:(?!code)\w+/g, ID));

    expect(urls).toContain(`/v1/tenants/${ID}/members/${ID}/role`);
    for (const url of urls) expect(loggedUrl(url)).toBe(url);
  });

  it("keeps the other fields of a request", async () => {
    const { lines } = await post("/v1/invites/accept", "{}");
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ msg: "incoming request", req: { method: "POST", host: "localhost", remoteAddress: "127.0.0.1", remotePort: expect.any(Number) } });
  });
});
