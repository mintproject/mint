import { useEffect, useMemo, useState } from 'react';
import { CalendarRange, MapPin } from 'lucide-react';

import {
  Thread,
  useUpdateThreadMutation,
  useInsertThreadProvenanceMutation,
} from '@/graphql/generated/modeling';
import { threadAccess } from '@/lib/modeling/thread-access';
import {
  StandardVariableCombobox,
  type StandardVariableOption,
} from '@/components/autocomplete/StandardVariableCombobox';
import { useProducedVariables } from '@/hooks/useProducedVariables';
import { useAuth } from '@/lib/auth/useAuth';
import { useToast } from '@/components/ui/use-toast';
import { recommendProblemStatement } from '@/lib/modeling/problemStatementRecommendations';
import { StepShell } from './StepShell';
import {
  SpatialScopeMap,
  type SpatialFeatureSelection,
  type SpatialLayerSelection,
  type SpatialSelection,
} from '../SpatialScopeMap';

interface FramingStepProps {
  thread: Thread;
  onUpdated: () => void;
  onContinue: () => void;
  onBack?: () => void;
  spatialSelection?: SpatialSelection | null;
  onSpatialSelectionChange?: (selection: SpatialSelection | null) => void;
  /** The parent task's name, a hint for ranking outcomes. */
  taskName?: string | null;
  /** A plain model (not a flow) is on the sub-task, so a driver means something. */
  hasPlainModel?: boolean;
}

/**
 * Build a minimal option from what the thread stores.
 *
 * The stored id is a standard variable URI (#106), unreadable in the combobox trigger, so the
 * label carried by the relationship is used when there is one.
 */
function optionFromId(id?: string | null, label?: string | null): StandardVariableOption | null {
  if (!id) return null;
  return { id, label: label || id, description: null };
}

function fmtDate(iso?: string | null): string {
  if (!iso) return '';
  return iso.split('T')[0] ?? iso;
}

