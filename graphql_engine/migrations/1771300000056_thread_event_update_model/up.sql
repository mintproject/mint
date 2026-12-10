-- Provenance event for moving a thread model to the version that replaced it
-- (docs/design/2026-12-10-update-retired-thread-models.md).
-- Hasura runs each migration in one transaction. ADD VALUE is allowed inside one from
-- PostgreSQL 12, with the limit that the new value cannot be used until the transaction
-- commits; this migration does not use it. IF NOT EXISTS makes a re-run harmless.
ALTER TYPE public.thread_events ADD VALUE IF NOT EXISTS 'UPDATE_MODEL';
