import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse, type JsonBodyType } from 'msw';
import userEvent from '@testing-library/user-event';

import { renderWithProviders, screen, waitFor } from '@/test/utils/render';
import { server } from '@/test/msw/server';
import { setMintConfig } from '@/test/utils/mint-config';
import { stripNodePrefix } from '@/lib/thread-graph';
import { ThreadGraphSection, type GraphModelRow } from '../ThreadGraphSection';

const flowSettingsMock = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock('@/hooks/useFlowSettings', () => ({ useFlowSettings: () => flowSettingsMock.value }));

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

  it('renders nothing when the thread has no graph and no models', async () => {
    let asked = false;
    server.use(
      http.get(GRAPH_URL, () => {
        asked = true;
        return HttpResponse.json({ graph: null });
      }),
    );
    renderSection({ rows: [] });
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

const editGraph = {
  nodes: [
    { key: '1', model_id: 'flowA' },
    { key: '2', model_id: 'flowB', reuse_policy: 'if_identical' },
  ],
  links: [
    { from: { node: '1', output: 0 }, to: { node: '2', setting: 'lexicon_uri' } },
    { from: { node: '1', output: 1 }, to: { node: '2', input: 'in-1' } },
  ],
  edits: [
    {
      node: '1',
      output: 0,
      output_id: 'lexicon',
      url: 'https://ckan.example.org/dataset/ds-1/resource/r1/download/x.json',
      dataset_id: 'ds-1',
      resource_id: 'r1',
      recorded_by: 'alice',
      recorded_at: '2026-12-03T00:00:00Z',
    },
  ],
  updated_by: 'alice',
  updated_at: '2026-12-03T10:00:00Z',
};

const barePlan = { ...plan, nodes: plan.nodes.map(({ settings: _s, ...n }) => n) };

describe('ThreadGraphSection: edits, setting links and reuse (Phase 2b)', () => {
  beforeEach(() => setMintConfig({ ENSEMBLE_MANAGER_API: EM }));
  afterEach(() => {
    delete (window as { __MINT_CONFIG__?: unknown }).__MINT_CONFIG__;
  });

  it('shows an edit on its link and a setting target, and Remove saves the graph without it', async () => {
    serveGraph(editGraph);
    const put = vi.fn();
    server.use(
      http.put(GRAPH_URL, async ({ request }) => {
        put(await request.json());
        return HttpResponse.json({ graph: { ...editGraph, edits: [] } });
      }),
    );
    const user = userEvent.setup();
    renderSection();
    const links = await screen.findByTestId('thread-graph-links');
    expect(links).toHaveTextContent('1 → 2 (setting lexicon_uri): clean transcript');
    expect(links).toHaveTextContent('1 → 2: output 2 → in-1');
    expect(screen.getByTestId('thread-graph-edit-1-0')).toHaveTextContent(
      'reads ds-1, recorded by alice',
    );
    expect(screen.queryByTestId('thread-graph-edit-1-1')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('thread-graph-edit-remove-1-0'));
    await waitFor(() => expect(put).toHaveBeenCalled());
    expect(put.mock.calls[0]![0]).toEqual({
      nodes: editGraph.nodes,
      links: editGraph.links,
      edits: [],
      base_updated_at: '2026-12-03T10:00:00Z',
    });
  });

  it('says the graph changed when the save is stale', async () => {
    serveGraph(editGraph);
    server.use(
      http.put(GRAPH_URL, () =>
        HttpResponse.json({ code: 'GRAPH_STALE', message: 'x' }, { status: 409 }),
      ),
    );
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByTestId('thread-graph-edit-remove-1-0'));
    const problem = await screen.findByTestId('thread-graph-problem');
    expect(problem).toHaveTextContent('The graph changed elsewhere');
    expect(problem).toHaveTextContent('reloaded');
  });

  it('offers the three reuse choices, saves the choice, and clears it for Default', async () => {
    serveGraph(editGraph);
    const put = vi.fn();
    server.use(
      http.put(GRAPH_URL, async ({ request }) => {
        put(await request.json());
        return HttpResponse.json({ graph: editGraph });
      }),
    );
    const user = userEvent.setup();
    renderSection();
    const first = await screen.findByTestId('thread-graph-reuse-1');
    expect(Array.from((first as HTMLSelectElement).options).map((option) => option.text)).toEqual([
      'Default',
      'Reuse if identical',
      'Always rerun',
    ]);
    expect(screen.getByTestId('thread-graph-reuse-2')).toHaveValue('if_identical');

    await user.selectOptions(first, 'always_rerun');
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put.mock.calls[0]![0].nodes).toEqual([
      { key: '1', model_id: 'flowA', reuse_policy: 'always_rerun' },
      editGraph.nodes[1],
    ]);

    await user.selectOptions(screen.getByTestId('thread-graph-reuse-2'), '');
    await waitFor(() => expect(put).toHaveBeenCalledTimes(2));
    expect(put.mock.calls[1]![0].nodes[1]).toEqual({ key: '2', model_id: 'flowB' });
  });

  it('names the reasons for the default from the plan, and the secret wording', async () => {
    serveGraph(editGraph);
    server.use(
      http.post(`${GRAPH_URL}/plan`, () =>
        HttpResponse.json({
          ...plan,
          nodes: [
            {
              key: '1',
              model_id: 'flowA',
              reuse: { policy: 'always_rerun', default: 'always_rerun', reasons: ['secret'] },
            },
            {
              key: '2',
              model_id: 'flowB',
              reuse: { policy: 'if_identical', default: 'always_rerun', reasons: ['secret'] },
            },
          ],
        }),
      ),
      http.post(`${GRAPH_URL}/submit`, () =>
        HttpResponse.json({ code: 'GRAPH_NOTHING_TO_RUN', message: 'x' }, { status: 409 }),
      ),
    );
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByTestId('run-graph'));
    await screen.findByTestId('thread-graph-problem');
    expect(screen.getByTestId('thread-graph-reuse-1')).toHaveTextContent(
      'Default (always rerun: it uses a saved credential)',
    );
    expect(screen.getByTestId('thread-graph-reuse-note-1')).toHaveTextContent(
      'reruns unless you choose to reuse',
    );
    expect(screen.getByTestId('thread-graph-reuse-note-2')).toHaveTextContent(
      'calls an external service with your secret, so its result is not guaranteed reproducible',
    );
  });

  it("lists what a node sends outside and another user's edits in its acceptance", async () => {
    serveGraph(editGraph);
    server.use(
      http.post(`${GRAPH_URL}/plan`, () =>
        HttpResponse.json({
          ...plan,
          nodes: [
            {
              key: '1',
              model_id: 'flowA',
              name: 'Ingest flow',
              settings: {
                defaults: {},
                links: [],
                sends_data: [{ service: 'OpenAI', what: 'the transcript', step: '2' }],
                edits: [{ node: '1', output: 0, recorded_by: 'alice' }],
              },
            },
            { key: '2', model_id: 'flowB', name: 'Summarise flow' },
          ],
        }),
      ),
    );
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByTestId('run-graph'));
    expect(await screen.findByTestId('flow-sends-data-to')).toHaveTextContent(
      'OpenAI: the transcript',
    );
    expect(screen.getByTestId('flow-settings-edits')).toHaveTextContent(
      'edited copy of output 1 of node 1, recorded by alice',
    );
    // both must be ticked before the node is accepted
    expect(screen.getByRole('button', { name: 'Accept and run' })).toBeDisabled();
  });

  it('asks about a model node that carries a foreign edit and accepts it by key', async () => {
    serveGraph(editGraph);
    const submitted = vi.fn();
    server.use(
      http.post(`${GRAPH_URL}/plan`, () =>
        HttpResponse.json({
          ...plan,
          nodes: [
            {
              key: '1',
              kind: 'model',
              model_id: 'modelA',
              name: 'Model A',
              settings: { edits: [{ node: '1', output: 0, recorded_by: 'alice' }] },
            },
          ],
        }),
      ),
      http.post(`${GRAPH_URL}/submit`, async ({ request }) => {
        submitted(await request.json());
        return HttpResponse.json({ run_id: 'ue_graph1', status: 'running' });
      }),
      http.get(`${GRAPH_URL}/runs/ue_graph1`, () =>
        HttpResponse.json({ run: { run_id: 'ue_graph1', status: 'running' }, nodes: [] }),
      ),
    );
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByTestId('run-graph'));
    expect(await screen.findByTestId('flow-settings-edits')).toHaveTextContent('recorded by alice');
    await user.click(screen.getByLabelText(/accept/i));
    await user.click(screen.getByRole('button', { name: 'Accept and run' }));
    await waitFor(() =>
      expect(submitted).toHaveBeenCalledWith(expect.objectContaining({ accepted_nodes: ['1'] })),
    );
  });

  it.each([
    ['GRAPH_EDIT_CHANGED', 409, 'The edited file changed'],
    ['GRAPH_STALE', 409, 'The graph changed; reload'],
    ['GRAPH_EDIT_UNREAD', 422, 'No node reads this output'],
    ['GRAPH_LINK_SETTING_UNKNOWN', 422, 'no such setting'],
    ['GRAPH_LINK_SETTING_NOT_LINKABLE', 422, 'cannot take a link'],
    ['GRAPH_REUSE_POLICY_INVALID', 422, 'reuse if identical, or always rerun'],
    ['GRAPH_EDIT_UNREADABLE', 422, 'could not be read'],
    ['COMPOSITE_WORKFLOW_UNAVAILABLE', 503, 'not available right now'],
    ['INVALID_MAX_MINUTES', 422, 'whole number of minutes'],
    ['INVALID_QUEUE', 422, 'not one this model can use'],
    ['GRAPH_MODEL_UNKNOWN', 422, 'not known to the catalog'],
    ['GRAPH_MODEL_OUTPUT_UNKNOWN', 422, 'does not declare the output'],
  ])('explains %s from submit', async (code, status, text) => {
    serveGraph(editGraph);
    server.use(
      http.post(`${GRAPH_URL}/plan`, () => HttpResponse.json(barePlan)),
      http.post(`${GRAPH_URL}/submit`, () => HttpResponse.json({ code, message: 'x' }, { status })),
    );
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByTestId('run-graph'));
    expect(await screen.findByTestId('thread-graph-problem')).toHaveTextContent(text);
  });
});

