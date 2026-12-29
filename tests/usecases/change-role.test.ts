import { describe, expect, it } from "vitest";
import type { StoreState } from "../../src/adapters/memory/memory-store.js";
import type { MemberRoleChangedData } from "../../src/domain/events.js";
import type { Role } from "../../src/domain/role.js";
import { ChangeMemberRole } from "../../src/usecases/change-member-role.js";
import { TEST_ROLE_CHANGES, caller, createCore, storeFailingAtCommit, storeWaitingBeforeTransactions } from "../support/harness.js";

/** Acme with its founder "admin-1" as tenant admin and "user-1" as trader. */
async function acme() {
  const core = createCore();
  const { useCases } = core;
  const { tenant } = await useCases.createTenant.execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller("admin-1") });
  const invite = await useCases.createInvite.execute({ tenantId: tenant.id, role: "trader", maxUses: 5, expiresInHours: 24, caller: caller("admin-1") });
  await useCases.acceptInvite.execute({ code: invite.code, caller: caller("user-1") });

  const change = (userId: string, role: Role, by = caller("admin-1")) =>
    useCases.changeMemberRole.execute({ tenantId: tenant.id, userId, role, caller: by });
  return { ...core, tenant, change };
}

const HOUR_MS = 3_600_000;
const roleChanges = (state: StoreState) => state.outbox.filter((row) => row.type === "si.chance.tenants.MemberRoleChanged.v1");
const dataOf = (state: StoreState) => roleChanges(state).map((row) => row.payload.data as MemberRoleChangedData);
const roleOf = (state: StoreState, userId: string) => state.memberships.find((m) => m.userId === userId)?.role;
const adminsIn = (state: StoreState) => state.memberships.filter((m) => m.role === "tenant-admin").length;
const queued = (state: StoreState, key: string) => state.identitySync.find((row) => row.key === key);

