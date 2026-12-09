import { beforeEach, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import userEvent from '@testing-library/user-event';

import { renderWithProviders, screen } from '@/test/utils/render';
import { server } from '@/test/msw/server';
import type { ThreadExecutionData, ThreadModel } from '@/graphql/generated/execution';
import type { ThreadGraph } from '@/lib/ensemble-manager';
import type { FlowSettings } from '@/lib/flow-settings';
import { ReviewRunStep, reviewGaps, runningModelIds } from '../ReviewRunStep';

// Each flow's settings as the adapter describes them; none unless a test sets them.
const flowSettingsMock = vi.hoisted(() => ({ value: {} as Record<string, FlowSettings> }));
vi.mock('@/hooks/useFlowSettings', () => ({ useFlowSettings: () => flowSettingsMock.value }));
beforeEach(() => {
  flowSettingsMock.value = {};
});

const EM = 'http://em.test/v1';

function model(id: string, name: string, inputs: Array<[string, boolean?]>): ThreadModel {
  return {
    id,
    name,
    input_parameters: [
      { id: `${id}-p`, name: 'steps', default: '10' } as ThreadModel['input_parameters'][number],
    ],
    input_files: inputs.map(([inputId, optional]) => ({
      id: inputId,
      name: `${inputId} file`,
      isOptional: optional,
    })),
    output_files: [],
  };
}

const threadData: ThreadExecutionData = {
  id: 't1',
  models: {
    a: model('a', 'Ingest', [['a-in']]),
    b: model('b', 'Summarise', [['b-in'], ['b-extra', true]]),
    c: model('c', 'Off map', [['c-in']]),
  },
  model_ensembles: {
    a: { id: 'ea', bindings: { 'a-in': ['slice1'], 'a-p': ['25'] } },
    b: { id: 'eb', bindings: { 'b-p': ['10'] } },
    c: { id: 'ec', bindings: {} },
  },
  execution_summary: {},
  data: { slice1: { selected_resources: 1, dataset: { id: 'ds1', name: 'Marshall audio' } } },
};

const graph = {
  nodes: [
    { key: '1', model_id: 'a' },
    { key: '2', model_id: 'b' },
  ],
  links: [{ from: { node: '1', output: 0 }, to: { node: '2', input: 'b-in' } }],
  updated_at: '2026-12-03T00:00:00Z',
} as ThreadGraph;
const linked = { b: { 'b-in': { modelId: 'a', output: 0 } } };

function renderStep(overrides: Partial<Parameters<typeof ReviewRunStep>[0]> = {}) {
  return renderWithProviders(
    <ReviewRunStep
      threadId="t1"
      threadData={threadData}
      graph={graph}
      graphLoaded
      linked={linked}
      api={EM}
      canRun
      hasGraphRun={false}
      onEdit={vi.fn()}
      onGraphRunStarted={vi.fn()}
      onFollowRun={vi.fn()}
      perModelControls={<div data-testid="per-model-controls" />}
      {...overrides}
    />,
  );
}

describe('runningModelIds and reviewGaps', () => {
  it('runs the graph nodes, or every model without a graph', () => {
    expect(runningModelIds(graph, threadData)).toEqual(['a', 'b']);
    expect(runningModelIds(null, threadData)).toEqual(['a', 'b', 'c']);
  });

  it('counts a required input with no link and no dataset, and skips optional ones', () => {
    expect(reviewGaps(['a', 'b'], threadData, linked)).toEqual([]);
    expect(reviewGaps(['a', 'b', 'c'], threadData, {})).toEqual([
      { modelId: 'b', inputId: 'b-in' },
      { modelId: 'c', inputId: 'c-in' },
    ]);
  });
});

describe('ReviewRunStep', () => {
  it('opens read-only: lists what runs, the data, changed settings, and plans nothing', async () => {
    const planned = vi.fn();
    server.use(
      http.post(`${EM}/threads/t1/graph/plan`, () => {
        planned();
        return HttpResponse.json({});
      }),
    );
    renderStep();
    const runs = await screen.findByTestId('review-what-runs');
    expect(runs).toHaveTextContent('Ingest');
    expect(runs).toHaveTextContent('Summarise');
    expect(screen.getByTestId('review-not-in-run')).toHaveTextContent('Off map');

    const data = screen.getByTestId('review-data');
    expect(data).toHaveTextContent('Marshall audio');
    expect(data).toHaveTextContent('Comes from Ingest');
    expect(data).toHaveTextContent('none (optional)');

    const settings = screen.getByTestId('review-settings');
    expect(settings).toHaveTextContent('Ingest · steps = 25');
    expect(settings).not.toHaveTextContent('Summarise');

    expect(screen.getByTestId('prepare-run')).toBeEnabled();
    expect(screen.queryByTestId('review-gaps')).not.toBeInTheDocument();
    expect(planned).not.toHaveBeenCalled();
  });

  it('says why a model off the graph is off it: the graph cannot take it, or not yet', async () => {
    const flows = (extra: Record<string, ThreadModel>): ThreadExecutionData => ({
      ...threadData,
      models: {
        a: { ...threadData.models.a!, isFlow: true },
        b: { ...threadData.models.b!, isFlow: true },
        ...extra,
      },
    });
    const { unmount } = renderStep({
      threadData: flows({
        c: { ...model('c', 'Formulation', [['c-in']]), isFlow: true, pauses: true },
        d: { ...model('d', 'Late flow', [['d-in']]), isFlow: true },
      }),
    });
    const list = await screen.findByTestId('review-not-in-run');
    expect(list).toHaveTextContent('Formulation: pauses for review; a run graph cannot take it');
    expect(list).toHaveTextContent('Late flow: Not in the run graph yet');
    unmount();

    renderStep();
    expect(await screen.findByTestId('review-not-in-run')).toHaveTextContent(
      'Off map: a run graph takes one plain model',
    );
  });

  it('blocks Prepare run while an input has no data, and links to the step that fixes it', async () => {
    const onEdit = vi.fn();
    const user = userEvent.setup();
    renderStep({ linked: {}, onEdit });
    expect(await screen.findByTestId('review-gaps')).toHaveTextContent('1 required input has');
    expect(screen.getByTestId('prepare-run')).toBeDisabled();
    expect(screen.getByText('1 input needs a dataset first.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Add datasets' }));
    expect(onEdit).toHaveBeenCalledWith('datasets');
  });

  it('says a run is in progress, blocks Prepare run, and opens Monitor on it', async () => {
    const onFollowRun = vi.fn();
    const user = userEvent.setup();
    renderStep({ activeGraphRunId: 'ue_busy', onFollowRun });
    expect(await screen.findByTestId('review-run-in-progress')).toHaveTextContent('ue_busy');
    expect(screen.getByTestId('prepare-run')).toBeDisabled();
    await user.click(screen.getByTestId('review-open-monitor'));
    expect(onFollowRun).toHaveBeenCalledWith('ue_busy');
  });

  it('sends each model on its own when the sub-task has no Run map', async () => {
    renderStep({ graph: null, linked: {} });
    expect(await screen.findByTestId('per-model-controls')).toBeInTheDocument();
    expect(screen.queryByTestId('prepare-run')).not.toBeInTheDocument();
    expect(screen.queryByTestId('review-not-in-run')).not.toBeInTheDocument();
  });

  it('says to add a model when nothing would run', async () => {
    renderStep({ graph: null, threadData: { ...threadData, models: {} } });
    expect(await screen.findByText('Add a model in Build the run first.')).toBeInTheDocument();
  });
});

