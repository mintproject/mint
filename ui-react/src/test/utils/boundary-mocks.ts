import {
  LIST_BOUNDARY_SET_REGIONS,
  LIST_BOUNDARY_SETS,
  boundarySetCountsQuery,
  boundarySetsFrom,
  regionWhere,
  type BoundarySetRow,
} from '@/lib/boundary-sets';

/** Apollo mocks for the set list, the counts, and each set's regions. */
export function boundaryMocks(
  rows: BoundarySetRow[],
  regionsBySet: Array<{ parentId: string | null; categoryId: string | null; regions: unknown[] }>,
) {
  const sets = boundarySetsFrom(rows);
  const setList = { request: { query: LIST_BOUNDARY_SETS }, result: { data: { region: rows } } };
  if (sets.length === 0) return [setList];
  const counts = boundarySetCountsQuery(sets);
  return [
    setList,
    {
      request: { query: counts.query, variables: counts.variables },
      result: {
        data: Object.fromEntries(
          sets.map((set, index) => [
            `s${index}`,
            {
              aggregate: {
                count:
                  regionsBySet.find(
                    (r) => r.parentId === set.parentId && r.categoryId === set.categoryId,
                  )?.regions.length ?? 0,
              },
            },
          ]),
        ),
      },
    },
    ...regionsBySet.map(({ parentId, categoryId, regions }) => ({
      request: {
        query: LIST_BOUNDARY_SET_REGIONS,
        variables: { where: regionWhere({ kind: 'set', parentId, categoryId }) },
      },
      result: { data: { region: regions } },
    })),
  ];
}
