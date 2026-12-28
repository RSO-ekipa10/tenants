import { describe, expect, it } from "vitest";
import type { StoreState } from "../../src/adapters/memory/memory-store.js";
import { ShareJoin } from "../../src/usecases/share-join.js";
import { caller, createCore, storeFailingAtCommit, storeWaitingBeforeTransactions } from "../support/harness.js";
import { shareToken } from "../support/fake-markets.js";
import type { FakeLink } from "../support/fake-markets.js";

const MARKET = "018f3c1e-7a00-7000-8000-0000000000bb";

/** Acme with its founder as admin, and one share link of Acme's market with these settings. */
async function acmeWithLink(link: Partial<FakeLink> = {}) {
  const core = createCore();
  const { tenant } = await core.useCases.createTenant.execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller("founder") });
  core.markets.links.set(shareToken(1), { linkType: "everyone", tenantId: tenant.id, marketId: MARKET, ...link });
  const join = (userId: string, claims: { email?: string | null; emailVerified?: boolean } = {}, token = shareToken(1)) =>
    core.useCases.shareJoin.execute({ token, email: claims.email ?? null, emailVerified: claims.emailVerified ?? false, caller: caller(userId, 9) });
  return { ...core, tenant, join };
}

const joinEvents = (state: StoreState) => state.outbox.filter((row) => row.type === "si.chance.tenants.MemberJoined.v1");
const membershipsOf = (state: StoreState, userId: string) => state.memberships.filter((row) => row.userId === userId);

