import { describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import userEvent from '@testing-library/user-event';

import { renderWithProviders, screen } from '@/test/utils/render';
import { server } from '@/test/msw/server';
import type { ThreadExecutionData, ThreadModel } from '@/graphql/generated/execution';
import type { ThreadGraph } from '@/lib/ensemble-manager';
import { ReviewRunStep, reviewGaps, runningModelIds } from '../ReviewRunStep';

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
