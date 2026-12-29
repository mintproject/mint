/**
 * Shared inputs: inputs on different models of a run that take the same standard variable and
 * that no link feeds. Each reads a dataset, and they usually should read the same one, so the
 * Inputs step offers one dataset for all of them and the Run map marks them.
 *
 * Nothing about a group is stored. A group is a fact of the models on the thread; whether its
 * members read the same dataset is a fact of their bindings.
 */

/** One input that reads a dataset. */
export interface SharedInputCandidate {
  modelId: string;
  modelName: string;
  inputId: string;
  inputName: string;
  /** The standard-variable ids of the input; the first names it. */
  variableIds: readonly string[];
  /** Fed by another model's output: it reads no dataset, so it is never in a group. */
  linked: boolean;
}

export interface SharedInputGroup {
  /** The standard variable the members share. */
  variableId: string;
  /** In the order given; the first is the one whose dataset choice the others follow. */
  members: SharedInputCandidate[];
}

export const sharedInputKey = (modelId: string, inputId: string) => `${modelId}#${inputId}`;

/** The groups of two or more inputs, on two or more models, that share a standard variable. */
export function sharedInputGroups(candidates: readonly SharedInputCandidate[]): SharedInputGroup[] {
  const byVariable = new Map<string, SharedInputCandidate[]>();
  for (const candidate of candidates) {
    const variableId = candidate.variableIds[0];
    if (candidate.linked || !variableId) continue;
    byVariable.set(variableId, [...(byVariable.get(variableId) ?? []), candidate]);
  }
  const groups: SharedInputGroup[] = [];
  for (const [variableId, members] of byVariable) {
    if (new Set(members.map((member) => member.modelId)).size < 2) continue;
    groups.push({ variableId, members });
  }
  return groups;
}

/** Each member's group, by `sharedInputKey`. */
export function groupByMember(groups: readonly SharedInputGroup[]): Map<string, SharedInputGroup> {
  const out = new Map<string, SharedInputGroup>();
  for (const group of groups) {
    for (const member of group.members) {
      out.set(sharedInputKey(member.modelId, member.inputId), group);
    }
  }
  return out;
}

/** The other members' model names, for "same dataset as X and Y". */
export function otherMemberNames(group: SharedInputGroup, modelId: string): string[] {
  return [
    ...new Set(
      group.members.filter((member) => member.modelId !== modelId).map((m) => m.modelName),
    ),
  ];
}

/** "X", "X and Y", "X, Y and Z". */
export function nameList(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * Whether the members read different datasets: two of them have a dataset and the datasets
 * differ. A member with none yet does not count.
 */
export function membersDiffer(
  group: SharedInputGroup,
  datasetOf: (modelId: string, inputId: string) => string | null | undefined,
): boolean {
  const ids = new Set(
    group.members
      .map((member) => datasetOf(member.modelId, member.inputId))
      .filter((id): id is string => Boolean(id)),
  );
  return ids.size > 1;
}
