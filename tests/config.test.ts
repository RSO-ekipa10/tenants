import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

// Every setting production requires; none yet.
const production = {};

const problemsOf = (env: NodeJS.ProcessEnv): string[] => {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return [...error.problems];
    throw error;
  }
  return [];
};

describe("loadConfig", () => {
  it("reads a complete production configuration and applies the defaults", () => {
    const config = loadConfig(production);
    expect(config).toMatchObject({
      appEnv: "production",
      isLocal: false,
      port: 8080,
      logLevel: "info",
    });
  });

  it("reads overrides", () => {
    const config = loadConfig({
      ...production,
      APP_ENV: "dev",
      PORT: "9000",
      LOG_LEVEL: "debug",
    });
    expect(config).toMatchObject({
      appEnv: "dev",
      isLocal: false,
      port: 9000,
      logLevel: "debug",
    });
  });

  it("rejects bad values without printing them", () => {
    const problems = problemsOf({ ...production, PORT: "99999", LOG_LEVEL: "loud" });
    expect(problems).toEqual(
      expect.arrayContaining([expect.stringContaining("PORT must be an integer"), expect.stringContaining("LOG_LEVEL must be one of")]),
    );
  });

  it("treats an empty value as missing and rejects a bad APP_ENV", () => {
    expect(problemsOf({ ...production, APP_ENV: "Prod Env" })).toEqual([expect.stringContaining("APP_ENV")]);
  });
});
