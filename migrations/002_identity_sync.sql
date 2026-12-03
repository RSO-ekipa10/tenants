-- The identity-sync queue (ADR-054). The database is the source of truth and the identity provider follows it: a
-- request writes its change, its event and an item here in one transaction, and a worker in the service makes the
-- provider match the rows it reads then, with idempotent calls. No request ever calls the provider.
--
-- One row per thing to reconcile: "tenant/<tenantId>" (the organization exists with its groups) or "member/<userId>"
-- (the user is in the organization of each of their memberships, in the group of its role). Queuing a key that is
-- queued already gives the row a new version and makes it due at once.

-- Versions come from one sequence for all keys, so a number is never issued twice: not even when a key is finished
-- (its row deleted) and queued again later. Finishing or failing an item names the version it processed, so a worker
-- that comes back late from an old claim matches no row of a newer change and cannot delete it.
CREATE SEQUENCE shared.identity_sync_version_seq AS bigint;

CREATE TABLE shared.identity_sync (
    key         text        PRIMARY KEY,
    kind        text        NOT NULL CONSTRAINT identity_sync_kind_values CHECK (kind IN ('tenant', 'member')),
    -- The tenant id or the user id of the key.
    target      text        NOT NULL,
    version     bigint      NOT NULL DEFAULT nextval('shared.identity_sync_version_seq'),
    -- When the item may be tried: the time of the last enqueue, or the retry time after a failure.
    due_at      timestamptz NOT NULL,
    -- While set and not past, one worker is on the item and no other may claim it. An enqueue leaves it alone: a
    -- change that comes in during the work waits for that run to finish, so two runs never reconcile one key at once
    -- (each reads the rows, then writes the provider, and the one that read the older row could write last).
    lease_until timestamptz,
    attempts    integer     NOT NULL DEFAULT 0,
    last_error  text,
    created_at  timestamptz NOT NULL,
    -- The last enqueue: the last change of what the provider should hold.
    updated_at  timestamptz NOT NULL
);

-- The sequence goes with the table: dropping the table drops it, and TRUNCATE ... RESTART IDENTITY (the tests) resets it.
ALTER SEQUENCE shared.identity_sync_version_seq OWNED BY shared.identity_sync.version;

CREATE INDEX identity_sync_due_idx ON shared.identity_sync (due_at);
