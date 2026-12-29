/**
 * The settings of a run's flows that are left to the flow: a setting another flow's output could
 * be linked into, with no value on the thread, no default, and no link. Review & run names them,
 * because a flow then falls back to whatever its piece has built in (#536), which may come from
 * another project. Nothing here guesses which output belongs in which setting: settings declare
 * no standard variable, so that is the person's call.
 */
import type { ThreadGraph } from '@/lib/ensemble-manager';
import { settingTitle, type FlowSettings } from '@/lib/flow-settings';
import { isLinkableSetting } from '@/lib/run-map';

export interface EmptySetting {
  modelId: string;
  flowName: string;
  /** The setting's name within its flow. */
  setting: string;
  title: string;
  /** "<Flow name>: <title>". */
  label: string;
}

const isBlank = (value: unknown) =>
  value === undefined || value === null || (typeof value === 'string' && value.trim() === '');

/**
 * The empty, unlinked, linkable settings of the flows in `modelIds`, in that order. A flow whose
 * settings could not be read gives none: nothing is claimed about what is not known.
 */
export function emptyUnlinkedSettings(args: {
  modelIds: readonly string[];
  names: Readonly<Record<string, string>>;
  settingsByModel: Readonly<Record<string, FlowSettings>>;
  /** The thread's stored values: model id, then parameter id, then the values. */
  bindings: Readonly<Record<string, Readonly<Record<string, readonly string[]>> | undefined>>;
  graph: ThreadGraph | null;
}): EmptySetting[] {
  const { modelIds, names, settingsByModel, bindings, graph } = args;
  return modelIds.flatMap((modelId) => {
    const settings = settingsByModel[modelId];
    if (!settings) return [];
    const key = graph?.nodes.find((node) => node.model_id === modelId)?.key;
    const linked = new Set(
      (graph?.links ?? []).flatMap((link) =>
        key !== undefined && link.to.node === key && 'setting' in link.to ? [link.to.setting] : [],
      ),
    );
    const values = bindings[modelId] ?? {};
    const flowName = names[modelId] ?? modelId;
    return (
      settings.settings
        .filter((setting) => isLinkableSetting(setting, settings.thread_bound))
        // The adapter also refuses a link into a setting with a list of choices.
        .filter((setting) => !setting.choices?.length)
        .filter((setting) => isBlank(setting.default))
        .filter((setting) => !linked.has(setting.name))
        .filter((setting) => (values[setting.parameter_id] ?? []).every(isBlank))
        .map((setting) => {
          const title = settingTitle(setting.name, setting);
          return {
            modelId,
            flowName,
            setting: setting.name,
            title,
            label: `${flowName}: ${title}`,
          };
        })
    );
  });
}
