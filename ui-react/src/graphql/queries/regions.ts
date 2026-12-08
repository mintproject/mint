import { gql } from '@apollo/client';

/** Category of the per-dataset areas that Guided setup creates. Never listed to everyone. */
export const DATASET_AREA_CATEGORY_ID = 'dataset_area';

/**
 * Where fragment for every shared region list: leaves dataset areas out but keeps rows with no
 * category (`_neq` alone would drop them). It uses `_or`, so combine it with other conditions
 * through `_and`, never as a sibling `_or`.
 */
export const SHARED_REGION_WHERE = `_or: [{ category_id: { _is_null: true } }, { category_id: { _neq: "${DATASET_AREA_CATEGORY_ID}" } }]`;

/** The same fragment as an object, for where variables. */
export const SHARED_REGION_WHERE_INPUT = {
  _or: [{ category_id: { _is_null: true } }, { category_id: { _neq: DATASET_AREA_CATEGORY_ID } }],
};

/** Drop the dataset-area category from a `ListRegionCategories` answer. */
export function withoutDatasetAreaCategory<T extends { id: string }>(
  categories: readonly T[] | null | undefined,
): T[] {
  return (categories ?? []).filter((category) => category.id !== DATASET_AREA_CATEGORY_ID);
}

/**
 * Query for top-level regions (those with no parent).
 * Matches the legacy list-top.graphql query.
 */
export const LIST_TOP_REGIONS = gql`
  query ListTopRegions {
    region(where: { parent_region_id: { _is_null: true }, ${SHARED_REGION_WHERE} }) {
      id
      name
      model_catalog_uri
      geometries {
        geometry
      }
    }
  }
`;

/**
 * Container regions an import can be placed under: top-level regions with no
 * category (countries and states). Top-level SUBSIDE AOIs carry a category and
 * are left out.
 */
export const LIST_REGION_IMPORT_PARENTS = gql`
  query ListRegionImportParents {
    region(
      where: { parent_region_id: { _is_null: true }, category_id: { _is_null: true } }
      order_by: { name: asc }
    ) {
      id
      name
    }
  }
`;
