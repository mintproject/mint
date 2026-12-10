-- PostgreSQL cannot drop a value from an enum. Removing UPDATE_MODEL would mean
-- rebuilding public.thread_events and rewriting thread_provenance.event, which is not
-- worth it for an unused label. This down migration is deliberately a no-op: the value
-- stays, and nothing writes it once the code that does is rolled back.
SELECT 1;
