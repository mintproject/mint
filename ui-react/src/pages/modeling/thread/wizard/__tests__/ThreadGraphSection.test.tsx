import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';

import { act } from '@testing-library/react';
import { renderWithProviders, screen, waitFor, within } from '@/test/utils/render';
import { server } from '@/test/msw/server';
import { setMintConfig } from '@/test/utils/mint-config';
import { stripNodePrefix } from '@/lib/thread-graph';
import { RUN_ACTIVE_REASON, useRunEditor, type ExecutionData } from '@/hooks/useRunEditor';
import { chosenKey, inputHandleId, outputHandleId } from '@/lib/run-map';
import { connectionHandlers } from '@/components/modeling/runMapConnect';
import type { RunMap as RunMapType } from '@/components/modeling/RunMap';
import { saveProblemFor } from '../graphRun';
import { ThreadGraphSection, type GraphModelRow } from '../ThreadGraphSection';

// The latest props the section gave the map, so a test can make the drops jsdom cannot drag.
const mapProps = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('@/components/modeling/RunMap', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/modeling/RunMap')>();
  return {
    ...actual,
    RunMap: (props: Parameters<typeof actual.RunMap>[0]) => {
      mapProps.current = props;
      return actual.RunMap(props);
    },
  };
});
type User = ReturnType<typeof userEvent.setup>;

/** Choose a card row, which opens its details in the side panel; returns those details. */
async function openRow(user: User, node: string, row: string) {
  await user.click(await screen.findByTestId(`run-map-line-${node}-${row}`));
  return screen.findByTestId(`run-map-source-${node}-${row}`);
}

/** Choose a row's source in the side panel, as a person does: pick it, then Use. */
async function chooseSource(user: User, node: string, row: string, option: string | RegExp) {
  const details = await openRow(user, node, row);
  await user.click(within(details).getByRole('radio', { name: option }));
  await user.click(within(details).getByTestId(`run-map-source-use-${node}-${row}`));
}

const DATASET = 'A dataset (pick it on Inputs)';

const handlers = () => {
  const props = mapProps.current as Parameters<typeof RunMapType>[0];
  return connectionHandlers(props.view, props.build!);
};

const flowSettingsMock = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock('@/hooks/useFlowSettings', () => ({ useFlowSettings: () => flowSettingsMock.value }));
const { mutate } = vi.hoisted(() => ({ mutate: vi.fn() }));
vi.mock('@/graphql/generated/modeling', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/graphql/generated/modeling')>()),
  useSetThreadModelsMutation: () => [mutate],
}));

const EM = 'http://em.test/v1';
const GRAPH_URL = `${EM}/threads/t1/graph`;

const need = (id: string, sv: string, optional = false) => ({
  id,
  name: id,
  varIds: [sv],
  varLabels: [id],
  optional,
});

const flowA: GraphModelRow = {
  id: 'flowA',
  name: 'Transcribe',
  isFlow: true,
  outputLabels: ['clean transcript'],
  outputVarIds: [['sv:transcript']],
  needs: [need('in-audio', 'sv:audio')],
};
const flowB: GraphModelRow = {
  id: 'flowB',
  name: 'Dictionary',
  isFlow: true,
  outputLabels: ['dictionary'],
  outputVarIds: [['sv:dictionary']],
  needs: [need('in-1', 'sv:transcript'), need('in-lex', 'sv:lexicon', true)],
};
const flowC: GraphModelRow = {
  id: 'flowC',
  name: 'Narrative',
  isFlow: true,
  outputLabels: [],
  needs: [need('in-c', 'sv:transcript')],
};
const flowP: GraphModelRow = {
  id: 'flowP',
  name: 'Formulation',
  isFlow: true,
  pauses: true,
  outputLabels: [],
  needs: [need('in-p', 'sv:other')],
};
const flowT: GraphModelRow = {
  id: 'flowT',
  name: 'Transcribe two',
  isFlow: true,
  outputLabels: ['other transcript'],
  outputVarIds: [['sv:transcript']],
  needs: [],
};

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

