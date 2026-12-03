-- The tenant registry (plan sections 6.5 and 9). Nothing in it belongs to one tenant, so it all lives in the schema
-- "shared". The service makes the ids (UUIDv7) and the timestamps (its clock, millisecond precision, so the keyset
-- cursors are exact). Constraints are the last guard (DM-10); foreign keys stay inside this database (DM-02).

CREATE SCHEMA IF NOT EXISTS shared;

CREATE TABLE shared.tenants (
    id         uuid        PRIMARY KEY,
    name       text        NOT NULL,
    slug       text        NOT NULL,
    status     text        NOT NULL DEFAULT 'active',
    created_by text        NOT NULL,
    created_at timestamptz NOT NULL,
    CONSTRAINT tenants_name_length CHECK (char_length(name) BETWEEN 1 AND 100),
    CONSTRAINT tenants_slug_format CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$'),
    CONSTRAINT tenants_status_values CHECK (status IN ('active', 'suspended')),
    CONSTRAINT tenants_slug_key UNIQUE (slug)
);

-- The tenant list's keyset order.
CREATE INDEX tenants_created_idx ON shared.tenants (created_at, id);

CREATE TABLE shared.memberships (
    tenant_id  uuid        NOT NULL REFERENCES shared.tenants (id),
    user_id    text        NOT NULL,
    role       text        NOT NULL,
    joined_at  timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, user_id),
    CONSTRAINT memberships_role_values CHECK (role IN ('trader', 'tenant-admin')),
    -- One tenant per user, for now.
    CONSTRAINT memberships_user_id_key UNIQUE (user_id)
);

-- The member list's keyset order within a tenant.
CREATE INDEX memberships_joined_idx ON shared.memberships (tenant_id, joined_at, user_id);

CREATE TABLE shared.invite_codes (
    -- SHA-256 hex of the code; the code itself is shown once and never stored.
    code_hash  text        PRIMARY KEY,
    tenant_id  uuid        NOT NULL REFERENCES shared.tenants (id),
    role       text        NOT NULL,
    max_uses   integer     NOT NULL,
    uses       integer     NOT NULL DEFAULT 0,
    expires_at timestamptz NOT NULL,
    created_by text        NOT NULL,
    created_at timestamptz NOT NULL,
    CONSTRAINT invite_codes_role_values CHECK (role IN ('trader', 'tenant-admin')),
    CONSTRAINT invite_codes_max_uses_positive CHECK (max_uses > 0),
    CONSTRAINT invite_codes_uses_range CHECK (uses >= 0 AND uses <= max_uses)
);

CREATE INDEX invite_codes_tenant_idx ON shared.invite_codes (tenant_id);

-- Transactional outbox (REL-01): written in the transaction of the change it reports.
CREATE TABLE shared.outbox (
    id           uuid        PRIMARY KEY,
    aggregate_id text        NOT NULL,
    -- The NATS subject, e.g. chance.tenants.TenantCreated.<tenantId>.
    subject      text        NOT NULL,
    type         text        NOT NULL,
    -- The whole CloudEvent.
    payload      jsonb       NOT NULL,
    created_at   timestamptz NOT NULL,
    published_at timestamptz,
    attempts     integer     NOT NULL DEFAULT 0,
    last_error   text
);

-- What a relay looks for: the oldest rows not published yet.
CREATE INDEX outbox_unpublished_idx ON shared.outbox (created_at) WHERE published_at IS NULL;
