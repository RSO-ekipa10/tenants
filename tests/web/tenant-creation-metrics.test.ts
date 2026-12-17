import { Registry } from "prom-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CREATION_REFUSALS, createTenantCreationCounters } from "../../src/adapters/metrics/tenant-creation.js";
import type { TenantCreationLimits } from "../../src/usecases/create-tenant.js";
import { TEST_LIMITS, createHarness } from "../support/harness.js";
import { scraped } from "../support/metrics.js";
import type { TokenOptions } from "../support/tokens.js";

// The counters of created tenants and refusals, fed by POST /v1/tenants of the whole application.

type Harness = Awaited<ReturnType<typeof createHarness>>;

let h: Harness;
let registry: Registry;

async function applicationWith(limits: TenantCreationLimits = TEST_LIMITS): Promise<void> {
  registry = new Registry();
  h = await createHarness(limits, { tenantCreation: createTenantCreationCounters(registry) });
}

const VERIFIED: TokenOptions = { claims: { email_verified: true } };

/** POST /v1/tenants as `sub`; the status of the answer. */
async function create(sub: string, slug: string, token: TokenOptions = VERIFIED): Promise<number> {
  const response = await h.app.inject({ method: "POST", url: "/v1/tenants", headers: await h.bearer({ ...token, sub }), payload: { name: slug, slug } });
  return response.statusCode;
}

const created = async (): Promise<number | undefined> => (await scraped(registry, "tenants_created_total"))[0]?.value;

/** The refusals counted so far, the reasons at 0 left out. */
async function refusals(): Promise<Record<string, number>> {
  const series = await scraped(registry, "tenant_creation_refused_total");
  return Object.fromEntries(series.filter((sample) => sample.value > 0).map((sample) => [sample.labels["reason"], sample.value]));
}

describe("tenants_created_total and tenant_creation_refused_total", () => {
  afterEach(async () => {
    await h.app.close();
  });

  it("start at 0, the refusals with every reason", async () => {
    await applicationWith();

    expect(await created()).toBe(0);
    const series = await scraped(registry, "tenant_creation_refused_total");
    expect(series.map((sample) => sample.labels["reason"])).toEqual([...CREATION_REFUSALS]);
    expect(series.map((sample) => sample.value)).toEqual([0, 0, 0, 0, 0]);
  });

  it("count a created tenant, and nothing as refused", async () => {
    await applicationWith();

    expect(await create("ana", "acme")).toBe(201);
    expect(await create("bor", "globex")).toBe(201);

    expect(await created()).toBe(2);
    expect(await refusals()).toEqual({});
  });

  it("count a creator whose address is not verified", async () => {
    await applicationWith();

    expect(await create("ana", "acme", {})).toBe(403);

    expect(await refusals()).toEqual({ email_not_verified: 1 });
    expect(await created()).toBe(0);
  });

  it("count an attempt while creation is paused", async () => {
    await applicationWith({ ...TEST_LIMITS, open: false });

    expect(await create("ana", "acme")).toBe(503);

    expect(await refusals()).toEqual({ tenant_creation_paused: 1 });
  });

  it("count an attempt over the hour's cap", async () => {
    await applicationWith({ ...TEST_LIMITS, perHourMax: 1 });
    await create("ana", "acme");

    expect(await create("bor", "globex")).toBe(429);

    expect(await refusals()).toEqual({ tenant_creation_busy: 1 });
    expect(await created()).toBe(1);
  });

  it("count a user at the limit of tenants", async () => {
    await applicationWith({ ...TEST_LIMITS, perUserMax: 1 });
    await create("ana", "acme");

    expect(await create("ana", "second")).toBe(409);
    expect(await create("ana", "third")).toBe(409);

    expect(await refusals()).toEqual({ tenant_limit_reached: 2 });
  });

  it("count a slug that is taken or reserved", async () => {
    await applicationWith();
    await create("ana", "acme");

    expect(await create("bor", "acme")).toBe(409);
    expect(await create("bor", "admin")).toBe(409);

    expect(await refusals()).toEqual({ slug_taken: 2 });
    expect(await created()).toBe(1);
  });

  it("leave out what never reached the use case or is no refusal: no token, a body the schema turns away", async () => {
    await applicationWith();

    expect((await h.app.inject({ method: "POST", url: "/v1/tenants", payload: { name: "Acme", slug: "acme" } })).statusCode).toBe(401);
    expect(await create("ana", "Not A Slug")).toBe(400);

    expect(await created()).toBe(0);
    expect(await refusals()).toEqual({});
  });

  it("count a failure of the service itself as neither: the 500 is in the request metrics", async () => {
    await applicationWith();
    vi.spyOn(h.useCases.createTenant, "execute").mockRejectedValue(new Error("the database is down"));

    expect(await create("ana", "acme")).toBe(500);

    expect(await created()).toBe(0);
    expect(await refusals()).toEqual({});
  });
});

describe("createTenantCreationCounters", () => {
  it("counts only the codes it knows, so no other text becomes a label", async () => {
    const own = new Registry();
    const counters = createTenantCreationCounters(own);

    counters.refused("slug_taken");
    counters.refused("validation_failed");
    counters.refused('made up" } 1');

    const series = await scraped(own, "tenant_creation_refused_total");
    expect(series.map((sample) => sample.labels["reason"])).toEqual([...CREATION_REFUSALS]);
    expect(series.find((sample) => sample.labels["reason"] === "slug_taken")?.value).toBe(1);
    expect(series.reduce((sum, sample) => sum + sample.value, 0)).toBe(1);
  });
});
