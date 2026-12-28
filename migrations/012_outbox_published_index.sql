-- The hourly purge looks for the rows published long ago. Without the index it reads the whole table, and a flood of
-- events would take it past the statement timeout: the table would then never shrink again.
CREATE INDEX outbox_published_idx ON shared.outbox (published_at) WHERE published_at IS NOT NULL;
