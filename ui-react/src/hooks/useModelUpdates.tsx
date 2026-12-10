/**
 * useModelUpdates: which models on a thread have a newer version, and the dialog that moves one.
 *
 * `targetFor` says where a model's update leads (null when it leads nowhere), `open` opens the
 * dialog for one model, and `review` opens it for each updatable model in turn, one at a time.
 * Nothing is written except by the dialog's own Update.
 */
import { useCallback, useMemo, useState, type ReactNode } from 'react';

import { UpdateModelDialog } from '@/components/modeling/UpdateModelDialog';
import { useRetiredConfigurationIds, type UpdateTarget } from '@/hooks/useRetiredConfigurationIds';
import type { AppliedUpdate } from '@/lib/thread-model-update';

/** The `thread_model` fields the update needs. */
export interface UpdatableThreadModel {
  id: string;
  modelcatalog_configuration_id?: string | null;
}

export interface ModelUpdates {
  /** Where the update of a model (by configuration id) leads, or null. */
  targetFor: (configurationId: string) => UpdateTarget | null;
  /** The models that have an update, by configuration id. */
  updatable: readonly string[];
  open: (configurationId: string) => void;
  /** Open the dialog for each updatable model in turn. */
  review: () => void;
  dialog: ReactNode;
}

export function useModelUpdates({
  api,
  threadId,
  threadModels,
  nameOf,
  onUpdated,
}: {
  api: string;
  threadId: string;
  threadModels: readonly UpdatableThreadModel[];
  /** A model's name by configuration id. */
  nameOf: (configurationId: string) => string;
  /** An update was written; the page reloads its models and graph. */
  onUpdated: (applied: AppliedUpdate) => void;
}): ModelUpdates {
  const { updateTarget } = useRetiredConfigurationIds();
  const [queue, setQueue] = useState<readonly string[]>([]);

  const updatable = useMemo(
    () =>
      threadModels.flatMap((tm) => {
        const id = tm.modelcatalog_configuration_id;
        return id && updateTarget(id) ? [id] : [];
      }),
    [threadModels, updateTarget],
  );

  const targetFor = useCallback(
    (configurationId: string) =>
      threadModels.some((tm) => tm.modelcatalog_configuration_id === configurationId)
        ? updateTarget(configurationId)
        : null,
    [threadModels, updateTarget],
  );

  const first = queue[0];
  const threadModelId = threadModels.find((tm) => tm.modelcatalog_configuration_id === first)?.id;
  const target = first ? updateTarget(first) : null;
  const next = () => setQueue((current) => current.slice(1));

  const dialog =
    first && threadModelId && target ? (
      <UpdateModelDialog
        key={threadModelId}
        open
        api={api}
        threadId={threadId}
        threadModelId={threadModelId}
        fromLabel={nameOf(first)}
        toId={target.id}
        position={queue.length > 1 ? `${queue.length - 1} more after this` : undefined}
        onClose={() => setQueue([])}
        onSkip={queue.length > 1 ? next : undefined}
        onUpdated={(applied) => {
          onUpdated(applied);
          next();
        }}
      />
    ) : null;

  return {
    targetFor,
    updatable,
    open: (configurationId) => setQueue([configurationId]),
    review: () => setQueue(updatable),
    dialog,
  };
}
