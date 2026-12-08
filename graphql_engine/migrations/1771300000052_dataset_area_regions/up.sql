-- Dataset areas: regions made from the extent of a CKAN dataset a user can see.
-- source_dataset_id holds the CKAN package id; no Hasura role may select it.
-- Design: docs/design/2026-12-08-guided-setup-dataset-area-region.md.
BEGIN;

INSERT INTO public.region_category (id, name) VALUES ('dataset_area', 'Dataset area')
ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.region ADD COLUMN source_dataset_id text;

COMMIT;
