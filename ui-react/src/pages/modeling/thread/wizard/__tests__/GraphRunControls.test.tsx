import { describe, expect, it, vi } from 'vitest';
import { http, HttpResponse, type JsonBodyType } from 'msw';
import userEvent from '@testing-library/user-event';

import { renderWithProviders, screen, waitFor } from '@/test/utils/render';
import { server } from '@/test/msw/server';
import type { ThreadGraph } from '@/lib/ensemble-manager';
import { GraphRunControls } from '../GraphRunControls';

const EM = 'http://em.test/v1';
const GRAPH_URL = `${EM}/threads/t1/graph`;

const graph = {
  nodes: [
    { key: '1', model_id: 'flowA' },
    { key: '2', model_id: 'flowB' },
  ],
  links: [{ from: { node: '1', output: 0 }, to: { node: '2', input: 'in-1' } }],
  updated_by: 'testuser',
  updated_at: '2026-12-03T00:00:00Z',
} as ThreadGraph;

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
const barePlan = { ...plan, nodes: plan.nodes.map(({ settings: _s, ...n }) => n) };

function renderControls(
  overrides: Partial<Parameters<typeof GraphRunControls>[0]> = {},
): ReturnType<typeof renderWithProviders> {
  return renderWithProviders(
    <GraphRunControls
      threadId="t1"
      api={EM}
      graph={graph}
      names={{ flowA: 'Ingest flow', flowB: 'Summarise flow' }}
      canRun
      onRunStarted={vi.fn()}
      {...overrides}
    />,
  );
}

function servePlan(body: unknown) {
  server.use(http.post(`${GRAPH_URL}/plan`, () => HttpResponse.json(body as JsonBodyType)));
}

