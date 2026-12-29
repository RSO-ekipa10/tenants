import { Writable } from "node:stream";
import type { JWTVerifyGetKey } from "jose";
import { IdentitySyncWorker } from "../../src/adapters/identity-sync/worker.js";
import { FakeIdentityProvider } from "../../src/adapters/memory/fake-identity-provider.js";
import { MemoryEventPublisher } from "../../src/adapters/memory/memory-publisher.js";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import { OutboxRelay } from "../../src/adapters/outbox/relay.js";
import { newTenant } from "../../src/domain/tenant.js";
import type { Tenant } from "../../src/domain/tenant.js";
import { createLogger } from "../../src/logger.js";
import { AcceptInvite } from "../../src/usecases/accept-invite.js";
import { ChangeMemberRole } from "../../src/usecases/change-member-role.js";
import { CreateInvite } from "../../src/usecases/create-invite.js";
import { CreateTenant } from "../../src/usecases/create-tenant.js";
import type { TenantCreationLimits } from "../../src/usecases/create-tenant.js";
import type { FlagName } from "../../src/usecases/flags.js";
import { GetMe } from "../../src/usecases/get-me.js";
import { ListInvites } from "../../src/usecases/list-invites.js";
import { ListMembers } from "../../src/usecases/list-members.js";
import { ListMyOrganizations } from "../../src/usecases/list-my-organizations.js";
import { ListTenants } from "../../src/usecases/list-tenants.js";
import { RevokeInvite } from "../../src/usecases/revoke-invite.js";
import { ShareJoin } from "../../src/usecases/share-join.js";
import { ReactivateTenant, SuspendTenant } from "../../src/usecases/tenant-status.js";
import type { Caller, Clock, FeatureFlags, FlagSubject, IdGenerator, IdentitySyncQueue, Logger, Store, UseCaseDeps } from "../../src/usecases/ports.js";
import { ReconcileIdentity } from "../../src/usecases/reconcile-identity.js";
import { buildApp } from "../../src/web/app.js";
import type { WebDeps } from "../../src/web/app.js";
import { AUDIENCE, ISSUER, createTestKeys } from "./tokens.js";
import { FakeMarkets } from "./fake-markets.js";

const HOUR_MS = 3_600_000;

/** A clock that moves only when the test says so. */
export class TestClock implements Clock {
  constructor(private current = new Date("2026-11-01T10:00:00.000Z")) {}

  now(): Date {
    return new Date(this.current);
  }

  advanceMs(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }

  advanceHours(hours: number): void {
    this.advanceMs(hours * HOUR_MS);
  }

  /** One millisecond on, so rows written one after the other sort in a known order. */
  tick(): void {
    this.advanceMs(1);
  }
}

/** Valid UUIDs that count up (...0001, ...0002), and invite codes that do the same. */
export class SequentialIds implements IdGenerator {
  private ids = 0;
  private codes = 0;

  newId(): string {
    return `00000000-0000-7000-8000-${String(++this.ids).padStart(12, "0")}`;
  }

  newInviteCode(): string {
    return `invite-code-${String(++this.codes).padStart(8, "0")}`;
  }
}

export class RecordingLogger implements Logger {
  readonly lines: { level: "info" | "warn" | "error"; fields: object; message: string | undefined }[] = [];

  info(fields: object, message?: string): void {
    this.lines.push({ level: "info", fields, message });
  }

  warn(fields: object, message?: string): void {
    this.lines.push({ level: "warn", fields, message });
  }

  error(fields: object, message?: string): void {
    this.lines.push({ level: "error", fields, message });
  }
}

/** The feature flags, on until a test turns one off, for everybody or for one organization. */
export class TestFlags implements FeatureFlags {
  /** Whom each question was about. */
  readonly asked: (FlagSubject & { flag: FlagName })[] = [];
  private readonly off = new Set<string>();

  turn(flag: FlagName, state: "on" | "off", tenantId = "everybody"): void {
    if (state === "off") this.off.add(`${flag} ${tenantId}`);
    else this.off.delete(`${flag} ${tenantId}`);
  }

  isOn(flag: FlagName, { tenantId, userId }: FlagSubject): Promise<boolean> {
    this.asked.push({ flag, tenantId, userId });
    return Promise.resolve(!this.off.has(`${flag} everybody`) && !this.off.has(`${flag} ${tenantId}`));
  }
}

/** The store's identity-sync queue, for the wrappers below that change only its transactions. */
export const queueOf = (store: MemoryStore): IdentitySyncQueue => ({
  claimIdentitySync: (limit, leaseUntil, now) => store.claimIdentitySync(limit, leaseUntil, now),
  completeIdentitySync: (claim) => store.completeIdentitySync(claim),
  failIdentitySync: (claim, error, retryAt) => store.failIdentitySync(claim, error, retryAt),
  requeueIdentitySync: (item, now) => store.requeueIdentitySync(item, now),
  isIdentitySyncPending: (key) => store.isIdentitySyncPending(key),
  queueRoutineChecks: (since, now, spreadMs) => store.queueRoutineChecks(since, now, spreadMs),
});

/** The work of every transaction runs, then the commit fails: the store's own rollback is what gets tested. */
export function storeFailingAtCommit(store: MemoryStore, message = "database is down"): Store {
  return {
    ...queueOf(store),
    repositories: store.repositories,
    transaction: (work) =>
      store.transaction(async (repositories) => {
        await work(repositories);
        throw new Error(message);
      }),
    ping: () => store.ping(),
  };
}

