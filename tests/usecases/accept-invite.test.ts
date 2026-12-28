import { describe, expect, it } from "vitest";
import type { StoreState } from "../../src/adapters/memory/memory-store.js";
import { hashInviteCode, newInvite } from "../../src/domain/invite.js";
import type { Role } from "../../src/domain/role.js";
import { AcceptInvite } from "../../src/usecases/accept-invite.js";
import { caller, createCore, insertBareTenant, queueOf, storeFailingAtCommit, storeWaitingBeforeTransactions } from "../support/harness.js";

/** An invite row written directly, as "admin-1" would get it: the bare tenant has no admin who could issue it. */
async function issueInvite(core: ReturnType<typeof createCore>, tenantId: string, role: Role, maxUses: number, hours: number) {
  const code = core.ids.newInviteCode();
  const invite = newInvite({ id: core.ids.newId(), code, tenantId, role, maxUses, expiresInHours: hours, createdBy: "admin-1", now: core.clock.now() });
  await core.store.transaction((repositories) => repositories.invites.insert(invite));
  return { code };
}

async function withInvite({ maxUses = 1, role = "trader", hours = 24 }: { maxUses?: number; role?: Role; hours?: number } = {}) {
  const core = createCore();
  const tenant = await insertBareTenant(core);
  const invite = await issueInvite(core, tenant.id, role, maxUses, hours);
  return { ...core, tenant, invite };
}

const usesOf = (state: StoreState, code: string) => state.invites.find((row) => row.codeHash === hashInviteCode(code))?.uses;
const joins = (state: StoreState) => state.outbox.filter((row) => row.type === "si.chance.tenants.MemberJoined.v1");

