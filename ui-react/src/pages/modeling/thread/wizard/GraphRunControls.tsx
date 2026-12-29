/**
 * GraphRunControls — prepare and start a run of the sub-task's saved Run map.
 *
 * Two stages, so opening the page writes nothing. "Prepare run" plans the graph (which registers
 * the datasets with the adapter) and shows, per model, what will be reused and what must be
 * accepted. "Start run" submits that plan with the accepted models. Any change to the graph, or a
 * plan the server no longer takes, returns to the first stage.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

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
import {
  describeFlowDefault,
  credentialsLink,
  describeFlowLink,
  missingGraphSettings,
  type MissingRunSetting,
  type NodeNames,
} from '@/lib/flow-errors';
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
  onEditSettings,
  onMissingSettingsChange,
  onPreparedChange,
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
  /** Take the person to the Settings step, where a missing value is entered. */
  onEditSettings?: () => void;
  /**
   * Told the display names ("Flow: setting") of the required settings the prepared plan finds
   * empty, whenever they change; empty once the plan resets.
   */
  onMissingSettingsChange?: (missing: MissingRunSetting[]) => void;
  /** Told whether a prepared plan is held, so Review can say whether settings were checked. */
  onPreparedChange?: (prepared: boolean) => void;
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
  // The flow's name by node key, to name it in a refusal or a missing setting.
  const namesByKey = useMemo<NodeNames>(
    () =>
      Object.fromEntries(
        graph.nodes.flatMap((node) => {
          const name = names[node.model_id] ?? plan?.nodes.find((n) => n.key === node.key)?.name;
          return name ? [[node.key, name]] : [];
        }),
      ),
    [graph.nodes, names, plan],
  );
  // A plan from an older server has no parameters, so nothing is known to be missing.
  const missing = useMemo(
    () => (plan ? missingGraphSettings(plan, graph, namesByKey) : []),
    [plan, graph, namesByKey],
  );
  // Only a credential the server says is not stored; an older server sends none, so nothing blocks.
  const missingSecrets = useMemo(
    () => (plan?.required_secrets ?? []).filter((secret) => secret.stored === false),
    [plan],
  );
  // Credentials a piece owner provides and has not: the user cannot fix it, and the server refuses the run.
  const ownerMissing = useMemo(
    () => (plan?.owner_credentials ?? []).filter((item) => !item.provided),
    [plan],
  );
  const missingKey = missing.map((item) => item.label).join('\n');
  const reportMissing = useRef(onMissingSettingsChange);
  reportMissing.current = onMissingSettingsChange;
  // Which model each one belongs to, so the Settings step can point at the field itself.
  const missingTargets = useRef<MissingRunSetting[]>([]);
  missingTargets.current = missing.map((item) => ({
    label: item.label,
    modelId: graph.nodes.find((node) => node.key === item.nodeKey)?.model_id ?? '',
    setting: item.setting,
  }));
  const reportPrepared = useRef(onPreparedChange);
  reportPrepared.current = onPreparedChange;
  useEffect(() => {
    reportMissing.current?.(missingKey ? missingTargets.current : []);
  }, [missingKey]);
  const hasPlan = plan !== null;
  useEffect(() => {
    reportPrepared.current?.(hasPlan);
  }, [hasPlan]);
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
      const next = problemFor(error, namesByKey);
      setProblem(next);
      if (next.runId && onFollowRun) onFollowRun(next.runId);
    } finally {
      setBusy(false);
    }
  }

  async function start() {
    if (!plan || !allTicked || missing.length > 0) return;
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
      const next = problemFor(error, namesByKey);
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

          {missing.length > 0 && (
            <Alert
              variant="warning"
              title="A setting needs a value"
              data-testid="run-missing-settings"
            >
              <ul className="list-disc pl-5">
                {missing.map((item) => (
                  <li key={`${item.nodeKey}:${item.setting}`}>{item.label}</li>
                ))}
              </ul>
              <p>Give it a value in the Settings step, save, then prepare the run again.</p>
              {onEditSettings && (
                <Button
                  size="sm"
                  variant="secondary"
                  className="mt-2"
                  onClick={onEditSettings}
                  data-testid="run-missing-settings-edit"
                >
                  Go to Settings
                </Button>
              )}
            </Alert>
          )}

          {missingSecrets.length > 0 && (
            <Alert
              variant="warning"
              title="A saved credential is missing"
              data-testid="run-missing-secrets"
            >
              <p>The server refuses the run until you save it.</p>
              <ul className="mt-1 space-y-2">
                {missingSecrets.map((secret) => {
                  // The plan lists the fields a step only uses when present apart from `fields`.
                  const fields = secret.fields ?? [];
                  const shown = [
                    ...fields,
                    ...(secret.optional ?? [])
                      .filter((name) => !fields.includes(name))
                      .map((name) => `${name} (optional)`),
                  ];
                  return (
                    <li key={secret.name} data-testid={`run-missing-secret-${secret.name}`}>
                      <span className="font-medium">{secret.label || secret.name}</span>
                      {shown.length > 0 && <> with the fields {shown.join(', ')}</>}
                      <Button
                        asChild
                        size="sm"
                        variant="secondary"
                        className="ml-2"
                        data-testid={`run-missing-secret-add-${secret.name}`}
                      >
                        <Link to={credentialsLink(secret.name, fields)}>Add this credential</Link>
                      </Button>
                    </li>
                  );
                })}
              </ul>
            </Alert>
          )}

          {ownerMissing.length > 0 && (
            <Alert
              variant="warning"
              title="A credential is not provided yet"
              data-testid="run-missing-owner-credentials"
            >
              <p>
                A step uses a credential the piece owner provides, and the piece owner has not
                provided it yet. You do not need to save anything; ask the owner of the piece. The
                server refuses the run until then.
              </p>
              <ul className="mt-1 space-y-1">
                {ownerMissing.map((item, index) => (
                  <li key={index}>
                    <span className="font-medium">{item.piece || 'A piece'}</span>
                    {item.steps.length > 0 ? ` (step ${item.steps.join(', ')})` : ''}
                  </li>
                ))}
              </ul>
            </Alert>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <Button
              onClick={() => void start()}
              disabled={
                busy || !canRun || !allTicked || missing.length > 0 || ownerMissing.length > 0
              }
              data-testid="start-run"
            >
              {busy ? 'Starting…' : 'Start run'}
            </Button>
            {missing.length > 0 ? (
              <span className="text-sm text-muted-foreground">
                Fill in the settings listed above to start the run.
              </span>
            ) : (
              !allTicked && (
                <span className="text-sm text-muted-foreground">
                  Tick the boxes above to start the run.
                </span>
              )
            )}
          </div>
        </>
      )}

      {problem && (
        <Alert variant="warning" title={problem.title} data-testid="graph-run-problem">
          {problem.lines.map((line, index) => (
            <div key={index}>{line}</div>
          ))}
          {problem.action && (
            <Button
              asChild
              size="sm"
              variant="secondary"
              className="mt-2"
              data-testid="graph-run-problem-action"
            >
              <Link to={problem.action.to}>{problem.action.label}</Link>
            </Button>
          )}
        </Alert>
      )}
    </section>
  );
}