describe("ChangeMemberRole", () => {
  it("promotes a trader, writes MemberRoleChanged with both roles and queues the member again", async () => {
    const { store, tenant, change, clock } = await acme();
    const joined = queued(store.snapshot(), "member/user-1");
    clock.tick();

    await expect(change("user-1", "tenant-admin", caller("admin-1", 9))).resolves.toMatchObject({ userId: "user-1", role: "tenant-admin" });

    const state = store.snapshot();
    expect(roleOf(state, "user-1")).toBe("tenant-admin");
    expect(roleChanges(state)).toEqual([
      expect.objectContaining({ aggregateId: "user-1", subject: `chance.tenants.MemberRoleChanged.${tenant.id}` }),
    ]);
    expect(roleChanges(state)[0]?.payload).toMatchObject({
      subject: "member/user-1",
      correlationid: "corr-9",
      causationid: "req-9",
      data: { userId: "user-1", oldRole: "trader", newRole: "tenant-admin", changedBy: "admin-1" },
    });
    // A newer version of the same item, due now: a worker still on the join must not finish this change with it.
    const requeued = queued(state, "member/user-1");
    expect(requeued).toMatchObject({ kind: "member", target: "user-1", dueAt: clock.now(), attempts: 0 });
    expect(requeued?.version).toBeGreaterThan(joined?.version ?? Infinity);
  });

  it("answers a role the member already has with the row as it is, and writes nothing", async () => {
    const { store, change } = await acme();
    const before = store.snapshot();

    await expect(change("user-1", "trader")).resolves.toMatchObject({ role: "trader" });

    expect(store.snapshot()).toEqual(before);
  });

  it("keeps the last tenant admin and writes nothing", async () => {
    const { store, change } = await acme();
    const before = store.snapshot();

    await expect(change("admin-1", "trader")).rejects.toMatchObject({ kind: "conflict", code: "last_admin" });

    expect(store.snapshot()).toEqual(before);
  });

  it("lets an admin step down once a second admin is there", async () => {
    const { store, change } = await acme();
    await change("user-1", "tenant-admin");

    await expect(change("admin-1", "trader", caller("user-1"))).resolves.toMatchObject({ role: "trader" });
    expect(adminsIn(store.snapshot())).toBe(1);
  });

  it("applies the same demotion sent twice at once only once", async () => {
    const { store, change } = await acme();
    await change("user-1", "tenant-admin");

    const answers = await Promise.all([change("user-1", "trader", caller("admin-1", 21)), change("user-1", "trader", caller("admin-1", 22))]);

    expect(answers.map((membership) => membership.role)).toEqual(["trader", "trader"]);
    const changes = roleChanges(store.snapshot());
    expect(changes).toHaveLength(2);
    expect(changes.at(-1)?.payload).toMatchObject({ causationid: "req-21", data: { oldRole: "tenant-admin", newRole: "trader" } });
  });

  it("lets only one of two admins demote the other", async () => {
    const { store, change } = await acme();
    await change("user-1", "tenant-admin");

    const settled = await Promise.allSettled([change("admin-1", "trader", caller("user-1")), change("user-1", "trader", caller("admin-1"))]);

    expect(settled.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    // The second one runs after the first under the lock, by an admin who is one no more.
    expect(settled.find((result) => result.status === "rejected")).toMatchObject({ reason: { kind: "forbidden", code: "forbidden" } });
    expect(adminsIn(store.snapshot())).toBe(1);
  });

  it("refuses an admin demoted since the token was issued, also the promotion back, and writes nothing", async () => {
    const { store, change, useCases, tenant } = await acme();
    await change("user-1", "tenant-admin");
    await change("user-1", "trader");
    const before = store.snapshot();
    const refused = { kind: "forbidden", code: "forbidden" };

    await expect(change("user-1", "tenant-admin", caller("user-1"))).rejects.toMatchObject(refused);
    await expect(change("admin-1", "trader", caller("user-1"))).rejects.toMatchObject(refused);
    await expect(useCases.createInvite.execute({ tenantId: tenant.id, role: "tenant-admin", maxUses: 1, expiresInHours: 1, caller: caller("user-1") })).rejects.toMatchObject(refused);
    await expect(useCases.listMembers.execute({ tenantId: tenant.id, callerId: "user-1" })).rejects.toMatchObject(refused);
    // Someone who never was a member of the tenant, whatever the token says.
    await expect(change("user-1", "tenant-admin", caller("outsider"))).rejects.toMatchObject(refused);
    expect(store.snapshot()).toEqual(before);

    await expect(useCases.listMembers.execute({ tenantId: tenant.id, callerId: "admin-1" })).resolves.toMatchObject({ items: [{ userId: "admin-1" }, { userId: "user-1" }] });
  });

  it("revokes the admin invites a demoted admin still had open, and no others", async () => {
    const { store, change, useCases, tenant } = await acme();
    await change("user-1", "tenant-admin");
    const issue = (by: string, role: Role, tenantId = tenant.id) =>
      useCases.createInvite.execute({ tenantId, role, maxUses: 2, expiresInHours: 720, caller: caller(by) }).then(({ code }) => code);
    const { tenant: other } = await useCases.createTenant.execute({ name: "Other", slug: "other", emailVerified: true, caller: caller("user-1") });
    const [untouched, begun, forTraders, ofAnother, elsewhere] = [
      await issue("user-1", "tenant-admin"),
      await issue("user-1", "tenant-admin"),
      await issue("user-1", "trader"),
      await issue("admin-1", "tenant-admin"),
      await issue("user-1", "tenant-admin", other.id),
    ];
    await useCases.acceptInvite.execute({ code: begun, caller: caller("user-2") });

    await change("user-1", "trader");

    for (const code of [untouched, begun]) {
      await expect(useCases.acceptInvite.execute({ code, caller: caller("second-account") })).rejects.toMatchObject({ kind: "not_found", code: "invite_not_found" });
    }
    expect(roleOf(store.snapshot(), "user-2")).toBe("tenant-admin");
    await expect(useCases.acceptInvite.execute({ code: forTraders, caller: caller("user-3") })).resolves.toMatchObject({ role: "trader" });
    await expect(useCases.acceptInvite.execute({ code: ofAnother, caller: caller("user-4") })).resolves.toMatchObject({ role: "tenant-admin" });
    await expect(useCases.acceptInvite.execute({ code: elsewhere, caller: caller("user-5") })).resolves.toMatchObject({ role: "tenant-admin" });
  });

  it("keeps the invites of an admin whose demotion fails", async () => {
    const { deps, store, change, useCases, tenant } = await acme();
    await change("user-1", "tenant-admin");
    await useCases.createInvite.execute({ tenantId: tenant.id, role: "tenant-admin", maxUses: 1, expiresInHours: 1, caller: caller("user-1") });
    const before = store.snapshot();
    const failing = new ChangeMemberRole({ ...deps, store: storeFailingAtCommit(store) }, TEST_ROLE_CHANGES);

    await expect(failing.execute({ tenantId: tenant.id, userId: "user-1", role: "trader", caller: caller("admin-1") })).rejects.toThrow("database is down");
    expect(store.snapshot()).toEqual(before);
  });

  it("makes nobody an admin once the organization's changes of the day are used up, but takes the role away all the same", async () => {
    const { deps, store, clock, tenant, useCases } = await acme();
    const change = new ChangeMemberRole(deps, 3);
    const set = (userId: string, role: Role, by = "admin-1", tenantId = tenant.id) => change.execute({ tenantId, userId, role, caller: caller(by) });
    await set("user-1", "tenant-admin");
    clock.advanceMs(8 * HOUR_MS);
    await set("user-1", "trader");
    await set("user-1", "tenant-admin");
    // One admin has used the day up; the other can still end that.
    await expect(set("user-1", "trader")).resolves.toMatchObject({ role: "trader" });
    const before = store.snapshot();

    await expect(set("user-1", "tenant-admin")).rejects.toMatchObject({ kind: "too_many", code: "role_change_busy", retryAfterSeconds: 24 * 3600 });

    expect(store.snapshot()).toEqual(before);
    // Neither what changes nothing nor another organization is held up.
    await expect(set("user-1", "trader")).resolves.toMatchObject({ role: "trader" });
    const { tenant: other } = await useCases.createTenant.execute({ name: "Other", slug: "other", emailVerified: true, caller: caller("admin-2") });
    const invite = await useCases.createInvite.execute({ tenantId: other.id, role: "trader", maxUses: 1, expiresInHours: 1, caller: caller("admin-2") });
    await useCases.acceptInvite.execute({ code: invite.code, caller: caller("user-2") });
    await expect(set("user-2", "tenant-admin", "admin-2", other.id)).resolves.toMatchObject({ role: "tenant-admin" });

    // The first is a day old then, but the three after it, one of them over the limit, are not.
    clock.advanceMs(16 * HOUR_MS);
    await expect(set("user-1", "tenant-admin")).rejects.toMatchObject({ code: "role_change_busy", retryAfterSeconds: 8 * 3600 });
    clock.advanceMs(8 * HOUR_MS);
    await expect(set("user-1", "tenant-admin")).resolves.toMatchObject({ role: "tenant-admin" });
  });

  it("starts every event from the role the one before ended with", async () => {
    const { store, change } = await acme();

    await Promise.all([
      change("user-1", "tenant-admin", caller("admin-1", 31)),
      change("user-1", "trader", caller("admin-1", 32)),
      change("user-1", "tenant-admin", caller("admin-1", 33)),
    ]);

    const state = store.snapshot();
    let role: Role = "trader";
    for (const step of dataOf(state)) {
      expect(step.oldRole).toBe(role);
      expect(step.newRole).not.toBe(step.oldRole);
      role = step.newRole;
    }
    expect(roleOf(state, "user-1")).toBe(role);
  });

  it("takes the time once it holds the lock, so a change queued behind another one is not older than it", async () => {
    const { deps, store, clock, tenant } = await acme();
    let release = (): void => undefined;
    const turn = new Promise<void>((resolve) => (release = resolve));
    const queued = new ChangeMemberRole({ ...deps, store: storeWaitingBeforeTransactions(store, turn) }, TEST_ROLE_CHANGES);

    const pending = queued.execute({ tenantId: tenant.id, userId: "user-1", role: "tenant-admin", caller: caller("admin-1") });
    clock.advanceMs(5000);
    release();
    const updated = await pending;

    const now = clock.now();
    const state = store.snapshot();
    expect(updated.updatedAt).toEqual(now);
    expect(state.outbox.at(-1)?.createdAt).toEqual(now);
    expect(roleChanges(state).at(-1)?.payload).toMatchObject({ time: now.toISOString(), data: { changedAt: now.toISOString() } });
  });

  it("answers 404 for someone who is not a member and for a tenant that does not exist", async () => {
    const { useCases, change } = await acme();

    await expect(change("nobody", "trader")).rejects.toMatchObject({ kind: "not_found", code: "member_not_found" });
    await expect(
      useCases.changeMemberRole.execute({ tenantId: "00000000-0000-7000-8000-00000000ffff", userId: "user-1", role: "trader", caller: caller() }),
    ).rejects.toMatchObject({ kind: "not_found", code: "member_not_found" });
  });

  it("leaves no trace when the commit fails", async () => {
    const { deps, store, tenant } = await acme();
    const before = store.snapshot();
    const failing = new ChangeMemberRole({ ...deps, store: storeFailingAtCommit(store) }, TEST_ROLE_CHANGES);

    await expect(failing.execute({ tenantId: tenant.id, userId: "user-1", role: "tenant-admin", caller: caller() })).rejects.toThrow(
      "database is down",
    );

    expect(store.snapshot()).toEqual(before);
  });
});
