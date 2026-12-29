import { describe, expect, it } from "vitest";
import { DEFAULT_LEASE_MS, IdentitySyncWorker } from "../../src/adapters/identity-sync/worker.js";
import type { IdentitySyncWorkerOptions, ItemReconciler } from "../../src/adapters/identity-sync/worker.js";
import { newMembership } from "../../src/domain/membership.js";
import { IdentityProviderRejected, IdentityProviderUnavailable } from "../../src/usecases/errors.js";
import type { IdentitySyncClaim, IdentitySyncItem, IdentitySyncQueue } from "../../src/usecases/ports.js";
import { eventually } from "../support/eventually.js";
import { RecordingLogger, TestClock, caller, createCore, insertBareTenant, queueOf } from "../support/harness.js";

/** `count` tenants, one millisecond apart, each with a member and a queued item; nothing reconciled yet. */
async function withTenants(count: number) {
  const core = createCore();
  const ids: string[] = [];
  for (let n = 1; n <= count; n += 1) {
    core.clock.tick();
    const tenant = await insertBareTenant(core, `tenant-${n}`);
    await core.store.transaction(async (repositories) => {
      await repositories.memberships.insert(newMembership({ tenantId: tenant.id, userId: "user-1", role: "trader", now: core.clock.now() }));
      await repositories.identitySync.enqueue("tenant", tenant.id, core.clock.now());
    });
    ids.push(tenant.id);
  }
  const workerWith = (options: Partial<IdentitySyncWorkerOptions> = {}) =>
    new IdentitySyncWorker({ queue: core.store, reconcile: core.reconcile, clock: core.clock, logger: core.logger, pollMs: 5, ...options });
  return { ...core, ids, workerWith };
}

const rowOf = (core: Awaited<ReturnType<typeof withTenants>>, tenantId: string) =>
  core.store.snapshot().identitySync.find((row) => row.key === `tenant/${tenantId}`);

/** A queue that hands out one item and records how it was put back. */
function oneItemQueue(item: IdentitySyncItem) {
  const failed: (IdentitySyncClaim & { error: string; retryAt: Date })[] = [];
  const queue: IdentitySyncQueue = {
    claimIdentitySync: () => Promise.resolve([item]),
    completeIdentitySync: () => Promise.resolve(true),
    requeueIdentitySync: () => Promise.reject(new Error("nobody else claimed the item")),
    failIdentitySync: ({ key, version, leaseToken }, error, retryAt) => {
      failed.push({ key, version, leaseToken, error, retryAt });
      return Promise.resolve(true);
    },
    isIdentitySyncPending: () => Promise.resolve(true),
    queueRoutineChecks: () => Promise.resolve(0),
  };
  return { queue, failed };
}

const failing = (error: Error): ItemReconciler => ({ execute: () => Promise.reject(error) });

