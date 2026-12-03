import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHarness } from "../support/harness.js";

type Harness = Awaited<ReturnType<typeof createHarness>>;

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.app.close();
});

describe("health", () => {
  it("answers the three probes without a token", async () => {
    for (const probe of ["startup", "ready", "live"]) {
      const response = await h.app.inject({ method: "GET", url: `/health/${probe}` });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ status: "up" });
    }
  });

  it("is not ready when the database does not answer, and still alive", async () => {
    const original = h.store.ping.bind(h.store);
    h.store.ping = () => Promise.reject(new Error("db down"));
    const ready = await h.app.inject({ method: "GET", url: "/health/ready" });
    const live = await h.app.inject({ method: "GET", url: "/health/live" });
    h.store.ping = original;

    expect(ready.statusCode).toBe(503);
    expect(ready.headers["content-type"]).toContain("application/problem+json");
    expect(live.statusCode).toBe(200);
  });
});
