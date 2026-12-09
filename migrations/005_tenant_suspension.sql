-- The platform admin suspends and reactivates tenants (ADR-065). status_version counts the status changes; the events
-- carry it, so a consumer can ignore one that arrives after a newer one. A suspended row says when and why.

ALTER TABLE shared.tenants
    ADD COLUMN status_version   integer     NOT NULL DEFAULT 0,
    ADD COLUMN suspended_at     timestamptz,
    ADD COLUMN suspended_reason text,
    ADD CONSTRAINT tenants_status_version_min CHECK (status_version >= 0),
    ADD CONSTRAINT tenants_suspension_complete CHECK (
        (status = 'suspended') = (suspended_at IS NOT NULL AND suspended_reason IS NOT NULL)
    ),
    ADD CONSTRAINT tenants_suspended_reason_length CHECK (char_length(suspended_reason) BETWEEN 1 AND 500);
