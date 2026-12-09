/** The rules the domain enforces. Each violation has a stable code; the use cases decide what it means to a caller. */
export type DomainErrorCode =
  | "invalid_name"
  | "invalid_slug"
  | "invalid_role"
  | "invalid_limit"
  | "invalid_reason"
  | "invite_expired"
  | "invite_used_up"
  | "last_admin";

export class DomainError extends Error {
  override name = "DomainError";

  constructor(
    readonly code: DomainErrorCode,
    message: string,
    /** The input field at fault, when there is one. */
    readonly field?: string,
  ) {
    super(message);
  }
}
