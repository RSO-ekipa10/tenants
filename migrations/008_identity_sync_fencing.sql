-- A lease that ran out does not stop its worker: it may only be slow, and finish or fail the item while another one is
-- on it. So every claim gets a token of its own, and the service finishes or fails an item only with the token that the
-- row has at that moment. Null for a row that nobody has claimed yet. Tokens come from one sequence for all keys, so
-- none is issued twice, and they are compared for equality only.
CREATE SEQUENCE shared.identity_sync_lease_token_seq AS bigint;
ALTER TABLE shared.identity_sync ADD COLUMN lease_token bigint;
-- Like the sequence of the versions, it goes with the table.
ALTER SEQUENCE shared.identity_sync_lease_token_seq OWNED BY shared.identity_sync.lease_token;

-- The database gives the token, not the statement of the claim: while an update runs both, the version before claims
-- items as well and knows nothing of tokens. It would leave the token of the claim before its own in place, which is
-- then still good for a worker that lost its lease.
--
-- What the version before does late itself stays as it was until its last instance is gone: it finishes only the version
-- it worked on, but it can end the lease of whoever has the item by then.
CREATE FUNCTION shared.identity_sync_new_lease_token() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.lease_token := nextval('shared.identity_sync_lease_token_seq');
    RETURN NEW;
END
$$;

-- Only a claim sets lease_until to a time. Finishing and failing set it to null, and an enqueue does not name it.
CREATE TRIGGER identity_sync_new_lease_token
    BEFORE UPDATE OF lease_until ON shared.identity_sync
    FOR EACH ROW WHEN (NEW.lease_until IS NOT NULL)
    EXECUTE FUNCTION shared.identity_sync_new_lease_token();
