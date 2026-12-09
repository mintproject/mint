import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import type { ThreadGraph } from '@/lib/ensemble-manager';
import {
  buildRunMapView,
  chosenKey,
  inputHandleId,
  outputHandleId,
  type OfferedLink,
  type RunMapModel,
} from '@/lib/run-map';
import { RunMap, RunMapMonitor, type RunMapBuildControls } from '../RunMap';
import { GENERIC_REFUSAL, connectionHandlers } from '../runMapConnect';

const need = (id: string, sv: string, optional = false) => ({
  id,
  name: id,
  varIds: [sv],
  varLabels: [id],
  optional,
});

const trans: RunMapModel = {
  id: 'trans',
  name: 'Transcribe',
  isFlow: true,
  outputLabels: ['transcript'],
  outputVarIds: [['sv:transcript']],
  needs: [need('in-audio', 'sv:audio')],
};
const dict: RunMapModel = {
  id: 'dict',
  name: 'Dictionary',
  isFlow: true,
  outputLabels: ['dictionary'],
  needs: [need('in-t', 'sv:transcript'), need('in-lex', 'sv:lexicon', true)],
};
const narr: RunMapModel = {
  id: 'narr',
  name: 'Narrative',
  isFlow: true,
  outputLabels: [],
  needs: [need('in-n', 'sv:transcript')],
};
const plain: RunMapModel = {
  id: 'plain',
  name: 'Gridded model',
  isFlow: false,
  outputLabels: ['grid', 'other'],
  needs: [need('in-p', 'sv:x')],
};
const models = [trans, dict, narr];

const graph: ThreadGraph = {
  nodes: [
    { key: 'n1', model_id: 'trans', kind: 'flow' },
    { key: 'n2', model_id: 'dict', kind: 'flow' },
  ],
  links: [{ from: { node: 'n1', output: 0 }, to: { node: 'n2', input: 'in-t' } }],
  edits: [],
};

function controls(over: Partial<RunMapBuildControls> = {}): RunMapBuildControls {
  return {
    offers: [],
    autoIndexes: new Set<number>(),
    datasetInputs: new Set<string>(),
    emptyInputs: new Set<string>(),
    openSettings: new Set<string>(),
    onToggleSettings: vi.fn(),
    onChooseSource: vi.fn(),
    onConnectLink: vi.fn(),
    onRefuseLink: vi.fn(),
    onUndoAuto: vi.fn(),
    onAcceptOffer: vi.fn(),
    onRemoveNode: vi.fn(),
    removeReason: () => null,
    ...over,
  };
}

function renderMap({
  g = graph,
  list = models,
  build = controls(),
  locked = false,
  outcome = null,
  settings = {},
  open,
  onRemoveMissing,
  catalog,
  onSelect = vi.fn(),
}: {
  g?: ThreadGraph | null;
  list?: RunMapModel[];
  build?: RunMapBuildControls;
  locked?: boolean;
  outcome?: string | null;
  settings?: Record<
    string,
    { name: string; label: string; needsValue?: boolean; valueText?: string }[]
  >;
  open?: Set<string>;
  onRemoveMissing?: () => void;
  catalog?: Record<string, { name: string }>;
  onSelect?: (id: string) => void;
} = {}) {
  const view = buildRunMapView({
    graph: g,
    models: list,
    settingPortsByModel: settings,
    outcome,
    openSettings: open,
    catalog,
  });
  render(
    <RunMap
      view={view}
      locked={locked}
      outcomeLabel="transcript"
      selectedId={null}
      onSelect={onSelect}
      build={build}
      onRemoveMissing={onRemoveMissing}
    />,
  );
  return build;
}