describe("ShareJoin", () => {
  it("makes the caller a trader of the market's organization, with MemberJoined via the link and a queue item", async () => {
    const { join, store, tenant } = await acmeWithLink();

    await expect(join("ana")).resolves.toEqual({ alias: tenant.id, tenantId: tenant.id, name: "Acme", marketId: MARKET, role: "trader", joined: true });

    const state = store.snapshot();
    expect(membershipsOf(state, "ana")).toEqual([expect.objectContaining({ tenantId: tenant.id, role: "trader" })]);
    const event = joinEvents(state).at(-1)?.payload as { data: unknown; correlationid: string };
    expect(event.data).toMatchObject({ userId: "ana", role: "trader", via: "share_link", marketId: MARKET });
    expect(event.correlationid).toBe("corr-9");
    expect(state.identitySync).toContainEqual(expect.objectContaining({ key: "member/ana" }));
  });

  it("asks markets with the token and the caller's e-mail claims", async () => {
    const { join, markets } = await acmeWithLink();
    await join("ana", { email: "ana@example.com", emailVerified: true });
    expect(markets.requests).toEqual([{ token: shareToken(1), userEmail: "ana@example.com", emailVerified: true }]);
  });

  it("lets a listed, verified address in through a link for chosen profiles, and no one else", async () => {
    const { join, store } = await acmeWithLink({ linkType: "profiles", emails: ["ana@example.com"] });

    await expect(join("ana", { email: "ANA@example.com", emailVerified: true })).resolves.toMatchObject({ joined: true });
    for (const claims of [{ email: "ana@example.com", emailVerified: false }, { email: "bo@example.com", emailVerified: true }, {}]) {
      await expect(join("bo", claims), JSON.stringify(claims)).rejects.toMatchObject({ kind: "forbidden", code: "share_link_not_permitted" });
    }
    expect(membershipsOf(store.snapshot(), "bo")).toEqual([]);
  });

  it("lets a member through a link for members only, and refuses anyone else without writing anything", async () => {
    const { join, store } = await acmeWithLink({ linkType: "members" });
    const before = store.snapshot().outbox.length;

    await expect(join("founder")).resolves.toMatchObject({ role: "tenant-admin", joined: false });
    await expect(join("ana")).rejects.toMatchObject({ kind: "forbidden", code: "share_link_members_only" });
    expect(store.snapshot().outbox).toHaveLength(before);
  });

  it("answers a member with the membership there is, its role untouched, and writes nothing", async () => {
    const { join, store } = await acmeWithLink();
    await join("ana");
    const before = store.snapshot();

    await expect(join("ana")).resolves.toMatchObject({ role: "trader", joined: false });
    await expect(join("founder")).resolves.toMatchObject({ role: "tenant-admin", joined: false });
    expect(store.snapshot().outbox).toHaveLength(before.outbox.length);
  });

  it("answers the same 404 for an unknown token and for a link that names a tenant nobody knows", async () => {
    const { join, markets, logger } = await acmeWithLink();
    markets.links.set(shareToken(2), { linkType: "everyone", tenantId: "018f3c1e-7a00-7000-8000-0000000000ff", marketId: MARKET });

    await expect(join("ana", {}, shareToken(99))).rejects.toMatchObject({ kind: "not_found", code: "share_link_not_found" });
    await expect(join("ana", {}, shareToken(2))).rejects.toMatchObject({ kind: "not_found", code: "share_link_not_found" });
    expect(logger.lines.filter((line) => line.level === "error")).toEqual([expect.objectContaining({ fields: { tenantId: "018f3c1e-7a00-7000-8000-0000000000ff", marketId: MARKET } })]);
  });

  it("answers 503 when markets cannot be asked, changes nothing, and logs the reason but never the token", async () => {
    const { join, markets, logger, store } = await acmeWithLink();
    markets.failWith = { kind: "unavailable", reason: "the circuit to markets is open" };

    await expect(join("ana")).rejects.toMatchObject({ kind: "unavailable", code: "market_service_unavailable" });

    expect(membershipsOf(store.snapshot(), "ana")).toEqual([]);
    expect(logger.lines).toContainEqual(expect.objectContaining({ level: "warn", fields: { reason: "the circuit to markets is open" } }));
    expect(JSON.stringify(logger.lines)).not.toContain(shareToken(1));
  });

  it("puts the blame on the identity provider when it gives no token for markets, and changes nothing", async () => {
    const { join, markets, logger, store } = await acmeWithLink();
    markets.failWith = { kind: "no_service_token", reason: "Keycloak answered 503" };

    await expect(join("ana")).rejects.toMatchObject({ kind: "unavailable", code: "identity_provider_unavailable" });

    expect(membershipsOf(store.snapshot(), "ana")).toEqual([]);
    expect(logger.lines).toContainEqual(expect.objectContaining({ level: "warn", fields: { reason: "Keycloak answered 503" } }));
  });

  it("makes one membership of two joins of the same user at the same moment", async () => {
    const core = await acmeWithLink();
    let release = (): void => undefined;
    const turn = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Both requests find no membership before either transaction runs.
    const racing = new ShareJoin({ ...core.deps, store: storeWaitingBeforeTransactions(core.store, turn) }, core.markets, core.flags);
    const both = Promise.all(
      [1, 2].map((request) => racing.execute({ token: shareToken(1), email: null, emailVerified: false, caller: caller("ana", request) })),
    );
    release();

    const answers = await both;

    expect(answers.map((answer) => answer.joined).sort()).toEqual([false, true]);
    expect(membershipsOf(core.store.snapshot(), "ana")).toHaveLength(1);
    expect(joinEvents(core.store.snapshot()).filter((row) => row.aggregateId === "ana")).toHaveLength(1);
  });

  it("refuses a join that a suspension overtook between its first check and its transaction", async () => {
    const core = await acmeWithLink();
    let release = (): void => undefined;
    const turn = new Promise<void>((resolve) => (release = resolve));
    const overtaken = new ShareJoin({ ...core.deps, store: storeWaitingBeforeTransactions(core.store, turn) }, core.markets, core.flags);

    const pending = overtaken.execute({ token: shareToken(1), email: null, emailVerified: false, caller: caller("ana") });
    await new Promise((resolve) => setImmediate(resolve));
    await core.useCases.suspendTenant.execute({ tenantId: core.tenant.id, reason: "Spam", caller: caller("platform-1") });
    const before = core.store.snapshot();
    release();

    await expect(pending).rejects.toMatchObject({ kind: "forbidden", code: "tenant_suspended" });
    expect(core.store.snapshot()).toEqual(before);
  });

  it("fails as the store fails when it is no repeat, with nothing written", async () => {
    const core = await acmeWithLink();
    const failing = new ShareJoin({ ...core.deps, store: storeFailingAtCommit(core.store) }, core.markets, core.flags);

    await expect(failing.execute({ token: shareToken(1), email: null, emailVerified: false, caller: caller("ana") })).rejects.toThrow("database is down");
    expect(membershipsOf(core.store.snapshot(), "ana")).toEqual([]);
  });
});

