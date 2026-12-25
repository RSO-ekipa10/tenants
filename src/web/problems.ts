import { STATUS_CODES } from "node:http";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { UseCaseError } from "../usecases/errors.js";
import type { FieldError, UseCaseErrorKind } from "../usecases/errors.js";

// RFC 9457 problem details for every error answer, so a client reads each error the same way, by its code. Use-case
// errors become HTTP here and nowhere else.
export const PROBLEM_CONTENT_TYPE = "application/problem+json";

/** An error that already is an HTTP answer: authentication, authorization, a missing route. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export interface Problem {
  type: string;
  title: string;
  status: number;
  detail: string;
  instance: string;
  code: string;
  errors?: FieldError[];
  /** Extension members of some codes, e.g. `limit` of tenant_limit_reached. */
  [extension: string]: unknown;
}

const STATUS_OF: Record<UseCaseErrorKind, number> = { validation: 400, forbidden: 403, not_found: 404, conflict: 409, gone: 410, unavailable: 503, too_many: 429 };

// Statuses with a code of their own; any other 4xx that arrives without one is a bad_request. Fastify answers 413 and
// 415 while it reads the body, never 405 (a method a path lacks is its 404): that one is for whatever else throws it.
const FRAMEWORK_CODES: Readonly<Partial<Record<number, string>>> = { 405: "method_not_allowed", 413: "payload_too_large", 415: "unsupported_media_type" };

// A service the request needs did not answer; its circuit stays open 10 s, so a repeat that soon may well pass.
const DEPENDENCY_RETRY_AFTER_SECONDS = "5";

function problem(request: FastifyRequest, status: number, code: string, detail: string, errors: readonly FieldError[] = []): Problem {
  return {
    type: `urn:chance:problem:${code.replaceAll("_", "-")}`,
    title: STATUS_CODES[status] ?? "Error",
    status,
    detail,
    // The path only: a query string may hold anything the caller sent.
    instance: request.url.split("?")[0] ?? request.url,
    code,
    ...(errors.length > 0 ? { errors: [...errors] } : {}),
  };
}

function send(reply: FastifyReply, body: Problem, headers: Record<string, string> = {}): FastifyReply {
  return reply.code(body.status).headers(headers).type(PROBLEM_CONTENT_TYPE).send(body);
}

/** The fields a failed schema validation is about, by their path in the input: "role", "items.0.id". */
function fieldErrors(error: FastifyError): FieldError[] {
  return (error.validation ?? []).map((issue) => {
    const { missingProperty, additionalProperty } = issue.params as { missingProperty?: string; additionalProperty?: string };
    const field = [...issue.instancePath.split("/").filter(Boolean), missingProperty ?? additionalProperty].filter(Boolean).join(".");
    return { field: field || error.validationContext || "request", message: issue.message ?? "is invalid" };
  });
}

/**
 * Fastify's own errors before a route matches (a path parameter over the limit, a URL that does not decode), as problem
 * details too. The detail is fixed: Fastify's message repeats the whole URL.
 */
export function frameworkErrorHandler(error: FastifyError, request: FastifyRequest, reply: FastifyReply): void {
  const status = typeof error.statusCode === "number" ? error.statusCode : 500;
  if (status === 414) {
    send(reply, problem(request, 414, "uri_too_long", "A path parameter is too long"));
  } else if (status >= 400 && status < 500) {
    send(reply, problem(request, status, "bad_request", "The request URL is invalid"));
  } else {
    request.log.error({ err: error }, "Fastify failed before a route matched");
    send(reply, problem(request, 500, "internal_error", "The service failed to handle the request"));
  }
  // No hook runs for this answer, so nothing else would count it.
  request.server.recordFrameworkError?.(request, reply);
}

/** `isUnavailable` tells the errors of a store that is out of reach or too busy from those of the service itself. */
export function registerProblemHandlers(app: FastifyInstance, isUnavailable: (error: unknown) => boolean = () => false): void {
  app.setNotFoundHandler((request, reply) => send(reply, problem(request, 404, "not_found", "No such resource")));

  app.setErrorHandler((error: FastifyError | HttpError | UseCaseError, request, reply) => {
    if (error instanceof HttpError) {
      return send(reply, problem(request, error.status, error.code, error.message), error.headers);
    }
    if (error instanceof UseCaseError) {
      const retryAfter = error.retryAfterSeconds === null ? (error.kind === "unavailable" ? DEPENDENCY_RETRY_AFTER_SECONDS : null) : String(error.retryAfterSeconds);
      const headers: Record<string, string> = retryAfter === null ? {} : { "retry-after": retryAfter };
      return send(reply, { ...error.extensions, ...problem(request, STATUS_OF[error.kind], error.code, error.message, error.fields) }, headers);
    }
    if (error.validation) {
      const errors = fieldErrors(error);
      const detail = `The request is invalid: ${errors.map(({ field, message }) => `${field} ${message}`).join("; ")}`;
      return send(reply, problem(request, 400, "validation_failed", detail, errors));
    }
    const status = typeof error.statusCode === "number" ? error.statusCode : 500;
    if (status >= 400 && status < 500) {
      return send(reply, problem(request, status, FRAMEWORK_CODES[status] ?? "bad_request", error.message));
    }
    // The cause goes to the log only; the caller never sees internals.
    if (isUnavailable(error)) {
      request.log.warn({ err: error }, "The database cannot be used right now");
      return send(reply, problem(request, 503, "database_unavailable", "The service's database is out of reach or too busy; try again shortly"), {
        "retry-after": DEPENDENCY_RETRY_AFTER_SECONDS,
      });
    }
    request.log.error({ err: error }, "Unhandled error");
    return send(reply, problem(request, 500, "internal_error", "The service failed to handle the request"));
  });
}