/** Transactions start only once `turn` resolves, like a request queued behind another one's row lock. */
export function storeWaitingBeforeTransactions(store: MemoryStore, turn: Promise<void>): Store {
  return {
    ...queueOf(store),
    repositories: store.repositories,
    transaction: async (work) => {
      await turn;
      return store.transaction(work);
    },
    ping: () => store.ping(),
  };
}

/**
 * A tenant row alone, without its creator's membership, events or queue items: for tests about something other than
 * creating a tenant, whose assertions then see only their own rows.
 */
export async function insertBareTenant(core: { store: Store; clock: Clock; ids: IdGenerator }, slug = "acme"): Promise<Tenant> {
  const tenant = newTenant({ id: core.ids.newId(), name: slug.toUpperCase(), slug, createdBy: "admin-1", now: core.clock.now() });
  await core.store.transaction((repositories) => repositories.tenants.insert(tenant));
  return tenant;
}

/** Far above what any test creates; the tests of the limits set their own. */
export const TEST_LIMITS: TenantCreationLimits = { perUserMax: 100, perHourMax: 10_000, open: true };

/** Invites per organization and hour, as in production. */
export const TEST_INVITES = 100;
/** Role changes per organization and day, as in production. */
export const TEST_ROLE_CHANGES = 100;

export const caller = (userId = "admin-1", request = 1): Caller => ({
  userId,
  correlationId: `corr-${request}`,
  causationId: `req-${request}`,
});

/**
 * The use cases over in-memory adapters, with the clock, ids and logger the tests can look into. The identity-sync
 * worker is not started: a test runs `identitySync.runOnce()` when it wants the fake provider to catch up.
 */
export function createCore(limits: TenantCreationLimits = TEST_LIMITS) {
  const store = new MemoryStore();
  const clock = new TestClock();
  const ids = new SequentialIds();
  const logger = new RecordingLogger();
  const deps: UseCaseDeps = { store, clock, ids, logger };
  const identity = new FakeIdentityProvider();
  const reconcile = new ReconcileIdentity({ store, identity });
  const identitySync = new IdentitySyncWorker({ queue: store, reconcile, clock, logger, pollMs: 1000 });
  const markets = new FakeMarkets();
  const flags = new TestFlags();
  const useCases = {
    createTenant: new CreateTenant(deps, limits),
    listTenants: new ListTenants(store),
    suspendTenant: new SuspendTenant(deps),
    reactivateTenant: new ReactivateTenant(deps),
    getMe: new GetMe(store),
    listMyOrganizations: new ListMyOrganizations(store),
    createInvite: new CreateInvite(deps, TEST_INVITES),
    listInvites: new ListInvites(deps),
    revokeInvite: new RevokeInvite(deps),
    acceptInvite: new AcceptInvite(deps),
    listMembers: new ListMembers(store),
    changeMemberRole: new ChangeMemberRole(deps, TEST_ROLE_CHANGES),
    shareJoin: new ShareJoin(deps, markets, flags),
  };
  return { store, clock, ids, logger, deps, useCases, identity, reconcile, identitySync, markets, flags };
}

/** For the tests of anything else: on a busy machine the test itself makes the event loop lag. */
export const NEVER_BUSY = { maxEventLoopDelayMs: Number.POSITIVE_INFINITY };

/**
 * The whole application over the core above, with real token checks against a local key; its log lines are kept. The
 * relay is not started: a test drains the outbox into `publisher` with `relay.runOnce()` when it wants to.
 * `failKeys(error)` makes the key lookup fail with that error, as a remote key set would, until `failKeys(null)`;
 * `setDraining(true)` is what the shutdown does to readiness. Metrics and traces are made only by what `options` brings.
 */
export async function createHarness(
  limits: TenantCreationLimits = TEST_LIMITS,
  options: Pick<WebDeps, "metrics" | "tracing" | "tenantCreation" | "load"> = {},
  logLevel = "info",
) {
  const core = createCore(limits);
  const keys = await createTestKeys();
  let keyFailure: unknown = null;
  let draining = false;
  const setDraining = (value: boolean): void => {
    draining = value;
  };
  const failKeys = (error: unknown): void => {
    keyFailure = error;
  };
  const getKey: JWTVerifyGetKey = (header, token) =>
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- on purpose: a broken resolver may reject with anything
    keyFailure === null ? keys.getKey(header, token) : Promise.reject(keyFailure);
  const logLines: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      logLines.push(chunk.toString("utf8"));
      callback();
    },
  });
  const app = buildApp({
    logger: createLogger(logLevel, "test", sink),
    useCases: core.useCases,
    auth: { issuer: ISSUER, audience: AUDIENCE, getKey, rolesClaim: "realm_access.roles", tenantClaim: "organization" },
    health: { ping: () => core.store.ping(), isDraining: () => draining },
    ...options,
    load: { ...NEVER_BUSY, ...options.load },
  });
  await app.ready();
  const publisher = new MemoryEventPublisher();
  const relay = new OutboxRelay({ store: core.store, publisher, clock: core.clock, logger: core.logger, pollMs: 10 });

  /** The Authorization header of a token with these claims. */
  const bearer = async (options?: Parameters<typeof keys.sign>[0]) => ({ authorization: `Bearer ${await keys.sign(options)}` });

  return { ...core, app, keys, failKeys, setDraining, bearer, logLines, publisher, relay };
}