describe("ShareJoin where the organization does not use share links yet", () => {
  const notEnabled = { kind: "forbidden", code: "share_links_not_enabled", message: "This organization does not use share links yet" };

  /** As above, with the flag off for everybody. */
  async function acmeWithoutShareLinks(link: Partial<FakeLink> = {}) {
    const core = await acmeWithLink(link);
    core.flags.turn("share-links", "off");
    return core;
  }

  it("refuses whoever would join, asks markets once and writes nothing", async () => {
    const { join, store, markets, logger } = await acmeWithoutShareLinks();
    const before = store.snapshot();

    await expect(join("ana")).rejects.toMatchObject(notEnabled);

    expect(store.snapshot()).toEqual(before);
    expect(markets.requests).toHaveLength(1);
    expect(logger.lines).toEqual([]);
  });

  it("asks about the organization of the link and the user of the token", async () => {
    const { join, flags, tenant } = await acmeWithoutShareLinks();
    await join("ana").catch(() => undefined);
    expect(flags.asked).toEqual([{ flag: "share-links", tenantId: tenant.id, userId: "ana" }]);
  });

  it("lets people into the organization that has them, and into no other", async () => {
    const { join, flags, tenant, useCases, markets, store } = await acmeWithLink();
    const { tenant: globex } = await useCases.createTenant.execute({ name: "Globex", slug: "globex", emailVerified: true, caller: caller("hank") });
    markets.links.set(shareToken(2), { linkType: "everyone", tenantId: globex.id, marketId: MARKET });
    flags.turn("share-links", "off", globex.id);

    await expect(join("ana")).resolves.toMatchObject({ tenantId: tenant.id, joined: true });
    await expect(join("ana", {}, shareToken(2))).rejects.toMatchObject(notEnabled);
    expect(membershipsOf(store.snapshot(), "ana")).toEqual([expect.objectContaining({ tenantId: tenant.id })]);
  });

  it("still gives a member the membership back, also one who came through a link before", async () => {
    const { join, flags, store } = await acmeWithLink();
    await join("ana");
    flags.turn("share-links", "off");
    const before = store.snapshot();

    await expect(join("ana")).resolves.toMatchObject({ role: "trader", joined: false });
    await expect(join("founder")).resolves.toMatchObject({ role: "tenant-admin", joined: false });
    expect(store.snapshot()).toEqual(before);
  });

  it.each<[string, Partial<FakeLink>]>([
    ["share_link_members_only", { linkType: "members" }],
    ["share_link_not_permitted", { linkType: "profiles", emails: ["bo@example.com"] }],
  ])("comes after %s, which would stay true with the flag on", async (code, link) => {
    const { join, flags } = await acmeWithoutShareLinks(link);
    await expect(join("ana")).rejects.toMatchObject({ kind: "forbidden", code });
    expect(flags.asked).toEqual([]);
  });

  it("comes after tenant_suspended, and after a link nobody knows", async () => {
    const { join, tenant, useCases } = await acmeWithoutShareLinks();
    await useCases.suspendTenant.execute({ tenantId: tenant.id, reason: "Spam", caller: caller("platform-1") });

    await expect(join("ana")).rejects.toMatchObject({ kind: "forbidden", code: "tenant_suspended" });
    await expect(join("ana", {}, shareToken(99))).rejects.toMatchObject({ kind: "not_found", code: "share_link_not_found" });
  });
});
