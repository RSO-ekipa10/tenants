import { Registry } from "prom-client";
import { describe, expect, it } from "vitest";
import { registerOutboxAge } from "../../src/adapters/metrics/outbox-age.js";
import { tenantCreatedEvent } from "../../src/domain/events.js";
import { eventContext, outboxMessage } from "../../src/usecases/support.js";
import { TestClock, caller, createCore, insertBareTenant } from "../support/harness.js";
import { scraped } from "../support/metrics.js";

const NAME = "outbox_oldest_event_age_seconds";

function gauge(oldestWaiting: () => Promise<Date | null>, clock = new TestClock()) {
  const registry = new Registry();
  registerOutboxAge(registry, { outbox: { oldestWaiting }, clock, limitMs: 30 });
  const read = async () => (await scraped(registry, NAME)).map(({ value }) => value);
  return { registry, read };
}

describe("registerOutboxAge", () => {
  it("follows the oldest event that is not published yet", async () => {
    const core = createCore();
    const { clock, store } = core;
    const { outbox } = store.repositories;
    const { read } = gauge(() => outbox.oldestWaiting(), clock);
    const write = async (slug: string): Promise<string> => {
      const tenant = await insertBareTenant(core, slug);
      const event = tenantCreatedEvent(tenant, eventContext(core.deps, caller("admin-1"), clock.now()));
      await outbox.add(outboxMessage("TenantCreated", event, tenant.id, clock.now()));
      return event.id;
    };
    expect(await read()).toEqual([0]);

    const first = await write("first");
    clock.advanceMs(1500);
    const second = await write("second");
    clock.advanceMs(500);
    expect(await read()).toEqual([2]);

    await outbox.markPublished(first, clock.now());
    expect(await read()).toEqual([0.5]);
    await outbox.markPublished(second, clock.now());
    expect(await read()).toEqual([0]);
  });

  it("is never negative when another replica's clock is ahead", async () => {
    const { read } = gauge(() => Promise.resolve(new Date("2027-01-01T00:00:00.000Z")));
    expect(await read()).toEqual([0]);
  });

  it.each([
    ["fails", () => Promise.reject(new Error("the database is down"))],
    ["does not answer", () => new Promise<Date>(() => undefined)],
  ])("is left out while the database %s, and comes back", async (_case, broken) => {
    let ask: () => Promise<Date | null> = broken;
    const { registry, read } = gauge(() => ask());
    expect(await read()).toEqual([]);
    expect(await registry.metrics()).toContain(`# TYPE ${NAME} gauge`);

    ask = () => Promise.resolve(null);
    expect(await read()).toEqual([0]);
  });
});
