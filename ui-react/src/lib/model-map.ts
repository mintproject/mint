/**
 * Contract matching and adapter-path search over a model's declared outputs.
 *
 * The Run map uses these to show which adapter conversions could carry a model's
 * output to the thread's desired outcome (hints only: a conversion is never a node
 * of a run), and to describe a node's contracts in the detail panel.
 */
import { slugFromUri } from '@/lib/uri';

/** What the Models step knows about one catalog configuration. */
export interface ModelRow {
  id: string;
  searchIds: string[];
  name: string;
  description?: string | null;
  region: string;
  producesIds: string[];
  producesLabels: string[];
  /** One reader-facing name per declared output that has a variable, for the card's chips. */
  producesNames: string[];
  outputContracts: { id: string; label?: string | null; format?: string | null }[];
  /** One label per declared output, in declaration order. */
  outputLabels: string[];
  /** The standard-variable ids of each declared output, in declaration order. */
  outputVarIds: string[][];
  /** The catalog id of each declared output, in declaration order. */
  outputIds?: string[];
  /** `id` is the catalog id of the input, which is what a graph link names. */
  needs: { id: string; name: string; varIds: string[]; varLabels: string[]; optional: boolean }[];
  /** The configuration is a flow (a graph of pieces), not a single model. */
  isFlow: boolean;
  /** A step of the flow pauses for review, which a graph does not allow. */
  pauses: boolean;
  /** The flow has an input that takes a set of files as one input. */
  takesCollection: boolean;
  /** Retired from the catalog (`valid_until` has passed) but still on the thread. */
  retired?: boolean;
}

export interface AdapterTransform {
  id?: string | null;
  name?: string | null;
  description?: string | null;
  contracts: Array<{
    id?: string | null;
    role: string;
    standard_variable_uri?: string | null;
    format?: string | null;
    unit?: string | null;
  }>;
}

export type ModelMapNodeKind = 'model' | 'etl';

export interface ModelMapNode {
  id: string;
  kind: ModelMapNodeKind;
  label: string;
  subtitle: string;
  description?: string | null;
  standardVariableUri?: string | null;
  format?: string | null;
  unit?: string | null;
  model?: ModelRow;
  transform?: AdapterTransform;
}

export function contractUri(contract: { standard_variable_uri?: string | null }): string {
  return contract.standard_variable_uri?.trim().toLowerCase() ?? '';
}

export function contractMatches(
  current: { standard_variable_uri?: string | null; format?: string | null },
  required: { standard_variable_uri?: string | null; format?: string | null },
): boolean {
  const currentUri = contractUri(current);
  const requiredUri = contractUri(required);
  if (currentUri && requiredUri) return currentUri === requiredUri;
  return Boolean(current.format && required.format && current.format === required.format);
}

export function displayVariable(
  uri?: string | null,
  label?: string | null,
  format?: string | null,
): string {
  if (format === 'cbc-mf6' && !uri) return 'MODFLOW 6 CBC output';
  if (label) return label;
  if (uri) return slugFromUri(uri);
  if (format) return format;
  return 'Unlabeled SVO';
}

export function findAdapterPath(
  row: Pick<ModelRow, 'outputContracts'>,
  transforms: AdapterTransform[],
  outcome?: string | null,
): AdapterTransform[] {
  if (!outcome) return [];
  const outputs = row.outputContracts.map((output) => ({
    standard_variable_uri: output.id,
    format: output.format,
  }));
  const queue: Array<{
    contract: { standard_variable_uri?: string | null; format?: string | null };
    path: AdapterTransform[];
  }> = outputs.map((contract) => ({ contract, path: [] }));
  const visited = new Set<string>();
  const target = { standard_variable_uri: outcome };

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (contractMatches(current.contract, target)) return current.path;
    const signature = `${current.contract.standard_variable_uri ?? ''}|${current.contract.format ?? ''}`;
    if (visited.has(signature) || current.path.length >= 6) continue;
    visited.add(signature);

    for (const transform of transforms) {
      if (current.path.some((step) => step.id === transform.id)) continue;
      const inputs = transform.contracts.filter((contract) => contract.role === 'input');
      const outputs = transform.contracts.filter((contract) => contract.role === 'output');
      if (!inputs.some((input) => contractMatches(current.contract, input))) continue;
      for (const output of outputs) {
        queue.push({
          contract: output,
          path: [...current.path, transform],
        });
      }
    }
  }
  return [];
}

export function mapNodesForModel(
  row: ModelRow,
  transforms: AdapterTransform[],
  outcome: string | null,
): ModelMapNode[] {
  const nodes: ModelMapNode[] = [
    {
      id: `${row.id}-model`,
      kind: 'model',
      label: 'Model',
      subtitle: `${row.name} · Model application`,
      description: row.description,
      model: row,
    },
  ];
  const path = findAdapterPath(row, transforms, outcome);
  path.forEach((transform, index) => {
    const output = transform.contracts.find((contract) => contract.role === 'output');
    nodes.push({
      id: `${row.id}-etl-${index}`,
      kind: 'etl',
      label: transform.name ?? transform.id ?? `SVO ETL ${index + 1}`,
      subtitle: 'Adapter transform',
      description: transform.description,
      standardVariableUri: output?.standard_variable_uri,
      format: output?.format,
      unit: output?.unit,
      transform,
      model: row,
    });
  });
  return nodes;
}
