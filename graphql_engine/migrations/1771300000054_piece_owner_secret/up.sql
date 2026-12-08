BEGIN;

-- Owner-provided credentials for flow pieces whose code is in a private
-- repository (docs/design/2026-12-08-owner-credentials-for-flow-pieces.md).
-- A new scope, piece_owner: one credential the piece's owner stores, used by
-- the steps of every approved run of that owner's pieces. Like the rest of
-- adapter.secret it is reachable only with the admin secret.
ALTER TABLE adapter.secret DROP CONSTRAINT secret_scope_check;
ALTER TABLE adapter.secret
    ADD CONSTRAINT secret_scope_check CHECK (scope IN ('model_owner', 'user', 'piece_owner'));

-- repository: the one GitHub repository (owner/name, lower case) the credential
-- may be used for. For a piece_owner row configuration_id repeats it, so the
-- identity key below is (owner, name, repository). expires_at: the token's
-- expiry when GitHub reported one.
ALTER TABLE adapter.secret
    ADD COLUMN repository TEXT,
    ADD COLUMN expires_at TIMESTAMPTZ;

ALTER TABLE adapter.secret
    ADD CONSTRAINT secret_piece_owner_repository_check CHECK (
        (scope = 'piece_owner' AND repository IS NOT NULL AND repository = configuration_id)
        OR (scope <> 'piece_owner' AND repository IS NULL)
    );

-- An owner's emergency stop (delete while runs are bound) is audited apart from a delete.
ALTER TABLE adapter.secret_event DROP CONSTRAINT secret_event_event_check;
ALTER TABLE adapter.secret_event
    ADD CONSTRAINT secret_event_event_check
    CHECK (event IN ('created', 'replaced', 'deleted', 'bound', 'issued', 'mismatch', 'revoked'));

CREATE UNIQUE INDEX secret_piece_owner_key
    ON adapter.secret (owner_username, name, configuration_id)
    WHERE scope = 'piece_owner';

-- A replaced piece_owner credential keeps its previous version (ciphertext
-- only) until no active run is bound to it, so rotating never breaks a run that
-- already started. Rows are purged by the adapter's poller. No FK to secret: the
-- adapter deletes the rows with the credential. Admin-only, like adapter.secret.
CREATE TABLE adapter.secret_version (
    secret_id uuid NOT NULL,
    version INTEGER NOT NULL,
    ciphertext TEXT NOT NULL,
    fields TEXT[] NOT NULL DEFAULT '{}',
    superseded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (secret_id, version)
);

COMMIT;
