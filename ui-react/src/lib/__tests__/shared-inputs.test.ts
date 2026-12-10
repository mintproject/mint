import { describe, expect, it } from 'vitest';

import {
  groupByMember,
  membersDiffer,
  nameList,
  otherMemberNames,
  sharedInputGroups,
  sharedInputKey,
  type SharedInputCandidate,
} from '../shared-inputs';

const input = (
  modelId: string,
  inputId: string,
  variableId: string,
  linked = false,
): SharedInputCandidate => ({
  modelId,
  modelName: modelId.toUpperCase(),
  inputId,
  inputName: inputId,
  variableIds: [variableId],
  linked,
});

describe('sharedInputGroups', () => {
  it('groups inputs on different models that take the same variable', () => {
    const groups = sharedInputGroups([
      input('a', 'a1', 'sv:docs'),
      input('b', 'b1', 'sv:docs'),
      input('c', 'c1', 'sv:audio'),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.variableId).toBe('sv:docs');
    expect(groups[0]!.members.map((m) => m.modelId)).toEqual(['a', 'b']);
  });

  it('leaves out an input a link feeds, and two inputs of one model alone', () => {
    expect(
      sharedInputGroups([input('a', 'a1', 'sv:docs'), input('b', 'b1', 'sv:docs', true)]),
    ).toEqual([]);
    expect(sharedInputGroups([input('a', 'a1', 'sv:docs'), input('a', 'a2', 'sv:docs')])).toEqual(
      [],
    );
  });

  it('names the others and maps each member to its group', () => {
    const [group] = sharedInputGroups([
      input('a', 'a1', 'sv:docs'),
      input('b', 'b1', 'sv:docs'),
      input('c', 'c1', 'sv:docs'),
    ]);
    expect(nameList(otherMemberNames(group!, 'a'))).toBe('B and C');
    expect(nameList(['X', 'Y', 'Z'])).toBe('X, Y and Z');
    expect(groupByMember([group!]).get(sharedInputKey('c', 'c1'))).toBe(group);
  });

  it('says members differ only when two of them read different datasets', () => {
    const [group] = sharedInputGroups([input('a', 'a1', 'sv:docs'), input('b', 'b1', 'sv:docs')]);
    expect(membersDiffer(group!, (m) => (m === 'a' ? 'd1' : null))).toBe(false);
    expect(membersDiffer(group!, () => 'd1')).toBe(false);
    expect(membersDiffer(group!, (m) => (m === 'a' ? 'd1' : 'd2'))).toBe(true);
  });
});
