import { describe, expect, it } from "vitest";
import { MemoryEventPublisher } from "../../src/adapters/memory/memory-publisher.js";
import { OutboxRelay } from "../../src/adapters/outbox/relay.js";
import type { RelayOptions } from "../../src/adapters/outbox/relay.js";
import { caller, createCore } from "../support/harness.js";

/** `count` tenants created one millisecond apart, so their TenantCreated rows have a known order. */
async function withEvents(count: number, options: Partial<RelayOptions> = {}) {
  const core = createCore();
  for (let n = 1; n <= count; n += 1) {
    core.clock.tick();
    await core.useCases.createTenant.execute({ name: `Tenant ${n}`, slug: `tenant-${n}`, caller: caller("platform-1", n) });
  }
  const publisher = new MemoryEventPublisher();
  const relay = new OutboxRelay({ store: core.store, publisher, clock: core.clock, logger: core.logger, pollMs: 5, maxBackoffMs: 20, ...options });
  return { ...core, publisher, relay };
}

const slugs = (publisher: MemoryEventPublisher) => publisher.published.map((message) => (message.event.data as { slug: string }).slug);

/** Polls the condition until it holds; fails after `ms`. */
async function eventually(condition: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("the condition did not come true in time");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

describe("OutboxRelay", () => {
  it("publishes the rows oldest first under their subjects, with the event id as message id, and marks them", async () => {
    const { relay, publisher, store, clock } = await withEvents(3);

    await expect(relay.runOnce()).resolves.toEqual({ published: 3, failed: false });

    expect(slugs(publisher)).toEqual(["tenant-1", "tenant-2", "tenant-3"]);
    for (const { subject, event, messageId } of publisher.published) {
      expect(messageId).toBe(event.id);
      expect(subject).toBe(`chance.tenants.TenantCreated.${event.tenantid}`);
    }
    expect(store.snapshot().outbox.map((row) => row.publishedAt)).toEqual([clock.now(), clock.now(), clock.now()]);
  });

  it("never publishes a marked row again", async () => {
    const { relay, publisher } = await withEvents(2);
    await relay.runOnce();

    await expect(relay.runOnce()).resolves.toEqual({ published: 0, failed: false });
    expect(publisher.published).toHaveLength(2);
  });

  it("ends the batch at the first failure and keeps the order for the next poll", async () => {
    const { relay, publisher, store, logger } = await withEvents(3);
    publisher.failNext = 1;

    await expect(relay.runOnce()).resolves.toEqual({ published: 0, failed: true });
    const [first, second] = store.snapshot().outbox;
    expect(first).toMatchObject({ publishedAt: null, attempts: 1, lastError: "The broker is unavailable" });
    expect(second).toMatchObject({ publishedAt: null, attempts: 0, lastError: null });
    expect(logger.lines).toContainEqual(expect.objectContaining({ level: "warn", fields: expect.objectContaining({ attempts: 1 }) }));

    await expect(relay.runOnce()).resolves.toEqual({ published: 3, failed: false });
    expect(slugs(publisher)).toEqual(["tenant-1", "tenant-2", "tenant-3"]);
  });

  it("keeps the rows published before a failure in the same batch", async () => {
    const { relay, publisher, store } = await withEvents(3);
    const publish = publisher.publish.bind(publisher);
    publisher.publish = (subject, event, messageId) =>
      publisher.published.length === 1 ? Promise.reject(new Error("connection reset")) : publish(subject, event, messageId);

    await expect(relay.runOnce()).resolves.toEqual({ published: 1, failed: true });
    const rows = store.snapshot().outbox;
    expect(rows.map((row) => row.publishedAt !== null)).toEqual([true, false, false]);
    expect(rows[1]).toMatchObject({ attempts: 1, lastError: "connection reset" });
  });

  it("publishes again what it could not mark, since the batch rolls back", async () => {
    const { relay, publisher, store } = await withEvents(1);
    const transaction = store.transaction.bind(store);
    let broken = true;
    store.transaction = (work) =>
      transaction((repositories) => {
        if (!broken) return work(repositories);
        broken = false;
        const outbox = { ...repositories.outbox, markPublished: () => Promise.reject(new Error("database is down")) };
        return work({ ...repositories, outbox });
      });

    await expect(relay.runOnce()).rejects.toThrow("database is down");
    await expect(relay.runOnce()).resolves.toEqual({ published: 1, failed: false });

    // At least once: the same event twice, with the same id for the consumers to drop the repeat.
    expect(publisher.published.map((message) => message.messageId)).toEqual([publisher.published[0]?.messageId, publisher.published[0]?.messageId]);
    expect(store.snapshot().outbox[0]?.publishedAt).not.toBeNull();
  });

  it("claims one batch per poll", async () => {
    const { relay, publisher } = await withEvents(5, { batchSize: 2 });

    await expect(relay.runOnce()).resolves.toEqual({ published: 2, failed: false });
    expect(slugs(publisher)).toEqual(["tenant-1", "tenant-2"]);
  });

  it("goes on at once after a full batch, and waits pollMs after one that was not", async () => {
    const { relay, publisher } = await withEvents(5, { batchSize: 2, pollMs: 60_000 });

    relay.start();
    await eventually(() => publisher.published.length === 5);
    // Stopping interrupts the long wait instead of sitting it out.
    await relay.stop();

    expect(slugs(publisher)).toEqual(["tenant-1", "tenant-2", "tenant-3", "tenant-4", "tenant-5"]);
  });

  it("polls in the background, gets over failed publishes and stops cleanly", async () => {
    const { relay, publisher, store, useCases } = await withEvents(2);
    publisher.failNext = 2;

    relay.start();
    relay.start();
    await eventually(() => publisher.published.length === 2);
    await relay.stop();
    expect(store.snapshot().outbox.every((row) => row.publishedAt !== null)).toBe(true);

    // Stopped for good: a new event stays in the outbox.
    await useCases.createTenant.execute({ name: "Late", slug: "late", caller: caller("platform-1", 9) });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(publisher.published).toHaveLength(2);
    expect(store.snapshot().outbox.filter((row) => row.publishedAt === null)).toHaveLength(1);
  });

  it("keeps polling while the outbox cannot be read, and logs each failure", async () => {
    const { relay, store, logger } = await withEvents(1);
    const transaction = store.transaction.bind(store);
    let outages = 2;
    store.transaction = (work) => {
      if (outages === 0) return transaction(work);
      outages -= 1;
      return Promise.reject(new Error("database is down"));
    };

    relay.start();
    await eventually(() => store.snapshot().outbox.every((row) => row.publishedAt !== null));
    await relay.stop();

    expect(logger.lines.filter((line) => line.level === "error")).toHaveLength(2);
  });
});
