-- The limit on the role changes of an organization counts their events of the last hour on every change. The outbox has
-- them all, those of the version before too, and keeps each far longer than an hour.
CREATE INDEX outbox_subject_idx ON shared.outbox (subject, created_at);
