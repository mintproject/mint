/**
 * What the models on a thread do, and what each of their inputs and outputs is, in the catalog
 * author's words: the help text of the Run map's side panel.
 *
 * Kept out of the model-tree query on purpose: if this read fails, the map loses its help text,
 * not its models.
 */
import { gql, useQuery } from '@apollo/client';
import { useMemo } from 'react';

import type { ModelRow } from '@/lib/model-map';

export const GetModelDescriptionsDocument = gql`
  query GetModelDescriptions($ids: [String!]!) {
    modelcatalog_configuration(where: { id: { _in: $ids } }) {
      id
      description
      usage_notes
      inputs {
        configuration_id
        input_id
        input {
          id
          description
        }
      }
      outputs {
        configuration_id
        output_id
        output {
          id
          description
        }
      }
    }
  }
`;

interface SpecDescription {
  id: string;
  description?: string | null;
}

export interface ModelDescriptionsData {
  modelcatalog_configuration: Array<{
    id: string;
    description?: string | null;
    usage_notes?: string | null;
    inputs?: Array<{ input?: SpecDescription | null }> | null;
    outputs?: Array<{ output?: SpecDescription | null }> | null;
  }>;
}

/** A row of the model list, with the ids of its outputs in declaration order. */
export type DescribedRow = ModelRow & {
  outputIds?: string[];
  needs: Array<ModelRow['needs'][number] & { description?: string | null }>;
  outputDescriptions?: (string | null | undefined)[];
  /** How to read what the model makes, in its author's words. */
  usageNotes?: string;
};

const clean = (text: string | null | undefined) => text?.trim() || undefined;

/** The rows with the descriptions the catalog has; a row the catalog does not describe is kept. */
export function withDescriptions<T extends DescribedRow>(
  rows: readonly T[],
  data: ModelDescriptionsData | undefined,
): T[] {
  if (!data) return [...rows];
  const byId = new Map(data.modelcatalog_configuration.map((cfg) => [cfg.id, cfg]));
  return rows.map((row) => {
    const cfg = byId.get(row.id);
    if (!cfg) return row;
    const specs = new Map<string, string | undefined>();
    for (const item of [
      ...(cfg.inputs ?? []).map((i) => i.input),
      ...(cfg.outputs ?? []).map((o) => o.output),
    ]) {
      if (item) specs.set(item.id, clean(item.description));
    }
    return {
      ...row,
      description: clean(row.description) ?? clean(cfg.description) ?? null,
      ...(clean(cfg.usage_notes) ? { usageNotes: clean(cfg.usage_notes) } : {}),
      needs: row.needs.map((need) => ({ ...need, description: specs.get(need.id) })),
      outputDescriptions: (row.outputIds ?? []).map((id) => specs.get(id)),
    };
  });
}

export function useModelDescriptions<T extends DescribedRow>(rows: readonly T[]): T[] {
  const ids = useMemo(() => [...new Set(rows.map((row) => row.id))].sort(), [rows]);
  const { data } = useQuery<ModelDescriptionsData>(GetModelDescriptionsDocument, {
    variables: { ids },
    skip: ids.length === 0,
  });
  return useMemo(() => withDescriptions(rows, data), [rows, data]);
}