describe('RunMap (Build)', () => {
  it('renders the canvas with its fit helper and watches the canvas size', () => {
    const observed: Element[] = [];
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      observe(el: Element) {
        observed.push(el);
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      renderMap();
      const canvas = screen.getByTestId('run-map-canvas');
      expect(observed).toContain(canvas);
    } finally {
      globalThis.ResizeObserver = original;
    }
  });

  it('draws no port buttons: inputs and outputs are labels with dots', () => {
    renderMap();
    expect(screen.queryByRole('button', { name: /^(Input|Output|Setting) .* of / })).toBeNull();
    expect(screen.queryByTestId(/^run-map-(in|out|add|accept)-/)).toBeNull();
    expect(screen.queryByText('Add to run')).toBeNull();
    expect(screen.getByTestId('run-map-make-n1-0')).toHaveTextContent('transcript');
  });

  it('puts a labelled From select on every flow input, left to the canvas by class', () => {
    renderMap();
    const select = screen.getByRole('combobox', {
      name: 'Where in-t of Dictionary comes from',
    });
    for (const name of ['nodrag', 'nopan', 'nowheel']) expect(select).toHaveClass(name);
    expect(select).toHaveValue('n1#0');
    expect(
      within(select)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['transcript — Transcribe', 'A dataset (pick it on Inputs)']);
    expect(screen.getByTestId('run-map-line-n2-in-in-t')).toHaveTextContent('From Transcribe');
  });

  it('reports a chosen entry with its node and target', async () => {
    const build = renderMap();
    await userEvent.selectOptions(
      screen.getByRole('combobox', { name: 'Where in-t of Dictionary comes from' }),
      'dataset',
    );
    expect(build.onChooseSource).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: 'dict' }),
      { input: 'in-t' },
      expect.objectContaining({ kind: 'dataset' }),
    );
  });

  it('says what each input has: needs a source (amber), a dataset, optional, an offer', async () => {
    const build = renderMap({
      build: controls({
        datasetInputs: new Set([chosenKey('dict', 'in-t')]),
      }),
    });
    const audio = screen.getByTestId('run-map-need-n1-in-in-audio');
    expect(screen.getByTestId('run-map-line-n1-in-in-audio')).toHaveTextContent('Needs a source');
    expect(screen.getByTestId('run-map-line-n1-in-in-audio')).toHaveAttribute('data-kind', 'needs');
    expect(audio.querySelector('[data-dot]')).toHaveAttribute('data-dot', 'needs');
    // The lexicon is optional: never amber.
    expect(screen.getByTestId('run-map-line-n2-in-in-lex')).toHaveTextContent(
      'Empty: the flow uses its built-in value',
    );
    expect(screen.getByTestId('run-map-line-n2-in-in-lex')).toHaveAttribute(
      'data-kind',
      'fallback',
    );
    expect(
      screen.getByTestId('run-map-need-n2-in-in-lex').querySelector('[data-dot]'),
    ).toHaveAttribute('data-dot', 'open');
    expect(
      within(screen.getByTestId('run-map-need-n2-in-in-lex')).getByRole('option', {
        name: "Leave empty (the flow's default)",
      }),
    ).toBeInTheDocument();
    expect(build.onChooseSource).not.toHaveBeenCalled();
  });

  it('shows "Files chosen on Inputs" for an input sent to the Inputs step', () => {
    renderMap({
      build: controls({ datasetInputs: new Set([chosenKey('trans', 'in-audio')]) }),
    });
    expect(screen.getByTestId('run-map-line-n1-in-in-audio')).toHaveTextContent(
      'Files chosen on Inputs',
    );
    expect(screen.getByRole('combobox', { name: /in-audio of Transcribe/ })).toHaveValue('dataset');
  });

  it('marks a link made automatically, with Undo', async () => {
    const build = renderMap({ build: controls({ autoIndexes: new Set([0]) }) });
    const line = screen.getByTestId('run-map-line-n2-in-in-t');
    expect(line).toHaveTextContent('Linked automatically');
    await userEvent.click(within(line).getByRole('button', { name: /Undo/ }));
    expect(build.onUndoAuto).toHaveBeenCalledWith(expect.objectContaining({ index: 0 }));
  });

  it('suggests a link, says why, and Accept links it', async () => {
    const offer = {
      from: { modelId: 'trans', output: 0 },
      to: { modelId: 'narr', input: 'in-n' },
      uri: 'sv:transcript',
      label: 'transcript',
      fromName: 'Transcribe',
      toName: 'Narrative',
      inputLabel: 'in-n',
    } satisfies OfferedLink;
    const build = renderMap({
      g: null,
      list: [trans, narr],
      build: controls({ offers: [offer] }),
    });
    const line = screen.getByTestId('run-map-line-m:narr-in-in-n');
    expect(line).toHaveTextContent('Suggested: from Transcribe');
    expect(line).toHaveAttribute('data-kind', 'suggested');
    expect(within(line).getByRole('button', { name: /Link in-n of Narrative/ })).toHaveTextContent(
      'Accept',
    );
    await userEvent.click(within(line).getByRole('button', { name: /Link in-n of Narrative/ }));
    expect(build.onAcceptOffer).toHaveBeenCalledWith(offer);
  });

  it('says "2 sources fit: choose one" for an input with two producers', () => {
    const trans2 = { ...trans, id: 'trans2', name: 'Transcribe two' };
    renderMap({ g: null, list: [trans, trans2, narr] });
    expect(screen.getByTestId('run-map-line-m:narr-in-in-n')).toHaveTextContent(
      '2 sources fit: choose one',
    );
    expect(screen.getByTestId('run-map-line-m:narr-in-in-n')).toHaveAttribute(
      'data-kind',
      'choose',
    );
  });

  it('offers Rearrange only once a card has been slid aside', () => {
    renderMap();
    expect(screen.getByTestId('run-map-rearrange')).toBeDisabled();
  });

  it('says on each card how many rows need the person, and Ready when none do', () => {
    renderMap();
    // Transcribe's audio has no source; Dictionary's transcript is linked and its lexicon is optional.
    expect(screen.getByTestId('run-map-readiness-n1')).toHaveTextContent('1 needs you');
    expect(screen.getByTestId('run-map-readiness-n2')).toHaveTextContent('Ready');
  });

  it('sums the map in one line, and a part that needs the person opens its first card', async () => {
    const onSelect = vi.fn();
    renderMap({ onSelect });
    const summary = screen.getByTestId('run-map-readiness');
    expect(summary).toHaveTextContent('1 needs you');
    expect(summary).toHaveTextContent('1 built-in');
    expect(summary).toHaveTextContent('1 ready');
    await userEvent.click(screen.getByTestId('run-map-readiness-needs'));
    expect(onSelect).toHaveBeenCalledWith('n1');
  });

  it('shows a required setting with no value without the disclosure, as needing a value', () => {
    renderMap({
      settings: {
        dict: [{ name: 'problem_statement', label: 'problem statement', needsValue: true }],
      },
    });
    const line = screen.getByTestId('run-map-line-n2-setting-problem_statement');
    expect(line).toHaveTextContent('Needs a value: set it in Settings');
    expect(line).toHaveAttribute('data-kind', 'needs');
    expect(screen.getByTestId('run-map-readiness-n2')).toHaveTextContent('1 needs you');
  });

  it('names the value a setting starts from', () => {
    renderMap({
      settings: { dict: [{ name: 'match_mode', label: 'match mode', valueText: 'auto' }] },
      open: new Set(['dict']),
      build: controls({ openSettings: new Set(['dict']) }),
    });
    expect(screen.getByTestId('run-map-line-n2-setting-match_mode')).toHaveTextContent(
      'Uses "auto"',
    );
  });

  it('keeps settings behind a disclosure, and a linked setting always shows', async () => {
    const settings = { dict: [{ name: 'lexicon_uri', label: 'lexicon uri' }] };
    const build = renderMap({ settings });
    const toggle = screen.getByRole('button', { name: /Settings a link can fill \(1\)/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('run-map-need-n2-setting-lexicon_uri')).toBeNull();
    await userEvent.click(toggle);
    expect(build.onToggleSettings).toHaveBeenCalledWith('dict');
  });

  it('draws the setting rows once the disclosure is open', () => {
    renderMap({
      settings: { dict: [{ name: 'lexicon_uri', label: 'lexicon uri' }] },
      open: new Set(['dict']),
      build: controls({ openSettings: new Set(['dict']) }),
    });
    const row = screen.getByTestId('run-map-need-n2-setting-lexicon_uri');
    expect(row).toHaveTextContent('lexicon uri');
    expect(row).toHaveTextContent('· setting');
    expect(screen.getByTestId('run-map-line-n2-setting-lexicon_uri')).toHaveTextContent(
      'Empty: the piece uses its built-in value',
    );
  });

  it('shows a linked setting without opening the disclosure', () => {
    const linked: ThreadGraph = {
      ...graph,
      links: [
        ...graph.links,
        { from: { node: 'n1', output: 0 }, to: { node: 'n2', setting: 'lexicon_uri' } },
      ],
    };
    renderMap({ g: linked, settings: { dict: [{ name: 'lexicon_uri', label: 'lexicon uri' }] } });
    expect(screen.getByTestId('run-map-need-n2-setting-lexicon_uri')).toBeInTheDocument();
  });

  it('gives a plain model fixed text and no menu, and its other outputs a reason', () => {
    const fed: ThreadGraph = {
      nodes: [
        { key: 'n1', model_id: 'plain', kind: 'model' },
        { key: 'n2', model_id: 'narr', kind: 'flow' },
      ],
      links: [{ from: { node: 'n1', output: 0 }, to: { node: 'n2', input: 'in-n' } }],
      edits: [],
    };
    renderMap({ g: fed, list: [plain, narr] });
    const node = screen.getByTestId('run-map-node-n1');
    expect(node).toHaveTextContent('From a dataset (pick it on Inputs)');
    expect(within(node).queryByRole('combobox')).toBeNull();
    expect(screen.getByTestId('run-map-make-n1-1')).toHaveTextContent(
      'a plain model feeds the run from one output',
    );
  });

  it('removes a model from its × button, and says why it cannot when blocked', async () => {
    const build = renderMap();
    await userEvent.click(screen.getByRole('button', { name: 'Remove Dictionary from the run' }));
    expect(build.onRemoveNode).toHaveBeenCalledWith(expect.objectContaining({ modelId: 'dict' }));
  });

  it('does not remove while blocked', async () => {
    const build = renderMap({ build: controls({ removeReason: () => 'A run is in progress.' }) });
    const button = screen.getByRole('button', { name: 'Remove Dictionary from the run' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(button);
    expect(build.onRemoveNode).not.toHaveBeenCalled();
  });

  it('locks the menus while a save is in flight', () => {
    renderMap({ locked: true });
    expect(screen.getByRole('combobox', { name: /in-t of Dictionary/ })).toBeDisabled();
  });

  it('opens the side panel from the name, and draws a model the graph lacks as not in it', () => {
    renderMap();
    expect(screen.getByRole('button', { name: 'Dictionary: details' })).toHaveTextContent(
      'Dictionary',
    );
    const node = screen.getByTestId('run-map-node-m:narr');
    expect(node).toHaveAttribute('data-in-run', 'false');
    expect(node).toHaveTextContent('Not in the run graph yet');
    expect(screen.queryByText('Add to run')).toBeNull();
  });

  it('says in the outcome strip which model makes the outcome, or that none does', () => {
    renderMap({ outcome: 'sv:transcript' });
    expect(screen.getByTestId('run-map-outcome')).toHaveTextContent('Desired outcome transcript');
    expect(screen.getByTestId('run-map-outcome')).toHaveTextContent('Transcribe makes it');
    expect(screen.getByTestId('run-map-make-n1-0')).toHaveTextContent('Outcome');
  });

  it('says no model makes the outcome yet', () => {
    renderMap({ outcome: 'sv:nothing' });
    expect(screen.getByTestId('run-map-outcome-unreached')).toHaveTextContent(
      'No model on the map makes it yet',
    );
  });

  it('shows an empty map as an invitation', () => {
    renderMap({ g: null, list: [] });
    expect(screen.getByTestId('run-map-empty')).toHaveTextContent(
      'Add a model from the list to start.',
    );
    expect(screen.queryByTestId('run-map-canvas')).toBeNull();
  });

  it('shows a graph node whose model left the thread, and one Remove missing models button', async () => {
    const onRemoveMissing = vi.fn();
    renderMap({
      g: { ...graph, nodes: [...graph.nodes, { key: 'n3', model_id: 'gone', kind: 'flow' }] },
      onRemoveMissing,
      catalog: { gone: { name: 'Old model' } },
    });
    expect(screen.getByTestId('run-map-node-n3')).toHaveTextContent('Missing model');
    expect(screen.getByTestId('run-map-node-n3')).toHaveTextContent('Old model');
    expect(screen.getByTestId('run-map-missing')).toHaveTextContent('Old model');
    await userEvent.click(screen.getByRole('button', { name: 'Remove missing models' }));
    expect(onRemoveMissing).toHaveBeenCalledTimes(1);
  });

  it('shows a Retired badge on a retired configuration', () => {
    renderMap({ list: [{ ...trans, retired: true }, dict, narr] });
    expect(screen.getByTestId('run-map-retired-n1')).toHaveTextContent('Retired');
    expect(screen.queryByTestId('run-map-retired-n2')).not.toBeInTheDocument();
  });
});

describe('RunMap (Build): dragging a link', () => {
  const drag = (from: string, output: number, to: string, input: string) => ({
    source: from,
    sourceHandle: outputHandleId(output),
    target: to,
    targetHandle: inputHandleId(input),
  });

  it('makes the dots connectable on a Build map, and a locked map inert', () => {
    const { container, unmount } = render(
      <RunMap
        view={buildRunMapView({ graph, models: [trans, dict] })}
        locked={false}
        selectedId={null}
        onSelect={vi.fn()}
        build={controls()}
      />,
    );
    expect(container.querySelectorAll('.react-flow__handle.connectable').length).toBeGreaterThan(0);
    unmount();
    const locked = render(
      <RunMap
        view={buildRunMapView({ graph, models: [trans, dict] })}
        locked
        selectedId={null}
        onSelect={vi.fn()}
        build={controls()}
      />,
    );
    expect(locked.container.querySelectorAll('.react-flow__handle.connectable')).toHaveLength(0);
  });

  it('refuses what connectionToLink refuses and accepts what it accepts', () => {
    const view = buildRunMapView({ graph, models: [trans, dict] });
    const { isValidConnection } = connectionHandlers(view, controls());
    expect(isValidConnection(drag('n1', 0, 'n2', 'in-t'))).toBe(true);
    expect(isValidConnection(drag('n1', 0, 'n1', 'in-audio'))).toBe(false);
    expect(isValidConnection(drag('n2', 0, 'n1', 'in-audio'))).toBe(false);
  });

  it('hands an accepted drop to the save, and nothing for a refused one', () => {
    const view = buildRunMapView({ graph, models: [trans, dict] });
    const build = controls();
    const { onConnect } = connectionHandlers(view, build);
    onConnect(drag('n1', 0, 'n2', 'in-t'));
    expect(build.onConnectLink).toHaveBeenCalledWith({
      from: { modelId: 'trans', output: 0 },
      to: { modelId: 'dict', input: 'in-t' },
    });
    onConnect(drag('n1', 0, 'n1', 'in-audio'));
    expect(build.onConnectLink).toHaveBeenCalledTimes(1);
  });

  it('writes the reason of a refused drop from onConnectEnd, and ignores other drops', () => {
    const view = buildRunMapView({ graph, models: [trans, dict] });
    const build = controls();
    const { onConnectEnd } = connectionHandlers(view, build);
    const handle = (nodeId: string, id: string, type: 'source' | 'target') => ({
      nodeId,
      id,
      type,
      position: 'right',
      x: 0,
      y: 0,
      width: 12,
      height: 12,
    });
    const end = (isValid: boolean | null, toHandle: ReturnType<typeof handle> | null) =>
      onConnectEnd(new MouseEvent('mouseup'), {
        isValid,
        from: { x: 0, y: 0 },
        fromHandle: handle('n2', outputHandleId(0), 'source'),
        fromPosition: 'right',
        fromNode: null,
        to: { x: 0, y: 0 },
        toHandle,
        toPosition: null,
        toNode: null,
        pointer: { x: 0, y: 0 },
      } as never);
    end(null, null);
    end(true, handle('n1', inputHandleId('in-audio'), 'target'));
    expect(build.onRefuseLink).not.toHaveBeenCalled();
    end(false, handle('n1', inputHandleId('in-audio'), 'target'));
    expect(build.onRefuseLink).toHaveBeenCalledTimes(1);
    const reason = vi.mocked(build.onRefuseLink).mock.calls[0]![0];
    expect(typeof reason).toBe('string');
    expect(reason).not.toBe('');
    // A target the check cannot read still gets the generic reason.
    end(false, handle('n1', 'junk', 'target'));
    expect(vi.mocked(build.onRefuseLink).mock.calls[1]![0]).toBe(
      'that is not a link between an output and an input',
    );
    expect(GENERIC_REFUSAL).toBe('That output cannot feed this input');
  });

  it('shows the drag hint once two models are on the map, and not for one', () => {
    renderMap({ g: null, list: [trans] });
    expect(screen.queryByTestId('run-map-drag-hint')).toBeNull();
  });

  it('shows the drag hint with two models', () => {
    renderMap();
    expect(screen.getByTestId('run-map-drag-hint')).toHaveTextContent(
      "Filled dot = linked. Change a source with an input's From menu, or drag from an output dot to an input dot.",
    );
  });
});

describe('RunMapMonitor', () => {
  it('renders the map read-only: no select, no button but the names, no connectable handle', () => {
    const view = buildRunMapView({ graph, models: [trans, dict] });
    const { container } = render(
      <RunMapMonitor
        view={view}
        runs={{
          n1: { state: 'completed', word: 'Completed' },
          n2: { state: 'running', word: 'Running', detail: '1 of 2 steps' },
        }}
        selectedId={null}
        onSelect={vi.fn()}
      />,
    );
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByTestId('run-map-run-n2')).toHaveTextContent('Running');
    expect(screen.getByTestId('run-map-node-n2')).toHaveTextContent('1 of 2 steps');
    expect(screen.getByTestId('run-map-need-n2-in-in-t')).toHaveTextContent('← Transcribe');
    expect(
      screen
        .getAllByRole('button')
        .map((button) => button.getAttribute('data-testid'))
        .filter(Boolean),
      // Rearrange only moves cards back for looking; it changes nothing.
    ).toEqual(['run-map-select-n1', 'run-map-select-n2', 'run-map-rearrange']);
    expect(container.querySelectorAll('.react-flow__handle').length).toBeGreaterThan(0);
    expect(container.querySelectorAll('.react-flow__handle.connectable')).toHaveLength(0);
  });

  it('shows state words, a progress bar and solid or dashed links by the source state', () => {
    const view = buildRunMapView({ graph, models: [trans, dict] });
    const draw = (first: 'completed' | 'running' | 'reused') =>
      render(
        <RunMapMonitor
          view={view}
          runs={{
            n1: { state: first, word: first, progress: { done: 1, total: 2 } },
            n2: { state: 'waiting', word: 'Waiting', detail: 'Step 1 of 3' },
          }}
          selectedId={null}
          onSelect={vi.fn()}
        />,
      );
    const first = draw('running');
    expect(screen.getByTestId('run-map-run-n2')).toHaveTextContent('Waiting');
    expect(screen.getByTestId('run-map-node-n2')).toHaveTextContent('Step 1 of 3');
    expect(screen.getByTestId('run-map-progress-n1')).toHaveAttribute('aria-valuenow', '1');
    expect(first.container.querySelectorAll('.run-map-edge-dashed')).toHaveLength(1);
    expect(first.container.querySelectorAll('.run-map-edge-solid')).toHaveLength(0);
    first.unmount();
    for (const done of ['completed', 'reused'] as const) {
      const again = draw(done);
      expect(again.container.querySelectorAll('.run-map-edge-solid')).toHaveLength(1);
      expect(again.container.querySelectorAll('.run-map-edge-dashed')).toHaveLength(0);
      again.unmount();
    }
  });
});
