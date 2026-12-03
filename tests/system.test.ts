import { describe, expect, it } from "vitest";
import { randomIds, systemClock } from "../src/adapters/system.js";

describe("system adapters", () => {
  it("makes time-ordered UUIDv7 ids", () => {
    const first = randomIds.newId();
    const second = randomIds.newId();
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(second > first).toBe(true);
  });

  it("makes invite codes of 24 random bytes in base64url", () => {
    const codes = new Set(Array.from({ length: 50 }, () => randomIds.newInviteCode()));
    expect(codes.size).toBe(50);
    for (const code of codes) expect(code).toMatch(/^[A-Za-z0-9_-]{32}$/);
  });

  it("tells the current time", () => {
    const before = Date.now();
    const now = systemClock.now().getTime();
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(Date.now());
  });
});
