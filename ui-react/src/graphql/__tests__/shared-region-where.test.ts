/**
 * Every list of regions shown to everyone leaves dataset areas out, and keeps regions that have
 * no category (`_neq` alone would drop them).
 */
import { print } from 'graphql';
import { describe, expect, it } from 'vitest';

import { GET_CATALOG_COUNTS } from '@/graphql/queries/catalog-counts';
import {
  LIST_REGION_IMPORT_PARENTS,
  LIST_TOP_REGIONS,
  SHARED_REGION_WHERE,
  SHARED_REGION_WHERE_INPUT,
  withoutDatasetAreaCategory,
} from '@/graphql/queries/regions';
import { LIST_BOUNDARY_SETS, boundarySetCountsQuery, regionWhere } from '@/lib/boundary-sets';

const normalize = (text: string) => text.replace(/\s+/g, ' ');
const fragment = normalize(SHARED_REGION_WHERE);

/** The fragment as graphql-js prints it inside a query, so spacing cannot matter. */
function printed(doc: Parameters<typeof print>[0]) {
  return normalize(print(doc));
}

const NULL_OR_NEQ = '_or: [{category_id: {_is_null: true}}, {category_id: {_neq: "dataset_area"}}]';

describe('shared region where', () => {
  it('keeps null categories and drops dataset_area', () => {
    expect(fragment).toContain('_is_null: true');
    expect(fragment).toContain('_neq: "dataset_area"');
    expect(SHARED_REGION_WHERE_INPUT).toEqual({
      _or: [{ category_id: { _is_null: true } }, { category_id: { _neq: 'dataset_area' } }],
    });
  });

  it('is in LIST_TOP_REGIONS', () => {
    expect(printed(LIST_TOP_REGIONS)).toContain(NULL_OR_NEQ);
  });

  it('is in LIST_BOUNDARY_SETS', () => {
    expect(printed(LIST_BOUNDARY_SETS)).toContain(NULL_OR_NEQ);
  });

  it('is in the home page region count', () => {
    expect(printed(GET_CATALOG_COUNTS)).toContain(NULL_OR_NEQ);
  });

  it('is in every boundary set count', () => {
    for (const where of [
      { kind: 'set' as const, parentId: null, categoryId: null },
      { kind: 'set' as const, parentId: 'p', categoryId: 'hydrology' },
    ]) {
      expect(regionWhere(where)).toMatchObject(SHARED_REGION_WHERE_INPUT);
    }
    const { variables } = boundarySetCountsQuery([
      { key: '|', parentId: null, categoryId: null, label: 'Top-level regions' },
    ]);
    expect(variables.w0).toMatchObject(SHARED_REGION_WHERE_INPUT);
  });

  it('does not collide with the category layer own _or', () => {
    const where = regionWhere({ kind: 'category', categoryId: 'hydrology' });
    expect(where).not.toHaveProperty('_or');
    expect(where._and).toEqual(
      expect.arrayContaining([
        SHARED_REGION_WHERE_INPUT,
        expect.objectContaining({ _or: expect.any(Array) }),
      ]),
    );
  });

  it('leaves the import-parent list alone (it already requires no category)', () => {
    expect(printed(LIST_REGION_IMPORT_PARENTS)).toContain('category_id: {_is_null: true}');
  });

  it('drops the dataset_area category from a category list', () => {
    const rows = [{ id: 'hydrology' }, { id: 'dataset_area' }, { id: 'admin' }];
    expect(withoutDatasetAreaCategory(rows).map((c) => c.id)).toEqual(['hydrology', 'admin']);
    expect(withoutDatasetAreaCategory(undefined)).toEqual([]);
  });
});
