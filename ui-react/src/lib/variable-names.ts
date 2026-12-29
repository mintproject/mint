/**
 * Human-readable names for inputs, outputs and standard variables. A standard variable's own
 * label is its code name (`document_collection__sensemaking_report`); a person reads the
 * label of the dataset spec ("Sensemaking report"). Display only: matching keeps using ids.
 */

/** The last segment of a URI, or the value itself when it has none. */
function lastSegment(value: string): string {
  return value.split(/[/#]/).filter(Boolean).pop() ?? value;
}

/** A code name or URI shown as words: "document_collection__sensemaking_report" -> "Document collection sensemaking report". */
export function humanizeVariable(codeOrUri: string): string {
  const words = lastSegment(codeOrUri.trim()).replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!words) return codeOrUri;
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The value looks like a URI or a code name, not something written for a person. */
export function isCodeLike(value: string): boolean {
  return (
    /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ||
    value.includes('__') ||
    /^[a-z0-9]+(_[a-z0-9]+)+$/.test(value)
  );
}

/**
 * The name of an input or output: the dataset spec's label when someone wrote one, else the
 * standard variable's code name in words.
 */
export function ioDisplayName(args: {
  label?: string | null;
  variableLabel?: string | null;
}): string {
  const label = args.label?.trim();
  if (label && !isCodeLike(label)) return label;
  const variable = args.variableLabel?.trim();
  if (variable) return humanizeVariable(variable);
  return label ? humanizeVariable(label) : '';
}

/** What `variableDisplayName` reads of a model. A `RunMapModel` fits. */
export interface NamedVariableModel {
  outputLabels?: string[];
  outputVarIds?: string[][];
  needs?: { name: string; varIds: string[] }[];
}

const slugOf = (value: string) => lastSegment(value.trim()).toLowerCase();

/**
 * A bare variable (an outcome, a filter): the label of an output, then an input, on these
 * models that carries it, else a readable label of the variable if one is given, else its
 * code name in words.
 */
export function variableDisplayName(
  variableIdOrLabel: string,
  models: readonly NamedVariableModel[] = [],
  fallbackLabel?: string | null,
): string {
  const wanted = slugOf(variableIdOrLabel);
  const same = (id: string) => id === variableIdOrLabel || slugOf(id) === wanted;
  for (const model of models) {
    const index = (model.outputVarIds ?? []).findIndex((ids) => ids.some(same));
    const label = index >= 0 ? model.outputLabels?.[index] : undefined;
    if (label && !isCodeLike(label)) return label;
  }
  for (const model of models) {
    const need = (model.needs ?? []).find((item) => item.varIds.some(same));
    if (need && !isCodeLike(need.name)) return need.name;
  }
  const fallback = fallbackLabel?.trim();
  if (fallback && !isCodeLike(fallback)) return fallback;
  return humanizeVariable(fallback || variableIdOrLabel);
}
