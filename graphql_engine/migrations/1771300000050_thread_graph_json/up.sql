BEGIN;

-- The thread's graph of models: one JSON snapshot of the nodes (thread model
-- configuration ids) and the links between their outputs and inputs, as
-- {nodes: [{key, model_id}], links: [{from: {node, output}, to: {node, input}}],
-- updated_by, updated_at}. NULL until a graph is saved. Read and written under
-- the thread's existing row permissions (see metadata/tables.yaml).
ALTER TABLE public.thread ADD COLUMN graph_json jsonb;

COMMIT;