describe('stripNodePrefix', () => {
  it('removes only the node prefix', () => {
    expect(stripNodePrefix('n1__top_n', '1')).toBe('top_n');
    expect(stripNodePrefix('n2__top_n', '1')).toBe('n2__top_n');
  });
});

const need = (id: string, sv: string) => ({
  id,
  name: id,
  varIds: [sv],
  varLabels: [sv],
  optional: false,
});

const mapRows: GraphModelRow[] = [
  {
    id: 'flowA',
    name: 'Transcribe',
    isFlow: true,
    outputLabels: ['clean transcript'],
    outputVarIds: [['sv:transcript']],
    needs: [need('in-audio', 'sv:audio')],
  },
  {
    id: 'flowB',
    name: 'Dictionary',
    isFlow: true,
    outputLabels: ['dictionary'],
    needs: [need('in-1', 'sv:transcript')],
  },
  {
    id: 'flowC',
    name: 'Narrative',
    isFlow: true,
    outputLabels: [],
    needs: [need('in-c', 'sv:transcript')],
  },
  {
    id: 'flowP',
    name: 'Formulation',
    isFlow: true,
    pauses: true,
    outputLabels: [],
    needs: [need('in-p', 'sv:transcript')],
  },
  {
    id: 'mod1',
    name: 'Plain one',
    isFlow: false,
    outputLabels: ['first', 'second'],
    outputVarIds: [['sv:first'], ['sv:second']],
    outputContracts: [{ id: 'sv:first', label: 'first', format: null }],
  },
  { id: 'mod2', name: 'Plain two', isFlow: false, outputLabels: ['only'] },
];

