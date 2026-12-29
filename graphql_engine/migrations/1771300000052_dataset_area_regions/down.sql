BEGIN;

ALTER TABLE public.region DROP COLUMN IF EXISTS source_dataset_id;

-- Dataset areas stay when problem statements point at them: keep the category then.
DELETE FROM public.region_category
WHERE id = 'dataset_area'
  AND NOT EXISTS (SELECT 1 FROM public.region WHERE category_id = 'dataset_area');

COMMIT;