describe('ReviewRunStep: required settings', () => {
  const atDefaults: ThreadExecutionData = {
    ...threadData,
    model_ensembles: {
      ...threadData.model_ensembles,
      a: { id: 'ea', bindings: { 'a-in': ['slice1'], 'a-p': ['10'] } },
    },
  };
  const flowData: ThreadExecutionData = {
    ...atDefaults,
    models: { ...atDefaults.models, a: { ...atDefaults.models.a!, isFlow: true } },
  };
  const flowPlan = {
    plan_id: 'p1',
    graph_digest: 'd1',
    nodes: [
      { key: '1', model_id: 'a', name: 'Ingest' },
      { key: '2', model_id: 'b', name: 'Summarise' },
    ],
    parameters: [{ name: 'n1__problem_statement', required: true }],
    parameter_values: {},
  };

  // The adapter's view of flow a's settings: a lexicon file and a problem statement can take a link.
  function serveFlowSettings() {
    flowSettingsMock.value = {
      a: {
        settings: [
          {
            name: 'lexicon',
            title: 'Lexicon',
            parameter_id: 'a-lexicon',
            visibility: 'shown',
            type: 'string',
          },
          { name: 'problem_statement', parameter_id: 'a-ps', visibility: 'shown', type: 'string' },
          { name: 'top_n', parameter_id: 'a-top', visibility: 'shown', type: 'integer' },
        ],
        thread_bound: [],
      },
    };
  }

  it('lists the linkable settings left empty, so the flow uses its own default', async () => {
    serveFlowSettings();
    renderStep({ threadData: flowData });
    const empty = await screen.findByTestId('review-empty-settings');
    expect(empty).toHaveTextContent('Left to the flow');
    expect(empty).toHaveTextContent('its own built-in default');
    expect(empty).toHaveTextContent('Ingest: Lexicon');
    expect(empty).toHaveTextContent('Ingest: problem statement');
    expect(empty).not.toHaveTextContent('top n');
  });

  it('leaves out a setting with a value, one linked from another node, and a required one', async () => {
    serveFlowSettings();
    const withValue: ThreadExecutionData = {
      ...flowData,
      model_ensembles: {
        ...flowData.model_ensembles,
        a: { id: 'ea', bindings: { 'a-in': ['slice1'], 'a-ps': ['How do airports plan?'] } },
      },
    };
    const linkedGraph = {
      ...graph,
      links: [
        ...graph.links,
        { from: { node: '2', output: 0 }, to: { node: '1', setting: 'lexicon' } },
      ],
    } as ThreadGraph;
    renderStep({ threadData: withValue, graph: linkedGraph });
    // Both are filled: one by a value, one by a link, so nothing is left to the flow.
    await screen.findByTestId('review-settings');
    expect(screen.queryByTestId('review-empty-settings')).not.toBeInTheDocument();
  });

  it('does not repeat a required setting the prepared run already lists', async () => {
    serveFlowSettings();
    renderStep({ threadData: flowData, missingSettings: ['Ingest: problem statement'] });
    const empty = await screen.findByTestId('review-empty-settings');
    expect(empty).toHaveTextContent('Ingest: Lexicon');
    expect(empty).not.toHaveTextContent('problem statement');
  });

  it('keeps "Every setting is at its default." for models with no flow', async () => {
    renderStep({ threadData: atDefaults });
    expect(await screen.findByTestId('review-settings')).toHaveTextContent(
      'Every setting is at its default.',
    );
  });

  it('says required flow settings are checked at Prepare run, before the run is prepared', async () => {
    renderStep({ threadData: flowData });
    const settings = await screen.findByTestId('review-settings');
    expect(settings).toHaveTextContent(
      'No setting differs from its default. Required flow settings are checked when you prepare the run.',
    );
    expect(settings).not.toHaveTextContent('Every setting is at its default.');
  });

  it('goes back to the plain default line once a prepared run finds nothing missing', async () => {
    server.use(
      http.post(`${EM}/threads/t1/graph/plan`, () =>
        HttpResponse.json({ ...flowPlan, parameters: [] }),
      ),
    );
    const user = userEvent.setup();
    renderStep({ threadData: flowData });
    await user.click(await screen.findByTestId('prepare-run'));
    await screen.findByTestId('start-run');
    expect(screen.getByTestId('review-settings')).toHaveTextContent(
      'Every setting is at its default.',
    );
  });

  it('never says every setting is at its default while a required setting is empty', async () => {
    renderStep({
      threadData: flowData,
      missingSettings: ['Ingest: problem statement'],
    });
    const settings = await screen.findByTestId('review-missing-settings');
    expect(settings).toHaveTextContent('Ingest: problem statement');
    expect(settings).toHaveTextContent('needs a value');
    expect(screen.getByTestId('review-settings')).not.toHaveTextContent(
      'Every setting is at its default.',
    );
    expect(screen.getByTestId('review-settings')).not.toHaveTextContent(
      'No setting differs from its default.',
    );
  });

  it('reports what a prepared run finds empty, and links back to the Settings step', async () => {
    server.use(http.post(`${EM}/threads/t1/graph/plan`, () => HttpResponse.json(flowPlan)));
    const onMissing = vi.fn();
    const onEdit = vi.fn();
    const user = userEvent.setup();
    renderStep({ threadData: flowData, onMissingSettingsChange: onMissing, onEdit });
    await user.click(await screen.findByTestId('prepare-run'));
    expect(await screen.findByTestId('run-missing-settings')).toHaveTextContent(
      'Ingest: problem statement',
    );
    expect(onMissing).toHaveBeenLastCalledWith([
      expect.objectContaining({ label: 'Ingest: problem statement', setting: 'problem_statement' }),
    ]);
    expect(screen.getByTestId('start-run')).toBeDisabled();
    await user.click(screen.getByTestId('run-missing-settings-edit'));
    expect(onEdit).toHaveBeenCalledWith('parameters');
  });

  it('names a model that left the thread and links to Build the run', async () => {
    const onEdit = vi.fn();
    const user = userEvent.setup();
    const withGone = {
      ...graph,
      nodes: [...graph.nodes, { key: '3', model_id: 'https://example.org/models/old-model' }],
    } as ThreadGraph;
    renderStep({ graph: withGone, onEdit });
    const alert = await screen.findByTestId('review-missing-models');
    expect(alert).toHaveTextContent('old-model');
    expect(screen.getByTestId('review-start')).toHaveTextContent(
      'old-model is on the Run map but no longer on this sub-task. Remove it in Build the run first.',
    );
    await user.click(screen.getByTestId('review-fix-missing'));
    expect(onEdit).toHaveBeenCalledWith('models');
  });

  it('reads the same set as the Run map when no graph is saved', () => {
    expect(runningModelIds({ nodes: [], links: [] }, threadData)).toEqual(['a', 'b', 'c']);
  });
});
