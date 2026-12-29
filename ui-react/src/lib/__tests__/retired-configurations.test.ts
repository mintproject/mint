import { describe, expect, it } from 'vitest';

import { isRetiredOn, updateTargetFor, withoutRetired } from '../retired-configurations';

describe('isRetiredOn', () => {
  const today = new Date(2026, 11, 8, 15, 30);

  it('is inclusive: yesterday is retired, today and tomorrow are not', () => {
    expect(isRetiredOn('2026-12-07', today)).toBe(true);
    expect(isRetiredOn('2026-12-08', today)).toBe(false);
    expect(isRetiredOn('2026-12-09', today)).toBe(false);
  });

  it('compares the date part of a date-time string', () => {
    expect(isRetiredOn('2026-12-07T23:59:59Z', today)).toBe(true);
    expect(isRetiredOn('2026-12-08T00:00:00Z', today)).toBe(false);
  });

  it('parses other formats against the start of today', () => {
    expect(isRetiredOn('December 7, 2026', today)).toBe(true);
    expect(isRetiredOn('December 8, 2026', today)).toBe(false);
  });

  it('never retires on blank, null or unparseable data', () => {
    for (const value of [null, undefined, '', '   ', 'soon', '12/??/2026']) {
      expect(isRetiredOn(value, today)).toBe(false);
    }
  });
});

describe('withoutRetired', () => {
  const setup = (id: string) => ({ id, label: id });
  const tree = {
    modelcatalog_software: [
      {
        id: 'sw-1',
        versions: [
          {
            id: 'v-1',
            configurations: [
              { id: 'keep-me', child_configurations: [setup('keep-child'), setup('old-child')] },
              { id: 'old-parent', child_configurations: [setup('child-of-old')] },
              { id: 'old-leaf', child_configurations: [] },
            ],
          },
        ],
      },
      {
        id: 'sw-old',
        versions: [{ id: 'v-old', configurations: [{ id: 'old-only', child_configurations: [] }] }],
      },
      { id: 'sw-empty', versions: [] },
    ],
  };
  const retired = new Set(['old-child', 'old-parent', 'old-leaf', 'old-only']);

  const ids = (t: typeof tree) =>
    t.modelcatalog_software.flatMap((s) =>
      s.versions.flatMap((v) =>
        v.configurations.flatMap((c) => [c.id, ...c.child_configurations.map((x) => x.id)]),
      ),
    );

  it('removes retired configurations and setups, and a retired parent with its setups', () => {
    expect(ids(withoutRetired(tree, retired))).toEqual(['keep-me', 'keep-child']);
  });

  it('drops software left empty by the filter but not software that was already empty', () => {
    const result = withoutRetired(tree, retired);
    expect(result.modelcatalog_software.map((s) => s.id)).toEqual(['sw-1', 'sw-empty']);
  });

  it('never removes an id in keepIds, and keeps a retired parent that has a kept setup', () => {
    const result = withoutRetired(tree, retired, new Set(['old-leaf', 'child-of-old']));
    expect(ids(result)).toEqual([
      'keep-me',
      'keep-child',
      'old-parent',
      'child-of-old',
      'old-leaf',
    ]);
  });

  it('returns the tree untouched when nothing is retired', () => {
    expect(withoutRetired(tree, new Set())).toBe(tree);
  });
});

describe('updateTargetFor', () => {
  const chain = (ids: string[]) =>
    new Map(ids.slice(0, -1).map((id, i) => [id, ids[i + 1] as string]));

  it('follows a chain to the first configuration that is not retired', () => {
    expect(updateTargetFor('a', chain(['a', 'b', 'c']), new Set(['a', 'b']))).toBe('c');
  });

  it('stops at the first one that is not retired', () => {
    expect(updateTargetFor('a', chain(['a', 'b', 'c']), new Set(['a']))).toBe('b');
  });

  it('is null for a loop', () => {
    const loop = new Map([
      ['a', 'b'],
      ['b', 'a'],
    ]);
    expect(updateTargetFor('a', loop, new Set(['a', 'b']))).toBeNull();
  });

  it('follows 10 hops and gives up at 11', () => {
    const ids = Array.from({ length: 12 }, (_, i) => `c${i}`);
    const map = chain(ids);
    expect(updateTargetFor('c0', map, new Set(ids.slice(0, 10)))).toBe('c10');
    expect(updateTargetFor('c0', map, new Set(ids.slice(0, 11)))).toBeNull();
  });

  it('is null when the chain ends on a retired configuration', () => {
    expect(updateTargetFor('a', chain(['a', 'b']), new Set(['a', 'b']))).toBeNull();
  });

  it('is null when there is no successor', () => {
    expect(updateTargetFor('a', new Map(), new Set(['a']))).toBeNull();
  });
});
