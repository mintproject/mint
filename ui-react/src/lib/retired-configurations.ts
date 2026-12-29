/**
 * Retired catalog configurations (models and flows).
 *
 * A configuration is retired by setting `modelcatalog_configuration.valid_until`
 * to a date. Pickers and recommendations leave retired entries out; a thread that
 * already uses one keeps it. Deleting is not the way to retire: thread and
 * execution links to the row would be set to null.
 */

const DATE_PREFIX = /^(\d{4}-\d{2}-\d{2})/;

function localDateKey(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${String(date.getFullYear()).padStart(4, '0')}-${month}-${day}`;
}

/**
 * True when `validUntil` is before today. "Valid until" is inclusive: an entry
 * is offered through that day and retired from the next day.
 *
 * A value that starts with `YYYY-MM-DD` is compared by those 10 characters with
 * today's local date. Any other value is parsed with `Date.parse` and is retired
 * when it falls before the start of today. A blank, missing or unparseable value
 * is not retired: bad data never hides an entry.
 */
export function isRetiredOn(validUntil: string | null | undefined, today = new Date()): boolean {
  const value = validUntil?.trim();
  if (!value) return false;
  const prefix = DATE_PREFIX.exec(value);
  if (prefix) return (prefix[1] as string) < localDateKey(today);
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return false;
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  return parsed < startOfToday.getTime();
}

/** The most hops of `replaced_by` the walk follows; the server stops at the same count. */
export const MAX_UPDATE_HOPS = 10;

/**
 * Where a retired configuration's `replaced_by` chain ends: the first configuration that is not
 * retired. Null when `id` has no successor, the chain loops, runs past 10 hops, or ends on a
 * retired configuration. `retiredIds` is the set `isRetiredOn` built. The server resolves the chain
 * again before it writes, so this only decides what to offer.
 */
export function updateTargetFor(
  id: string,
  replacedBy: ReadonlyMap<string, string>,
  retiredIds: ReadonlySet<string>,
): string | null {
  const seen = new Set<string>([id]);
  let current = id;
  for (let hop = 0; hop < MAX_UPDATE_HOPS; hop += 1) {
    const next = replacedBy.get(current);
    if (!next || seen.has(next)) return null;
    if (!retiredIds.has(next)) return next;
    seen.add(next);
    current = next;
  }
  return null;
}

interface TreeSetup {
  id: string;
}

interface TreeConfiguration extends TreeSetup {
  child_configurations: TreeSetup[];
}

interface TreeVersion {
  configurations: TreeConfiguration[];
}

interface TreeSoftware {
  versions: TreeVersion[];
}

interface ModelTree {
  modelcatalog_software: TreeSoftware[];
}

/**
 * The model tree without its retired configurations and setups. A retired
 * configuration goes with its setups. Ids in `keepIds` are never removed, and a
 * retired configuration that has a kept setup stays so the setup remains
 * reachable. A version or software left empty by the filter is dropped; one that
 * was already empty is left alone.
 */
export function withoutRetired<T extends ModelTree>(
  tree: T,
  retiredIds: ReadonlySet<string>,
  keepIds?: ReadonlySet<string>,
): T {
  if (retiredIds.size === 0) return tree;
  const offered = (id: string) => !retiredIds.has(id) || keepIds?.has(id) === true;
  return {
    ...tree,
    modelcatalog_software: tree.modelcatalog_software.flatMap((software) => {
      const versions = software.versions.flatMap((version) => {
        const configurations = version.configurations.flatMap((config) => {
          const children = config.child_configurations.filter((child) => offered(child.id));
          const keptChild = children.some((child) => keepIds?.has(child.id) === true);
          if (!offered(config.id) && !keptChild) return [];
          return [{ ...config, child_configurations: children }];
        });
        if (configurations.length === 0 && version.configurations.length > 0) return [];
        return [{ ...version, configurations }];
      });
      if (versions.length === 0 && software.versions.length > 0) return [];
      return [{ ...software, versions }];
    }),
  };
}
