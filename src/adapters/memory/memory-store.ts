import type { Store } from "../../usecases/ports.js";

/** In-memory store for unit tests and for local runs without a database. */
export class MemoryStore implements Store {
  ping(): Promise<void> {
    return Promise.resolve();
  }
}
