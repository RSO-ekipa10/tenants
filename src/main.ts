import { MemoryStore } from "./adapters/memory/memory-store.js";
import { ConfigError, loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import type { Store } from "./usecases/ports.js";
import { buildApp } from "./web/app.js";

// Composition root: configuration -> adapters -> web application. Nothing else wires things together.

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
  const logger = createLogger(config.logLevel);
  logger.info({ appEnv: config.appEnv }, "Starting tenants");

  const store: Store = new MemoryStore();

  const app = buildApp({ logger, health: { ping: () => store.ping() } });
  await app.listen({ host: "0.0.0.0", port: config.port });
}

main().catch((error: unknown) => {
  console.error("tenants failed to start:", error instanceof Error ? error.message : error);
  process.exit(1);
});
