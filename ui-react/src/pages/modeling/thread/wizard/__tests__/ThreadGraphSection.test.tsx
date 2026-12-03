import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse, type JsonBodyType } from 'msw';
import userEvent from '@testing-library/user-event';

import { renderWithProviders, screen, waitFor } from '@/test/utils/render';
import { server } from '@/test/msw/server';
import { setMintConfig } from '@/test/utils/mint-config';
import { stripNodePrefix } from '@/lib/thread-graph';
import { ThreadGraphSection, type GraphModelRow } from '../ThreadGraphSection';

const EM = 'http://em.test/v1';
const GRAPH_URL = `${EM}/threads/t1/graph`;

const rows: GraphModelRow[] = [
  { id: 'flowA', name: 'Ingest flow', isFlow: true, outputLabels: ['clean transcript'] },
  { id: 'flowB', name: 'Summarise flow', isFlow: true, outputLabels: [] },
];

const graph = {
  nodes: [
    { key: '1', model_id: 'flowA' },
    { key: '2', model_id: 'flowB' },
  ],
  links: [{ from: { node: '1', output: 0 }, to: { node: '2', input: 'in-1' } }],
  updated_by: 'testuser',
  updated_at: '2026-12-03T00:00:00Z',
};

const plan = {
  plan_id: 'p1',
  plan_hash: 'h',
  adapter_plan_id: 'a1',
  graph_digest: 'digest-1',
  nodes: [
    {
      key: '1',
      model_id: 'flowA',
      name: 'Ingest flow',
      settings: { defaults: { n1__top_n: 5 }, links: [] },
    },
    {
      key: '2',
      model_id: 'flowB',
      name: 'Summarise flow',
      settings: { defaults: { n2__tone: 'plain' }, links: [] },
    },
  ],
  parameters: [],
};

function serveGraph(value: unknown) {
  server.use(http.get(GRAPH_URL, () => HttpResponse.json({ graph: value })));
}

function renderSection(
  overrides: { rows?: GraphModelRow[]; onRunStarted?: () => void; hasGraphRun?: boolean } = {},
) {
  return renderWithProviders(
    <ThreadGraphSection
      threadId="t1"
      rows={overrides.rows ?? rows}
      hasGraphRun={overrides.hasGraphRun}
      onRunStarted={overrides.onRunStarted}
    />,
  );
}

