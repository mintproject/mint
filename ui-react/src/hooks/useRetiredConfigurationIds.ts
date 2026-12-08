/**
 * useRetiredConfigurationIds: the ids of catalog configurations (models and
 * flows) whose `valid_until` date has passed. Pickers and recommendations leave
 * these out; see `isRetiredOn` for the rule. A failed query yields an empty set
 * so the lists keep working.
 */
import { gql, useQuery } from '@apollo/client';
import { useMemo } from 'react';

import { isRetiredOn } from '@/lib/retired-configurations';

export const RetiredConfigurationsDocument = gql`
  query GetRetiredConfigurations {
    modelcatalog_configuration(where: { valid_until: { _is_null: false } }) {
      id
      valid_until
    }
  }
`;

interface RetiredConfigurationsData {
  modelcatalog_configuration: Array<{ id: string; valid_until?: string | null }>;
}

const NONE: ReadonlySet<string> = new Set<string>();

export function useRetiredConfigurationIds(): {
  retiredIds: ReadonlySet<string>;
  loading: boolean;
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

  return { retiredIds, loading };
}
