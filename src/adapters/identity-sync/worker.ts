import { IdentityProviderRejected, IdentityProviderUnavailable, IdentityUserGone } from "../../usecases/errors.js";
import type { Clock, IdentitySyncItem, IdentitySyncQueue, Logger } from "../../usecases/ports.js";

/** What the worker runs for an item; ReconcileIdentity is the real one. */
export interface ItemReconciler {
  execute(item: IdentitySyncItem): Promise<void>;
}

/** Items claimed per poll: each takes a few provider calls with a timeout, so a batch fits well inside the lease. */
export const DEFAULT_BATCH_SIZE = 5;
/** How often everything is checked, whether it changed or not, and over how long the checks of one day are spread. */
export const CHECK_EVERY_MS = 24 * 3_600_000;
export const DEFAULT_CHECK_SPREAD_MS = 6 * 3_600_000;
/** The least time between two questions to the database whether that is due. */
const CHECK_ASK_EVERY_MS = 60_000;
/** How long a claimed item stays this worker's. */
export const DEFAULT_LEASE_MS = 120_000;

export interface IdentitySyncWorkerOptions {
  queue: IdentitySyncQueue;
  reconcile: ItemReconciler;
  clock: Clock;
  logger: Logger;
  /** The pause between polls while the queue has nothing due. */
  pollMs: number;
  batchSize?: number;
  leaseMs?: number;
  /** The wait after an item's first failure while the provider is unavailable; it doubles with each further one. */
  retryInitialMs?: number;
  /** The longest of those waits. */
  retryMaxMs?: number;
  /** The wait after the provider refused an item: only a fix helps, so it is long and does not grow. */
  rejectedRetryMs?: number;
  checkSpreadMs?: number;
}

export interface RunResult {
  claimed: number;
  /** Reconciled and taken off the queue (or left for a newer version, or queued again after a lost lease). */
  done: number;
  /** Put back for a later attempt. */
  failed: number;
}

/**
 * The loop that makes the identity provider follow the database (ADR-054). Each poll claims the due items, runs the
 * reconciler for each and completes it; a failure puts the item back with a backoff: doubling for an unavailable
 * provider (a warning), long and fixed for a provider that refused (an error with the status), so a missing permission
 * does not keep the provider busy. A user whose account is gone is no fault: the item is finished, and the daily check
 * asks again.
 *
 * The claim leases the items, so two instances never work on one, and the items of a crashed instance come back when
 * the lease ends. The lease has to outlast a batch; the worker also starts no further item of a batch once the lease
 * has passed, since another instance may have it by then. Doing an item twice is harmless, as every provider call is
 * idempotent, but not at the same time: a worker that is still at it after its lease may write what it read long ago
 * over the newer rows of the one that took over. The lease token tells it so when it ends, and it queues the key once more.
 *
 * A provider that was changed from outside, or restored from a backup, is behind although nothing is queued. So once a
 * day one of the instances queues everything, spread over hours and behind every change.
 */
export class IdentitySyncWorker {
  private readonly batchSize: number;
  private readonly leaseMs: number;
  private readonly retryInitialMs: number;
  private readonly retryMaxMs: number;
  private readonly rejectedRetryMs: number;
  private readonly checkSpreadMs: number;
  private lastAskedMs: number | null = null;
  /** When a person was last called for a refused key. */
  private readonly calledMs = new Map<string, number>();
  private loop: Promise<void> | null = null;
  private stopping = false;
  private wakeUp: (() => void) | null = null;

  constructor(private readonly options: IdentitySyncWorkerOptions) {
    this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.retryInitialMs = options.retryInitialMs ?? 1000;
    this.retryMaxMs = options.retryMaxMs ?? 300_000;
    this.rejectedRetryMs = options.rejectedRetryMs ?? 300_000;
    this.checkSpreadMs = options.checkSpreadMs ?? DEFAULT_CHECK_SPREAD_MS;
  }

  /** Queues the daily check of everything when the last one, by any instance, is a day old; returns how many items. */
  async checkAllIfDue(): Promise<number> {
    const { queue, clock, logger } = this.options;
    const now = clock.now();
    if (this.lastAskedMs !== null && now.getTime() - this.lastAskedMs < CHECK_ASK_EVERY_MS) return 0;
    this.lastAskedMs = now.getTime();
    const queued = await queue.queueRoutineChecks(new Date(now.getTime() - CHECK_EVERY_MS), now, this.checkSpreadMs);
    if (queued > 0) logger.info({ queued }, "Queued the daily check of the identity provider");
    return queued;
  }