describe("IdentitySyncWorker", () => {
  it("reconciles the due items and takes them off the queue", async () => {
    const core = await withTenants(2);

    await expect(core.identitySync.runOnce()).resolves.toEqual({ claimed: 2, done: 2, failed: 0 });

    expect(core.store.snapshot().identitySync).toEqual([]);
    expect([...core.identity.organizations.keys()]).toEqual(core.ids);
    await expect(core.identitySync.runOnce()).resolves.toEqual({ claimed: 0, done: 0, failed: 0 });
  });

  it("waits twice as long after each failure while the provider is unavailable", async () => {
    const core = await withTenants(1);
    const [id = ""] = core.ids;
    core.identity.available = false;

    await expect(core.identitySync.runOnce()).resolves.toEqual({ claimed: 1, done: 0, failed: 1 });
    const start = core.clock.now().getTime();
    expect(rowOf(core, id)).toMatchObject({ attempts: 1, dueAt: new Date(start + 1000), leaseUntil: null, lastError: "The fake identity provider is unavailable" });
    expect(core.logger.lines).toContainEqual(expect.objectContaining({ level: "warn", fields: expect.objectContaining({ key: `tenant/${id}`, attempts: 1 }) }));

    // Not due yet.
    await expect(core.identitySync.runOnce()).resolves.toMatchObject({ claimed: 0 });
    core.clock.advanceMs(1000);
    await core.identitySync.runOnce();
    expect(rowOf(core, id)).toMatchObject({ attempts: 2, dueAt: new Date(start + 1000 + 2000) });

    core.identity.available = true;
    core.clock.advanceMs(2000);
    await expect(core.identitySync.runOnce()).resolves.toEqual({ claimed: 1, done: 1, failed: 0 });
    expect(core.store.snapshot().identitySync).toEqual([]);
  });

  it("stops growing the wait at its maximum, however many attempts there were", async () => {
    const clock = new TestClock();
    const { queue, failed } = oneItemQueue({ key: "member/u", kind: "member", target: "u", version: 7, leaseToken: 12, attempts: 4000, routine: false });
    const worker = new IdentitySyncWorker({
      queue,
      reconcile: failing(new IdentityProviderUnavailable("down")),
      clock,
      logger: new RecordingLogger(),
      pollMs: 5,
      retryMaxMs: 60_000,
    });

    await worker.runOnce();

    expect(failed).toEqual([{ key: "member/u", version: 7, leaseToken: 12, error: "down", retryAt: new Date(clock.now().getTime() + 60_000) }]);
  });

  it("tries a refused item again slowly, with the same wait each time, and logs the status as an error", async () => {
    const clock = new TestClock();
    const logger = new RecordingLogger();
    const { queue, failed } = oneItemQueue({ key: "tenant/t", kind: "tenant", target: "t", version: 3, leaseToken: 4, attempts: 0, routine: false });
    const worker = new IdentitySyncWorker({ queue, reconcile: failing(new IdentityProviderRejected(403, "Forbidden")), clock, logger, pollMs: 5 });

    await worker.runOnce();
    await worker.runOnce();

    const later = new Date(clock.now().getTime() + 300_000);
    expect(failed.map((call) => call.retryAt)).toEqual([later, later]);
    expect(logger.lines).toContainEqual(expect.objectContaining({ level: "error", fields: expect.objectContaining({ needsPerson: true, status: 403, retryInMs: 300_000 }) }));
  });

  it("calls for a person once a day while an item is refused, also when an outage came first", async () => {
    const clock = new TestClock();
    const logger = new RecordingLogger();
    const { queue } = oneItemQueue({ key: "tenant/t", kind: "tenant", target: "t", version: 3, leaseToken: 4, attempts: 5, routine: false });
    const worker = new IdentitySyncWorker({ queue, reconcile: failing(new IdentityProviderRejected(403, "Forbidden")), clock, logger, pollMs: 5 });
    const calls = () => logger.lines.filter((line) => line.level === "error").map((line) => (line.fields as { needsPerson?: boolean }).needsPerson ?? false);

    await worker.runOnce();
    clock.advanceMs(300_000);
    await worker.runOnce();
    clock.advanceMs(24 * 3_600_000 - 300_000);
    await worker.runOnce();

    expect(calls()).toEqual([true, false, true]);
  });

  it("finishes the change of a user whose account is gone, and calls nobody", async () => {
    const { useCases, identity, identitySync, store, logger } = await withTenants(0);
    identity.gone.add("founder");
    await useCases.createTenant.execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller("founder") });

    await expect(identitySync.runOnce()).resolves.toEqual({ claimed: 2, done: 1, failed: 1 });

    expect(store.snapshot().identitySync).toEqual([]);
    expect(logger.lines).toContainEqual(expect.objectContaining({ level: "warn", fields: { key: "member/founder" }, message: expect.stringContaining("account of a member is gone") }));
    expect(logger.lines.filter((line) => line.level === "error")).toEqual([]);
  });

  it("treats any other failure like a refusal", async () => {
    const clock = new TestClock();
    const logger = new RecordingLogger();
    const { queue, failed } = oneItemQueue({ key: "tenant/t", kind: "tenant", target: "t", version: 3, leaseToken: 4, attempts: 9, routine: false });
    const worker = new IdentitySyncWorker({ queue, reconcile: failing(new TypeError("a bug")), clock, logger, pollMs: 5, rejectedRetryMs: 1234 });

    await expect(worker.runOnce()).resolves.toEqual({ claimed: 1, done: 0, failed: 1 });

    expect(failed).toEqual([expect.objectContaining({ error: "a bug", retryAt: new Date(clock.now().getTime() + 1234) })]);
    expect(logger.lines).toContainEqual(expect.objectContaining({ level: "error", message: expect.stringContaining("Reconciling the item failed") }));
  });

  it("leaves an item another instance holds until its lease ends", async () => {
    const core = await withTenants(1);
    // An instance claimed it and went away.
    await core.store.claimIdentitySync(10, new Date(core.clock.now().getTime() + DEFAULT_LEASE_MS), core.clock.now());

    await expect(core.identitySync.runOnce()).resolves.toMatchObject({ claimed: 0 });
    core.clock.advanceMs(DEFAULT_LEASE_MS);
    await expect(core.identitySync.runOnce()).resolves.toEqual({ claimed: 1, done: 1, failed: 0 });
  });

  it.each([
    ["finishes", () => Promise.resolve()],
    ["fails", () => Promise.reject(new IdentityProviderUnavailable("down"))],
  ])("leaves an item to the worker that took it over when it %s after its lease, and queues a further run", async (_how, end) => {
    const core = await withTenants(1);
    const [id = ""] = core.ids;
    const slow = core.workerWith({
      reconcile: {
        execute: async () => {
          core.clock.advanceMs(DEFAULT_LEASE_MS);
          const now = core.clock.now();
          await expect(core.store.claimIdentitySync(1, new Date(now.getTime() + DEFAULT_LEASE_MS), now)).resolves.toMatchObject([{ leaseToken: 2 }]);
          await end();
        },
      },
    });

    await slow.runOnce();

    const now = core.clock.now();
    expect(rowOf(core, id)).toMatchObject({ version: 2, leaseToken: 2, leaseUntil: new Date(now.getTime() + DEFAULT_LEASE_MS), dueAt: now, attempts: 0, lastError: null });
    expect(core.logger.lines).toContainEqual(expect.objectContaining({ level: "warn", fields: { key: `tenant/${id}` } }));
    // The other worker finishes the version it claimed; the new one is left, and free.
    await expect(core.store.completeIdentitySync({ key: `tenant/${id}`, version: 1, leaseToken: 2 })).resolves.toBe(true);
    expect(rowOf(core, id)).toMatchObject({ version: 2, leaseUntil: null });
  });

  it("puts right what a worker wrote from old rows after another one had finished the item", async () => {
    const core = await withTenants(1);
    const [id = ""] = core.ids;
    const slow = core.workerWith({
      reconcile: {
        execute: async () => {
          // It has read the tenant and stands still past its lease, while another worker does the item and is done.
          core.clock.advanceMs(DEFAULT_LEASE_MS);
          await expect(core.identitySync.runOnce()).resolves.toEqual({ claimed: 1, done: 1, failed: 0 });
          await core.identity.ensureOrganization(id, "the name of long ago", "suspended");
        },
      },
    });

    await slow.runOnce();
    expect(core.identity.statuses.get(id)).toBe("suspended");
    await expect(core.identitySync.runOnce()).resolves.toEqual({ claimed: 1, done: 1, failed: 0 });

    expect([core.identity.organizations.get(id), core.identity.statuses.get(id)]).toEqual(["TENANT-1", "active"]);
    expect(core.store.snapshot().identitySync).toEqual([]);
  });

  it("still finishes an item after its lease when nobody else took it", async () => {
    const core = await withTenants(1);
    const slow = core.workerWith({ reconcile: { execute: () => Promise.resolve(core.clock.advanceMs(DEFAULT_LEASE_MS)) } });

    await expect(slow.runOnce()).resolves.toEqual({ claimed: 1, done: 1, failed: 0 });

    expect(core.store.snapshot().identitySync).toEqual([]);
  });

  it("keeps a change that came in during the work, and does it next", async () => {
    const core = await withTenants(1);
    const [id = ""] = core.ids;
    let first = true;
    const worker = core.workerWith({
      reconcile: {
        execute: async (item) => {
          if (first) {
            first = false;
            // The tenant is renamed while the provider is being written: a newer version of the same key.
            await core.store.transaction((repositories) => repositories.identitySync.enqueue("tenant", id, core.clock.now()));
          }
          await core.reconcile.execute(item);
        },
      },
    });

    await expect(worker.runOnce()).resolves.toEqual({ claimed: 1, done: 1, failed: 0 });
    expect(rowOf(core, id)).toMatchObject({ leaseUntil: null, attempts: 0 });

    await expect(worker.runOnce()).resolves.toEqual({ claimed: 1, done: 1, failed: 0 });
    expect(core.store.snapshot().identitySync).toEqual([]);
  });

  it("starts no further item of a batch once its lease has run out", async () => {
    const core = await withTenants(3);
    const worker = core.workerWith({
      leaseMs: 1000,
      reconcile: {
        execute: async (item) => {
          await core.reconcile.execute(item);
          core.clock.advanceMs(1000);
        },
      },
    });

    await expect(worker.runOnce()).resolves.toEqual({ claimed: 3, done: 1, failed: 0 });

    expect(core.logger.lines).toContainEqual(expect.objectContaining({ level: "warn", fields: { left: 2 } }));
    expect(core.identity.organizations.size).toBe(1);
    // The lease ended with the batch, so the rest is due at once.
    await expect(worker.runOnce()).resolves.toMatchObject({ claimed: 2 });
  });

  it("claims no more than a batch at a time", async () => {
    const core = await withTenants(3);

    await expect(core.workerWith({ batchSize: 2 }).runOnce()).resolves.toMatchObject({ claimed: 2 });
  });

  it("polls once started, and on stop finishes the item in progress but not the rest of its batch", async () => {
    const core = await withTenants(3);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const started: string[] = [];
    const worker = core.workerWith({
      reconcile: {
        execute: async (item) => {
          started.push(item.key);
          await held;
          await core.reconcile.execute(item);
        },
      },
    });

    worker.start();
    await eventually(() => started.length === 1);
    const stopped = worker.stop();
    release();
    await stopped;

    expect(started).toHaveLength(1);
    expect(core.identity.organizations.size).toBe(1);
    expect(core.store.snapshot().identitySync.filter(({ kind }) => kind === "tenant")).toHaveLength(2);
  });

  it("keeps polling after the queue fails, and a stop does not wait out the pause", async () => {
    const core = await withTenants(1);
    let failures = 0;
    const queue: IdentitySyncQueue = {
      ...queueOf(core.store),
      claimIdentitySync: (limit, leaseUntil, now) => {
        failures += 1;
        return failures <= 2 ? Promise.reject(new Error("connection lost")) : core.store.claimIdentitySync(limit, leaseUntil, now);
      },
    };
    const worker = core.workerWith({ queue, pollMs: 100 });

    worker.start();
    await eventually(() => core.identity.organizations.size === 1);
    const before = Date.now();
    await worker.stop();

    expect(Date.now() - before).toBeLessThan(100);
    expect(core.logger.lines.filter((line) => line.level === "error" && line.message?.includes("could not use the queue"))).toHaveLength(2);
  });
});

