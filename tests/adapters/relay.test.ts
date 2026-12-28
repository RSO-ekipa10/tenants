import { describe, expect, it, vi } from "vitest";
import { MemoryEventPublisher } from "../../src/adapters/memory/memory-publisher.js";
import { OutboxRelay } from "../../src/adapters/outbox/relay.js";
import type { RelayOptions } from "../../src/adapters/outbox/relay.js";
import { tenantCreatedEvent } from "../../src/domain/events.js";
import { hashInviteCode, newInvite } from "../../src/domain/invite.js";
import { eventContext, outboxMessage } from "../../src/usecases/support.js";
import { caller, createCore, insertBareTenant } from "../support/harness.js";

/** A tenant and its TenantCreated row in the outbox, nothing else: one event per tenant. */
async function addTenantCreated(core: ReturnType<typeof createCore>, slug: string, request = 1): Promise<void> {
  const tenant = await insertBareTenant(core, slug);
  const now = core.clock.now();
  const event = tenantCreatedEvent(tenant, eventContext(core.deps, caller("admin-1", request), now));
  await core.store.transaction((repositories) => repositories.outbox.add(outboxMessage("TenantCreated", event, tenant.id, now)));
}

/** `count` tenants created one millisecond apart, so their TenantCreated rows have a known order. */
async function withEvents(count: number, options: Partial<RelayOptions> = {}) {
  const core = createCore();
  for (let n = 1; n <= count; n += 1) {
    core.clock.tick();
    await addTenantCreated(core, `tenant-${n}`, n);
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
    const events = await withEvents(2);
    const { relay, publisher, store } = events;
    publisher.failNext = 2;

    relay.start();
    relay.start();
    await eventually(() => publisher.published.length === 2);
    await relay.stop();
    expect(store.snapshot().outbox.every((row) => row.publishedAt !== null)).toBe(true);

    // Stopped for good: a new event stays in the outbox.
    await addTenantCreated(events, "late", 9);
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

  it("asks a broker that stays down less and less often, up to the longest pause, and is quick again afterwards", async () => {
    const { relay, publisher } = await withEvents(1, { pollMs: 100, maxBackoffMs: 5000 });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      publisher.failNext = Number.POSITIVE_INFINITY;
      const tries = vi.spyOn(publisher, "publish");
      relay.start();
      await vi.advanceTimersByTimeAsync(60_000);
      // Every 100 ms it would be 600; with the jitter each pause of 5 s is at least 2.5.
      expect(tries.mock.calls.length).toBeGreaterThan(12);
      expect(tries.mock.calls.length).toBeLessThan(35);

      publisher.failNext = 0;
      await vi.advanceTimersByTimeAsync(5000);
      expect(publisher.published).toHaveLength(1);
    } finally {
      const stopped = relay.stop();
      await vi.runAllTimersAsync();
      await stopped;
      vi.useRealTimers();
    }
  });

  describe("purge", () => {
    const DAY = 86_400_000;

    it("deletes the published rows past the retention, and keeps the newer and the unpublished ones", async () => {
      const events = await withEvents(2, { retentionMs: 10 * DAY });
      const { relay, store, clock } = events;
      await relay.runOnce();
      clock.advanceMs(5 * DAY);
      await addTenantCreated(events, "fresh");
      await relay.runOnce();
      await addTenantCreated(events, "waiting");
      clock.advanceMs(6 * DAY);

      await expect(relay.purgeIfDue()).resolves.toBe(2);

      expect(store.snapshot().outbox.map((row) => (row.payload.data as { slug: string }).slug)).toEqual(["fresh", "waiting"]);
    });

    it("keeps published rows for 30 days by default, the stream's max age", async () => {
      const { relay, store, clock } = await withEvents(1);
      await relay.runOnce();

      // Exactly 30 days: still kept.
      clock.advanceMs(30 * DAY);
      await expect(relay.purgeIfDue()).resolves.toBe(0);
      // The next purge, an hour later, finds it past the retention.
      clock.advanceMs(3_600_000);
      await expect(relay.purgeIfDue()).resolves.toBe(1);
      expect(store.snapshot().outbox).toEqual([]);
    });

    it("deletes an invite 30 days after it expired, used or not, and tells its holder 410 until then and 404 afterwards", async () => {
      const { relay, store, clock, ids, logger, useCases } = await withEvents(0);
      const tenant = await insertBareTenant({ store, clock, ids });
      const issue = async (expiresInHours: number) => {
        const code = ids.newInviteCode();
        await store.repositories.invites.insert(newInvite({ id: `id-of-${code}`, code, tenantId: tenant.id, role: "trader", maxUses: 1, expiresInHours, createdBy: "admin-1", now: clock.now() }));
        return code;
      };
      const [used, unused, longer] = [await issue(1), await issue(1), await issue(720)];
      await useCases.acceptInvite.execute({ code: used, caller: caller("user-1") });
      const accept = (code: string) => useCases.acceptInvite.execute({ code, caller: caller("user-2") });

      // Exactly 30 days past the expiry: still kept.
      clock.advanceMs(3_600_000 + 30 * DAY);
      await expect(relay.purgeIfDue()).resolves.toBe(0);
      await expect(accept(unused)).rejects.toMatchObject({ code: "invite_expired" });

      clock.advanceMs(3_600_000);
      await expect(relay.purgeIfDue()).resolves.toBe(2);
      await expect(accept(unused)).rejects.toMatchObject({ code: "invite_not_found" });
      await expect(accept(longer)).rejects.toMatchObject({ code: "invite_expired" });
      expect(store.snapshot()).toMatchObject({ invites: [{ codeHash: hashInviteCode(longer) }], memberships: [{ userId: "user-1" }] });
      expect(logger.lines).toContainEqual({ level: "info", fields: { purged: 2 }, message: "Deleted invite codes long past their expiry" });
    });

    it("purges at most once per interval, also after a purge that failed", async () => {
      const { relay, store, clock, logger } = await withEvents(1, { retentionMs: DAY, purgeEveryMs: 3_600_000 });
      await relay.runOnce();
      clock.advanceMs(2 * DAY);
      const { outbox } = store.repositories;
      const purge = outbox.purgePublished.bind(outbox);
      let calls = 0;
      outbox.purgePublished = (olderThan) => {
        calls += 1;
        return calls === 1 ? Promise.reject(new Error("database is down")) : purge(olderThan);
      };

      await expect(relay.purgeIfDue()).resolves.toBe(0);
      expect(logger.lines).toContainEqual(expect.objectContaining({ level: "warn", message: expect.stringContaining("trying again later") }));
      await expect(relay.purgeIfDue()).resolves.toBe(0);
      clock.advanceMs(3_600_000);
      await expect(relay.purgeIfDue()).resolves.toBe(1);

      expect(calls).toBe(2);
      expect(logger.lines).toContainEqual(expect.objectContaining({ level: "info", fields: { purged: 1 } }));
    });

    it("goes on with the other table when the purge of one fails", async () => {
      const { relay, store, clock, logger } = await withEvents(1, { retentionMs: DAY });
      await relay.runOnce();
      const { invites, outbox } = store.repositories;
      const [purgeInvites, purgeOutbox] = [invites.purgeExpired.bind(invites), outbox.purgePublished.bind(outbox)];
      const slow = () => Promise.reject(new Error("canceling statement due to statement timeout"));
      const code = "a-code-long-expired";
      await invites.insert(newInvite({ id: "i-1", code, tenantId: "t-1", role: "trader", maxUses: 1, expiresInHours: 1, createdBy: "admin-1", now: clock.now() }));
      clock.advanceMs(40 * DAY);

      outbox.purgePublished = slow;
      await expect(relay.purgeIfDue()).resolves.toBe(1);
      expect(store.snapshot().invites).toEqual([]);
      outbox.purgePublished = purgeOutbox;
      invites.purgeExpired = slow;
      clock.advanceMs(3_600_000);
      await expect(relay.purgeIfDue()).resolves.toBe(1);
      expect(store.snapshot().outbox).toEqual([]);

      invites.purgeExpired = purgeInvites;
      const warnings = logger.lines.filter(({ level }) => level === "warn").map(({ message }) => message);
      expect(warnings).toEqual([expect.stringContaining("published events"), expect.stringContaining("invite codes")]);
    });

    it("purges from the background loop and logs a failed purge as a warning without stopping", async () => {
      const { relay, store, clock, logger } = await withEvents(1, { retentionMs: DAY });
      await relay.runOnce();
      clock.advanceMs(2 * DAY);
      store.repositories.outbox.purgePublished = () => Promise.reject(new Error("database is down"));

      relay.start();
      await eventually(() => logger.lines.some((line) => line.level === "warn"));
      await relay.stop();

      expect(logger.lines).toContainEqual(expect.objectContaining({ level: "warn", message: expect.stringContaining("trying again later") }));
    });
  });
});