export function FramingStep({
  thread,
  onUpdated,
  onContinue,
  onBack,
  spatialSelection,
  onSpatialSelectionChange,
  taskName,
  hasPlainModel = false,
}: FramingStepProps) {
  const { user } = useAuth();
  const { toast } = useToast();
  const perm = threadAccess(thread, user?.username ?? null);

  const [name, setName] = useState(thread.name ?? '');
  const [regionOn, setRegionOn] = useState(!!thread.region_id);
  const [regionId, setRegionId] = useState(thread.region_id ?? '');
  const [datesOn, setDatesOn] = useState(!!thread.start_date || !!thread.end_date);
  const [startDate, setStartDate] = useState(fmtDate(thread.start_date));
  const [endDate, setEndDate] = useState(fmtDate(thread.end_date));
  const [saving, setSaving] = useState(false);
  const [outcome, setOutcome] = useState<StandardVariableOption | null>(
    optionFromId(thread.response_variable_id, thread.response_variable?.label),
  );
  const [driver, setDriver] = useState<StandardVariableOption | null>(
    optionFromId(thread.driving_variable_id, thread.driving_variable?.label),
  );
  // Set once the person picks or clears the outcome here, so a preselection never overrides them.
  const [outcomeTouched, setOutcomeTouched] = useState(false);
  const [recommendedOutcomeIds, setRecommendedOutcomeIds] = useState<string[]>([]);
  // A driver only matters to a plain model; one already saved stays visible.
  const showDriver = hasPlainModel || Boolean(thread.driving_variable_id);

  const taskContext = taskName?.trim() || '';
  // The saved goal, not the field being typed, so typing does not refetch on every key.
  const goalContext = thread.name?.trim() || '';
  const recommendationTitle = taskContext || goalContext;

  useEffect(() => {
    if (!recommendationTitle) {
      setRecommendedOutcomeIds([]);
      return;
    }
    const controller = new AbortController();
    let active = true;
    void recommendProblemStatement(
      {
        title: recommendationTitle,
        description: goalContext || taskContext,
        goals: goalContext ? [goalContext] : [],
        // Outcomes are not filtered by region: an adapter-produced outcome may have no
        // direct region link and still be a valid output for a model there.
        region_id: null,
        start_date: thread.start_date,
        end_date: thread.end_date,
        ...(thread.region_id
          ? {
              spatial_conditions: {
                spatial_scope_type: 'custom',
                spatial_scope_id: thread.region_id,
                spatial_resolution: 'region',
              },
            }
          : {}),
        limit: 10,
      },
      { signal: controller.signal },
    )
      .then((response) => {
        if (active) setRecommendedOutcomeIds(response.results.svo.map((item) => item.id));
      })
      .catch(() => {
        // The ranking is a hint; the full catalog stays usable.
        if (active) setRecommendedOutcomeIds([]);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [
    goalContext,
    recommendationTitle,
    taskContext,
    thread.end_date,
    thread.region_id,
    thread.start_date,
  ]);

  const selectedModelConfigurationIds = useMemo(
    () =>
      (thread.thread_models ?? [])
        .map((model) => model.modelcatalog_configuration_id)
        .filter((id): id is string => Boolean(id)),
    [thread.thread_models],
  );

  useEffect(() => {
    setName(thread.name ?? '');
    setRegionOn(!!thread.region_id);
    setRegionId(thread.region_id ?? '');
    setStartDate(fmtDate(thread.start_date));
    setEndDate(fmtDate(thread.end_date));
    setOutcome(optionFromId(thread.response_variable_id, thread.response_variable?.label));
    setDriver(optionFromId(thread.driving_variable_id, thread.driving_variable?.label));
  }, [thread]);

  const { variables: producedVariables } = useProducedVariables(selectedModelConfigurationIds);
  const producedIds = useMemo(() => producedVariables.map((v) => v.id), [producedVariables]);
  const onlyProduced = producedVariables.length === 1 ? producedVariables[0] : undefined;

  // With no saved outcome and one obvious candidate, start from it. State only: it is saved
  // on Continue, like any other choice. A reader who cannot save sees what is stored.
  useEffect(() => {
    if (!perm.write || thread.response_variable_id || outcomeTouched || !onlyProduced) return;
    setOutcome(
      (current) =>
        current ?? {
          id: onlyProduced.id,
          label: onlyProduced.label,
          description: onlyProduced.description,
        },
    );
  }, [perm.write, thread, outcomeTouched, onlyProduced]);

  const [updateThread] = useUpdateThreadMutation();
  const [insertProvenance] = useInsertThreadProvenanceMutation();

  const goalSet = name.trim().length > 0;
  const datesValid = useMemo(() => {
    if (!datesOn || !startDate || !endDate) return true; // open-ended ranges allowed
    return startDate < endDate;
  }, [datesOn, startDate, endDate]);

  const canContinue = goalSet && datesValid;

  async function handleContinue() {
    if (!canContinue) return;
    setSaving(true);
    try {
      await updateThread({
        variables: {
          id: thread.id,
          name: name.trim(),
          startDate: datesOn ? startDate : thread.start_date,
          endDate: datesOn ? endDate : thread.end_date,
          regionId: regionOn && regionId ? regionId : null,
          drivingVariableId: driver?.id ?? null,
          responseVariableId: outcome?.id ?? null,
        },
      });
      if (user?.username) {
        await insertProvenance({
          variables: { threadId: thread.id, event: 'UPDATE', userid: user.username, notes: null },
        });
      }
      onUpdated();
      onContinue();
    } catch (err) {
      toast({ title: 'Save failed', description: String(err), variant: 'destructive' });
    } finally {
      setSaving(false);
    }
  }

  const readOnly = !perm.write;

  return (
    <StepShell
      title="Framing"
      description="Set the scope of this sub-task. The outcome narrows the models; the region and time period narrow the datasets."
      canContinue={canContinue && !saving}
      continueHint={goalSet ? undefined : 'A goal name is required'}
      continueLabel={saving ? 'Saving…' : 'Continue'}
      onContinue={handleContinue}
      onBack={onBack}
    >
      <div className="max-w-xl space-y-5 text-sm">
        {/* Goal (required) */}
        <div className="flex flex-col gap-1">
          <label htmlFor="framing-goal" className="font-semibold">
            Goal <span className="text-red-500">*</span>
          </label>
          <input
            id="framing-goal"
            type="text"
            value={name}
            disabled={readOnly}
            onChange={(e) => setName(e.target.value)}
            placeholder="Describe the goal of this sub-task"
            className="rounded border border-gray-300 px-2 py-1.5 focus:outline-none focus:ring-1 focus:ring-blue-500"
          />
        </div>

        <section className="space-y-2" data-testid="framing-outcome">
          <div>
            <label htmlFor="response-variable" className="font-semibold">
              Outcome <span className="font-normal text-muted-foreground">(optional)</span>
            </label>
            <p className="mt-1 text-xs text-muted-foreground">
              What the run should produce. When set, Build the run shows the models that produce it
              first.
            </p>
          </div>
          <StandardVariableCombobox
            id="response-variable"
            value={outcome}
            onChange={(next) => {
              setOutcomeTouched(true);
              setOutcome(next);
            }}
            disabled={readOnly}
            placeholder="Choose an outcome…"
            scope="indicator"
            scopeLabel="a model produces"
            preferredIds={recommendedOutcomeIds}
            pinnedIds={producedIds}
            pinnedHeading="Produced by the selected models"
          />
          {producedIds.length > 0 && (
            <p className="text-xs text-muted-foreground">
              Outcomes the selected models produce are listed first.
            </p>
          )}
          {outcome && (
            <p className="text-xs text-muted-foreground" role="status">
              Build the run lists the models that produce <strong>{outcome.label}</strong> first.
            </p>
          )}
        </section>

        {showDriver && (
          <section className="space-y-2" data-testid="framing-driver">
            <div>
              <label htmlFor="driving-variable" className="font-semibold">
                Driver <span className="font-normal text-muted-foreground">(optional)</span>
              </label>
              <p className="mt-1 text-xs text-muted-foreground">
                An input you might vary later. It marks the input; it does not narrow the models.
              </p>
            </div>
            <StandardVariableCombobox
              id="driving-variable"
              value={driver}
              onChange={setDriver}
              disabled={readOnly}
              placeholder="Choose a possible driver…"
              scope="driver"
              scopeLabel={outcome ? 'possible upstream drivers' : 'a model uses or adjusts'}
              driverOutcomeId={outcome?.id}
              driverOutcomeLabel={outcome?.label}
              driverConfigurationIds={selectedModelConfigurationIds}
            />
          </section>
        )}

        <fieldset className="space-y-4 rounded border p-3">
          <legend className="px-1 text-xs font-medium text-gray-500">
            Narrow the data — optional
          </legend>

          {/* Spatial boundary toggle */}
          <div className="space-y-2">
            <label className="flex items-center gap-2 font-medium">
              <input
                type="checkbox"
                data-testid="toggle-region"
                checked={regionOn}
                disabled={readOnly}
                onChange={(e) => {
                  setRegionOn(e.target.checked);
                  if (!e.target.checked) onSpatialSelectionChange?.(null);
                }}
              />
              Spatial boundary{' '}
              {!regionOn && (
                <span className="text-xs font-normal text-muted-foreground">
                  off · any boundary
                </span>
              )}
            </label>
            <div className="space-y-1 pl-6">
              <SpatialScopeMap
                geometries={(thread.region?.geometries ?? [])
                  .map((geometry) => geometry.geometry)
                  .filter(Boolean)}
                label={spatialSelection?.feature?.label ?? thread.region?.name}
                scopeId={spatialSelection?.feature?.filterValue ?? regionId}
                sourceUri={spatialSelection?.layer?.source_uri ?? spatialSelection?.layer?.uri}
                filterField={spatialSelection?.feature?.filterField}
                filterValue={spatialSelection?.feature?.filterValue}
                disabled={readOnly}
                onLayerSelect={(layer: SpatialLayerSelection) => {
                  if (regionOn) onSpatialSelectionChange?.({ layer });
                }}
                onFeatureSelect={(feature: SpatialFeatureSelection) => {
                  setRegionOn(true);
                  onSpatialSelectionChange?.({
                    layer: feature.layer ?? spatialSelection?.layer,
                    feature,
                  });
                }}
              />
              <p className="flex items-center gap-1 text-xs text-info-foreground">
                <MapPin className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                Datasets and adapter transforms will use the selected spatial boundary
              </p>
            </div>
          </div>

          {/* Dates toggle */}
          <div className="space-y-2">
            <label className="flex items-center gap-2 font-medium">
              <input
                type="checkbox"
                data-testid="toggle-dates"
                checked={datesOn}
                disabled={readOnly}
                onChange={(e) => setDatesOn(e.target.checked)}
              />
              Time period{' '}
              {!datesOn && (
                <span className="text-xs font-normal text-muted-foreground">off · any period</span>
              )}
            </label>
            {datesOn && (
              <div className="space-y-1 pl-6">
                <div className="flex items-center gap-2">
                  <input
                    type="date"
                    aria-label="Start date"
                    value={startDate}
                    disabled={readOnly}
                    onChange={(e) => setStartDate(e.target.value)}
                    className="rounded border border-gray-300 px-2 py-1.5"
                  />
                  <span className="text-muted-foreground">to</span>
                  <input
                    type="date"
                    aria-label="End date"
                    value={endDate}
                    disabled={readOnly}
                    onChange={(e) => setEndDate(e.target.value)}
                    className="rounded border border-gray-300 px-2 py-1.5"
                  />
                </div>
                {!datesValid && (
                  <p className="text-xs text-red-500">Start date must be before end date.</p>
                )}
                <p className="flex items-center gap-1 text-xs text-info-foreground">
                  <CalendarRange className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  Datasets will be filtered to those overlapping this window
                </p>
              </div>
            )}
          </div>
        </fieldset>
      </div>
    </StepShell>
  );
}
