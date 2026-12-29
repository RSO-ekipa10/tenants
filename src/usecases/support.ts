import { natsSubject } from "../domain/events.js";
import type { CloudEvent, EventContext, EventName } from "../domain/events.js";
import { Conflict, Forbidden, NotFound, ValidationFailed } from "./errors.js";
import type { Caller, IdGenerator, IdentitySyncKind, Keyset, MembershipRepository, OutboxMessage } from "./ports.js";

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;
/** The longest subject of the identity provider that a path may name. */
export const USER_ID_MAX_LENGTH = 255;

export const eventContext = (deps: { ids: IdGenerator }, caller: Caller, now: Date): EventContext => ({
  eventId: deps.ids.newId(),
  now,
  correlationId: caller.correlationId,
  causationId: caller.causationId,
});

export function outboxMessage(name: EventName, event: CloudEvent<unknown>, aggregateId: string, now: Date): OutboxMessage {
  return { id: event.id, aggregateId, subject: natsSubject(name, event.tenantid), type: event.type, payload: event, createdAt: now };
}

/** The queue key of a tenant's organization or of a user's memberships. */
export const identitySyncKey = (kind: IdentitySyncKind, target: string): string => `${kind}/${target}`;

export const alreadyMember = (): Conflict => new Conflict("already_member", "The user already is a member of this tenant");
export const tenantNotFound = (): NotFound => new NotFound("tenant_not_found", "Tenant not found");
export const memberNotFound = (): NotFound => new NotFound("member_not_found", "Member not found");

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

/** Where the time begins that a limit counts. */
export const windowStart = (windowMs: number, now: Date): Date => new Date(now.getTime() - windowMs);

/**
 * What a caller over a limit of n is asked to wait: until the n-th newest of what it counts leaves the window. The
 * oldest would be too early where some things are counted but never refused.
 */
export const secondsUntilFree = (nthNewest: Date, windowMs: number, now: Date): number => Math.max(1, Math.ceil((nthNewest.getTime() + windowMs - now.getTime()) / 1000));

/**
 * The caller is tenant admin of the tenant by the membership row as it is now. The token's role, checked first at the
 * edge, is as old as the token: an admin demoted a moment ago could otherwise still undo the demotion or issue invites.
 */
export async function assertTenantAdmin(memberships: MembershipRepository, tenantId: string, userId: string): Promise<void> {
  const membership = await memberships.find(tenantId, userId);
  if (membership?.role !== "tenant-admin") throw new Forbidden("forbidden", "The tenant-admin role is required");
}

// A cursor is base64url of {"a": ISO time, "k": key}. Clients treat it as opaque but can still forge one, and its parts
// become SQL parameters cast to timestamptz, uuid or text, so every part is checked: a bad cursor is a 400, never a
// database error.
export function encodeCursor(position: Keyset): string {
  return Buffer.from(JSON.stringify({ a: position.at.toISOString(), k: position.key }), "utf8").toString("base64url");
}

/**
 * Exactly what encodeCursor writes: 24 characters with milliseconds and "Z", not before 1970, and a real date
 * ("2026-02-30T00:00:00.000Z" becomes March 2 in Date, so the round trip fails).
 */
function validCursorTime(text: string): Date | null {
  const at = new Date(text);
  if (text.length !== 24 || Number.isNaN(at.getTime()) || at.getTime() < 0 || at.toISOString() !== text) return null;
  return at;
}

/** Whether a cursor's key can be a key of the list it pages through. */
export type CursorKeyRule = (key: string) => boolean;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL = /\p{Cc}/u;

/** The tenant list is keyed by tenant id. */
export const tenantCursorKey: CursorKeyRule = (key) => UUID.test(key);
/** The invite list is keyed by the invite's id. */
export const inviteCursorKey: CursorKeyRule = (key) => UUID.test(key);
/** The member list is keyed by user id, which never holds a control character (NUL would break the query). */
export const memberCursorKey: CursorKeyRule = (key) => key.length >= 1 && key.length <= USER_ID_MAX_LENGTH && !CONTROL.test(key);

export function decodeCursor(cursor: string | undefined, keyFits: CursorKeyRule): Keyset | null {
  if (cursor === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    parsed = null;
  }
  const { a, k } = (typeof parsed === "object" && parsed !== null ? parsed : {}) as { a?: unknown; k?: unknown };
  const at = typeof a === "string" ? validCursorTime(a) : null;
  if (at && typeof k === "string" && keyFits(k)) return { at, key: k };
  throw new ValidationFailed([{ field: "cursor", message: "The cursor is not valid" }]);
}

export interface PageInput {
  limit?: number | undefined;
  cursor?: string | undefined;
}

export interface PageOf<T> {
  items: T[];
  nextCursor: string | null;
}

export interface PageSource<T> {
  rows: (limit: number, after: Keyset | null) => Promise<T[]>;
  positionOf: (row: T) => Keyset;
  cursorKey: CursorKeyRule;
}

/** One page, read with one row more than the limit: that row tells whether another page follows. */
export async function readPage<T>(input: PageInput, { rows: fetchRows, positionOf, cursorKey }: PageSource<T>): Promise<PageOf<T>> {
  const limit = input.limit ?? DEFAULT_PAGE_SIZE;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
    throw new ValidationFailed([{ field: "limit", message: `limit must be an integer from 1 to ${MAX_PAGE_SIZE}` }]);
  }
  const rows = await fetchRows(limit + 1, decodeCursor(input.cursor, cursorKey));
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return { items, nextCursor: rows.length > limit && last !== undefined ? encodeCursor(positionOf(last)) : null };
}
