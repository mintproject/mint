/**
 * useProducedVariables: the standard variables that the given model
 * configurations (models or flows) produce as outputs, with how many of them
 * produce each. Lets a picker list "what the selected models produce" first.
 */
import { gql, useQuery } from '@apollo/client';
import { useMemo } from 'react';

export const ProducedVariablesDocument = gql`
  query GetProducedVariables($ids: [String!]!) {
    modelcatalog_configuration(where: { id: { _in: $ids } }) {
      id
      outputs {
        configuration_id
        output_id
        output {
          id
          presentations {
            dataset_specification_id
            presentation_id
            presentation {
              id
              standard_variable {
                id
                label
                description
              }
            }
          }
        }
      }
    }
  }
`;

interface ProducedVariablesData {
  modelcatalog_configuration: Array<{
    id: string;
    outputs?: Array<{
      output?: {
        presentations?: Array<{
          presentation?: {
            standard_variable?: {
              id?: string | null;
              label?: string | null;
              description?: string | null;
            } | null;
          } | null;
        }> | null;
      } | null;
    }> | null;
  }>;
}

export interface ProducedVariable {
  id: string;
  label: string;
  description: string | null;
  /** How many of the given configurations output this variable. */
  producers: number;
}

export function useProducedVariables(configurationIds: ReadonlyArray<string>): {
  variables: ProducedVariable[];
  loading: boolean;
} {
  const ids = useMemo(() => [...new Set(configurationIds)], [configurationIds]);
  const { data, loading } = useQuery<ProducedVariablesData>(ProducedVariablesDocument, {
    variables: { ids },
    skip: ids.length === 0,
  });

  const variables = useMemo(() => {
    if (ids.length === 0) return [];
    const found = new Map<string, ProducedVariable & { configurations: Set<string> }>();
    for (const configuration of data?.modelcatalog_configuration ?? []) {
      for (const row of configuration.outputs ?? []) {
        for (const presentation of row.output?.presentations ?? []) {
          const variable = presentation.presentation?.standard_variable;
          if (!variable?.id) continue;
          const entry = found.get(variable.id) ?? {
            id: variable.id,
            label: variable.label?.trim() || variable.id,
            description: variable.description?.trim() || null,
            producers: 0,
            configurations: new Set<string>(),
          };
          // One producer per configuration, however many outputs carry it.
          entry.configurations.add(configuration.id);
          entry.producers = entry.configurations.size;
          found.set(variable.id, entry);
        }
      }
    }
    return [...found.values()]
      .map(({ id, label, description, producers }) => ({ id, label, description, producers }))
      .sort((a, b) => b.producers - a.producers || a.label.localeCompare(b.label));
  }, [ids.length, data]);

  return { variables, loading: ids.length > 0 && loading };
}