interface PutBody extends Record<string, unknown> {
  nodes: Array<{ key: string }>;
  links: Array<{ from: { node: string; output: number }; to: Record<string, string> }>;
  edits?: unknown[];
  base_updated_at?: string;
}

function serveGraph(value: unknown) {
  server.use(http.get(GRAPH_URL, () => HttpResponse.json({ graph: value })));
}

function putRecorder(respond: (body: PutBody, call: number) => Response | Promise<Response>) {
  const bodies: PutBody[] = [];
  server.use(
    http.put(GRAPH_URL, async ({ request }) => {
      const body = (await request.json()) as PutBody;
      bodies.push(body);
      return respond(body, bodies.length);
    }),
  );
  return bodies;
}

let stamp = 0;
const saveAs = (body: PutBody) => {
  stamp += 1;
  return HttpResponse.json({
    graph: { ...body, updated_at: `2026-12-04T00:00:0${stamp}Z`, updated_by: 'testuser' },
  });
};

interface HostProps {
  rows: GraphModelRow[];
  /** A model the host's Add button puts on the sub-task. */
  addable?: GraphModelRow;
  canEdit?: boolean;
  removeReason?: string | null;
  chosen?: Set<string>;
  execution?: ExecutionData;
  outcome?: string | null;
  catalog?: Record<string, { name: string }>;
  refetchExecution?: () => Promise<ExecutionData | undefined>;
}

/** The section with a real editor: what ModelsStep builds, with the thread refetch faked. */
function Host({ rows, addable, canEdit, removeReason, chosen, execution, ...rest }: HostProps) {
  const [list, setList] = useState(rows);
  const editor = useRunEditor({
    api: EM,
    threadId: 't1',
    userid: 'testuser',
    threadModels: list.map((row) => ({
      id: `row-${row.id}`,
      modelcatalog_configuration_id: row.id,
    })),
    rows: list,
    execution: { ...execution, chosen: chosen ?? new Set() },
    refetchExecution: rest.refetchExecution,
    onUpdated: () =>
      setList((current) =>
        addable && !current.includes(addable) ? [...current, addable] : current,
      ),
    describeError: saveProblemFor,
  });
  return (
    <>
      {addable && (
        <button type="button" data-testid="host-add" onClick={() => void editor.add(addable)}>
          host add
        </button>
      )}
      <ThreadGraphSection
        editor={editor}
        rows={list}
        canEdit={canEdit}
        removeReason={removeReason}
        chosen={chosen}
        outcome={rest.outcome}
        outcomeLabel={rest.outcome ? 'the outcome' : null}
        catalog={rest.catalog}
      />
    </>
  );
}

const render = (props: HostProps) => renderWithProviders(<Host {...props} />);

beforeEach(() => {
  stamp = 0;
  mutate.mockReset();
  mutate.mockResolvedValue({ data: { insert_thread_model: { returning: [{ id: 'row-new' }] } } });
  setMintConfig({ ENSEMBLE_MANAGER_API: EM });
});
afterEach(() => {
  flowSettingsMock.value = {};
  delete (window as { __MINT_CONFIG__?: unknown }).__MINT_CONFIG__;
});