describe("AcceptInvite", () => {
  it("adds the member, counts the use, writes MemberJoined and queues the member for the identity provider", async () => {
    const { useCases, store, tenant, invite } = await withInvite();

    await expect(useCases.acceptInvite.execute({ code: invite.code, caller: caller("user-1", 7) })).resolves.toEqual({
      tenantId: tenant.id,
      role: "trader",
    });

    const state = store.snapshot();
    expect(state.memberships).toEqual([expect.objectContaining({ tenantId: tenant.id, userId: "user-1", role: "trader" })]);
    expect(usesOf(state, invite.code)).toBe(1);
    expect(joins(state)).toEqual([expect.objectContaining({ aggregateId: "user-1", subject: `chance.tenants.MemberJoined.${tenant.id}` })]);
    expect(joins(state)[0]?.payload).toMatchObject({ subject: "member/user-1", correlationid: "corr-7", causationid: "req-7" });
    expect(state.identitySync).toContainEqual(expect.objectContaining({ key: "member/user-1", kind: "member", target: "user-1", attempts: 0 }));
  });

  it("gives the role of the invite: a tenant-admin invite makes another tenant admin", async () => {
    const core = createCore();
    const { tenant } = await core.useCases.createTenant.execute({ name: "Zed", slug: "zed", emailVerified: true, caller: caller("founder") });
    const invite = await core.useCases.createInvite.execute({ tenantId: tenant.id, role: "tenant-admin", maxUses: 1, expiresInHours: 1, caller: caller("founder") });

    await expect(core.useCases.acceptInvite.execute({ code: invite.code, caller: caller("second") })).resolves.toEqual({
      tenantId: tenant.id,
      role: "tenant-admin",
    });
  });

  it("takes the join time under the invite lock, so join times follow the commit order", async () => {
    const { deps, store, clock, invite } = await withInvite();
    let letGo: () => void = () => undefined;
    const accept = new AcceptInvite({ ...deps, store: storeWaitingBeforeTransactions(store, new Promise((resolve) => (letGo = resolve))) });

    const pending = accept.execute({ code: invite.code, caller: caller("user-1") });
    // The checks before the transaction are done; it waits for its turn while the clock moves on.
    await new Promise((resolve) => setImmediate(resolve));
    clock.advanceMs(5_000);
    letGo();
    await pending;

    const state = store.snapshot();
    expect(state.memberships[0]).toMatchObject({ joinedAt: clock.now(), updatedAt: clock.now() });
    expect(joins(state)[0]).toMatchObject({ createdAt: clock.now(), payload: { time: clock.now().toISOString() } });
  });

  it("refuses a join that a suspension overtook between its first check and its transaction", async () => {
    const core = await withInvite();
    let letGo: () => void = () => undefined;
    const accept = new AcceptInvite({ ...core.deps, store: storeWaitingBeforeTransactions(core.store, new Promise((resolve) => (letGo = resolve))) });

    const pending = accept.execute({ code: core.invite.code, caller: caller("user-1") });
    await new Promise((resolve) => setImmediate(resolve));
    await core.useCases.suspendTenant.execute({ tenantId: core.tenant.id, reason: "Spam", caller: caller("platform-1") });
    const before = core.store.snapshot();
    letGo();

    await expect(pending).rejects.toMatchObject({ kind: "forbidden", code: "tenant_suspended" });
    expect(core.store.snapshot()).toEqual(before);
  });

  it("answers a member of the tenant again without a new use or event", async () => {
    const { useCases, store, invite } = await withInvite({ maxUses: 5 });
    const first = await useCases.acceptInvite.execute({ code: invite.code, caller: caller("user-1") });
    const before = store.snapshot();

    await expect(useCases.acceptInvite.execute({ code: invite.code, caller: caller("user-1") })).resolves.toEqual(first);
    expect(store.snapshot()).toEqual(before);
  });

  it("answers the repeat even when the same user used the invite up", async () => {
    const { useCases, invite } = await withInvite({ maxUses: 1 });
    await useCases.acceptInvite.execute({ code: invite.code, caller: caller("user-1") });

    await expect(useCases.acceptInvite.execute({ code: invite.code, caller: caller("user-1") })).resolves.toMatchObject({ role: "trader" });
  });

  it("lets the member of another tenant join this one too, with a role and an event of its own", async () => {
    const { useCases, store, tenant, invite } = await withInvite({ maxUses: 5 });
    const other = await useCases.createTenant.execute({ name: "Other", slug: "other", emailVerified: true, caller: caller("user-1") });

    await expect(useCases.acceptInvite.execute({ code: invite.code, caller: caller("user-1") })).resolves.toEqual({ tenantId: tenant.id, role: "trader" });

    const state = store.snapshot();
    expect(state.memberships.map((row) => `${row.tenantId}:${row.userId}:${row.role}`).sort()).toEqual(
      [`${other.tenant.id}:user-1:tenant-admin`, `${tenant.id}:user-1:trader`].sort(),
    );
    expect(usesOf(state, invite.code)).toBe(1);
    expect(joins(state)).toHaveLength(2);
    // One queue item per user: the reconciler brings all of the user's memberships in line at once.
    expect(state.identitySync.filter((row) => row.key === "member/user-1")).toHaveLength(1);
  });

  it("keeps an existing role when another invite of the tenant names a different one", async () => {
    const core = await withInvite({ maxUses: 5 });
    const admin = await issueInvite(core, core.tenant.id, "tenant-admin", 5, 24);
    await core.useCases.acceptInvite.execute({ code: core.invite.code, caller: caller("user-1") });
    const before = core.store.snapshot();

    await expect(core.useCases.acceptInvite.execute({ code: admin.code, caller: caller("user-1") })).resolves.toEqual({ tenantId: core.tenant.id, role: "trader" });
    expect(core.store.snapshot()).toEqual(before);
  });

  it("makes one membership of two simultaneous requests of the same user", async () => {
    const { useCases, store, tenant, invite } = await withInvite({ maxUses: 1 });

    const answers = await Promise.all([
      useCases.acceptInvite.execute({ code: invite.code, caller: caller("user-1", 1) }),
      useCases.acceptInvite.execute({ code: invite.code, caller: caller("user-1", 2) }),
    ]);

    // The second finds the invite used up, by this very user, so it is a repeat.
    expect(answers).toEqual([
      { tenantId: tenant.id, role: "trader" },
      { tenantId: tenant.id, role: "trader" },
    ]);
    const state = store.snapshot();
    expect(state.memberships).toHaveLength(1);
    expect(usesOf(state, invite.code)).toBe(1);
    expect(joins(state)).toHaveLength(1);
  });

  it("lets one of two users win a single-use invite", async () => {
    const { useCases, store, invite } = await withInvite({ maxUses: 1 });

    const settled = await Promise.allSettled([
      useCases.acceptInvite.execute({ code: invite.code, caller: caller("user-1") }),
      useCases.acceptInvite.execute({ code: invite.code, caller: caller("user-2") }),
    ]);

    expect(settled.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(settled.find((result) => result.status === "rejected")).toMatchObject({ reason: { kind: "gone", code: "invite_used_up" } });
    const state = store.snapshot();
    expect(state.memberships).toHaveLength(1);
    expect(usesOf(state, invite.code)).toBe(1);
    expect(joins(state)).toHaveLength(1);
  });

  it("answers the membership a parallel join of the same user made after the first check", async () => {
    const core = await withInvite({ maxUses: 5 });
    const other = await issueInvite(core, core.tenant.id, "tenant-admin", 5, 24);
    const { memberships } = core.store.repositories;
    const find = memberships.find.bind(memberships);
    let raced = false;
    // Free at the first check; the parallel join lands before the transaction, whose insert is then refused.
    memberships.find = async (tenantId, userId) => {
      if (raced) return find(tenantId, userId);
      raced = true;
      await core.useCases.acceptInvite.execute({ code: other.code, caller: caller(userId) });
      return null;
    };

    await expect(core.useCases.acceptInvite.execute({ code: core.invite.code, caller: caller("user-1") })).resolves.toEqual({
      tenantId: core.tenant.id,
      role: "tenant-admin",
    });
    const state = core.store.snapshot();
    expect(state.memberships).toHaveLength(1);
    expect(usesOf(state, core.invite.code)).toBe(0);
    expect(joins(state)).toHaveLength(1);
  });

  it("answers 404 for a code nobody issued", async () => {
    const { useCases } = await withInvite();

    await expect(useCases.acceptInvite.execute({ code: "never-issued-000000", caller: caller("user-1") })).rejects.toMatchObject({
      kind: "not_found",
      code: "invite_not_found",
    });
  });

  it("answers 410 for an expired invite and changes nothing", async () => {
    const { useCases, store, clock, invite } = await withInvite({ hours: 1 });
    clock.advanceHours(1);
    const before = store.snapshot();

    await expect(useCases.acceptInvite.execute({ code: invite.code, caller: caller("user-1") })).rejects.toMatchObject({
      kind: "gone",
      code: "invite_expired",
    });
    expect(store.snapshot()).toEqual(before);
  });

  it("answers 410 to a second user of a used-up invite", async () => {
    const { useCases, invite } = await withInvite({ maxUses: 1 });
    await useCases.acceptInvite.execute({ code: invite.code, caller: caller("user-1") });

    await expect(useCases.acceptInvite.execute({ code: invite.code, caller: caller("user-2") })).rejects.toMatchObject({
      kind: "gone",
      code: "invite_used_up",
    });
  });

  it("fails as the store fails, with nothing written, when the failure is no repeat", async () => {
    const { deps, store, invite } = await withInvite({ maxUses: 5 });
    const before = store.snapshot();
    const accept = new AcceptInvite({ ...deps, store: storeFailingAtCommit(store) });

    await expect(accept.execute({ code: invite.code, caller: caller("user-9") })).rejects.toThrow("database is down");
    expect(store.snapshot()).toEqual(before);
  });

  it("refuses an invite that is gone by the time the transaction locks it", async () => {
    const { deps, store, invite } = await withInvite();
    const accept = new AcceptInvite({
      ...deps,
      store: {
        ...queueOf(store),
        repositories: store.repositories,
        ping: () => store.ping(),
        // The row was deleted between the first read and the lock.
        transaction: (work) => store.transaction((repositories) => work({ ...repositories, invites: { ...repositories.invites, findByHash: () => Promise.resolve(null) } })),
      },
    });

    await expect(accept.execute({ code: invite.code, caller: caller("user-1") })).rejects.toMatchObject({ kind: "not_found" });
  });
});
