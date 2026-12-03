import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parse } from "yaml";

// Parsed YAML: the tests walk it by key.
type Document = Record<string, any>;

export const openapi = parse(readFileSync(new URL("../../contracts/openapi.yaml", import.meta.url), "utf8")) as Document;

// The schemas of OpenAPI 3.1 are JSON Schema 2020-12.
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats.default(ajv);

/** What is wrong with a body as the answer `status` of `method path` in contracts/openapi.yaml; empty when nothing. */
export function responseErrors(path: string, method: string, status: number, body: unknown): string[] {
  const declared = openapi["paths"][path]?.[method.toLowerCase()]?.responses?.[String(status)];
  if (!declared) return [`${method} ${path} has no ${status} answer in the contract`];
  const response = declared.$ref ? openapi["components"].responses[String(declared.$ref).split("/").at(-1) ?? ""] : declared;
  const content = response.content?.["application/json"] ?? response.content?.["application/problem+json"];
  if (!content) return [];
  const validate = ajv.compile({ components: openapi["components"], ...content.schema });
  return validate(body) ? [] : (validate.errors ?? []).map((error) => `${error.instancePath} ${error.message ?? ""}`);
}