describe('ThreadGraphSection: the map', () => {
  it('draws one card per saved node, with no link list and no pending banner', async () => {
    serveGraph(aToB);
    render({ rows: [flowA, flowB] });
    expect(await screen.findByTestId('run-map-node-n1')).toHaveTextContent('Transcribe');
    expect(screen.getByTestId('run-map-node-n2')).toHaveTextContent('Dictionary');
    expect(screen.getAllByText('Flow')).toHaveLength(2);
    expect(screen.queryByTestId('thread-graph-links')).toBeNull();
    expect(screen.queryByTestId('thread-graph-reuse')).toBeNull();
    expect(screen.queryByTestId('run-map-pending')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByTestId('run-map-line-n2-in-in-1')).toHaveAccessibleName(
      'in-1: Ready. From Transcribe',
    );
  });

  it('shows the empty map invitation when the sub-task has no models', async () => {
    serveGraph(null);
    render({ rows: [] });
    expect(await screen.findByTestId('run-map-empty')).toHaveTextContent(
      'Add a model from the list to start.',
    );
  });

  it('hides a node left behind by the last removal while no model is left', async () => {
    serveGraph(aToB);
    render({ rows: [] });
    expect(await screen.findByTestId('run-map-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('run-map-node-n1')).toBeNull();
  });

  it('shows the outcome strip', async () => {
    serveGraph(aToB);
    render({ rows: [flowA, flowB], outcome: 'sv:transcript' });
    expect(await screen.findByTestId('run-map-outcome')).toHaveTextContent('Transcribe makes it');
  });

  it('names a missing node from the catalog and removes missing models in one save', async () => {
    serveGraph({ ...aToB, nodes: [...aToB.nodes, { key: 'n3', model_id: 'gone', kind: 'flow' }] });
    const puts = putRecorder((body) => saveAs(body));
    const user = userEvent.setup();
    render({ rows: [flowA, flowB], catalog: { gone: { name: 'Old model' } } });
    expect(await screen.findByTestId('run-map-missing')).toHaveTextContent('Old model');
    expect(screen.getByTestId('thread-graph-missing')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Remove missing models' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.nodes.map((n) => n.key)).toEqual(['n1', 'n2']);
    expect(puts[0]!.base_updated_at).toBe('2026-12-03T10:00:00Z');
  });
});

describe('ThreadGraphSection: links', () => {
  it('offers a link with no saved graph, writes nothing on open, and Link saves the graph with the first-link note', async () => {
    serveGraph(null);
    const puts = putRecorder((body) => saveAs(body));
    const user = userEvent.setup();
    render({ rows: [flowA, flowC] });
    const line = await screen.findByTestId('run-map-line-n2-in-in-c');
    expect(line).toHaveAccessibleName(/Suggested: from Transcribe/);
    expect(puts).toHaveLength(0);
    const details = await openRow(user, 'n2', 'in-in-c');
    await user.click(within(details).getByRole('button', { name: /Link in-c of Narrative/ }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.links).toEqual([
      { from: { node: 'n1', output: 0 }, to: { node: 'n2', input: 'in-c' } },
    ]);
    expect(await screen.findByTestId('run-map-first-link-note')).toHaveTextContent(
      'These models will now run together as one graph.',
    );
    expect(screen.getByTestId('run-map-status-line')).toHaveTextContent(
      'in-c now comes from Transcribe',
    );
  });

  it('marks a link made when a model is added as linked automatically, and Undo takes it off', async () => {
    serveGraph(aToB);
    const puts = putRecorder((body) => saveAs(body));
    const user = userEvent.setup();
    render({ rows: [flowA, flowB], addable: flowC });
    await screen.findByTestId('run-map-node-n1');
    await user.click(screen.getByTestId('host-add'));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.links).toHaveLength(2);
    const line = await screen.findByTestId('run-map-line-n3-in-in-c');
    expect(line).toHaveAccessibleName(/Linked automatically/);
    expect(screen.getByTestId('run-map-status-line')).toHaveTextContent(
      'Narrative was added: its in-c input linked itself to Transcribe.',
    );
    const details = await openRow(user, 'n3', 'in-in-c');
    await user.click(within(details).getByRole('button', { name: /Undo the automatic link/ }));
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1]!.links).toHaveLength(1);
    await waitFor(() =>
      expect(screen.getByTestId('run-map-line-n3-in-in-c')).toHaveAccessibleName(/Needs a source/),
    );
  });

  it('replaces a link from the side panel, names the old source, and Undo restores it', async () => {
    serveGraph({
      ...aToB,
      nodes: [...aToB.nodes, { key: 'n3', model_id: 'flowT', kind: 'flow' }],
    });
    const puts = putRecorder((body) => saveAs(body));
    const user = userEvent.setup();
    render({ rows: [flowA, flowB, flowT] });
    await chooseSource(user, 'n2', 'in-in-1', /from Transcribe two/);
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.links).toEqual([
      { from: { node: 'n3', output: 0 }, to: { node: 'n2', input: 'in-1' } },
    ]);
    const status = await screen.findByTestId('run-map-status-line');
    expect(status).toHaveTextContent('in-1 now comes from Transcribe two instead of Transcribe');
    await user.click(screen.getByTestId('run-map-status-undo'));
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1]!.links[0]!.from.node).toBe('n1');
  });

  it('saves a drop onto a linked input like the side panel does, and Undo restores it', async () => {
    serveGraph({
      ...aToB,
      nodes: [...aToB.nodes, { key: 'n3', model_id: 'flowT', kind: 'flow' }],
    });
    const puts = putRecorder((body) => saveAs(body));
    const user = userEvent.setup();
    render({ rows: [flowA, flowB, flowT] });
    await screen.findByTestId('run-map-line-n2-in-in-1');
    const connection = {
      source: 'n3',
      sourceHandle: outputHandleId(0),
      target: 'n2',
      targetHandle: inputHandleId('in-1'),
    };
    expect(handlers().isValidConnection(connection)).toBe(true);
    await act(async () => handlers().onConnect(connection));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.links).toEqual([
      { from: { node: 'n3', output: 0 }, to: { node: 'n2', input: 'in-1' } },
    ]);
    const status = await screen.findByTestId('run-map-status-line');
    expect(status).toHaveTextContent('in-1 now comes from Transcribe two instead of Transcribe');
    await user.click(screen.getByTestId('run-map-status-undo'));
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1]!.links[0]!.from.node).toBe('n1');
  });

  it('writes the reason of a refused drop to the status line and saves nothing', async () => {
    serveGraph(aToB);
    const puts = putRecorder((body) => saveAs(body));
    render({ rows: [flowA, flowB] });
    await screen.findByTestId('run-map-line-n2-in-in-1');
    const handle = (nodeId: string, id: string, type: 'source' | 'target') => ({
      nodeId,
      id,
      type,
    });
    await act(async () =>
      handlers().onConnectEnd(new MouseEvent('mouseup'), {
        isValid: false,
        fromHandle: handle('n2', outputHandleId(0), 'source'),
        toHandle: handle('n1', inputHandleId('in-audio'), 'target'),
      } as never),
    );
    const line = await screen.findByTestId('run-map-status-line');
    expect(line.textContent).not.toBe('');
    expect(puts).toHaveLength(0);
  });

  it('clears a refused drop from the status line when the next action finishes', async () => {
    serveGraph(aToB);
    const puts = putRecorder((body) => saveAs(body));
    const user = userEvent.setup();
    render({ rows: [flowA, flowB] });
    await screen.findByTestId('run-map-line-n2-in-in-1');
    const handle = (nodeId: string, id: string, type: 'source' | 'target') => ({
      nodeId,
      id,
      type,
    });
    await act(async () =>
      handlers().onConnectEnd(new MouseEvent('mouseup'), {
        isValid: false,
        fromHandle: handle('n2', outputHandleId(0), 'source'),
        toHandle: handle('n1', inputHandleId('in-audio'), 'target'),
      } as never),
    );
    const refusedText = (await screen.findByTestId('run-map-status-line')).textContent;
    await chooseSource(user, 'n2', 'in-in-1', DATASET);
    await waitFor(() => expect(puts).toHaveLength(1));
    await waitFor(() =>
      expect(screen.getByTestId('run-map-status-line')).toHaveTextContent(
        'in-1 will use a dataset you pick on Inputs',
      ),
    );
    expect(screen.getByTestId('run-map-status-line').textContent).not.toBe(refusedText);
  });

  it('removes the link when the dataset entry is chosen, and the line says so', async () => {
    serveGraph(aToB);
    const puts = putRecorder((body) => saveAs(body));
    const user = userEvent.setup();
    render({ rows: [flowA, flowB] });
    await chooseSource(user, 'n2', 'in-in-1', DATASET);
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.links).toEqual([]);
    await waitFor(() =>
      expect(screen.getByTestId('run-map-line-n2-in-in-1')).toHaveAccessibleName(
        /Files chosen on Inputs/,
      ),
    );
    expect(screen.getByTestId('run-map-status-line')).toHaveTextContent(
      'in-1 will use a dataset you pick on Inputs',
    );
  });

  it('leaves an optional input empty without a PUT when nothing is linked, shown as optional', async () => {
    serveGraph(aToB);
    const puts = putRecorder((body) => saveAs(body));
    const user = userEvent.setup();
    render({ rows: [flowA, flowB] });
    const line = await screen.findByTestId('run-map-line-n2-in-in-lex');
    expect(line).toHaveAccessibleName(/Empty: the flow uses its built-in value/);
    expect(
      screen.getByTestId('run-map-need-n2-in-in-lex').querySelector('[data-dot]'),
    ).toHaveAttribute('data-dot', 'open');
    await chooseSource(user, 'n2', 'in-in-lex', "Leave empty (the flow's default)");
    await waitFor(() =>
      expect(screen.getByTestId('run-map-line-n2-in-in-lex')).toHaveAccessibleName(
        /Left empty: the flow uses its built-in value/,
      ),
    );
    expect(puts).toHaveLength(0);
  });

  it('lists the linkable settings in the side panel, and a link into one draws it on the card', async () => {
    serveGraph(aToB);
    const puts = putRecorder((body) => saveAs(body));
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
        ],
        thread_bound: [],
      },
    };
    const user = userEvent.setup();
    render({ rows: [flowA, flowB] });
    await user.click(await screen.findByTestId('run-map-select-n2'));
    expect(screen.queryByTestId('run-map-need-n2-setting-lexicon_uri')).toBeNull();
    expect(screen.queryByTestId('run-map-source-n2-setting-top_n')).toBeNull();
    const details = screen.getByTestId('run-map-source-n2-setting-lexicon_uri');
    expect(details).toHaveTextContent('lexicon uri · setting');
    await user.click(within(details).getByRole('button', { name: /lexicon uri/ }));
    await user.click(within(details).getByRole('radio', { name: /from Transcribe/ }));
    await user.click(within(details).getByTestId('run-map-source-use-n2-setting-lexicon_uri'));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.links).toContainEqual({
      from: { node: 'n1', output: 0 },
      to: { node: 'n2', setting: 'lexicon_uri' },
    });
  });

  it('shows the adapter reason as a problem when the graph does not check out', async () => {
    serveGraph(aToB);
    putRecorder(() =>
      HttpResponse.json(
        {
          code: 'GRAPH_NODE_INVALID',
          message: 'refused',
          problems: [{ code: 'x', message: 'bad thing', node: 'n2' }],
        },
        { status: 422 },
      ),
    );
    const user = userEvent.setup();
    render({ rows: [flowA, flowB, flowT] });
    await chooseSource(user, 'n2', 'in-in-1', DATASET);
    expect(await screen.findByTestId('thread-graph-problem')).toBeInTheDocument();
  });

  it('retries a stale save once on the fresh graph (the hook handles GRAPH_STALE)', async () => {
    serveGraph(aToB);
    let reads = 0;
    server.use(
      http.get(GRAPH_URL, () => {
        reads += 1;
        return HttpResponse.json({
          graph: { ...aToB, updated_at: reads > 1 ? '2026-12-03T12:00:00Z' : aToB.updated_at },
        });
      }),
    );
    const puts = putRecorder((body, call) =>
      call === 1
        ? HttpResponse.json({ code: 'GRAPH_STALE', message: 'x' }, { status: 409 })
        : saveAs(body),
    );
    const user = userEvent.setup();
    render({ rows: [flowA, flowB] });
    await chooseSource(user, 'n2', 'in-in-1', DATASET);
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1]!.base_updated_at).toBe('2026-12-03T12:00:00Z');
    expect(screen.queryByTestId('thread-graph-problem')).toBeNull();
  });
});

