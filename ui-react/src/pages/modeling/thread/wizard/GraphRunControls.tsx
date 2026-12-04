/**
 * GraphRunControls — prepare and start a run of the sub-task's saved Run map.
 *
 * Two stages, so opening the page writes nothing. "Prepare run" plans the graph (which registers
 * the datasets with the adapter) and shows, per model, what will be reused and what must be
 * accepted. "Start run" submits that plan with the accepted models. Any change to the graph, or a
 * plan the server no longer takes, returns to the first stage.
 */
import { useEffect, useState } from 'react';

import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { StatusBadge } from '@/components/ui/status-badge';
import {
  EnsembleManagerError,
  planThreadGraph,
  submitThreadGraph,
  type ThreadGraph,
  type ThreadGraphPlan,
  type ThreadGraphPlanNode,
  type UnifiedRunSnapshot,
} from '@/lib/ensemble-manager';
import { describeFlowDefault, describeFlowLink } from '@/lib/flow-errors';
import { reuseDefaultText, unprefixedSettings } from '@/lib/thread-graph';
import {
  MODEL_OPTIONS,
  RUN_AGAIN_LABEL,
  hasSettings,
  modelParameterValues,
  problemFor,
  type Problem,
} from './graphRun';

/** What one model in the plan asks the runner to accept. */
interface NodeAsks {
  outside: boolean;
  settings: boolean;
}

function asksOf(node: ThreadGraphPlanNode): NodeAsks {
  const outside = (node.settings?.sends_data ?? []).length > 0;
  const settings =
    (node.settings?.edits ?? []).length > 0 ||
    (node.kind !== 'model' &&
      (Object.keys(node.settings?.defaults ?? {}).length > 0 ||
        (node.settings?.links ?? []).length > 0));
  return { outside, settings };
}

/** The plan is stale for any of these: plan again rather than retry. */
const REPLAN_CODES = new Set([
  'GRAPH_DIGEST_MISMATCH',
  'GRAPH_CHANGED_SINCE_PLAN',
  'GRAPH_STALE',
  'PLAN_INVALID',
  'PLAN_EXPIRED',
]);