describe('GraphRunControls', () => {
  it('writes nothing until Prepare run is pressed', async () => {
    const planned = vi.fn();
    server.use(
      http.post(`${GRAPH_URL}/plan`, () => {
        planned();
        return HttpResponse.json(plan);
      }),
    );
    renderControls();
    expect(await screen.findByTestId('prepare-run')).toBeEnabled();
    expect(screen.queryByTestId('start-run')).not.toBeInTheDocument();
    expect(planned).not.toHaveBeenCalled();
  });

  it('cannot prepare while something blocks the run, and says why', async () => {
    renderControls({ blockedReason: '1 input needs a dataset first.' });
    expect(await screen.findByTestId('prepare-run')).toBeDisabled();
    expect(screen.getByText('1 input needs a dataset first.')).toBeInTheDocument();
  });

  it('lists each node to accept without the prefix, asks once for all, then submits the accepted nodes and digest', async () => {
    servePlan(plan);
    const submitted = vi.fn();
    const started = vi.fn();
    server.use(
      http.post(`${GRAPH_URL}/submit`, async ({ request }) => {
        submitted(await request.json());
        return HttpResponse.json({ run_id: 'ue_graph1', status: 'running' });
      }),
    );
    const user = userEvent.setup();
    renderControls({ onRunStarted: started });
    await user.click(await screen.findByTestId('prepare-run'));

    const first = await screen.findByTestId('run-accept-1');
    expect(first).toHaveTextContent('Ingest flow');
    expect(first).toHaveTextContent('top n');
    expect(first).not.toHaveTextContent('n1__');
    expect(screen.getByTestId('run-accept-2')).toHaveTextContent('tone');
    expect(screen.getByTestId('start-run')).toBeDisabled();

    // One box covers both flows' settings; there is no box per flow.
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    expect(screen.queryByTestId('accept-outside')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('accept-settings'));
    await user.click(screen.getByTestId('start-run'));

    await waitFor(() =>
      expect(submitted).toHaveBeenCalledWith({
        plan_id: 'p1',
        graph_digest: 'digest-1',
        accepted_nodes: ['1', '2'],
      }),
    );
    await waitFor(() =>
      expect(started).toHaveBeenCalledWith(expect.objectContaining({ run_id: 'ue_graph1' })),
    );
    // Back to the first stage, ready for another run.
    expect(await screen.findByTestId('prepare-run')).toBeInTheDocument();
  });

  it('asks for the outside sends and the edits separately, and needs both ticked', async () => {
    servePlan({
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
    });
    const user = userEvent.setup();
    renderControls();
    await user.click(await screen.findByTestId('prepare-run'));
    const node = await screen.findByTestId('run-accept-1');
    expect(node).toHaveTextContent('Sends data to OpenAI: the transcript');
    expect(node).toHaveTextContent('edited copy of output 1 of node 1, recorded by alice');
    expect(screen.queryByTestId('run-accept-2')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('accept-outside'));
    expect(screen.getByTestId('start-run')).toBeDisabled();
    await user.click(screen.getByTestId('accept-settings'));
    expect(screen.getByTestId('start-run')).toBeEnabled();
  });

  it('asks about a model node that carries a foreign edit and accepts it by key', async () => {
    servePlan({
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
    });
    const submitted = vi.fn();
    server.use(
      http.post(`${GRAPH_URL}/submit`, async ({ request }) => {
        submitted(await request.json());
        return HttpResponse.json({ run_id: 'ue_graph1', status: 'running' });
      }),
    );
    const user = userEvent.setup();
    renderControls();
    await user.click(await screen.findByTestId('prepare-run'));
    expect(await screen.findByTestId('run-accept-1')).toHaveTextContent('recorded by alice');
    await user.click(screen.getByTestId('accept-settings'));
    await user.click(screen.getByTestId('start-run'));
    await waitFor(() =>
      expect(submitted).toHaveBeenCalledWith(expect.objectContaining({ accepted_nodes: ['1'] })),
    );
  });

  it('says there is nothing to accept for a plain model, and sends its run options', async () => {
    const modelGraph = {
      ...graph,
      nodes: [
        { key: 'm', model_id: 'mod1', kind: 'model' },
        { key: '2', model_id: 'flowB', kind: 'flow' },
      ],
    } as ThreadGraph;
    servePlan({
      ...plan,
      nodes: [
        { key: 'm', model_id: 'mod1', kind: 'model', settings: { defaults: {}, links: [] } },
        { key: '2', model_id: 'flowB', kind: 'flow', settings: { defaults: {}, links: [] } },
      ],
    });
    const submitted = vi.fn();
    server.use(
      http.post(`${GRAPH_URL}/submit`, async ({ request }) => {
        submitted(await request.json());
        return HttpResponse.json({ run_id: 'ue_m1', status: 'running' });
      }),
    );
    const user = userEvent.setup();
    renderControls({ graph: modelGraph, names: { mod1: 'Flow model', flowB: 'Summarise flow' } });
    await user.click(await screen.findByTestId('prepare-run'));
    expect(await screen.findByText('Nothing to accept.')).toBeInTheDocument();
    await user.type(screen.getByTestId('run-option-nm__max_minutes'), '120');
    await user.click(screen.getByTestId('start-run'));
    await waitFor(() =>
      expect(submitted).toHaveBeenCalledWith({
        plan_id: 'p1',
        graph_digest: 'digest-1',
        accepted_nodes: [],
        parameter_values: { nm__max_minutes: 120 },
      }),
    );
  });

  it('offers to run every model again only when the thread has a graph run, and sends every node key', async () => {
    servePlan(barePlan);
    const submitted = vi.fn();
    server.use(
      http.post(`${GRAPH_URL}/submit`, async ({ request }) => {
        submitted(await request.json());
        return HttpResponse.json({ run_id: 'ue_graph3', status: 'running' });
      }),
    );
    const user = userEvent.setup();
    const first = renderControls();
    await user.click(await screen.findByTestId('prepare-run'));
    await screen.findByTestId('start-run');
    expect(screen.queryByTestId('run-graph-again')).not.toBeInTheDocument();
    first.unmount();

    renderControls({ hasGraphRun: true });
    await user.click(await screen.findByTestId('prepare-run'));
    const box = await screen.findByLabelText('Run every model again, even if nothing changed');
    expect(box).not.toBeChecked();
    await user.click(box);
    await user.click(screen.getByTestId('start-run'));
    await waitFor(() =>
      expect(submitted).toHaveBeenLastCalledWith({
        plan_id: 'p1',
        graph_digest: 'digest-1',
        accepted_nodes: [],
        force_fresh: ['1', '2'],
      }),
    );
  });

  async function startWithSubmitError(
    status: number,
    body: JsonBodyType,
    overrides: Partial<Parameters<typeof GraphRunControls>[0]> = {},
  ) {
    servePlan(barePlan);
    server.use(http.post(`${GRAPH_URL}/submit`, () => HttpResponse.json(body, { status })));
    const user = userEvent.setup();
    renderControls(overrides);
    await user.click(await screen.findByTestId('prepare-run'));
    await user.click(await screen.findByTestId('start-run'));
    return user;
  }

  it('explains GRAPH_NOTHING_TO_RUN, names the earlier run and offers the checkbox', async () => {
    await startWithSubmitError(409, {
      code: 'GRAPH_NOTHING_TO_RUN',
      details: { reused_from: { '1': 'ue_prev' } },
    });
    const problem = await screen.findByTestId('graph-run-problem');
    expect(problem).toHaveTextContent('Nothing has changed');
    expect(problem).toHaveTextContent('Run ue_prev already has the result of every model');
    expect(screen.getByTestId('run-graph-again')).toBeInTheDocument();
  });

  it('says the graph is already running, and follows that run', async () => {
    const follow = vi.fn();
    await startWithSubmitError(
      409,
      { code: 'GRAPH_ALREADY_RUNNING', details: { run_id: 'ue_busy' } },
      { onFollowRun: follow },
    );
    expect(await screen.findByTestId('graph-run-problem')).toHaveTextContent(
      'Run ue_busy is still in progress',
    );
    expect(follow).toHaveBeenCalledWith('ue_busy');
  });

  it.each(['GRAPH_DIGEST_MISMATCH', 'GRAPH_CHANGED_SINCE_PLAN'])(
    'goes back to Prepare run on %s',
    async (code) => {
      await startWithSubmitError(409, { code, message: 'changed' });
      expect(await screen.findByText(/Plan again to run it/)).toBeInTheDocument();
      expect(screen.getByTestId('prepare-run')).toBeInTheDocument();
      expect(screen.queryByTestId('start-run')).not.toBeInTheDocument();
    },
  );

  it('asks again when the server did not take the acceptance', async () => {
    servePlan(plan);
    server.use(
      http.post(`${GRAPH_URL}/submit`, () =>
        HttpResponse.json(
          { code: 'GRAPH_SETTINGS_NOT_ACCEPTED', details: { nodes: { '2': { defaults: {} } } } },
          { status: 409 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderControls();
    await user.click(await screen.findByTestId('prepare-run'));
    await user.click(await screen.findByTestId('accept-settings'));
    await user.click(screen.getByTestId('start-run'));
    expect(await screen.findByTestId('graph-run-problem')).toHaveTextContent(
      'Settings were not accepted',
    );
    expect(screen.getByTestId('accept-settings')).not.toBeChecked();
    expect(screen.getByTestId('start-run')).toBeDisabled();
  });

  it('names the reasons for the default reuse from the plan', async () => {
    servePlan({
      ...plan,
      nodes: [
        {
          key: '1',
          model_id: 'flowA',
          reuse: { policy: 'always_rerun', default: 'always_rerun', reasons: ['secret'] },
        },
        { key: '2', model_id: 'flowB', reuse: { default: 'always_rerun', reasons: ['secret'] } },
      ],
    });
    const user = userEvent.setup();
    renderControls();
    await user.click(await screen.findByTestId('prepare-run'));
    const reuse = await screen.findByTestId('run-reuse');
    expect(reuse).toHaveTextContent('Always reruns');
    expect(reuse).toHaveTextContent('saved credential');
  });

  it.each([
    ['GRAPH_TOO_MANY_MODELS', 422, 'only one plain model'],
    ['GRAPH_EDIT_CHANGED', 409, 'The edited file changed'],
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
    await startWithSubmitError(status, { code, message: 'x' });
    expect(await screen.findByTestId('graph-run-problem')).toHaveTextContent(text);
  });
});

describe('GraphRunControls: saved credentials', () => {
  const secret = {
    name: 'model_server',
    label: 'Model server',
    // As the adapter plans it: optional fields are listed apart from the required ones.
    fields: ['api_key'],
    optional: ['chat_base_url'],
    steps: [1],
  };

  async function prepared(body: unknown) {
    servePlan(body);
    const user = userEvent.setup();
    renderControls();
    await user.click(await screen.findByTestId('prepare-run'));
    await screen.findByTestId('start-run');
  }

  it('names a missing credential with its fields and links to the prefilled add form', async () => {
    await prepared({
      ...barePlan,
      required_secrets: [
        { ...secret, stored: false },
        { name: 'saved_one', fields: ['token'], steps: [2], stored: true },
      ],
    });
    const alert = screen.getByTestId('run-missing-secrets');
    expect(alert).toHaveTextContent('A saved credential is missing');
    expect(alert).toHaveTextContent('Model server');
    expect(alert).toHaveTextContent('api_key, chat_base_url (optional)');
    expect(alert).not.toHaveTextContent('saved_one');
    expect(screen.getByRole('link', { name: 'Add this credential' })).toHaveAttribute(
      'href',
      '/account/credentials?add=model_server&fields=api_key',
    );
    expect(screen.getByTestId('start-run')).toBeEnabled();
  });

  it('shows nothing when every credential is stored', async () => {
    await prepared({ ...barePlan, required_secrets: [{ ...secret, stored: true }] });
    expect(screen.queryByTestId('run-missing-secrets')).not.toBeInTheDocument();
  });

  it('shows nothing for a plan from a server that does not report credentials', async () => {
    await prepared(barePlan);
    expect(screen.queryByTestId('run-missing-secrets')).not.toBeInTheDocument();
    expect(screen.getByTestId('start-run')).toBeEnabled();
  });

  it('says the piece owner has not provided a credential, and asks the runner to save nothing', async () => {
    await prepared({
      ...barePlan,
      owner_credentials: [{ piece: 'Sensemaking: ingest', steps: [1], provided: false }],
      owner_credentials_ready: false,
    });
    const alert = screen.getByTestId('run-missing-owner-credentials');
    expect(alert).toHaveTextContent('the piece owner has not provided it yet');
    expect(alert).toHaveTextContent('You do not need to save anything');
    expect(alert).toHaveTextContent('Sensemaking: ingest (step 1)');
    expect(screen.queryByTestId('run-missing-secrets')).not.toBeInTheDocument();
    expect(screen.getByTestId('start-run')).toBeDisabled();
  });

  it('shows nothing about the owner when the owner has provided it', async () => {
    await prepared({
      ...barePlan,
      owner_credentials: [{ piece: 'ingest', steps: [1], provided: true }],
      owner_credentials_ready: true,
    });
    expect(screen.queryByTestId('run-missing-owner-credentials')).not.toBeInTheDocument();
    expect(screen.getByTestId('start-run')).toBeEnabled();
  });
});

describe('GraphRunControls: required settings', () => {
  const flowGraph = {
    nodes: [
      { key: 'n1', model_id: 'flowA', kind: 'flow' },
      { key: 'n2', model_id: 'flowB', kind: 'flow' },
    ],
    links: [],
    updated_by: 'testuser',
    updated_at: '2026-12-03T00:00:00Z',
  } as ThreadGraph;
  const flowNames = { flowA: 'Formulation draft', flowB: 'Summarise flow' };
  const flowPlan = {
    ...barePlan,
    nodes: [
      { key: 'n1', model_id: 'flowA', name: 'Formulation draft' },
      { key: 'n2', model_id: 'flowB', name: 'Summarise flow' },
    ],
    parameters: [
      { name: 'nn1__problem_statement', required: true },
      { name: 'nn2__tone', required: true, default: 'plain' },
      { name: 'nn1__max_minutes', required: false },
    ],
    parameter_values: {},
  };

  function renderFlows(overrides: Partial<Parameters<typeof GraphRunControls>[0]> = {}) {
    return renderControls({ graph: flowGraph, names: flowNames, ...overrides });
  }

  it('blocks Start run and names the flow and setting while a required setting is empty', async () => {
    servePlan(flowPlan);
    const user = userEvent.setup();
    renderFlows();
    await user.click(await screen.findByTestId('prepare-run'));
    const alert = await screen.findByTestId('run-missing-settings');
    expect(alert).toHaveTextContent('A setting needs a value');
    expect(alert).toHaveTextContent('Formulation draft: problem statement');
    expect(alert).not.toHaveTextContent('Summarise flow');
    expect(screen.getByTestId('start-run')).toBeDisabled();
    // The tick-the-boxes hint is not the only explanation.
    expect(
      screen.getByText('Fill in the settings listed above to start the run.'),
    ).toBeInTheDocument();
  });

  it('takes the person to the Settings step', async () => {
    servePlan(flowPlan);
    const onEditSettings = vi.fn();
    const user = userEvent.setup();
    renderFlows({ onEditSettings });
    await user.click(await screen.findByTestId('prepare-run'));
    await user.click(await screen.findByTestId('run-missing-settings-edit'));
    expect(onEditSettings).toHaveBeenCalledTimes(1);
  });

  it('offers no Settings button when the caller gives no way there', async () => {
    servePlan(flowPlan);
    const user = userEvent.setup();
    renderFlows();
    await user.click(await screen.findByTestId('prepare-run'));
    await screen.findByTestId('run-missing-settings');
    expect(screen.queryByTestId('run-missing-settings-edit')).not.toBeInTheDocument();
  });

  it('reports the missing settings, and none once the plan resets', async () => {
    servePlan(flowPlan);
    const onMissing = vi.fn();
    const user = userEvent.setup();
    const view = renderFlows({ onMissingSettingsChange: onMissing });
    await waitFor(() => expect(onMissing).toHaveBeenLastCalledWith([]));
    await user.click(await screen.findByTestId('prepare-run'));
    await waitFor(() =>
      expect(onMissing).toHaveBeenLastCalledWith([
        expect.objectContaining({
          label: 'Formulation draft: problem statement',
          setting: 'problem_statement',
          modelId: expect.stringMatching(/.+/),
        }),
      ]),
    );
    view.rerender(
      <GraphRunControls
        threadId="t1"
        api={EM}
        graph={{ ...flowGraph, updated_at: '2026-12-04T00:00:00Z' }}
        names={flowNames}
        canRun
        onRunStarted={vi.fn()}
        onMissingSettingsChange={onMissing}
      />,
    );
    await waitFor(() => expect(onMissing).toHaveBeenLastCalledWith([]));
  });

  it('does not block when the plan has a value for the setting', async () => {
    servePlan({ ...flowPlan, parameter_values: { nn1__problem_statement: 'How much?' } });
    const user = userEvent.setup();
    renderFlows();
    await user.click(await screen.findByTestId('prepare-run'));
    expect(await screen.findByTestId('start-run')).toBeEnabled();
    expect(screen.queryByTestId('run-missing-settings')).not.toBeInTheDocument();
  });

  it('counts a setting another node feeds as filled', async () => {
    servePlan(flowPlan);
    const linkedGraph = {
      ...flowGraph,
      links: [
        { from: { node: 'n2', output: 0 }, to: { node: 'n1', setting: 'problem_statement' } },
      ],
    } as ThreadGraph;
    const user = userEvent.setup();
    renderFlows({ graph: linkedGraph });
    await user.click(await screen.findByTestId('prepare-run'));
    expect(await screen.findByTestId('start-run')).toBeEnabled();
  });

  it('does not block when an older server sends no parameters', async () => {
    const { parameters: _p, parameter_values: _v, ...older } = flowPlan;
    servePlan(older);
    const user = userEvent.setup();
    renderFlows();
    await user.click(await screen.findByTestId('prepare-run'));
    expect(await screen.findByTestId('start-run')).toBeEnabled();
    expect(screen.queryByTestId('run-missing-settings')).not.toBeInTheDocument();
  });
});

describe('GraphRunControls: plain refusals', () => {
  it('links a missing credential to Saved credentials', async () => {
    servePlan(barePlan);
    server.use(
      http.post(`${GRAPH_URL}/submit`, () =>
        HttpResponse.json(
          {
            code: 'FLOW_SECRET_MISSING',
            message: 'no credential',
            details: { secrets: [{ name: 'model_server', fields: ['api_key'] }] },
          },
          { status: 422 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderControls();
    await user.click(await screen.findByTestId('prepare-run'));
    await user.click(await screen.findByTestId('start-run'));
    const problem = await screen.findByTestId('graph-run-problem');
    expect(problem).toHaveTextContent('model_server (api_key)');
    expect(screen.getByRole('link', { name: 'Add this credential' })).toHaveAttribute(
      'href',
      '/account/credentials?add=model_server&fields=api_key',
    );
  });

  it('names the flow for an unusable setting refused at prepare', async () => {
    server.use(
      http.post(`${GRAPH_URL}/plan`, () =>
        HttpResponse.json(
          {
            code: 'INVALID_PARAMETERS',
            message: 'bad',
            details: { parameters: { n2__tone: 'is required' } },
          },
          { status: 422 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderControls();
    await user.click(await screen.findByTestId('prepare-run'));
    const problem = await screen.findByTestId('graph-run-problem');
    expect(problem).toHaveTextContent('Summarise flow: tone: is required');
    expect(problem).toHaveTextContent('Settings step');
  });

  it('shows a plain line with the code, never the server text, for an unknown refusal', async () => {
    server.use(
      http.post(`${GRAPH_URL}/plan`, () =>
        HttpResponse.json(
          { code: 'SOMETHING_NEW', message: 'internal /srv/path detail' },
          { status: 500 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderControls();
    await user.click(await screen.findByTestId('prepare-run'));
    const problem = await screen.findByTestId('graph-run-problem');
    expect(problem).toHaveTextContent('The graph could not be run');
    expect(problem).toHaveTextContent('pass the code SOMETHING_NEW to your project contact');
    expect(problem).not.toHaveTextContent('/srv/path');
  });
});
