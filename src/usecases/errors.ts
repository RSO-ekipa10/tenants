import { DomainError } from "../domain/errors.js";

// Errors of the use cases, free of HTTP; only src/web turns them into status codes (GP-6.28).
export type UseCaseErrorKind = "validation" | "forbidden" | "not_found" | "conflict" | "gone" | "unavailable";

export interface FieldError {
  field: string;
  message: string;
}

export class UseCaseError extends Error {
  constructor(
    readonly kind: UseCaseErrorKind,
    /** Stable and machine-readable, e.g. "slug_taken". */
    readonly code: string,
    message: string,
    readonly fields: readonly FieldError[] = [],
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class ValidationFailed extends UseCaseError {
  constructor(fields: readonly FieldError[], message = "The request is invalid") {
    super("validation", "validation_failed", message, fields);
  }
}

export class NotFound extends UseCaseError {
  constructor(code: string, message: string) {
    super("not_found", code, message);
  }
}

export class Conflict extends UseCaseError {
  constructor(code: string, message: string) {
    super("conflict", code, message);
  }
}

/** The caller is known but may not do this; 403 at the edge. */
export class Forbidden extends UseCaseError {
  constructor(code: string, message: string) {
    super("forbidden", code, message);
  }
}

/** A service this request needs cannot be asked; nothing changed and the caller may repeat it. 503 at the edge. */
export class DependencyUnavailable extends UseCaseError {
  constructor(code: string, message: string) {
    super("unavailable", code, message);
  }
}

/** It existed but cannot be used any more; 410 at the edge. */
export class Gone extends UseCaseError {
  constructor(code: string, message: string) {
    super("gone", code, message);
  }
}

// The identity provider's failures. They never reach a request (only the identity-sync worker calls the provider), so
// they are no UseCaseError with an HTTP meaning.

/** No answer, a timeout, a 5xx or a 429, or the circuit breaker is open: worth trying again soon. */
export class IdentityProviderUnavailable extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** The provider answered and said no (400, 401, 403, an unexpected 404 ...): only fixing the cause helps. */
export class IdentityProviderRejected extends Error {
  constructor(
    readonly status: number,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = new.target.name;
  }
}

export function fromDomainError(error: DomainError): UseCaseError {
  switch (error.code) {
    case "invalid_name":
    case "invalid_slug":
    case "invalid_role":
    case "invalid_limit":
      return new ValidationFailed([{ field: error.field ?? "request", message: error.message }]);
    case "invite_expired":
    case "invite_used_up":
      return new Gone(error.code, error.message);
    case "last_admin":
      return new Conflict(error.code, error.message);
  }
}

/** Runs domain code; its rule violations come out as use-case errors, anything else as it is. */
export function guardDomain<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    throw error instanceof DomainError ? fromDomainError(error) : error;
  }
}