export function GraphRunControls({
  threadId,
  api,
  graph,
  names,
  canRun,
  hasGraphRun = false,
  blockedReason = null,
  onRunStarted,
  onFollowRun,
}: {
  threadId: string;
  api: string;
  graph: ThreadGraph;
  /** Model name by model id. */
  names: Record<string, string>;
  canRun: boolean;
  /** The sub-task already has a graph run, so a result could be reused. */
  hasGraphRun?: boolean;
  /** Why the run cannot be prepared yet (gaps, a missing model), or null. */
  blockedReason?: string | null;
  onRunStarted: (run: UnifiedRunSnapshot) => void;
  /** Follow a run already in progress (the server refused with `GRAPH_ALREADY_RUNNING`). */
  onFollowRun?: (runId: string) => void;
}) {
  const [plan, setPlan] = useState<ThreadGraphPlan | null>(null);
  // One acceptance per kind covers every model in the run; each model's list stays above it.
  const [ticks, setTicks] = useState<NodeAsks>({ outside: false, settings: false });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [runAgain, setRunAgain] = useState(false);
  const [offerRunAgain, setOfferRunAgain] = useState(false);
  const [runOptions, setRunOptions] = useState<Record<string, string>>({});

  // A plan belongs to one saved graph: when the graph changes, prepare again.
  useEffect(() => {
    setPlan(null);
    setTicks({ outside: false, settings: false });
  }, [graph.updated_at]);

  const nameOf = (node: ThreadGraphPlanNode) => node.name ?? names[node.model_id] ?? node.key;
  const asking = (plan?.nodes ?? []).filter(hasSettings);
  const needs = {
    outside: asking.some((node) => asksOf(node).outside),
    settings: asking.some((node) => asksOf(node).settings),
  };
  const allTicked = (!needs.outside || ticks.outside) && (!needs.settings || ticks.settings);
  const modelKeys = graph.nodes.filter((node) => node.kind === 'model').map((node) => node.key);
  const canRunAgain = hasGraphRun || offerRunAgain;

  async function prepare() {
    setProblem(null);
    setBusy(true);
    try {
      const planned = await planThreadGraph(api, threadId);
      setPlan(planned);
      setTicks({ outside: false, settings: false });
    } catch (error) {
      setPlan(null);
      const next = problemFor(error);
      setProblem(next);
      if (next.runId && onFollowRun) onFollowRun(next.runId);
    } finally {
      setBusy(false);
    }
  }

  async function start() {
    if (!plan || !allTicked) return;
    setProblem(null);
    setBusy(true);
    try {
      const parameterValues = modelParameterValues(modelKeys, runOptions);
      const run = await submitThreadGraph(api, threadId, {
        plan_id: plan.plan_id,
        graph_digest: plan.graph_digest,
        accepted_nodes: asking.map((node) => node.key),
        ...(runAgain ? { force_fresh: plan.nodes.map((node) => node.key) } : {}),
        ...(Object.keys(parameterValues).length > 0 ? { parameter_values: parameterValues } : {}),
      });
      setOfferRunAgain(true);
      setPlan(null);
      setTicks({ outside: false, settings: false });
      onRunStarted(run);
    } catch (error) {
      const next = problemFor(error);
      setProblem(next);
      if (next.nothingToRun) setOfferRunAgain(true);
      if (next.runId && onFollowRun) {
        onFollowRun(next.runId);
      } else if (
        error instanceof EnsembleManagerError &&
        error.code === 'GRAPH_SETTINGS_NOT_ACCEPTED'
      ) {
        // The server did not take the acceptance: ask again.
        setTicks({ outside: false, settings: false });
      } else if (
        error instanceof EnsembleManagerError &&
        error.code &&
        REPLAN_CODES.has(error.code)
      ) {
        setPlan(null);
        setTicks({ outside: false, settings: false });
      }
    } finally {
      setBusy(false);
    }
  }

  function tick(which: keyof NodeAsks, value: boolean) {
    setTicks((current) => ({ ...current, [which]: value }));
  }

  return (
    <section className="space-y-3" data-testid="graph-run-controls">
      {!plan && (
        <div className="flex flex-wrap items-center gap-3">
          <Button
            onClick={() => void prepare()}
            disabled={busy || !canRun || Boolean(blockedReason)}
            data-testid="prepare-run"
          >
            {busy ? 'Preparing…' : 'Prepare run'}
          </Button>
          <span className="text-sm text-muted-foreground">
            {blockedReason ??
              'Checks the whole run and lists what you must accept. Nothing starts yet.'}
          </span>
        </div>
      )}

      {plan && (
        <>
          <div data-testid="run-reuse">
            <h4 className="text-sm font-semibold text-foreground">Reuse</h4>
            <ul className="mt-1 space-y-1 text-sm">
              {plan.nodes.map((node) => (
                <li key={node.key} className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{nameOf(node)}</span>
                  <StatusBadge tone="neutral">
                    {node.reuse?.policy === 'always_rerun'
                      ? 'Always reruns'
                      : node.reuse?.policy === 'if_identical'
                        ? 'Reuses an identical earlier result'
                        : reuseDefaultText(node.reuse)}
                  </StatusBadge>
                </li>
              ))}
            </ul>
          </div>

          <div data-testid="run-accept">
            <h4 className="text-sm font-semibold text-foreground">Accept before running</h4>
            {asking.length === 0 && (
              <p className="text-sm text-muted-foreground">Nothing to accept.</p>
            )}
            <div className="mt-1 space-y-3">
              {asking.map((node) => {
                const asks = asksOf(node);
                const settings = unprefixedSettings(node);
                const defaults = Object.entries(settings.defaults ?? {});
                const edits = node.settings?.edits ?? [];
                return (
                  <div
                    key={node.key}
                    className="rounded-md border bg-background p-3"
                    data-testid={`run-accept-${node.key}`}
                  >
                    <p className="text-sm font-medium text-foreground">{nameOf(node)}</p>
                    {asks.outside && (
                      <div className="mt-2 space-y-1">
                        <ul className="list-disc pl-5 text-sm text-foreground">
                          {(node.settings?.sends_data ?? []).map((item, index) => (
                            <li key={index}>
                              Sends data to <span className="font-medium">{item.service}</span>
                              {item.what ? `: ${item.what}` : ''}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {asks.settings && (
                      <div className="mt-2 space-y-1">
                        <ul className="list-disc pl-5 text-sm text-foreground">
                          {edits.map((edit, index) => (
                            <li key={`edit-${index}`}>
                              {`Reads an edited copy of output ${typeof edit.output === 'number' ? edit.output + 1 : edit.output} of node ${edit.node}${edit.recorded_by ? `, recorded by ${edit.recorded_by}` : ''}; it is fetched with your account.`}
                            </li>
                          ))}
                          {defaults.map(([name, value]) => (
                            <li key={name}>{describeFlowDefault(name, value)}</li>
                          ))}
                          {(settings.links ?? []).map((link, index) => (
                            <li key={`link-${index}`}>{describeFlowLink(link)}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            {(needs.outside || needs.settings) && (
              <div className="mt-3 space-y-2" data-testid="run-accept-all">
                {needs.outside && (
                  <Checkbox
                    label="I accept that this run sends the data listed above outside DYNAMO"
                    checked={ticks.outside}
                    onChange={(event) => tick('outside', event.target.checked)}
                    disabled={busy}
                    data-testid="accept-outside"
                  />
                )}
                {needs.settings && (
                  <Checkbox
                    label="I accept the settings listed above, chosen by each flow's author, used with my account"
                    checked={ticks.settings}
                    onChange={(event) => tick('settings', event.target.checked)}
                    disabled={busy}
                    data-testid="accept-settings"
                  />
                )}
              </div>
            )}
          </div>

          {modelKeys.length > 0 && (
            <div className="flex flex-wrap items-end gap-3" data-testid="thread-graph-run-options">
              {modelKeys.flatMap((key) =>
                MODEL_OPTIONS.map(({ option, label, numeric }) => {
                  const name = `n${key}__${option}`;
                  const modelId = graph.nodes.find((node) => node.key === key)?.model_id ?? '';
                  return (
                    <label key={name} className="flex flex-col gap-1 text-sm text-foreground">
                      <span>{label} (optional)</span>
                      <Input
                        className="h-8 w-40"
                        type={numeric ? 'number' : 'text'}
                        min={numeric ? 1 : undefined}
                        step={numeric ? 1 : undefined}
                        placeholder="default"
                        aria-label={`${label} for ${names[modelId] ?? key}`}
                        data-testid={`run-option-${name}`}
                        value={runOptions[name] ?? ''}
                        onChange={(event) =>
                          setRunOptions((values) => ({ ...values, [name]: event.target.value }))
                        }
                        disabled={busy}
                      />
                    </label>
                  );
                }),
              )}
            </div>
          )}

          {canRunAgain && (
            <Checkbox
              label={RUN_AGAIN_LABEL}
              checked={runAgain}
              onChange={(event) => setRunAgain(event.target.checked)}
              disabled={busy}
              data-testid="run-graph-again"
            />
          )}

          <div className="flex flex-wrap items-center gap-3">
            <Button
              onClick={() => void start()}
              disabled={busy || !canRun || !allTicked}
              data-testid="start-run"
            >
              {busy ? 'Starting…' : 'Start run'}
            </Button>
            {!allTicked && (
              <span className="text-sm text-muted-foreground">
                Tick the boxes above to start the run.
              </span>
            )}
          </div>
        </>
      )}

      {problem && (
        <Alert variant="warning" title={problem.title} data-testid="graph-run-problem">
          {problem.lines.map((line, index) => (
            <div key={index}>{line}</div>
          ))}
        </Alert>
      )}
    </section>
  );
}
