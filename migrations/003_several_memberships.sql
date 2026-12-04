-- A user may be a member of several tenants (organizations), with a role of its own in each (ADR-059).
--
-- 001 allowed one tenant per user through a unique constraint on user_id; it goes. The primary key (tenant_id, user_id)
-- stays, so the same tenant twice is still refused. The index serves a user's memberships in the order of joining:
-- GET /v1/me/organizations and the reconciler, which walks all memberships of a user.

ALTER TABLE shared.memberships DROP CONSTRAINT memberships_user_id_key;

CREATE INDEX memberships_user_idx ON shared.memberships (user_id, joined_at, tenant_id);
