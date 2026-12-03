import { defineConfig } from "vitest/config";

// Unit tests: no network, no Docker. Tests that need real infrastructure go under tests/integration.
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: ["tests/integration/**", "node_modules/**"],
    reporters: ["default", "junit"],
    outputFile: { junit: "reports/junit.xml" },
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // Not measured here: the composition root, the file that holds only interfaces, and the adapters that need a
      // real server (tests/integration runs the PostgreSQL one against a real database).
      exclude: ["src/main.ts", "src/usecases/ports.ts", "src/adapters/postgres/**", "src/adapters/nats/**"],
      reporter: ["text", "lcov", "json-summary"],
      reportsDirectory: "coverage",
      thresholds: { lines: 80, functions: 80, statements: 80 },
    },
  },
});