const aToB = {
  nodes: [
    { key: 'n1', model_id: 'flowA', kind: 'flow' },
    { key: 'n2', model_id: 'flowB', kind: 'flow' },
  ],
  links: [{ from: { node: 'n1', output: 0 }, to: { node: 'n2', input: 'in-1' } }],
  edits: [],
  updated_by: 'testuser',
  updated_at: '2026-12-03T10:00:00Z',
};

/** A graph body as the PUT carries it. */
interface PutBody extends Record<string, unknown> {
  nodes: Array<{ key: string }>;
  links: Array<unknown>;
  base_updated_at?: string;
}

function putRecorder(respond: (body: PutBody) => Response | Promise<Response>) {
  const bodies: Array<PutBody> = [];
  server.use(
    http.put(GRAPH_URL, async ({ request }) => {
      const body = (await request.json()) as PutBody;
      bodies.push(body);
      return respond(body);
    }),
  );
  return bodies;
}

const saveAs = (body: PutBody, stamp = '2026-12-03T11:00:00Z') =>
  HttpResponse.json({ graph: { ...body, updated_at: stamp, updated_by: 'testuser' } });

describe('ThreadGraphSection: the Run map (Phase 3)', () => {
  beforeEach(() => setMintConfig({ ENSEMBLE_MANAGER_API: EM }));
  afterEach(() => {
    flowSettingsMock.value = {};
    delete (window as { __MINT_CONFIG__?: unknown }).__MINT_CONFIG__;
  });

  const render = (
    extra: Parameters<typeof ThreadGraphSection>[0] extends infer P ? Partial<P> : never = {},
  ) =>
    renderWithProviders(
      <ThreadGraphSection threadId="t1" rows={mapRows} username="testuser" {...extra} />,
    );

  it('draws every thread model before any graph is saved, all dimmed, with Run graph off', async () => {
    serveGraph(null);
    render();
    expect(await screen.findByTestId('run-map-node-m:flowA')).toHaveAttribute(
      'data-in-run',
      'false',
    );
    expect(screen.getAllByTestId(/^run-map-node-/)).toHaveLength(6);
    expect(screen.getByTestId('run-map-summary')).toHaveTextContent(
      'This run: 0 models, 0 links. 6 selected models are not in this run.',
    );
    expect(screen.getByTestId('run-graph')).toBeDisabled();
    expect(screen.getByTestId('run-graph-reason')).toBeInTheDocument();
    expect(screen.getByTestId('run-map-legend')).toHaveTextContent('dashed = suggestion');
    expect(screen.queryByText(/Links are set through the API/)).not.toBeInTheDocument();
  });

  it('says a node with no links runs on its own, and a pausing flow cannot be added', async () => {
    serveGraph({ ...aToB, nodes: [aToB.nodes[0]], links: [] });
    render();
    expect(await screen.findByTestId('run-map-status-n1')).toHaveTextContent('runs on its own');
    expect(screen.getByRole('button', { name: 'Add Formulation to run' })).toBeDisabled();
    expect(screen.getByTestId('run-map-add-reason-m:flowP')).toHaveTextContent(
      'pauses for review; not allowed in a graph',
    );
  });

  it('adds a model on its own with one save, and uses the response as the new snapshot', async () => {
    let reads = 0;
    server.use(
      http.get(GRAPH_URL, () => {
        reads += 1;
        return HttpResponse.json({ graph: null });
      }),
    );
    const puts = putRecorder((body) => saveAs(body));
    const user = userEvent.setup();
    render();
    await user.click(await screen.findByRole('button', { name: 'Add Narrative to run' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toEqual({
      nodes: [{ key: 'n1', model_id: 'flowC', kind: 'flow' }],
      links: [],
      edits: [],
    });
    expect(await screen.findByTestId('run-map-summary')).toHaveTextContent(
      'This run: 1 model, 0 links.',
    );
    expect(screen.getByTestId('run-graph')).toBeEnabled();
    expect(reads).toBe(1);
  });

  it('links an output to an input by two clicks, adding both dimmed ends in the same save', async () => {
    serveGraph(null);
    const puts = putRecorder((body) => saveAs(body));
    const user = userEvent.setup();
    render();
    await user.click(
      await screen.findByRole('button', { name: 'Output clean transcript of Transcribe' }),
    );
    expect(screen.getByTestId('run-map-pending')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Input sv:transcript of Dictionary' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toEqual({
      nodes: [
        { key: 'n1', model_id: 'flowA', kind: 'flow' },
        { key: 'n2', model_id: 'flowB', kind: 'flow' },
      ],
      links: [{ from: { node: 'n1', output: 0 }, to: { node: 'n2', input: 'in-1' } }],
      edits: [],
    });
    expect(await screen.findByTestId('run-map-summary')).toHaveTextContent(
      'This run: 2 models, 1 link.',
    );
  });

  it('links from the keyboard: Tab to a port, Enter to pick, Escape to cancel', async () => {
    serveGraph(null);
    const puts = putRecorder((body) => saveAs(body));
    const user = userEvent.setup();
    render();
    const output = await screen.findByRole('button', {
      name: 'Output clean transcript of Transcribe',
    });
    output.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByTestId('run-map-pending')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('run-map-pending')).not.toBeInTheDocument();
    await user.keyboard('{Enter}');
    expect(screen.getByTestId('run-map-pending')).toBeInTheDocument();
    for (let i = 0; i < 60; i += 1) {
      await user.tab();
      if (document.activeElement?.getAttribute('aria-label') === 'Input in-1 of Dictionary') break;
      if (
        document.activeElement?.getAttribute('aria-label') === 'Input sv:transcript of Dictionary'
      )
        break;
    }
    expect(document.activeElement).toHaveAttribute(
      'aria-label',
      'Input sv:transcript of Dictionary',
    );
    await user.keyboard('{Enter}');
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.links).toHaveLength(1);
  });

  it('refuses a second link into an input without saving', async () => {
    serveGraph(aToB);
    const puts = putRecorder((body) => saveAs(body));
    const user = userEvent.setup();
    render();
    await user.click(
      await screen.findByRole('button', { name: 'Output clean transcript of Transcribe' }),
    );
    await user.click(screen.getByRole('button', { name: 'Input sv:transcript of Dictionary' }));
    expect(await screen.findByTestId('thread-graph-problem')).toHaveTextContent(
      'remove the existing link first',
    );
    expect(puts).toHaveLength(0);
  });

  it('saves a suggestion as a link when it is clicked', async () => {
    serveGraph(aToB);
    const puts = putRecorder((body) => saveAs(body));
    const user = userEvent.setup();
    render();
    await user.click(
      await screen.findByRole('button', {
        name: 'Add suggested link clean transcript from Transcribe to Narrative',
      }),
    );
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.nodes).toHaveLength(3);
    expect(puts[0]!.links[1]).toEqual({
      from: { node: 'n1', output: 0 },
      to: { node: 'n3', input: 'in-c' },
    });
    expect(puts[0]!.base_updated_at).toBe('2026-12-03T10:00:00Z');
  });

  it('removes a link from its edge, dropping the edit nothing else reads, and never a node', async () => {
    const edit = {
      node: 'n1',
      output: 0,
      output_id: 'o',
      url: 'https://ckan.example.org/dataset/d/resource/r/download/x.json',
      dataset_id: 'd',
      resource_id: 'r',
    };
    serveGraph({ ...aToB, edits: [edit] });
    const puts = putRecorder((body) => saveAs(body));
    const user = userEvent.setup();
    render();
    await user.click(
      await screen.findByRole('button', {
        name: 'Remove link clean transcript from Transcribe to Dictionary',
      }),
    );
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toMatchObject({
      links: [],
      edits: [],
      base_updated_at: '2026-12-03T10:00:00Z',
    });
    expect(puts[0]!.nodes).toHaveLength(2);
  });

  it('removes a node with its links, and keeps the last node', async () => {
    serveGraph(aToB);
    const puts = putRecorder((body) => saveAs(body));
    const user = userEvent.setup();
    render();
    await user.click(await screen.findByRole('button', { name: 'Remove Dictionary from run' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toMatchObject({
      nodes: [{ key: 'n1', model_id: 'flowA', kind: 'flow' }],
      links: [],
      edits: [],
    });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Remove Transcribe from run' })).toBeDisabled(),
    );
    expect(screen.getByTestId('run-map-remove-reason-n1')).toHaveTextContent(
      'a graph needs at least one model',
    );
  });

  it('does not hand out the key of a node removed in this session', async () => {
    serveGraph(aToB);
    const puts = putRecorder((body) => saveAs(body));
    const user = userEvent.setup();
    render();
    await user.click(await screen.findByRole('button', { name: 'Remove Dictionary from run' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    await user.click(await screen.findByRole('button', { name: 'Add Narrative to run' }));
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1]!.nodes.map((n: { key: string }) => n.key)).toEqual(['n1', 'n3']);
  });

  it('leaves the map as saved when the server refuses, and says why', async () => {
    serveGraph(aToB);
    putRecorder(() =>
      HttpResponse.json({ code: 'GRAPH_MODEL_ONE_OUTPUT', message: 'x' }, { status: 422 }),
    );
    const user = userEvent.setup();
    render();
    await user.click(await screen.findByRole('button', { name: 'Add Narrative to run' }));
    expect(await screen.findByTestId('thread-graph-problem')).toHaveTextContent(
      'A model feeds on one output',
    );
    expect(screen.getByTestId('run-map-summary')).toHaveTextContent('This run: 2 models, 1 link.');
    expect(screen.getByTestId('run-map-node-m:flowC')).toHaveAttribute('data-in-run', 'false');
  });

  it("names the model and the adapter's reason when the graph does not check out", async () => {
    serveGraph(aToB);
    putRecorder((body) => {
      const added = (body as { nodes: { key: string }[] }).nodes.at(-1)!.key;
      return HttpResponse.json(
        {
          code: 'GRAPH_DOES_NOT_CHECK_OUT',
          message: 'SVO adapter returned 422 GRAPH_DOES_NOT_CHECK_OUT',
          details: {
            code: 'GRAPH_DOES_NOT_CHECK_OUT',
            problems: [{ code: 'FLOW_INPUT_NOT_BOUND', message: 'unbound', node: added }],
          },
        },
        { status: 422 },
      );
    });
    const user = userEvent.setup();
    render();
    await user.click(await screen.findByRole('button', { name: 'Add Narrative to run' }));
    const problem = await screen.findByTestId('thread-graph-problem');
    expect(problem).toHaveTextContent('The graph could not be saved');
    expect(problem).toHaveTextContent('Narrative: an input has no source');
    expect(screen.getByTestId('run-map-node-m:flowC')).toHaveAttribute('data-in-run', 'false');
  });

  it('saves one change at a time, each on the latest base time', async () => {
    serveGraph(aToB);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    const puts = putRecorder(async (body) => {
      if (first) {
        first = false;
        await gate;
        return saveAs(body, '2026-12-03T12:00:00Z');
      }
      return saveAs(body, '2026-12-03T13:00:00Z');
    });
    const user = userEvent.setup();
    render();
    await user.click(await screen.findByRole('button', { name: 'Add Narrative to run' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(screen.getByRole('button', { name: 'Remove Dictionary from run' })).toBeDisabled();
    expect(
      screen.getByRole('button', { name: 'Output clean transcript of Transcribe' }),
    ).toBeDisabled();
    release();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Remove Dictionary from run' })).toBeEnabled(),
    );
    await user.click(screen.getByRole('button', { name: 'Remove Dictionary from run' }));
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[0]!.base_updated_at).toBe('2026-12-03T10:00:00Z');
    expect(puts[1]!.base_updated_at).toBe('2026-12-03T12:00:00Z');
  });

  it('reloads the graph on GRAPH_STALE and does not replay the change', async () => {
    let reads = 0;
    server.use(
      http.get(GRAPH_URL, () => {
        reads += 1;
        return HttpResponse.json({
          graph: reads === 1 ? aToB : { ...aToB, nodes: [aToB.nodes[0]], links: [] },
        });
      }),
    );
    const puts = putRecorder(() =>
      HttpResponse.json({ code: 'GRAPH_STALE', message: 'x' }, { status: 409 }),
    );
    const user = userEvent.setup();
    render();
    await user.click(await screen.findByRole('button', { name: 'Add Narrative to run' }));
    expect(await screen.findByTestId('thread-graph-problem')).toHaveTextContent(
      'The graph changed elsewhere',
    );
    await waitFor(() => expect(reads).toBe(2));
    await waitFor(() =>
      expect(screen.getByTestId('run-map-summary')).toHaveTextContent(
        'This run: 1 model, 0 links.',
      ),
    );
    expect(puts).toHaveLength(1);
    expect(screen.getByTestId('run-map-node-m:flowC')).toHaveAttribute('data-in-run', 'false');
  });

  it('offers setting ports from the flow settings, before any plan', async () => {
    serveGraph(aToB);
    let planned = false;
    server.use(
      http.post(`${GRAPH_URL}/plan`, () => {
        planned = true;
        return HttpResponse.json(plan);
      }),
    );
    const setting = (name: string, over: Record<string, unknown> = {}) => ({
      name,
      parameter_id: `p-${name}`,
      visibility: 'shown',
      type: 'string',
      ...over,
    });
    flowSettingsMock.value = {
      flowB: {
        settings: [
          setting('lexicon_uri'),
          setting('top_n', { type: 'integer' }),
          setting('locked', { fixed: true }),
          setting('hidden_one', { visibility: 'hidden' }),
          setting('start_date'),
        ],
        thread_bound: ['start_date'],
      },
    };
    render();
    expect(await screen.findByText('1 setting can take a link')).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole('button', { name: 'Output clean transcript of Transcribe' }),
    );
    expect(
      await screen.findByRole('button', { name: 'Setting lexicon uri of Dictionary' }),
    ).toBeInTheDocument();
    for (const name of [/top n/, /locked/, /hidden one/, /start date/]) {
      expect(screen.queryByRole('button', { name: name })).not.toBeInTheDocument();
    }
    expect(planned).toBe(false);
  });

  it('opens a node’s details on click, including a missing model', async () => {
    serveGraph({ ...aToB, nodes: [...aToB.nodes, { key: 'n3', model_id: 'gone', kind: 'flow' }] });
    const user = userEvent.setup();
    render();
    await user.click(await screen.findByTestId('run-map-select-n1'));
    expect(screen.getByTestId('run-map-details')).toHaveTextContent('sv:audio');
    await user.click(screen.getByTestId('run-map-select-n3'));
    expect(screen.getByTestId('run-map-details')).toHaveTextContent('not part of the thread');
  });

  it('marks the outcome as not a link, says when nothing in the run reaches it, and hints at conversions', async () => {
    serveGraph(aToB);
    render({
      outcome: 'sv:first',
      outcomeLabel: 'first thing',
      transforms: [
        {
          id: 't1',
          name: 'render report',
          contracts: [
            { role: 'input', standard_variable_uri: 'sv:first' },
            { role: 'output', standard_variable_uri: 'sv:goal' },
          ],
        },
      ],
    });
    expect(await screen.findByTestId('run-map-outcome')).toHaveTextContent(
      'would satisfy the outcome (not a link)',
    );
    expect(screen.getByTestId('run-map-outcome-unreached')).toBeInTheDocument();
    expect(screen.queryByTestId('run-map-hint-m:mod1')).not.toBeInTheDocument();
  });

  it('names adapter stages on a model outside the run as a hint, not a box', async () => {
    serveGraph(aToB);
    render({
      outcome: 'sv:goal',
      transforms: [
        {
          id: 't1',
          name: 'render report',
          contracts: [
            { role: 'input', standard_variable_uri: 'sv:first' },
            { role: 'output', standard_variable_uri: 'sv:goal' },
          ],
        },
      ],
    });
    expect(await screen.findByTestId('run-map-hint-m:mod1')).toHaveTextContent(
      'not part of this run: can reach the outcome through render report',
    );
    expect(screen.getAllByTestId(/^run-map-node-/)).toHaveLength(6);
  });
});
