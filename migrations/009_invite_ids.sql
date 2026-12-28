-- An id for each invite, so that an admin can revoke one from the list: its code is shown once, and nobody sees the hash.
-- The service makes the ids. The default is for the invites there are, and for those of the version before while an update
-- runs both.
ALTER TABLE shared.invite_codes
    ADD COLUMN id uuid NOT NULL DEFAULT gen_random_uuid(),
    ADD CONSTRAINT invite_codes_id_key UNIQUE (id);

-- The invite list's keyset order within a tenant. It serves whatever the index on the tenant alone did.
CREATE INDEX invite_codes_created_idx ON shared.invite_codes (tenant_id, created_at, id);
DROP INDEX shared.invite_codes_tenant_idx;
