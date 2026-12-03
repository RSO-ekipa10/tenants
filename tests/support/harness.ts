import { Writable } from "node:stream";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import { createLogger } from "../../src/logger.js";
import { buildApp } from "../../src/web/app.js";

/** The in-memory parts the application runs on. */
export function createCore() {
  const store = new MemoryStore();
  return { store };
}

/** The application on the in-memory parts, ready for app.inject; its log lines are kept in logLines. */
export async function createHarness() {
  const core = createCore();
  const logLines: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      logLines.push(chunk.toString("utf8"));
      callback();
    },
  });
  const app = buildApp({
    logger: createLogger("info", sink),
    health: { ping: () => core.store.ping() },
  });
  await app.ready();
  return { ...core, app, logLines };
}