  /** One poll: claims a batch and works through it item by item. */
  async runOnce(): Promise<RunResult> {
    const { queue, reconcile, clock, logger } = this.options;
    const now = clock.now();
    const leaseEnd = now.getTime() + this.leaseMs;
    const items = await queue.claimIdentitySync(this.batchSize, new Date(leaseEnd), now);
    const result: RunResult = { claimed: items.length, done: 0, failed: 0 };
    for (const item of items) {
      // On shutdown the rest of the batch is left: its lease ends and it is due again.
      if (this.stopping) break;
      if (clock.now().getTime() >= leaseEnd) {
        logger.warn({ left: items.length - result.done - result.failed }, "The batch's lease has run out; its other items wait for the next claim");
        break;
      }
      try {
        await reconcile.execute(item);
        this.calledMs.delete(item.key);
        if (!(await queue.completeIdentitySync(item))) await this.queueAgain(item);
        result.done += 1;
      } catch (error) {
        result.failed += 1;
        await this.retryLater(item, error);
      }
    }
    return result;
  }

  /** Starts polling until stop(). */
  start(): void {
    if (this.loop) return;
    this.stopping = false;
    this.loop = this.poll();
  }

  /** Ends the loop; waits for the item in progress, not for the rest of its batch. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.wakeUp?.();
    await this.loop;
    this.loop = null;
    this.stopping = false;
  }

  private async retryLater(item: IdentitySyncItem, error: unknown): Promise<void> {
    const { queue, clock, logger } = this.options;
    const unavailable = error instanceof IdentityProviderUnavailable;
    const gone = error instanceof IdentityUserGone;
    const person = error instanceof IdentityProviderRejected && this.callsPerson(item.key) ? { needsPerson: true } : {};
    if (gone || (item.routine && !unavailable)) {
      // Tomorrow's check asks again. Until then no change waits for it.
      if (gone) logger.warn({ key: item.key }, "The account of a member is gone from the identity provider; the item is finished");
      else logger.error({ ...person, key: item.key, err: error, status: error instanceof IdentityProviderRejected ? error.status : undefined }, "The daily check of an item failed");
      if (!(await queue.completeIdentitySync(item))) await this.queueAgain(item);
      return;
    }
    const delayMs = unavailable ? Math.min(this.retryMaxMs, this.retryInitialMs * 2 ** Math.min(item.attempts, 20)) : this.rejectedRetryMs;
    const fields = { key: item.key, attempts: item.attempts + 1, retryInMs: delayMs, err: error };
    if (unavailable) {
      logger.warn(fields, "The identity provider is unavailable; the item will be tried again");
    } else if (error instanceof IdentityProviderRejected) {
      logger.error({ ...person, ...fields, status: error.status }, "The identity provider refused the item; it is tried again slowly until the cause is fixed");
    } else {
      logger.error(fields, "Reconciling the item failed; it is tried again slowly");
    }
    const message = error instanceof Error ? error.message : String(error);
    if (!(await queue.failIdentitySync(item, message, new Date(clock.now().getTime() + delayMs)))) await this.queueAgain(item);
  }

  /** Once a day for each key: one line is enough for the alert, which lasts as long. */
  private callsPerson(key: string): boolean {
    const now = this.options.clock.now().getTime();
    const last = this.calledMs.get(key);
    if (last !== undefined && now - last < CHECK_EVERY_MS) return false;
    this.calledMs.set(key, now);
    return true;
  }

  private async queueAgain(item: IdentitySyncItem): Promise<void> {
    const { queue, clock, logger } = this.options;
    logger.warn({ key: item.key }, "The item was claimed again before this worker was done with it; it is queued once more");
    await queue.requeueIdentitySync(item, clock.now());
  }

  private async poll(): Promise<void> {
    const { pollMs, logger } = this.options;
    let queueFailures = 0;
    while (!this.stopping) {
      let pauseMs = pollMs;
      await this.checkAllIfDue().catch((error: unknown) => logger.error({ err: error }, "Could not queue the daily check; trying again later"));
      try {
        const { claimed } = await this.runOnce();
        queueFailures = 0;
        // A full batch: there is probably more, so no pause.
        if (claimed >= this.batchSize) pauseMs = 0;
      } catch (error) {
        queueFailures += 1;
        pauseMs = Math.min(30_000, pollMs * 2 ** Math.min(queueFailures, 16));
        logger.error({ err: error }, "The identity-sync worker could not use the queue");
      }
      if (pauseMs > 0 && !this.stopping) await this.pause(pauseMs);
    }
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.wakeUp = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wakeUp = done;
    });
  }
}
