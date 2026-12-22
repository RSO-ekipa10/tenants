import Fastify from "fastify";
import type { FastifyError } from "fastify";
import { describe, expect, it } from "vitest";
import { frameworkErrorHandler, registerProblemHandlers } from "../../src/web/problems.js";

// The early errors the application tests cannot provoke from outside, handed to the handler directly.
describe("frameworkErrorHandler", () => {
  async function answerTo(error: Partial<FastifyError>) {
    const app = Fastify({ logger: false });
    app.get("/v1/probe", (request, reply) => {
      frameworkErrorHandler(Object.assign(new Error("Fastify's own text about /v1/probe?secret=1"), error) as FastifyError, request, reply);
    });
    const response = await app.inject({ method: "GET", url: "/v1/probe?secret=1" });
    await app.close();
    return { status: response.statusCode, type: response.headers["content-type"], body: response.json<Record<string, unknown>>() };
  }

  it("answers a failure of Fastify itself as a 500 that names nothing of it", async () => {
    for (const error of [{ statusCode: 500 }, {}]) {
      const answer = await answerTo(error);
      expect(answer).toMatchObject({ status: 500, body: { code: "internal_error", instance: "/v1/probe" } });
      expect(answer.type).toContain("application/problem+json");
      expect(JSON.stringify(answer.body)).not.toContain("secret");
    }
  });

  it("keeps the status of any other early refusal", async () => {
    await expect(answerTo({ statusCode: 431 })).resolves.toMatchObject({ status: 431, body: { code: "bad_request", detail: "The request URL is invalid" } });
  });
});

describe("the error handler", () => {
  async function answerTo(statusCode: number) {
    const app = Fastify({ logger: false });
    registerProblemHandlers(app);
    app.get("/v1/probe", () => {
      throw Object.assign(new Error("Refused by Fastify"), { statusCode });
    });
    const response = await app.inject({ method: "GET", url: "/v1/probe" });
    await app.close();
    return { status: response.statusCode, body: response.json<Record<string, unknown>>() };
  }

  it.each([
    [405, "method_not_allowed", "urn:chance:problem:method-not-allowed"],
    [413, "payload_too_large", "urn:chance:problem:payload-too-large"],
    [415, "unsupported_media_type", "urn:chance:problem:unsupported-media-type"],
    [400, "bad_request", "urn:chance:problem:bad-request"],
    [431, "bad_request", "urn:chance:problem:bad-request"],
  ])("gives a framework refusal with status %i the code %s", async (status, code, type) => {
    await expect(answerTo(status)).resolves.toMatchObject({ status, body: { status, code, type, detail: "Refused by Fastify" } });
  });

  it("answers a store that is out of reach with 503 and Retry-After, and any other failure with 500", async () => {
    const app = Fastify({ logger: false });
    registerProblemHandlers(app, (error) => error instanceof RangeError);
    app.get("/v1/busy", () => {
      throw new RangeError("connect ECONNREFUSED 10.0.0.7:5432");
    });
    app.get("/v1/broken", () => {
      throw new Error("a bug");
    });

    const busy = await app.inject({ method: "GET", url: "/v1/busy" });
    const broken = await app.inject({ method: "GET", url: "/v1/broken" });
    await app.close();

    expect(busy.json()).toMatchObject({ status: 503, code: "database_unavailable", type: "urn:chance:problem:database-unavailable" });
    expect(busy.headers["retry-after"]).toBe("5");
    expect(busy.body).not.toContain("10.0.0.7");
    expect(broken.json()).toMatchObject({ status: 500, code: "internal_error" });
    expect(broken.headers["retry-after"]).toBeUndefined();
  });
});
