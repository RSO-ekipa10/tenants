-- Users create their own tenants, within limits (ADR-065). The per-user limit counts a user's tenants on every
-- creation; the hourly limit reads the newest rows through tenants_created_idx of 001.

CREATE INDEX tenants_creator_idx ON shared.tenants (created_by);