describe('ThreadGraphSection: the repair banner', () => {
  it('names models outside the graph, writes nothing on open, and one PUT adds them', async () => {
    serveGraph(aToB);
    const puts = putRecorder((body) => saveAs(body));
    const user = userEvent.setup();
    render({ rows: [flowA, flowB, flowC, flowP] });
    const banner = await screen.findByTestId('run-map-repair');
    expect(banner).toHaveTextContent('2 models on this sub-task are not in the run graph.');
    expect(screen.getByTestId('run-map-node-m:flowC')).toHaveTextContent(
      'Not in the run graph yet',
    );
    expect(puts).toHaveLength(0);
    expect(screen.getByTestId('run-map-ineligible-flowP')).toHaveTextContent(
      'Formulation: pauses for review; a run graph cannot take it',
    );
    await user.click(screen.getByRole('button', { name: 'Add them to the run' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.nodes.map((n) => n.key)).toEqual(['n1', 'n2', 'n3']);
    expect(await screen.findByTestId('run-map-status-line')).toHaveTextContent(
      '1 model was added to the run graph.',
    );
  });

  it('removes an ineligible model through the editor', async () => {
    serveGraph(aToB);
    putRecorder((body) => saveAs(body));
    const user = userEvent.setup();
    render({ rows: [flowA, flowB, flowP] });
    await screen.findByTestId('run-map-repair');
    expect(screen.queryByRole('button', { name: 'Add them to the run' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Remove Formulation from this sub-task' }));
    await waitFor(() => expect(mutate).toHaveBeenCalled());
    expect(mutate.mock.calls[0]![0].variables.removedIds).toEqual(['row-flowP']);
  });
});

describe('ThreadGraphSection: Remove', () => {
  it('confirms with what would be lost, then removes: the graph first, then the row', async () => {
    serveGraph(aToB);
    const puts = putRecorder((body) => saveAs(body));
    const user = userEvent.setup();
    render({ rows: [flowA, flowB] });
    await user.click(await screen.findByRole('button', { name: 'Remove Dictionary from the run' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Remove Dictionary?');
    expect(dialog).toHaveTextContent('1 link goes with it.');
    expect(puts).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.nodes.map((n) => n.key)).toEqual(['n1']);
    await waitFor(() => expect(mutate).toHaveBeenCalled());
    expect(mutate.mock.calls[0]![0].variables.removedIds).toEqual(['row-flowB']);
  });

  it('disables Remove with the reason while a run is moving', async () => {
    serveGraph(aToB);
    const puts = putRecorder((body) => saveAs(body));
    const user = userEvent.setup();
    render({ rows: [flowA, flowB], removeReason: RUN_ACTIVE_REASON });
    const button = await screen.findByRole('button', { name: 'Remove Dictionary from the run' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    await user.click(button);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(puts).toHaveLength(0);
    expect(mutate).not.toHaveBeenCalled();
  });

  it('locks every control when the user may not edit', async () => {
    serveGraph(aToB);
    render({ rows: [flowA, flowB], canEdit: false });
    const user = userEvent.setup();
    const details = await openRow(user, 'n2', 'in-in-1');
    for (const radio of within(details).getAllByRole('radio')) expect(radio).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove Dictionary from the run' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });
});

const editGraph = {
  nodes: [
    { key: 'n1', model_id: 'flowA', kind: 'flow' },
    { key: 'n2', model_id: 'flowB', kind: 'flow', reuse_policy: 'if_identical' },
  ],
  links: [{ from: { node: 'n1', output: 0 }, to: { node: 'n2', input: 'in-1' } }],
  edits: [
    {
      node: 'n1',
      output: 0,
      output_id: 'transcript',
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

describe('ThreadGraphSection: the side panel', () => {
  it('opens beside the map from a name, saying needs and makes in words', async () => {
    serveGraph(aToB);
    const user = userEvent.setup();
    render({ rows: [flowA, flowB], outcome: 'sv:dictionary' });
    expect(screen.queryByTestId('run-map-details')).toBeNull();
    await user.click(await screen.findByTestId('run-map-select-n1'));
    const panel = screen.getByTestId('run-map-details');
    expect(panel).toHaveTextContent('Transcribe');
    expect(within(panel).getByTestId('run-map-panel-needs')).toHaveTextContent('Needs a source');
    expect(within(panel).getByTestId('run-map-panel-makes')).toHaveTextContent('Feeds Dictionary');
    await user.click(screen.getByTestId('run-map-select-n2'));
    const second = screen.getByTestId('run-map-details');
    expect(within(second).getByTestId('run-map-panel-needs')).toHaveTextContent('From Transcribe');
    expect(within(second).getByTestId('run-map-panel-needs')).toHaveTextContent(
      'Empty: the flow uses its built-in value',
    );
    expect(within(second).getByTestId('run-map-panel-makes')).toHaveTextContent(
      'The desired outcome',
    );
  });

  it('says a make not used by another model yet, and hides ids until asked', async () => {
    serveGraph({ ...aToB, links: [] });
    const user = userEvent.setup();
    render({ rows: [flowA, flowB] });
    await user.click(await screen.findByTestId('run-map-select-n1'));
    expect(screen.getByTestId('run-map-panel-makes')).toHaveTextContent(
      'Not used by another model yet',
    );
    expect(screen.queryByTestId('run-map-panel-ids')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Show variable ids' }));
    expect(screen.getByTestId('run-map-panel-ids')).toHaveTextContent('sv:audio');
  });

  it('offers the three reuse choices, saves the choice, and clears it for Default', async () => {
    serveGraph(editGraph);
    const puts = putRecorder((body) => saveAs(body));
    const user = userEvent.setup();
    render({ rows: [flowA, flowB] });
    await user.click(await screen.findByTestId('run-map-select-n2'));
    const reuse = screen.getByTestId('thread-graph-reuse-n2');
    expect(Array.from((reuse as HTMLSelectElement).options).map((option) => option.text)).toEqual([
      'Default',
      'Reuse if identical',
      'Always rerun',
    ]);
    expect(reuse).toHaveValue('if_identical');
    await user.selectOptions(reuse, 'always_rerun');
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.nodes[1]).toMatchObject({ key: 'n2', reuse_policy: 'always_rerun' });
    await user.selectOptions(screen.getByTestId('thread-graph-reuse-n2'), '');
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1]!.nodes[1]).toEqual({ key: 'n2', model_id: 'flowB', kind: 'flow' });
  });

  it('shows an edit recorded on an output, and Remove saves the graph without it', async () => {
    serveGraph(editGraph);
    const puts = putRecorder((body) => saveAs(body));
    const user = userEvent.setup();
    render({ rows: [flowA, flowB] });
    await user.click(await screen.findByTestId('run-map-select-n1'));
    expect(screen.getByTestId('thread-graph-edit-n1-0')).toHaveTextContent(
      'Reads ds-1, recorded by alice',
    );
    await user.click(screen.getByTestId('thread-graph-edit-remove-n1-0'));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.edits).toEqual([]);
    expect(puts[0]!.links).toHaveLength(1);
  });

  it('removes a model from the panel under the same rules as the ×', async () => {
    serveGraph({ ...aToB, links: [] });
    const puts = putRecorder((body) => saveAs(body));
    const user = userEvent.setup();
    render({ rows: [flowA, flowB] });
    await user.click(await screen.findByTestId('run-map-select-n2'));
    await user.click(screen.getByTestId('run-map-panel-remove'));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.nodes.map((n) => n.key)).toEqual(['n1']);
  });

  it('explains a missing model', async () => {
    serveGraph({ ...aToB, nodes: [...aToB.nodes, { key: 'n3', model_id: 'gone', kind: 'flow' }] });
    const user = userEvent.setup();
    render({ rows: [flowA, flowB] });
    await user.click(await screen.findByTestId('run-map-select-n3'));
    expect(screen.getByTestId('run-map-details')).toHaveTextContent('not part of the thread');
  });

  it('counts a dataset chosen on the Inputs step as the source in words', async () => {
    serveGraph({ ...aToB, links: [] });
    const user = userEvent.setup();
    render({ rows: [flowA, flowB], chosen: new Set([chosenKey('flowA', 'in-audio')]) });
    await user.click(await screen.findByTestId('run-map-select-n1'));
    expect(screen.getByTestId('run-map-panel-needs')).toHaveTextContent('Files chosen on Inputs');
  });
});

describe('stripNodePrefix', () => {
  it('removes only the node prefix', () => {
    expect(stripNodePrefix('n1__top_n', '1')).toBe('top_n');
    expect(stripNodePrefix('n2__top_n', '1')).toBe('n2__top_n');
  });
});
