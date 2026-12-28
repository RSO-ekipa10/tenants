import { describe, expect, it } from "vitest";
import { DomainError } from "../src/domain/errors.js";
import { eventType, memberJoinedEvent, memberRoleChangedEvent, natsSubject, tenantCreatedEvent, tenantReactivatedEvent, tenantSuspendedEvent } from "../src/domain/events.js";
import { assertInviteUsable, hashInviteCode, newInvite } from "../src/domain/invite.js";
import { assertAdminRemains, newMembership } from "../src/domain/membership.js";
import { isRole, parseRole, ROLES } from "../src/domain/role.js";
import { newTenant, reactivateTenant, suspendTenant, validateName, validateReason, validateSlug } from "../src/domain/tenant.js";

const NOW = new Date("2026-11-01T10:00:00.000Z");

/** The domain error a call throws, so its code and field can be checked. */
function violation(work: () => unknown): DomainError {
  try {
    work();
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error("expected a DomainError");
}

describe("slug", () => {
  it.each(["abc", "acme-traders", "a1b", "0-0", "team-42", "x".repeat(40)])("accepts %j", (slug) => {
    expect(validateSlug(slug)).toBe(slug);
  });

  it.each(["", "ab", "x".repeat(41), "-acme", "acme-", "Acme", "acme traders", "acme_traders", "šola", "a--"])("refuses %j", (slug) => {
    expect(violation(() => validateSlug(slug))).toMatchObject({ code: "invalid_slug", field: "slug" });
  });
});

describe("name", () => {
  it("drops surrounding whitespace of any kind", () => {
    expect(validateName("  Acme  ")).toBe("Acme");
    expect(validateName("\t Acme Traders \n")).toBe("Acme Traders");
  });

  it("takes 1 to 100 characters", () => {
    expect(validateName("x".repeat(100))).toHaveLength(100);
    expect(violation(() => validateName("x".repeat(101)))).toMatchObject({ code: "invalid_name", field: "name" });
    expect(violation(() => validateName(" \t "))).toMatchObject({ code: "invalid_name" });
  });

  it("keeps letters and symbols beyond ASCII, a surrogate pair included", () => {
    expect(validateName("Čebelarstvo Žnidaršič – Ptuj 🐝")).toBe("Čebelarstvo Žnidaršič – Ptuj 🐝");
    expect(validateName("\ud83d\udc1d Hive")).toBe("🐝 Hive");
  });

  it.each([
    ["NUL", "Acme\u0000"],
    ["a tab inside", "Acme\tTraders"],
    ["a line break inside", "Acme\nTraders"],
    ["DEL", "Acme\u007f"],
    ["a C1 control", "Acme\u0085Traders"],
    ["the first half of a surrogate pair alone", "Acme \ud83d"],
    ["the second half alone", "\udc1d Acme"],
    ["two halves the wrong way round", "Acme \udc1d\ud83d"],
  ])("refuses a name with %s", (_case, name) => {
    expect(violation(() => validateName(name))).toMatchObject({ code: "invalid_name", field: "name" });
  });
});

describe("tenant", () => {
  it("starts active, with a checked name and slug", () => {
    expect(newTenant({ id: "t-1", name: " Acme ", slug: "acme", createdBy: "admin", now: NOW })).toEqual({
      id: "t-1",
      name: "Acme",
      slug: "acme",
      status: "active",
      createdBy: "admin",
      createdAt: NOW,
      statusVersion: 0,
      suspendedAt: null,
      suspendedReason: null,
    });
  });

  it("suspends with a reason and reactivates, counting each change, and does nothing in the state it is in", () => {
    const active = newTenant({ id: "t-1", name: "Acme", slug: "acme", createdBy: "admin", now: NOW });
    const later = new Date(NOW.getTime() + 60_000);

    const suspended = suspendTenant(active, "  Spam  ", later);
    expect(suspended).toMatchObject({ status: "suspended", statusVersion: 1, suspendedAt: later, suspendedReason: "Spam" });
    if (suspended === null) throw new Error("not suspended");
    expect(suspendTenant(suspended, "Again", later)).toBeNull();

    const reactivated = reactivateTenant(suspended);
    expect(reactivated).toMatchObject({ status: "active", statusVersion: 2, suspendedAt: null, suspendedReason: null });
    expect(reactivateTenant(active)).toBeNull();
  });

  it("refuses a reason that is empty, too long or holds a control character", () => {
    const active = newTenant({ id: "t-1", name: "Acme", slug: "acme", createdBy: "admin", now: NOW });
    expect(validateReason("x".repeat(500))).toHaveLength(500);
    for (const reason of ["  ", "x".repeat(501), "two\nlines"]) {
      expect(() => suspendTenant(active, reason, NOW)).toThrow(expect.objectContaining({ code: "invalid_reason", field: "reason" }));
    }
  });

  it("puts the status version and the reason into the status events", () => {
    const suspended = suspendTenant(newTenant({ id: "t-1", name: "Acme", slug: "acme", createdBy: "admin", now: NOW }), "Spam", NOW);
    if (suspended === null) throw new Error("not suspended");
    const ctx = { eventId: "e-1", now: NOW, correlationId: "c", causationId: "r" };

    expect(tenantSuspendedEvent(suspended, ctx)).toMatchObject({
      type: "si.chance.tenants.TenantSuspended.v1",
      subject: "tenant/t-1",
      tenantid: "t-1",
      data: { tenantId: "t-1", reason: "Spam", statusVersion: 1, suspendedAt: NOW.toISOString() },
    });
    const reactivated = reactivateTenant(suspended);
    if (reactivated === null) throw new Error("not reactivated");
    expect(tenantReactivatedEvent(reactivated, ctx).data).toEqual({ tenantId: "t-1", statusVersion: 2, reactivatedAt: NOW.toISOString() });
    expect(natsSubject("TenantSuspended", "t-1")).toBe("chance.tenants.TenantSuspended.t-1");
  });
});

describe("role", () => {
  it("is trader or tenant-admin, never platform-admin", () => {
    expect(ROLES.every(isRole)).toBe(true);
    for (const other of ["platform-admin", "admin", "", undefined, 1]) expect(isRole(other)).toBe(false);
  });

  it("names the field of a role it refuses", () => {
    expect(parseRole("trader")).toBe("trader");
    expect(violation(() => parseRole("platform-admin", "body.role"))).toMatchObject({ code: "invalid_role", field: "body.role" });
  });
});

describe("invite", () => {
  const invite = (overrides: Partial<Parameters<typeof newInvite>[0]> = {}) =>
    newInvite({ id: "i-1", code: "plain-code-0000001", tenantId: "t-1", role: "trader", maxUses: 2, expiresInHours: 24, createdBy: "admin", now: NOW, ...overrides });

  it("keeps the SHA-256 of the code and never the code", () => {
    const made = invite();
    expect(made.codeHash).toBe(hashInviteCode("plain-code-0000001"));
    expect(JSON.stringify(made)).not.toContain("plain-code-0000001");
    // SHA-256 of "abc" from FIPS 180-2.
    expect(hashInviteCode("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("starts unused and expires after the given hours", () => {
    expect(invite()).toMatchObject({ uses: 0, maxUses: 2, createdAt: NOW, expiresAt: new Date("2026-11-02T10:00:00.000Z") });
  });

  it("can be used up to the instant it expires, not at it", () => {
    const made = invite();
    expect(() => assertInviteUsable(made, new Date(made.expiresAt.getTime() - 1))).not.toThrow();
    expect(violation(() => assertInviteUsable(made, made.expiresAt))).toMatchObject({ code: "invite_expired" });
  });

  it("can be used until its uses are spent", () => {
    expect(() => assertInviteUsable({ ...invite(), uses: 1 }, NOW)).not.toThrow();
    expect(violation(() => assertInviteUsable({ ...invite(), uses: 2 }, NOW))).toMatchObject({ code: "invite_used_up" });
  });

  it.each([
    ["maxUses", 0],
    ["maxUses", 101],
    ["maxUses", 1.5],
    ["expiresInHours", 0],
    ["expiresInHours", 721],
    ["expiresInHours", 0.5],
  ] as const)("refuses %s %s", (field, value) => {
    expect(violation(() => invite({ [field]: value }))).toMatchObject({ code: "invalid_limit", field });
  });
});

describe("membership", () => {
  it("joins and is updated at the same instant", () => {
    expect(newMembership({ tenantId: "t-1", userId: "u-1", role: "trader", now: NOW })).toEqual({
      tenantId: "t-1",
      userId: "u-1",
      role: "trader",
      joinedAt: NOW,
      updatedAt: NOW,
    });
  });
});

describe("last admin rule", () => {
  it("keeps the role of a tenant's only admin", () => {
    const error = violation(() => assertAdminRemains("tenant-admin", "trader", 1));
    expect(error).toMatchObject({ code: "last_admin", field: "role" });
  });

  it.each([
    ["an admin while another one stays", "tenant-admin", "trader", 2],
    ["a trader who becomes the first admin", "trader", "tenant-admin", 0],
    ["the only admin who stays admin", "tenant-admin", "tenant-admin", 1],
    ["a trader who stays trader", "trader", "trader", 1],
  ] as const)("lets through %s", (_, from, to, admins) => {
    expect(() => assertAdminRemains(from, to, admins)).not.toThrow();
  });
});

describe("integration events", () => {
  const ctx = { eventId: "00000000-0000-7000-8000-000000000001", now: NOW, correlationId: "corr-1", causationId: "req-1" };

  it("writes TenantCreated as a complete CloudEvent", () => {
    expect(tenantCreatedEvent({ id: "t-1", name: "Acme", slug: "acme", createdAt: NOW }, ctx)).toEqual({
      specversion: "1.0",
      id: ctx.eventId,
      source: "/chance/tenants",
      type: "si.chance.tenants.TenantCreated.v1",
      subject: "tenant/t-1",
      time: "2026-11-01T10:00:00.000Z",
      datacontenttype: "application/json",
      tenantid: "t-1",
      correlationid: "corr-1",
      causationid: "req-1",
      data: { tenantId: "t-1", name: "Acme", slug: "acme", createdAt: "2026-11-01T10:00:00.000Z" },
    });
  });

  it("writes MemberJoined with ids, the role and how the user joined, never a name or an address", () => {
    const membership = { tenantId: "t-1", userId: "u-1", role: "tenant-admin", joinedAt: NOW } as const;
    const event = memberJoinedEvent(membership, ctx, { via: "invite" });
    expect(event).toMatchObject({ type: "si.chance.tenants.MemberJoined.v1", subject: "member/u-1", tenantid: "t-1" });
    expect(event.data).toEqual({ tenantId: "t-1", userId: "u-1", role: "tenant-admin", joinedAt: "2026-11-01T10:00:00.000Z", via: "invite" });

    const shared = memberJoinedEvent(membership, ctx, { via: "share_link", marketId: "m-1" });
    expect(shared.data).toMatchObject({ via: "share_link", marketId: "m-1" });
  });

  it("writes MemberRoleChanged with both roles and who changed them", () => {
    const change = { tenantId: "t-1", userId: "u-1", oldRole: "trader", newRole: "tenant-admin", changedBy: "admin-1", changedAt: NOW } as const;
    const event = memberRoleChangedEvent({ ...change, extra: "not in the event" } as typeof change, ctx);
    expect(event).toMatchObject({ type: "si.chance.tenants.MemberRoleChanged.v1", subject: "member/u-1", tenantid: "t-1" });
    expect(event.data).toEqual({ ...change, changedAt: "2026-11-01T10:00:00.000Z" });
  });

  it("names types and NATS subjects", () => {
    expect(eventType("MemberJoined")).toBe("si.chance.tenants.MemberJoined.v1");
    expect(natsSubject("TenantCreated", "t-1")).toBe("chance.tenants.TenantCreated.t-1");
  });
});
