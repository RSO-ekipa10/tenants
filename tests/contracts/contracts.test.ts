import { describe, expect, it } from "vitest";
import { openapi } from "../support/contracts.js";
import { createHarness } from "../support/harness.js";

const METHODS = new Set(["get", "post", "put", "patch", "delete"]);

interface Operation {
  operationId?: string;
  security?: unknown[];
  responses: Record<string, { $ref?: string; content?: Record<string, unknown> }>;
}

/** Every operation of the contract as [METHOD, path, operation]. */
const operations = (): [string, string, Operation][] =>
  Object.entries(openapi["paths"] as Record<string, Record<string, Operation>>).flatMap(([path, item]) =>
    Object.entries(item)
      .filter(([method]) => METHODS.has(method))
      .map(([method, operation]): [string, string, Operation] => [method.toUpperCase(), path, operation]),
  );

describe("contracts/openapi.yaml", () => {
  it("lists exactly the routes the application registers", async () => {
    const harness = await createHarness();
    const registered = harness.app.registeredRoutes.map(({ method, url }) => `${method} ${url.replace(/:(\w+)/g, "{$1}")}`).sort();
    await harness.app.close();

    expect(registered).toEqual(operations().map(([method, path]) => `${method} ${path}`).sort());
  });

  it("is OpenAPI 3.1 with a bearer scheme, unique operation ids and references that resolve", () => {
    expect(openapi["openapi"]).toMatch(/^3\.1\./);
    expect(openapi["components"].securitySchemes.bearerAuth).toMatchObject({ type: "http", scheme: "bearer", bearerFormat: "JWT" });
    expect(openapi["security"]).toEqual([{ bearerAuth: [] }]);

    const ids = operations().map(([, , operation]) => operation.operationId);
    expect(ids.every(Boolean)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);

    for (const [, pointer = ""] of JSON.stringify(openapi).matchAll(/"\$ref":"#\/([^"]+)"/g)) {
      const target = pointer.split("/").reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], openapi);
      expect(target, `#/${pointer}`).toBeDefined();
    }
  });

  it("asks for a token everywhere except on the health probes", () => {
    const open = operations()
      .filter(([, , operation]) => Array.isArray(operation.security) && operation.security.length === 0)
      .map(([, path]) => path);
    expect(open.sort()).toEqual(["/health/live", "/health/ready", "/health/startup"]);
  });

  it("answers every error status with application/problem+json", () => {
    const shared = openapi["components"].responses as Record<string, { content: Record<string, unknown> }>;
    for (const [method, path, operation] of operations()) {
      for (const [status, response] of Object.entries(operation.responses)) {
        if (Number(status) < 400) continue;
        const resolved = response.$ref ? shared[response.$ref.split("/").at(-1) ?? ""] : response;
        expect(Object.keys(resolved?.content ?? {}), `${method} ${path} ${status}`).toEqual(["application/problem+json"]);
      }
    }
  });
});