describe('ThreadGraphSection', () => {
  beforeEach(() => setMintConfig({ ENSEMBLE_MANAGER_API: EM }));
  afterEach(() => {
    delete (window as { __MINT_CONFIG__?: unknown }).__MINT_CONFIG__;
  });

  it('draws one node per snapshot node and one labelled link', async () => {
    serveGraph(graph);
    renderSection();
    expect(await screen.findByTestId('thread-graph')).toBeInTheDocument();
    expect(screen.getByText('Ingest flow')).toBeInTheDocument();
    expect(screen.getByText('Summarise flow')).toBeInTheDocument();
    expect(screen.getAllByText('Flow')).toHaveLength(2);
    expect(screen.getByTestId('thread-graph-links')).toHaveTextContent('1 → 2: clean transcript');
    expect(screen.getByTestId('run-graph')).toBeEnabled();
  });

  it('labels a link by output number and input when the row names no output', async () => {
    serveGraph({
      ...graph,
      links: [{ from: { node: '2', output: 0 }, to: { node: '1', input: 'in-9' } }],
    });
    renderSection();
    expect(await screen.findByTestId('thread-graph-links')).toHaveTextContent(
      '2 → 1: output 1 → in-9',
    );
  });

  it('renders nothing when the thread has no graph', async () => {
    let asked = false;
    server.use(
      http.get(GRAPH_URL, () => {
        asked = true;
        return HttpResponse.json({ graph: null });
      }),
    );
    renderSection();
    await waitFor(() => expect(asked).toBe(true));
    expect(screen.queryByTestId('thread-graph')).not.toBeInTheDocument();
  });

  it('shows a missing model and disables Run', async () => {
    serveGraph(graph);
    renderSection({ rows: rows.slice(0, 1) });
    expect(await screen.findByTestId('thread-graph-missing')).toBeInTheDocument();
    expect(screen.getByText('Missing model')).toBeInTheDocument();
    expect(screen.getByTestId('run-graph')).toBeDisabled();
  });

  it('plans, asks per node without the prefix, then submits the accepted nodes and digest', async () => {
    serveGraph(graph);
    const submitted = vi.fn();
    const started = vi.fn();
    server.use(
      http.post(`${GRAPH_URL}/plan`, () => HttpResponse.json(plan)),
      http.post(`${GRAPH_URL}/submit`, async ({ request }) => {
        submitted(await request.json());
        return HttpResponse.json({ run_id: 'ue_graph1', status: 'running' });
      }),
      http.get(`${GRAPH_URL}/runs/ue_graph1`, () =>
        HttpResponse.json({ run: { run_id: 'ue_graph1', status: 'running' }, nodes: [] }),
      ),
    );
    const user = userEvent.setup();
    renderSection({ onRunStarted: started });
    await user.click(await screen.findByTestId('run-graph'));

    expect(
      await screen.findByText("Ingest flow: settings chosen by the flow's author"),
    ).toBeInTheDocument();
    expect(screen.getByTestId('flow-settings-defaults')).toHaveTextContent('top n: 5');
    expect(screen.getByTestId('flow-settings-defaults')).not.toHaveTextContent('n1__');
    await user.click(screen.getByLabelText('I accept these settings'));
    await user.click(screen.getByRole('button', { name: 'Accept and run' }));

    expect(
      await screen.findByText("Summarise flow: settings chosen by the flow's author"),
    ).toBeInTheDocument();
    expect(screen.getByTestId('flow-settings-defaults')).toHaveTextContent('tone: plain');
    await user.click(screen.getByLabelText('I accept these settings'));
    await user.click(screen.getByRole('button', { name: 'Accept and run' }));

    await waitFor(() =>
      expect(submitted).toHaveBeenCalledWith({
        plan_id: 'p1',
        graph_digest: 'digest-1',
        accepted_nodes: ['1', '2'],
      }),
    );
    await waitFor(() => expect(started).toHaveBeenCalled());
    expect(await screen.findByTestId('thread-graph-run')).toHaveTextContent('ue_graph1');
  });

  it('offers to run every model again only when the thread has a graph run, and sends every node key', async () => {
    serveGraph(graph);
    const submitted = vi.fn();
    server.use(
      http.post(`${GRAPH_URL}/plan`, () =>
        HttpResponse.json({
          ...plan,
          nodes: plan.nodes.map(({ settings: _settings, ...node }) => node),
        }),
      ),
      http.post(`${GRAPH_URL}/submit`, async ({ request }) => {
        submitted(await request.json());
        return HttpResponse.json({ run_id: 'ue_graph3', status: 'running' });
      }),
      http.get(`${GRAPH_URL}/runs/ue_graph3`, () =>
        HttpResponse.json({ run: { run_id: 'ue_graph3', status: 'running' }, nodes: [] }),
      ),
    );
    const user = userEvent.setup();
    const first = renderSection();
    await screen.findByTestId('run-graph');
    expect(screen.queryByTestId('run-graph-again')).not.toBeInTheDocument();
    first.unmount();

    renderSection({ hasGraphRun: true });
    const box = await screen.findByLabelText('Run every model again, even if nothing changed');
    expect(box).not.toBeChecked();
    await user.click(screen.getByTestId('run-graph'));
    await waitFor(() =>
      expect(submitted).toHaveBeenLastCalledWith({
        plan_id: 'p1',
        graph_digest: 'digest-1',
        accepted_nodes: [],
      }),
    );

    await user.click(box);
    await user.click(screen.getByTestId('run-graph'));
    await waitFor(() =>
      expect(submitted).toHaveBeenLastCalledWith({
        plan_id: 'p1',
        graph_digest: 'digest-1',
        accepted_nodes: [],
        force_fresh: ['1', '2'],
      }),
    );
  });

  it('explains GRAPH_NOTHING_TO_RUN, names the earlier run and offers the checkbox', async () => {
    serveGraph(graph);
    server.use(
      http.post(`${GRAPH_URL}/plan`, () =>
        HttpResponse.json({
          ...plan,
          nodes: [{ key: '1', model_id: 'flowA', name: 'Ingest flow' }],
        }),
      ),
      http.post(`${GRAPH_URL}/submit`, () =>
        HttpResponse.json(
          {
            code: 'GRAPH_NOTHING_TO_RUN',
            details: { reused_from: { '1': 'ue_prev' } },
          },
          { status: 409 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderSection();
    expect(screen.queryByTestId('run-graph-again')).not.toBeInTheDocument();
    await user.click(await screen.findByTestId('run-graph'));
    const problem = await screen.findByTestId('thread-graph-problem');
    expect(problem).toHaveTextContent('Nothing has changed');
    expect(problem).toHaveTextContent('Run ue_prev already has the result of every model');
    expect(screen.getByTestId('run-graph-again')).toBeInTheDocument();
  });

  it('does not submit when the user cancels a dialog', async () => {
    serveGraph(graph);
    const submitted = vi.fn();
    server.use(
      http.post(`${GRAPH_URL}/plan`, () => HttpResponse.json(plan)),
      http.post(`${GRAPH_URL}/submit`, () => {
        submitted();
        return HttpResponse.json({});
      }),
    );
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByTestId('run-graph'));
    await user.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(submitted).not.toHaveBeenCalled();
  });

  async function runWithSubmitError(status: number, body: JsonBodyType) {
    serveGraph(graph);
    server.use(
      http.post(`${GRAPH_URL}/plan`, () =>
        HttpResponse.json({
          ...plan,
          nodes: [{ key: '1', model_id: 'flowA', name: 'Ingest flow' }],
        }),
      ),
      http.post(`${GRAPH_URL}/submit`, () => HttpResponse.json(body, { status })),
      http.get(`${GRAPH_URL}/runs/ue_busy`, () =>
        HttpResponse.json({ run: { run_id: 'ue_busy', status: 'running' }, nodes: [] }),
      ),
    );
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByTestId('run-graph'));
    return user;
  }

  it('says the graph is already running and shows that run', async () => {
    await runWithSubmitError(409, {
      code: 'GRAPH_ALREADY_RUNNING',
      details: { run_id: 'ue_busy' },
    });
    expect(await screen.findByText('This graph is already running')).toBeInTheDocument();
    expect(await screen.findByTestId('thread-graph-run')).toHaveTextContent('ue_busy');
  });

  it.each(['GRAPH_DIGEST_MISMATCH', 'GRAPH_CHANGED_SINCE_PLAN'])(
    'tells the user to plan again on %s',
    async (code) => {
      await runWithSubmitError(409, { code, message: 'changed' });
      expect(await screen.findByText(/Plan again to run it/)).toBeInTheDocument();
    },
  );

  it('reopens the dialog for the nodes the server says were not accepted', async () => {
    serveGraph(graph);
    let calls = 0;
    server.use(
      http.post(`${GRAPH_URL}/plan`, () => HttpResponse.json(plan)),
      http.post(`${GRAPH_URL}/submit`, () => {
        calls += 1;
        return calls === 1
          ? HttpResponse.json(
              {
                code: 'GRAPH_SETTINGS_NOT_ACCEPTED',
                details: { nodes: { '2': { defaults: {} } } },
              },
              { status: 409 },
            )
          : HttpResponse.json({ run_id: 'ue_graph2', status: 'running' });
      }),
      http.get(`${GRAPH_URL}/runs/ue_graph2`, () =>
        HttpResponse.json({ run: { run_id: 'ue_graph2', status: 'running' }, nodes: [] }),
      ),
    );
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByTestId('run-graph'));
    for (const name of ['Ingest flow', 'Summarise flow']) {
      await screen.findByText(`${name}: settings chosen by the flow's author`);
      await user.click(screen.getByLabelText('I accept these settings'));
      await user.click(screen.getByRole('button', { name: 'Accept and run' }));
    }
    expect(await screen.findByTestId('thread-graph-problem')).toHaveTextContent(
      'Settings were not accepted',
    );
    expect(
      await screen.findByText("Summarise flow: settings chosen by the flow's author"),
    ).toBeInTheDocument();
  });
});

describe('ThreadGraphSection with a model node', () => {
  beforeEach(() => setMintConfig({ ENSEMBLE_MANAGER_API: EM }));
  afterEach(() => {
    delete (window as { __MINT_CONFIG__?: unknown }).__MINT_CONFIG__;
  });

  const modelRows: GraphModelRow[] = [
    { id: 'mod1', name: 'Flow model', isFlow: false, outputLabels: ['head raster'] },
    { id: 'flowB', name: 'Summarise flow', isFlow: true, outputLabels: [] },
  ];
  const modelGraph = {
    nodes: [
      { key: 'm', model_id: 'mod1', kind: 'model' },
      { key: '2', model_id: 'flowB', kind: 'flow' },
    ],
    links: [{ from: { node: 'm', output: 0 }, to: { node: '2', input: 'in-1' } }],
  };
  const modelPlan = {
    ...plan,
    nodes: [
      {
        key: 'm',
        model_id: 'mod1',
        kind: 'model',
        configuration_id: 'mod1',
        output_index: 0,
        outputs: [{ id: 'head', label: 'head raster' }],
        settings: { defaults: {}, links: [] },
      },
      { key: '2', model_id: 'flowB', kind: 'flow', settings: { defaults: {}, links: [] } },
    ],
    parameters: [{ name: 'nm__max_minutes', default: 60 }, { name: 'nm__queue' }],
  };

  it('badges the model, opens no settings dialog, and sends the run options', async () => {
    serveGraph(modelGraph);
    const submitted = vi.fn();
    server.use(
      http.post(`${GRAPH_URL}/plan`, () => HttpResponse.json(modelPlan)),
      http.post(`${GRAPH_URL}/submit`, async ({ request }) => {
        submitted(await request.json());
        return HttpResponse.json({ run_id: 'ue_m1', status: 'running' });
      }),
      http.get(`${GRAPH_URL}/runs/ue_m1`, () =>
        HttpResponse.json({ run: { run_id: 'ue_m1', status: 'running' }, nodes: [] }),
      ),
    );
    const user = userEvent.setup();
    renderSection({ rows: modelRows });
    expect(await screen.findByTestId('thread-graph-model-badge-m')).toHaveTextContent('Model');
    expect(screen.getAllByText('Flow')).toHaveLength(1);
    expect(screen.getByTestId('thread-graph-links')).toHaveTextContent('m → 2: head raster');

    await user.type(screen.getByTestId('run-option-nm__max_minutes'), '120');
    await user.click(screen.getByTestId('run-graph'));
    await waitFor(() =>
      expect(submitted).toHaveBeenCalledWith({
        plan_id: 'p1',
        graph_digest: 'digest-1',
        accepted_nodes: [],
        parameter_values: { nm__max_minutes: 120 },
      }),
    );
    expect(screen.queryByText(/settings chosen by the flow's author/)).not.toBeInTheDocument();
  });

  it('explains GRAPH_TOO_MANY_MODELS', async () => {
    serveGraph(modelGraph);
    server.use(
      http.post(`${GRAPH_URL}/plan`, () => HttpResponse.json(modelPlan)),
      http.post(`${GRAPH_URL}/submit`, () =>
        HttpResponse.json({ code: 'GRAPH_TOO_MANY_MODELS', message: 'x' }, { status: 422 }),
      ),
    );
    const user = userEvent.setup();
    renderSection({ rows: modelRows });
    await user.click(await screen.findByTestId('run-graph'));
    const problem = await screen.findByTestId('thread-graph-problem');
    expect(problem).toHaveTextContent('Too many models');
    expect(problem).toHaveTextContent('only one plain model');
  });
});

describe('stripNodePrefix', () => {
  it('removes only the node prefix', () => {
    expect(stripNodePrefix('n1__top_n', '1')).toBe('top_n');
    expect(stripNodePrefix('n2__top_n', '1')).toBe('n2__top_n');
  });
});
