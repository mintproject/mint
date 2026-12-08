/**
 * Boundary sets for the Framing step's spatial map.
 *
 * A boundary set is every registered region that shares one parent and one category, for
 * example Texas · Hydrology or Kenya · Administrative Level 3. Regions with no parent form
 * sets of their own, grouped by category. The map lists the sets from a small query and
 * fetches shapes only for the set the user picks.
 */
import { gql, type DocumentNode } from '@apollo/client';
import { SHARED_REGION_WHERE, SHARED_REGION_WHERE_INPUT } from '@/graphql/queries/regions';

/** One row of the distinct (parent, category) query. */
export interface BoundarySetRow {
  parent_region_id?: string | null;
  category_id?: string | null;
  parent_region?: { name?: string | null } | null;
  region_category?: { name?: string | null } | null;
}

export interface BoundarySet {
  /** `parent|category`, with an empty string for a missing part. */
  key: string;
  parentId: string | null;
  categoryId: string | null;
  label: string;
}

/** Where clause for a set's regions, or for an older whole-category layer. */
export type RegionWhere = Record<string, unknown>;

const URI_PREFIX = 'mint://regions/';
/** Path parts that stand for "no parent" and "no category" in a set's address. */
const TOP = '_top';
const NONE = '_none';

export function boundarySetKey(parentId: string | null, categoryId: string | null): string {
  return `${parentId ?? ''}|${categoryId ?? ''}`;
}

function setLabel(row: BoundarySetRow): string {
  const category = row.region_category?.name?.trim() || row.category_id || '';
  if (row.parent_region_id) {
    const parent = row.parent_region?.name?.trim() || row.parent_region_id;
    return category ? `${parent} · ${category}` : `${parent} · Uncategorized`;
  }
  return category ? `Top-level · ${category}` : 'Top-level regions';
}

/** The sets, sorted by label, from the distinct (parent, category) rows. */
export function boundarySetsFrom(rows: BoundarySetRow[]): BoundarySet[] {
  const sets = new Map<string, BoundarySet>();
  for (const row of rows) {
    const parentId = row.parent_region_id || null;
    const categoryId = row.category_id || null;
    const key = boundarySetKey(parentId, categoryId);
    if (!sets.has(key)) sets.set(key, { key, parentId, categoryId, label: setLabel(row) });
  }
  return [...sets.values()].sort((a, b) => a.label.localeCompare(b.label));
}

/** The address a set is saved under: `mint://regions/<parent or _top>/<category or _none>`. */
export function boundarySetUri(set: Pick<BoundarySet, 'parentId' | 'categoryId'>): string {
  const part = (value: string | null, empty: string) => (value ? encodeURIComponent(value) : empty);
  return `${URI_PREFIX}${part(set.parentId, TOP)}/${part(set.categoryId, NONE)}`;
}

export type ParsedRegionUri =
  | { kind: 'set'; parentId: string | null; categoryId: string | null }
  /** The older address, one category across every parent: `mint://regions/hydrology`. */
  | { kind: 'category'; categoryId: string };

/** Read a registered-region address, or null when it is not one. */
export function parseRegionUri(uri: string | null | undefined): ParsedRegionUri | null {
  const text = uri?.trim() ?? '';
  if (!text.startsWith(URI_PREFIX)) return null;
  const parts = text.slice(URI_PREFIX.length).split('/').filter(Boolean).map(decodeURIComponent);
  if (parts.length === 1 && parts[0]) return { kind: 'category', categoryId: parts[0] };
  if (parts.length === 2) {
    const [parent, category] = parts as [string, string];
    return {
      kind: 'set',
      parentId: parent === TOP ? null : parent,
      categoryId: category === NONE ? null : category,
    };
  }
  return null;
}

/** The Hasura where clause for the regions an address stands for. */
export function regionWhere(parsed: ParsedRegionUri): RegionWhere {
  if (parsed.kind === 'category') {
    // As before: the category and its child categories, under any parent.
    // The shared exclusion has its own `_or`, so both go under `_and`.
    return {
      parent_region_id: { _is_null: false },
      _and: [
        SHARED_REGION_WHERE_INPUT,
        {
          _or: [
            { category_id: { _eq: parsed.categoryId } },
            {
              region_category: {
                category_trees: { region_category_parent_id: { _eq: parsed.categoryId } },
              },
            },
          ],
        },
      ],
    };
  }
  return {
    parent_region_id: parsed.parentId ? { _eq: parsed.parentId } : { _is_null: true },
    category_id: parsed.categoryId ? { _eq: parsed.categoryId } : { _is_null: true },
    ...SHARED_REGION_WHERE_INPUT,
  };
}

/** Every (parent, category) pair that has regions. No shapes. */
export const LIST_BOUNDARY_SETS = gql`
  query ListBoundarySets {
    region(
      where: { ${SHARED_REGION_WHERE} }
      distinct_on: [parent_region_id, category_id]
      order_by: [{ parent_region_id: asc }, { category_id: asc }]
    ) {
      parent_region_id
      category_id
      parent_region {
        name
      }
      region_category {
        name
      }
    }
  }
`;

/** The regions, with shapes, of one set or one older whole-category layer. */
export const LIST_BOUNDARY_SET_REGIONS = gql`
  query ListBoundarySetRegions($where: region_bool_exp!) {
    region(where: $where, order_by: { name: asc }) {
      id
      name
      category_id
      region_category {
        id
        name
      }
      geometries {
        geometry
      }
    }
  }
`;

/**
 * One query that counts every set's regions, one aliased aggregate per set (`s0`, `s1`, ...).
 * Kept apart from the set list, so a deployment without aggregates loses the numbers only.
 */
export function boundarySetCountsQuery(sets: BoundarySet[]): {
  query: DocumentNode;
  variables: Record<string, RegionWhere>;
} {
  const variables: Record<string, RegionWhere> = {};
  const params: string[] = [];
  const fields: string[] = [];
  sets.forEach((set, index) => {
    variables[`w${index}`] = regionWhere({
      kind: 'set',
      parentId: set.parentId,
      categoryId: set.categoryId,
    });
    params.push(`$w${index}: region_bool_exp!`);
    fields.push(`s${index}: region_aggregate(where: $w${index}) { aggregate { count } }`);
  });
  const text = `query BoundarySetCounts(${params.join(', ')}) { ${fields.join(' ')} }`;
  return { query: gql(text), variables };
}

/** Set key -> region count, from the counts query's answer. */
export function boundarySetCounts(
  sets: BoundarySet[],
  data: Record<string, { aggregate?: { count?: number | null } | null } | null> | undefined,
): Record<string, number> {
  const counts: Record<string, number> = {};
  if (!data) return counts;
  sets.forEach((set, index) => {
    const count = data[`s${index}`]?.aggregate?.count;
    if (typeof count === 'number') counts[set.key] = count;
  });
  return counts;
}
