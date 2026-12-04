import { gql } from '@apollo/client';

/**
 * Query for top-level regions (those with no parent).
 * Matches the legacy list-top.graphql query.
 */
export const LIST_TOP_REGIONS = gql`
  query ListTopRegions {
    region(where: { parent_region_id: { _is_null: true } }) {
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
