/**
 * useRetiredConfigurationIds: the ids of catalog configurations (models and
 * flows) whose `valid_until` date has passed. Pickers and recommendations leave
 * these out; see `isRetiredOn` for the rule. A failed query yields an empty set
 * so the lists keep working.
 *
 * A retired configuration may name its successor in `replaced_by`. The hook
 * also returns that map and `updateTarget`, which follows a chain to the first
 * configuration that is not retired, with its label when the catalog gave one.
 */
import { gql, useQuery } from '@apollo/client';
import { useCallback, useMemo } from 'react';

import { isRetiredOn, updateTargetFor } from '@/lib/retired-configurations';

export const RetiredConfigurationsDocument = gql`
  query GetRetiredConfigurations {
    modelcatalog_configuration(where: { valid_until: { _is_null: false } }) {
      id
      valid_until
      replaced_by
    }
  }
`;

/** The labels of the configurations that retired ones point to. */
export const ConfigurationLabelsDocument = gql`
  query GetConfigurationLabels($ids: [String!]!) {
    modelcatalog_configuration(where: { id: { _in: $ids } }) {
      id
      label
    }
  }
`;

interface RetiredConfigurationsData {
  modelcatalog_configuration: Array<{
    id: string;
    valid_until?: string | null;
    replaced_by?: string | null;
  }>;
}

interface ConfigurationLabelsData {
  modelcatalog_configuration: Array<{ id: string; label?: string | null }>;
}

/** Where an update would lead. `label` is empty when the catalog gave none. */
export interface UpdateTarget {
  id: string;
  label: string;
}

const NONE: ReadonlySet<string> = new Set<string>();
const NO_SUCCESSORS: ReadonlyMap<string, string> = new Map<string, string>();
const NO_IDS: string[] = [];

export function useRetiredConfigurationIds(): {
  retiredIds: ReadonlySet<string>;
  loading: boolean;
  /** Retired configuration id to the id named in its `replaced_by`. */
  replacedBy: ReadonlyMap<string, string>;
  /** Where a retired configuration's update leads, or null when it leads nowhere. */
  updateTarget: (id: string) => UpdateTarget | null;
} {
  const { data, loading, error } = useQuery<RetiredConfigurationsData>(
    RetiredConfigurationsDocument,
    { fetchPolicy: 'cache-first' },
  );

  const retiredIds = useMemo<ReadonlySet<string>>(() => {
    if (error || !data) return NONE;
    const today = new Date();
    return new Set(
      data.modelcatalog_configuration
        .filter((row) => isRetiredOn(row.valid_until, today))
        .map((row) => row.id),
    );
  }, [data, error]);

  const replacedBy = useMemo<ReadonlyMap<string, string>>(() => {
    if (error || !data) return NO_SUCCESSORS;
    return new Map(
      data.modelcatalog_configuration.flatMap((row) =>
        retiredIds.has(row.id) && row.replaced_by ? [[row.id, row.replaced_by] as const] : [],
      ),
    );
  }, [data, error, retiredIds]);

  const successorIds = useMemo(
    () => (replacedBy.size === 0 ? NO_IDS : [...new Set(replacedBy.values())]),
    [replacedBy],
  );
  const labelsQ = useQuery<ConfigurationLabelsData>(ConfigurationLabelsDocument, {
    variables: { ids: successorIds },
    skip: successorIds.length === 0,
    fetchPolicy: 'cache-first',
  });
  const labels = useMemo(
    () =>
      new Map(
        (labelsQ.error ? [] : (labelsQ.data?.modelcatalog_configuration ?? [])).flatMap((row) =>
          row.label ? [[row.id, row.label] as const] : [],
        ),
      ),
    [labelsQ.data, labelsQ.error],
  );

  const updateTarget = useCallback(
    (id: string): UpdateTarget | null => {
      if (!retiredIds.has(id)) return null;
      const target = updateTargetFor(id, replacedBy, retiredIds);
      return target ? { id: target, label: labels.get(target) ?? '' } : null;
    },
    [retiredIds, replacedBy, labels],
  );

  return { retiredIds, loading, replacedBy, updateTarget };
}
