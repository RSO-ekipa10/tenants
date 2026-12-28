export const DAY_MS = 24 * 3_600_000;

/**
 * The default of STREAM_MAX_AGE_DAYS: the max age of the TENANTS stream, and how long the outbox keeps a published
 * row (once the stream has dropped the message, its row is of no use either). 30 days rather than 7, so that a service
 * deployed later can still read the older events, TenantCreated above all. Every service of the platform sets the
 * same value.
 */
export const DEFAULT_STREAM_MAX_AGE_DAYS = 30;

/**
 * The default of STREAM_MAX_MIB, the room of the TENANTS stream in the broker's store: over 100 000 events. All streams
 * share that store and each reserves its room, so the sizes of all services together have to stay below it.
 */
export const DEFAULT_STREAM_MAX_MIB = 128;

/** What the publisher and the relay fall back to when they are built without a value. */
export const PUBLISHED_RETENTION_MS = DEFAULT_STREAM_MAX_AGE_DAYS * DAY_MS;
