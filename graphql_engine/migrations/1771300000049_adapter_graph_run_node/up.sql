BEGIN;

-- One row for each node of a graph run (a graph plan runs as one pipeline). The adapter
-- inserts the rows when the run is submitted (status 'queued') and the poller keeps
-- status and outputs_json up to date from the run's task detail. identity_hash is the
-- node's identity computed at submit; a later run of the same thread graph by the same
-- user reuses a completed node with an equal identity and records where its outputs
-- came from in the reused_from_* columns.
CREATE TABLE adapter.graph_run_node (
    run_id               TEXT        NOT NULL REFERENCES adapter.workflow_run(id) ON DELETE CASCADE,
    node_key             TEXT        NOT NULL,
    node_kind            TEXT        NOT NULL,
    configuration_id     TEXT,
    status               TEXT        NOT NULL,
    identity_hash        TEXT,
    reused_from_run_id   TEXT,
    reused_from_node_key TEXT,
    outputs_json         JSONB,
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (run_id, node_key)
);

COMMIT;
