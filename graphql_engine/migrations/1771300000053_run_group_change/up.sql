-- Append-only record of run-group access changes made through DYNAMO.
-- The Ensemble Manager inserts one row per change, step and refusal, as the caller;
-- Hasura sets actor from the session. No Hasura role may select, update or delete rows.
-- Design: docs/design/2026-12-08-admin-access-page.md.
BEGIN;

CREATE TABLE public.run_group_change (
    id uuid PRIMARY KEY DEFAULT public.gen_random_uuid(),
    created_at timestamptz NOT NULL DEFAULT now(),
    request_id text NOT NULL CHECK (char_length(request_id) <= 64),
    actor text NOT NULL CHECK (char_length(actor) <= 128),
    action text NOT NULL CHECK (action IN ('add_member', 'remove_member', 'make_run_admin')),
    step text CHECK (step IN ('update', 'remove', 'add_admin', 'add_back_member')),
    -- Validated usernames are at most 64 characters; a refused name is '<invalid>'.
    target text NOT NULL CHECK (char_length(target) <= 64),
    group_id text NOT NULL CHECK (char_length(group_id) <= 64),
    status text CHECK (char_length(status) <= 64),
    outcome text NOT NULL CHECK (outcome IN ('ok', 'refused', 'failed')),
    final_state text CHECK (final_state IN ('owner', 'admin', 'member', 'none'))
);

CREATE INDEX run_group_change_created_at_idx ON public.run_group_change (created_at);

COMMIT;
