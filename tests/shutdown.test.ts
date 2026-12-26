import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SHUTDOWN_TIMEOUT_MS, createShutdown, exitWhileStarting, registerShutdownSignals } from "../src/shutdown.js";
import type { ShutdownStep } from "../src/shutdown.js";
import { RecordingLogger, createHarness } from "./support/harness.js";

const NAMES = ["server", "outbox relay", "identity sync", "NATS", "database pool"];

/** A plan whose steps note their names in `order`; `run` replaces the step of that name. */
function recordingPlan(order: string[], run: Record<string, () => Promise<void>> = {}) {
  const steps: ShutdownStep[] = NAMES.map((name) => ({
    name,
    run: () => {
      order.push(name);
      return run[name]?.() ?? Promise.resolve();
    },
  }));
  return { drain: () => void order.push("drain"), steps };
}

// Only the shutdown's own timers are fake: the application in the last test needs real setImmediate and Date.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("createShutdown", () => {
  it("drains at once, serves on for the delay, then runs the steps in order and exits with 0", async () => {
    const order: string[] = [];
    const exit = vi.fn();
    const logger = new RecordingLogger();
    const done = createShutdown(recordingPlan(order), { logger, delayMs: 5000, exit })("SIGTERM");

    expect(order).toEqual(["drain"]);
    await vi.advanceTimersByTimeAsync(4999);
    expect(order).toEqual(["drain"]);
    await vi.advanceTimersByTimeAsync(1);
    await done;

    expect(order).toEqual(["drain", ...NAMES]);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
    expect(logger.lines).toContainEqual(expect.objectContaining({ level: "info", fields: { signal: "SIGTERM", delayMs: 5000 } }));
  });

  it("starts a step only when the one before has finished", async () => {
    const order: string[] = [];
    let closeServer: () => void = () => undefined;
    const exit = vi.fn();
    const done = createShutdown(recordingPlan(order, { server: () => new Promise((resolve) => (closeServer = resolve)) }), {
      logger: new RecordingLogger(),
      delayMs: 0,
      exit,
    })("SIGTERM");

    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(["drain", "server"]);
    closeServer();
    await done;

    expect(order).toEqual(["drain", ...NAMES]);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("ignores a second signal", async () => {
    const order: string[] = [];
    const exit = vi.fn();
    const shutdown = createShutdown(recordingPlan(order), { logger: new RecordingLogger(), delayMs: 0, exit });

    await Promise.all([shutdown("SIGTERM"), shutdown("SIGINT")]);

    expect(order.filter((step) => step === "drain")).toHaveLength(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it("exits with 1 when everything takes longer than the delay plus the timeout, and not a moment earlier", async () => {
    const exit = vi.fn();
    const logger = new RecordingLogger();
    void createShutdown(recordingPlan([], { server: () => new Promise(() => undefined) }), { logger, delayMs: 2000, exit })("SIGTERM");

    await vi.advanceTimersByTimeAsync(2000 + SHUTDOWN_TIMEOUT_MS - 1);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(logger.lines).toContainEqual(expect.objectContaining({ level: "error", fields: { limitMs: 12_000 } }));
  });

  it("takes the timeout from the options", async () => {
    const exit = vi.fn();
    void createShutdown(recordingPlan([], { "outbox relay": () => new Promise(() => undefined) }), {
      logger: new RecordingLogger(),
      delayMs: 0,
      timeoutMs: 300,
      exit,
    })("SIGTERM");

    await vi.advanceTimersByTimeAsync(300);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("stops at a step that fails, names it in the log and exits with 1", async () => {
    const order: string[] = [];
    const exit = vi.fn();
    const logger = new RecordingLogger();

    await createShutdown(recordingPlan(order, { "identity sync": () => Promise.reject(new Error("stuck")) }), { logger, delayMs: 0, exit })("SIGTERM");

    expect(order).toEqual(["drain", "server", "outbox relay", "identity sync"]);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(logger.lines).toContainEqual(expect.objectContaining({ level: "error", fields: expect.objectContaining({ step: "identity sync" }) }));
    // The hard limit was cleared with the exit.
    await vi.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS);
    expect(exit).toHaveBeenCalledTimes(1);
  });
});

describe("registerShutdownSignals", () => {
  it("listens to SIGTERM and SIGINT and keeps listening, so a second signal does not end the process at once", async () => {
    const signals = new EventEmitter();
    const shutdown = vi.fn(() => Promise.resolve());
    registerShutdownSignals(signals, shutdown);

    signals.emit("SIGTERM");
    signals.emit("SIGTERM");
    signals.emit("SIGINT");
    await vi.advanceTimersByTimeAsync(0);

    expect(shutdown.mock.calls).toEqual([["SIGTERM"], ["SIGTERM"], ["SIGINT"]]);
    expect(signals.listenerCount("SIGTERM")).toBe(1);
    expect(signals.listenerCount("SIGINT")).toBe(1);
  });
});

describe("the shutdown of the application", () => {
  it("answers readiness 503 during the delay, still serves, then closes and stops the loops", async () => {
    const h = await createHarness();
    const exit = vi.fn();
    void createShutdown(
      {
        drain: () => h.setDraining(true),
        steps: [
          { name: "server", run: () => h.app.close() },
          { name: "outbox relay", run: () => h.relay.stop() },
          { name: "identity sync", run: () => h.identitySync.stop() },
        ],
      },
      { logger: h.logger, delayMs: 1000, exit },
    )("SIGTERM");
    h.relay.start();
    h.identitySync.start();

    expect((await h.app.inject({ method: "GET", url: "/health/ready" })).statusCode).toBe(503);
    expect((await h.app.inject({ method: "GET", url: "/health/live" })).statusCode).toBe(200);
    expect((await h.app.inject({ method: "GET", url: "/v1/me", headers: await h.bearer({ sub: "late-caller" }) })).statusCode).toBe(200);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
  });
});

describe("exitWhileStarting", () => {
  it.each(["SIGTERM", "SIGINT"])("ends the process at once on %s", (signal) => {
    const signals = new EventEmitter();
    const exit = vi.fn();
    exitWhileStarting(signals, new RecordingLogger(), exit);

    signals.emit(signal);

    expect(exit.mock.calls).toEqual([[0]]);
  });

  it("leaves the signals to the shutdown once the service has started", () => {
    const signals = new EventEmitter();
    const exit = vi.fn();
    const shutdown = vi.fn(() => Promise.resolve());

    const started = exitWhileStarting(signals, new RecordingLogger(), exit);
    registerShutdownSignals(signals, shutdown);
    started();
    signals.emit("SIGTERM");

    expect(exit).not.toHaveBeenCalled();
    expect(shutdown.mock.calls).toEqual([["SIGTERM"]]);
    expect([signals.listenerCount("SIGTERM"), signals.listenerCount("SIGINT")]).toEqual([1, 1]);
  });
});
