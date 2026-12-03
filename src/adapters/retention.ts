export const DAY_MS = 24 * 3_600_000;

/**
 * How long the TENANTS stream keeps a message (its max age), unless STREAM_MAX_AGE_DAYS says otherwise. 30 days rather
 * than 7, so that a service deployed later can still read the older events, TenantCreated above all (decision of
 * 2026-11-11). Every service of the platform keeps its stream this long.
 */
export const DEFAULT_STREAM_MAX_AGE_DAYS = 30;

export const PUBLISHED_RETENTION_MS = DEFAULT_STREAM_MAX_AGE_DAYS * DAY_MS;
