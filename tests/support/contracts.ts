import { readFileSync } from "node:fs";
import { Ajv } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ErrorObject } from "ajv";
import addFormats from "ajv-formats";
import { parse } from "yaml";

// Parsed YAML: the tests walk it by key.
type Document = Record<string, any>;

const contract = (file: string): Document => parse(readFileSync(new URL(`../../contracts/${file}`, import.meta.url), "utf8")) as Document;

export const openapi = contract("openapi.yaml");
export const asyncapi = contract("asyncapi.yaml");
export const marketsAdmission = contract("markets-admission.openapi.yaml");

// OpenAPI 3.1 schemas are JSON Schema 2020-12; AsyncAPI 3.0 ones default to (a superset of) draft-07.
const openapiAjv = new Ajv2020({ strict: false, allErrors: true });
const asyncapiAjv = new Ajv({ strict: false, allErrors: true });
addFormats.default(openapiAjv);
addFormats.default(asyncapiAjv);

const messages = (errors: ErrorObject[] | null | undefined): string[] => (errors ?? []).map((error) => `${error.instancePath} ${error.message ?? ""}`);

/** What is wrong with a body as the answer `status` of `method path` in contracts/openapi.yaml; empty when nothing. */
export function responseErrors(path: string, method: string, status: number, body: unknown): string[] {
  const declared = openapi["paths"][path]?.[method.toLowerCase()]?.responses?.[String(status)];
  if (!declared) return [`${method} ${path} has no ${status} answer in the contract`];
  const response = declared.$ref ? openapi["components"].responses[String(declared.$ref).split("/").at(-1) ?? ""] : declared;
  const content = response.content?.["application/json"] ?? response.content?.["application/problem+json"];
  if (!content) return [];
  const validate = openapiAjv.compile({ components: openapi["components"], ...content.schema });
  return validate(body) ? [] : messages(validate.errors);
}

interface Media {
  schema: Document;
  example?: unknown;
  examples?: Record<string, { value: unknown }>;
}

/** Every JSON body contracts/openapi.yaml describes, with the examples it shows: [where, status (0 for a request), schema, examples]. */
export function describedBodies(): [string, number, Document, unknown[]][] {
  const media = (holder: Document | undefined): Media[] => Object.entries((holder?.["content"] ?? {}) as Record<string, Media>).flatMap(([type, body]) => (type.endsWith("json") ? [body] : []));
  const shown = ({ example, examples }: Media): unknown[] => (examples ? Object.values(examples).map(({ value }) => value) : example === undefined ? [] : [example]);
  const operations = Object.values(openapi["paths"] as Record<string, Record<string, Document>>).flatMap((item) => Object.values(item));
  return operations.flatMap((operation) => [
    ...media(operation["requestBody"]).map((body): [string, number, Document, unknown[]] => [`${operation["operationId"]} request`, 0, body.schema, shown(body)]),
    ...Object.entries(operation["responses"] as Record<string, Document>).flatMap(([status, answer]) =>
      media(answer["$ref"] ? openapi["components"].responses[String(answer["$ref"]).split("/").at(-1) ?? ""] : answer).map(
        (body): [string, number, Document, unknown[]] => [`${operation["operationId"]} ${status}`, Number(status), body.schema, shown(body)],
      ),
    ),
  ]);
}

/** What is wrong with a body as a schema of contracts/openapi.yaml. */
export function schemaErrors(schema: Document, body: unknown): string[] {
  const validate = openapiAjv.compile({ components: openapi["components"], ...schema });
  return validate(body) ? [] : messages(validate.errors);
}

/** What is wrong with an event as the schema `schemaName` of contracts/asyncapi.yaml (e.g. "TenantCreatedEvent"). */
export function eventErrors(schemaName: string, event: unknown): string[] {
  const validate = asyncapiAjv.compile({ components: asyncapi["components"], $ref: `#/components/schemas/${schemaName}` });
  return validate(event) ? [] : messages(validate.errors);
}

/** What is wrong with a body as the schema `schemaName` of contracts/markets-admission.openapi.yaml. */
export function admissionErrors(schemaName: "AdmissionRequest" | "AdmissionResponse", body: unknown): string[] {
  const validate = openapiAjv.compile({ components: marketsAdmission["components"], $ref: `#/components/schemas/${schemaName}` });
  return validate(body) ? [] : messages(validate.errors);
}
