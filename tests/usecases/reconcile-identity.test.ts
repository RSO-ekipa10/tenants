import { readFile, readdir } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { IdentityProviderRejected, IdentityProviderUnavailable } from "../../src/usecases/errors.js";
import { caller, createCore } from "../support/harness.js";

/** Acme with "founder" as tenant admin and "user-1" as trader; nothing reconciled yet. */
async function acme() {
  const core = createCore();
  const { useCases } = core;
  const { tenant } = await useCases.createTenant.execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller("founder") });
  const invite = await useCases.createInvite.execute({ tenantId: tenant.id, role: "trader", maxUses: 5, expiresInHours: 24, caller: caller("founder") });
  await useCases.acceptInvite.execute({ code: invite.code, caller: caller("user-1") });
  return { ...core, tenant };
}

describe("ReconcileIdentity", () => {
  it("never runs inside a request: creating, joining and changing roles leave the provider alone", async () => {
    const { identity, useCases, tenant } = await acme();
    await useCases.changeMemberRole.execute({ tenantId: tenant.id, userId: "user-1", role: "tenant-admin", caller: caller("founder") });

    expect(identity.calls).toEqual([]);
  });

  it("marks the organization of a suspended tenant suspended, keeps the mark for its members' items, and active again", async () => {
    const { identity, identitySync, useCases, tenant, reconcile } = await acme();
    await identitySync.runOnce();
    expect(identity.statuses.get(tenant.id)).toBe("active");

    await useCases.suspendTenant.execute({ tenantId: tenant.id, reason: "Spam", caller: caller("platform-1") });
    await identitySync.runOnce();
    expect(identity.statuses.get(tenant.id)).toBe("suspended");
    // A member item of that tenant, e.g. from a role change queued before the suspension, must not mark it active.
    await reconcile.execute({ kind: "member", target: "user-1" });
    expect(identity.statuses.get(tenant.id)).toBe("suspended");
    // Still a member with the role: the token keeps naming the organization, so reads and withdrawals keep working.
    expect(identity.roleOf(tenant.id, "user-1")).toBe("trader");

    await useCases.reactivateTenant.execute({ tenantId: tenant.id, caller: caller("platform-1") });
    await identitySync.runOnce();
    expect(identity.statuses.get(tenant.id)).toBe("active");
  });

  it("leaves the status alone when a suspension overtakes a member's item in another instance", async () => {
    const { identity, store, tenant, reconcile } = await acme();
    await identity.ensureOrganization(tenant.id, "Acme", "active");
    const { memberships } = store.repositories;
    const listByUser = memberships.listByUser.bind(memberships);
    vi.spyOn(memberships, "listByUser").mockImplementationOnce(async (...query) => {
      const page = await listByUser(...query);
      await identity.ensureOrganization(tenant.id, "Acme", "suspended");
      return page;
    });

    await reconcile.execute({ kind: "member", target: "user-1" });

    expect(identity.statuses.get(tenant.id)).toBe("suspended");
    expect(identity.roleOf(tenant.id, "user-1")).toBe("trader");
  });

  it("is the only use case that names the provider, so no request can come to depend on it", async () => {
    const folder = new URL("../../src/usecases/", import.meta.url);
    const requestUseCases = (await readdir(folder)).filter((file) => file.endsWith(".ts") && !["reconcile-identity.ts", "ports.ts", "errors.ts"].includes(file));

    expect(requestUseCases).toContain("accept-invite.ts");
    for (const file of requestUseCases) expect(await readFile(new URL(file, folder), "utf8"), file).not.toMatch(/\bIdentityProvider\b|\bidentity\s*:/);
  });

  it("gives a tenant its organization with its name, its status and both role groups", async () => {
    const { identity, reconcile, tenant } = await acme();

    await reconcile.execute({ kind: "tenant", target: tenant.id });

    expect(identity.organizations.get(tenant.id)).toBe("Acme");
    expect(identity.statuses.get(tenant.id)).toBe("active");
    expect([...(identity.groups.get(tenant.id) ?? [])].sort()).toEqual(["tenant-admin", "trader"]);
    expect(identity.calls).toEqual([`ensureOrganization:${tenant.id}`]);
  });

  it("does nothing for a tenant that is not in the database", async () => {
    const { identity, reconcile } = createCore();

    await reconcile.execute({ kind: "tenant", target: "00000000-0000-7000-8000-00000000ffff" });

    expect(identity.calls).toEqual([]);
  });

  it("brings no organization back for a tenant whose members are gone", async () => {
    const { identity, reconcile, store, tenant } = await acme();
    vi.spyOn(store.repositories.memberships, "list").mockResolvedValue([]);

    await reconcile.execute({ kind: "tenant", target: tenant.id });

    expect(identity.calls).toEqual([]);
  });

  it("puts a member in the organization and in the group of the role, the organization first", async () => {
    const { identity, reconcile, tenant } = await acme();

    await reconcile.execute({ kind: "member", target: "user-1" });

    expect(identity.calls).toEqual([`createOrganizationIfMissing:${tenant.id}`, `addMember:${tenant.id}:user-1`, `setRole:${tenant.id}:user-1:trader`]);
    expect(identity.roleOf(tenant.id, "user-1")).toBe("trader");
  });

  it("follows a role change and comes out the same when it runs twice", async () => {
    const { identity, reconcile, useCases, tenant } = await acme();
    await reconcile.execute({ kind: "member", target: "user-1" });
    await useCases.changeMemberRole.execute({ tenantId: tenant.id, userId: "user-1", role: "tenant-admin", caller: caller("founder") });

    await reconcile.execute({ kind: "member", target: "user-1" });
    await reconcile.execute({ kind: "member", target: "user-1" });

    expect(identity.roleOf(tenant.id, "user-1")).toBe("tenant-admin");
    expect([...identity.members]).toEqual([`${tenant.id}:user-1`]);
  });

  it("covers every membership of the user, past the first page", async () => {
    const core = createCore();
    const tenantIds: string[] = [];
    for (let n = 1; n <= 52; n += 1) {
      core.clock.tick();
      const { tenant } = await core.useCases.createTenant.execute({ name: `T${n}`, slug: `t-${n}`, emailVerified: true, caller: caller("founder") });
      tenantIds.push(tenant.id);
    }

    await core.reconcile.execute({ kind: "member", target: "founder" });

    expect(tenantIds.filter((id) => core.identity.roleOf(id, "founder") !== "tenant-admin")).toEqual([]);
    expect(core.identity.calls.filter((call) => call.startsWith("addMember:"))).toHaveLength(52);
  });

  it("follows a role in one organization although another of the user fails, and throws the failure that may pass soonest", async () => {
    const { identity, reconcile, useCases, tenant } = await acme();
    const { tenant: later } = await useCases.createTenant.execute({ name: "Later", slug: "later", emailVerified: true, caller: caller("other") });
    const invite = await useCases.createInvite.execute({ tenantId: later.id, role: "tenant-admin", maxUses: 1, expiresInHours: 24, caller: caller("other") });
    await useCases.acceptInvite.execute({ code: invite.code, caller: caller("user-1") });
    await reconcile.execute({ kind: "member", target: "user-1" });
    await useCases.changeMemberRole.execute({ tenantId: later.id, userId: "user-1", role: "trader", caller: caller("other") });
    const addMember = identity.addMember.bind(identity);
    const failures = new Map<string, Error>([[tenant.id, new IdentityProviderRejected(409, "Renamed")]]);
    vi.spyOn(identity, "addMember").mockImplementation((tenantId, userId) => {
      const failure = failures.get(tenantId);
      return failure ? Promise.reject(failure) : addMember(tenantId, userId);
    });

    await expect(reconcile.execute({ kind: "member", target: "user-1" })).rejects.toMatchObject({ status: 409 });
    expect(identity.roleOf(later.id, "user-1")).toBe("trader");

    failures.set(later.id, new IdentityProviderUnavailable("Busy"));
    await expect(reconcile.execute({ kind: "member", target: "user-1" })).rejects.toBeInstanceOf(IdentityProviderUnavailable);
  });

  it("needs nothing for a user without memberships", async () => {
    const { identity, reconcile } = await acme();

    await reconcile.execute({ kind: "member", target: "stranger" });

    expect(identity.calls).toEqual([]);
  });

  it("throws the provider's failure as it is, for the worker to decide on", async () => {
    const { identity, reconcile, tenant } = await acme();

    identity.available = false;
    await expect(reconcile.execute({ kind: "tenant", target: tenant.id })).rejects.toBeInstanceOf(IdentityProviderUnavailable);

    identity.available = true;
    identity.rejectWith = 403;
    await expect(reconcile.execute({ kind: "member", target: "user-1" })).rejects.toEqual(expect.any(IdentityProviderRejected));
    await expect(reconcile.execute({ kind: "member", target: "user-1" })).rejects.toMatchObject({ status: 403 });
  });
});
