import { DomainError } from "../domain/errors.js";

// Errors of the use cases, free of HTTP; only src/web turns them into status codes (GP-6.28).
export type UseCaseErrorKind = "validation" | "not_found" | "conflict" | "gone";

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

/** It existed but cannot be used any more; 410 at the edge. */
export class Gone extends UseCaseError {
  constructor(code: string, message: string) {
    super("gone", code, message);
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
