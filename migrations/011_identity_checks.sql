-- Once a day everything goes into the queue, so that what somebody changed in the identity provider itself, or a restore
-- of its database took back, is put right although nothing changed here. Such a row is routine: changes go before it, and
-- nobody waits for it. The version before knows nothing of it and may leave a change it queues over such a row marked
-- routine: while an update runs both, that one is done a little later and /v1/me does not say so.
ALTER TABLE shared.identity_sync ADD COLUMN routine boolean NOT NULL DEFAULT false;

-- One row, with the time of the last such day. Whoever moves it on queues the rows, in the same statement. The first day
-- comes a day after this file: for the version before, every row in the queue is a change that waits, and it would tell
-- everybody that their organization is still being set up.
CREATE TABLE shared.identity_checks (
    single    boolean     PRIMARY KEY DEFAULT true CONSTRAINT identity_checks_single CHECK (single),
    queued_at timestamptz NOT NULL
);
INSERT INTO shared.identity_checks (queued_at) VALUES (now());
