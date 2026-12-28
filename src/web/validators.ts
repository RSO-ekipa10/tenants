import { Ajv } from "ajv";
import type { Options } from "ajv";
import addFormats from "ajv-formats";
import type { FastifyInstance } from "fastify";

/** What PostgreSQL reads as an id. The format of ajv-formats lets "urn:uuid:<id>" through as well, which ended as a 500. */
const PLAIN_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * A body arrives with its types, so a wrong one is refused: Fastify's own validator would turn the slug `false` into the
 * text "false" and make an organization of it. The path and the query arrive as text and are converted, `?limit=2` too.
 */
export function useValidators(app: FastifyInstance): void {
  const shared: Options = { allErrors: true, removeAdditional: false, useDefaults: true, allowUnionTypes: true };
  const typed = new Ajv({ ...shared, coerceTypes: false });
  const text = new Ajv({ ...shared, coerceTypes: "array" });
  for (const ajv of [typed, text]) addFormats.default(ajv).addFormat("uuid", PLAIN_UUID);
  app.setValidatorCompiler<object>(({ schema, httpPart }) => (httpPart === "body" ? typed : text).compile(schema));
}
