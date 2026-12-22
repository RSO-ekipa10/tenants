-- The rows of all tenants share these two tables, so the database checks the tenant as well as the queries do. A
-- statement sees what the settings of its transaction allow: the rows of app.tenant_id, the memberships of app.user_id,
-- the invite of app.invite_code, or with app.platform = 'on' what the platform needs (counting members, deleting old
-- codes). Without any of them it sees nothing and may write nothing.
--
-- FORCE, because the service's role owns the tables and an owner is otherwise exempt; a superuser always is. A later
-- migration that changes rows here has to set app.tenant_id too, or lift FORCE for its own transaction.

ALTER TABLE shared.memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE shared.memberships FORCE ROW LEVEL SECURITY;

CREATE POLICY memberships_of_tenant ON shared.memberships
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY memberships_of_user ON shared.memberships FOR SELECT
    USING (user_id = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY memberships_for_platform ON shared.memberships FOR SELECT
    USING (current_setting('app.platform', true) = 'on');

ALTER TABLE shared.invite_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE shared.invite_codes FORCE ROW LEVEL SECURITY;

CREATE POLICY invites_of_tenant ON shared.invite_codes
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
-- Whoever has the code may look it up and use it, before anyone knows its tenant. Locking the row needs the second one.
CREATE POLICY invite_by_code ON shared.invite_codes FOR SELECT
    USING (code_hash = NULLIF(current_setting('app.invite_code', true), ''));
CREATE POLICY invite_used_by_code ON shared.invite_codes FOR UPDATE
    USING (code_hash = NULLIF(current_setting('app.invite_code', true), ''));
-- A DELETE with a condition reads the rows first, hence both.
CREATE POLICY invites_read_by_platform ON shared.invite_codes FOR SELECT
    USING (current_setting('app.platform', true) = 'on');
CREATE POLICY invites_deleted_by_platform ON shared.invite_codes FOR DELETE
    USING (current_setting('app.platform', true) = 'on');
