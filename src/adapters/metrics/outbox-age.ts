import { Gauge } from "prom-client";
import type { Registry } from "prom-client";
import type { Clock, OutboxRepository } from "../../usecases/ports.js";

export interface OutboxAgeOptions {
  outbox: Pick<OutboxRepository, "oldestWaiting">;
  clock: Clock;
  /** How long a scrape waits for the database. */
  limitMs?: number;
}

/** The answer, or undefined when it fails or takes longer than `ms`. */
async function within<T>(ms: number, answer: Promise<T>): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([answer, late]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * How far the publishing of events is behind. Asked at every scrape and not told by the relay, so the age grows while the
 * relay itself hangs. Without an answer the series is left out: the other metrics are needed most just then.
 */
export function registerOutboxAge(registry: Registry, { outbox, clock, limitMs = 1000 }: OutboxAgeOptions): void {
  new Gauge({
    name: "outbox_oldest_event_age_seconds",
    help: "Seconds the oldest unpublished event has waited in the outbox; 0 when none waits.",
    registers: [registry],
    async collect() {
      const oldest = await within(limitMs, outbox.oldestWaiting());
      if (oldest === undefined) this.remove();
      else this.set(oldest === null ? 0 : Math.max(0, clock.now().getTime() - oldest.getTime()) / 1000);
    },
  });
}
