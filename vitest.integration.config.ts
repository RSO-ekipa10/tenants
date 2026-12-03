import { defineConfig } from "vitest/config";

// Against a real PostgreSQL 18 that Testcontainers starts, so a Docker daemon must run. One file at a time: they share
// the container's start-up cost, not its data.
export default defineConfig({
  test: {
    include: ["tests/integration/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