describe("the daily check of everything", () => {
  const HOUR_MS = 3_600_000;
  const DAY_MS = 24 * HOUR_MS;

  /** Acme with its founder and "user-1" as admins, all of it in the provider and nothing queued. */
  async function settled() {
    const core = await withTenants(0);
    const { useCases, store, identitySync, workerWith } = core;
    const { tenant } = await useCases.createTenant.execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller("founder") });
    const invite = await useCases.createInvite.execute({ tenantId: tenant.id, role: "tenant-admin", maxUses: 1, expiresInHours: 1, caller: caller("founder") });
    await useCases.acceptInvite.execute({ code: invite.code, caller: caller("user-1") });
    await identitySync.runOnce();
    expect(store.snapshot().identitySync).toEqual([]);
    return { ...core, tenant, worker: workerWith() };
  }

  it("puts right what somebody changed in the provider, which no change here would ever show", async () => {
    const { worker, identity, clock, tenant } = await settled();
    const demoted = `${tenant.id}:founder`;
    identity.roles.set(demoted, "trader");
    identity.members.delete(`${tenant.id}:user-1`);

    // Both users and the organization, spread over the hours that follow.
    await expect(worker.checkAllIfDue()).resolves.toBe(3);
    clock.advanceMs(6 * HOUR_MS);
    await expect(worker.runOnce()).resolves.toEqual({ claimed: 3, done: 3, failed: 0 });

    expect(identity.roles.get(demoted)).toBe("tenant-admin");
    expect(identity.members).toContain(`${tenant.id}:user-1`);
  });

  it("comes once a day, whichever instance is first", async () => {
    const { worker, workerWith, identitySync, clock } = await settled();
    const other = workerWith();

    const answers = await Promise.all([worker.checkAllIfDue(), other.checkAllIfDue()]);
    expect(answers.sort()).toEqual([0, 3]);
    clock.advanceMs(6 * HOUR_MS);
    await identitySync.runOnce();
    clock.advanceMs(18 * HOUR_MS - 1);
    await expect(other.checkAllIfDue()).resolves.toBe(0);

    clock.advanceMs(60_000);
    await expect(worker.checkAllIfDue()).resolves.toBe(3);
  });

  it("does not ask the database at every poll whether it is time", async () => {
    const { workerWith, store, clock } = await settled();
    let asked = 0;
    const queue: IdentitySyncQueue = {
      ...queueOf(store),
      queueRoutineChecks: () => {
        asked += 1;
        return Promise.reject(new Error("connection lost"));
      },
    };
    const worker = workerWith({ queue });

    await expect(worker.checkAllIfDue()).rejects.toThrow("connection lost");
    await expect(worker.checkAllIfDue()).resolves.toBe(0);
    clock.advanceMs(60_000);
    await expect(worker.checkAllIfDue()).rejects.toThrow("connection lost");
    expect(asked).toBe(2);
  });

  it("lets every change go first, and becomes a change when one comes in", async () => {
    const { worker, workerWith, useCases, store, clock, tenant, identity } = await settled();
    await worker.checkAllIfDue();
    clock.advanceMs(6 * HOUR_MS);
    await useCases.changeMemberRole.execute({ tenantId: tenant.id, userId: "user-1", role: "trader", caller: caller("founder") });

    expect(store.snapshot().identitySync.map(({ key, routine }) => [key, routine])).toContainEqual(["member/user-1", false]);
    await expect(store.isIdentitySyncPending("member/user-1")).resolves.toBe(true);
    await workerWith({ batchSize: 1 }).runOnce();

    expect(identity.roleOf(tenant.id, "user-1")).toBe("trader");
    expect(store.snapshot().identitySync).toHaveLength(2);
  });

  it("tells no user that their tokens are behind", async () => {
    const { worker, useCases } = await settled();
    await worker.checkAllIfDue();

    await expect(useCases.getMe.execute({ userId: "founder", tokenTenantId: null, tokenRoles: [] })).resolves.toMatchObject({ identityPending: false });
  });

  it("leaves a key that the provider refuses to the next day, and one it cannot be asked about to the usual retry", async () => {
    const { worker, identity, store, clock, logger } = await settled();
    await worker.checkAllIfDue();
    clock.advanceMs(6 * HOUR_MS);

    identity.available = false;
    await expect(worker.runOnce()).resolves.toEqual({ claimed: 3, done: 0, failed: 3 });
    expect(store.snapshot().identitySync.map(({ attempts }) => attempts)).toEqual([1, 1, 1]);
    identity.available = true;
    identity.rejectWith = 404;
    clock.advanceMs(HOUR_MS);
    await expect(worker.runOnce()).resolves.toEqual({ claimed: 3, done: 0, failed: 3 });

    expect(store.snapshot().identitySync).toEqual([]);
    expect(logger.lines).toContainEqual(expect.objectContaining({ level: "error", fields: expect.objectContaining({ needsPerson: true, key: "member/founder", status: 404 }) }));
    identity.rejectWith = null;
    clock.advanceMs(DAY_MS);
    await expect(worker.checkAllIfDue()).resolves.toBe(3);
  });

  it("runs in the background loop, whose polls go on when it fails", async () => {
    const { workerWith, store, clock, logger, identity, tenant } = await settled();
    identity.roles.clear();
    const queue: IdentitySyncQueue = { ...queueOf(store), queueRoutineChecks: () => Promise.reject(new Error("statement timeout")) };
    const failingChecks = workerWith({ queue });
    failingChecks.start();
    await eventually(() => logger.lines.some(({ level, message }) => level === "error" && message?.includes("daily check")));
    await failingChecks.stop();

    const worker = workerWith({ checkSpreadMs: 0 });
    worker.start();
    clock.tick();
    await eventually(() => identity.roleOf(tenant.id, "founder") !== undefined && identity.roleOf(tenant.id, "user-1") !== undefined);
    await worker.stop();
  });
});
