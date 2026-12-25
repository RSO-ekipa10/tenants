import { defineConfig } from "vitest/config";

// Against a real PostgreSQL 18 and a real NATS that Testcontainers starts, so a Docker daemon must run. One file at a
// time: each starts a container of its own, and the races in them need the machine for themselves.
export default defineConfig({
  test: {
    include: ["tests/integration/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
