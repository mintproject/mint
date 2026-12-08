import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';

import type { ThreadGraph } from '@/lib/ensemble-manager';
import { buildRunMapView, type RunMapModel } from '@/lib/run-map';
import { RunMap, RunMapDetails, type PendingOutput } from '../RunMap';

const need = (id: string, sv: string) => ({
  id,
  name: id,
  varIds: [sv],
  varLabels: [sv],
  optional: false,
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
  needs: [need('in-t', 'sv:transcript')],
};
const narr: RunMapModel = {
  id: 'narr',
  name: 'Narrative',
  isFlow: true,
  outputLabels: [],
  needs: [need('in-n', 'sv:transcript')],
};
const pausing: RunMapModel = { ...narr, id: 'pause', name: 'Formulation', pauses: true };
const models = [trans, dict, narr, pausing];

const graph: ThreadGraph = {
  nodes: [
    { key: 'n1', model_id: 'trans', kind: 'flow' },
    { key: 'n2', model_id: 'dict', kind: 'flow' },
  ],
  links: [{ from: { node: 'n1', output: 0 }, to: { node: 'n2', input: 'in-t' } }],
  edits: [],
};

function Harness({
  onPickTarget = vi.fn(),
  onRemoveLink = vi.fn(),
  onAccept = vi.fn(),
  onAdd = vi.fn(),
  onRemoveNode = vi.fn(),
  locked = false,
  outcome = null,
  g = graph,
  settings = {},
}: {
  onPickTarget?: (...args: unknown[]) => void;
  onRemoveLink?: (...args: unknown[]) => void;
  onAccept?: (...args: unknown[]) => void;
  onAdd?: (...args: unknown[]) => void;
  onRemoveNode?: (...args: unknown[]) => void;
  locked?: boolean;
  outcome?: string | null;
  g?: ThreadGraph;
  settings?: Record<string, { name: string; label: string }[]>;
}) {
  const [pending, setPending] = useState<PendingOutput | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const view = buildRunMapView({
    graph: g,
    models,
    settingPortsByModel: settings,
    outcome,
    picking: pending
      ? {
          modelId:
            g.nodes.find((n) => n.key === pending.nodeId)?.model_id ??
            pending.nodeId.replace(/^m:/, ''),
          output: pending.output,
        }
      : null,
  });
  return (
    <>
      <RunMap
        view={view}
        pending={pending}
        locked={locked}
        outcomeLabel="transcript"
        selectedId={selectedId}
        onPickOutput={(node, output) => setPending({ nodeId: node.id, output })}
        onPickTarget={(node, pick) => {
          onPickTarget(node.modelId, pick);
          setPending(null);
        }}
        onAdd={(node) => onAdd(node.modelId)}
        onRemoveNode={(node) => onRemoveNode(node.key)}
        onRemoveLink={(link) => onRemoveLink(link.index)}
        onAcceptSuggestion={(item) => onAccept(item.id)}
        onSelect={setSelectedId}
        onCancel={() => setPending(null)}
      />
      <span data-testid="pending">{pending ? 'pending' : 'idle'}</span>
    </>
  );
}

describe('RunMap', () => {
  it('draws every model, dims those not in the run and disables Add with its reason', () => {
    render(<Harness />);
    expect(screen.getByTestId('run-map-node-n1')).toHaveAttribute('data-in-run', 'true');
    const dimmed = screen.getByTestId('run-map-node-m:narr');
    expect(dimmed).toHaveAttribute('data-in-run', 'false');
    expect(screen.getByTestId('run-map-status-m:narr')).toHaveTextContent('not in this run');
    expect(screen.getByRole('button', { name: 'Add Narrative to run' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Add Formulation to run' })).toBeDisabled();
    expect(screen.getByTestId('run-map-add-reason-m:pause')).toHaveTextContent(
      'pauses for review; not allowed in a graph',
    );
  });

  it('adds a dimmed model to the run', async () => {
    const onAdd = vi.fn();
    render(<Harness onAdd={onAdd} />);
    await userEvent.click(screen.getByRole('button', { name: 'Add Narrative to run' }));
    expect(onAdd).toHaveBeenCalledWith('narr');
  });

  it('says what an unlinked input of a node in the run is supplied by', () => {
    render(<Harness />);
    expect(screen.getByTestId('run-map-node-n1')).toHaveTextContent(
      "not linked: the thread's data supplies it",
    );
    expect(screen.getByTestId('run-map-node-n2')).not.toHaveTextContent('not linked');
    expect(screen.getByTestId('run-map-node-m:narr')).not.toHaveTextContent('not linked');
  });

  it('links by clicking an output, then an input', async () => {
    const onPickTarget = vi.fn();
    render(<Harness onPickTarget={onPickTarget} />);
    const input = screen.getByRole('button', { name: 'Input sv:transcript of Narrative' });
    expect(input).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Output transcript of Transcribe' }));
    expect(screen.getByRole('button', { name: 'Output transcript of Transcribe' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await userEvent.click(input);
    expect(onPickTarget).toHaveBeenCalledWith('narr', { input: 'in-n' });
  });

  it('links from the keyboard in focus order, and Escape cancels', async () => {
    const onPickTarget = vi.fn();
    const user = userEvent.setup();
    render(<Harness onPickTarget={onPickTarget} />);
    const output = screen.getByRole('button', { name: 'Output transcript of Transcribe' });
    output.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByTestId('pending')).toHaveTextContent('pending');
    await user.keyboard('{Escape}');
    expect(screen.getByTestId('pending')).toHaveTextContent('idle');

    output.focus();
    await user.keyboard('{Enter}');
    const names: string[] = [];
    for (let i = 0; i < 40 && names.length < 40; i += 1) {
      await user.tab();
      const label = document.activeElement?.getAttribute('aria-label') ?? '';
      names.push(label);
      if (label === 'Input sv:transcript of Narrative') break;
    }
    // Tab reaches the pickable inputs in document order, and Enter picks one.
    expect(names.at(-1)).toBe('Input sv:transcript of Narrative');
    expect(names.indexOf('Input sv:transcript of Dictionary')).toBeLessThan(names.length - 1);
    await user.keyboard('{Enter}');
    expect(onPickTarget).toHaveBeenCalledWith('narr', { input: 'in-n' });
  });

  it('offers a setting port from the settings it is given', async () => {
    const onPickTarget = vi.fn();
    render(
      <Harness
        onPickTarget={onPickTarget}
        settings={{ narr: [{ name: 'lexicon_uri', label: 'lexicon uri' }] }}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Output transcript of Transcribe' }));
    await userEvent.click(screen.getByRole('button', { name: 'Setting lexicon uri of Narrative' }));
    expect(onPickTarget).toHaveBeenCalledWith('narr', { setting: 'lexicon_uri' });
  });

  it('names the settings a link can fill until an output is picked', async () => {
    render(<Harness settings={{ narr: [{ name: 'lexicon_uri', label: 'lexicon uri' }] }} />);
    expect(screen.queryByRole('button', { name: 'Setting lexicon uri of Narrative' })).toBeNull();
    expect(screen.getByTestId('run-map-settings-note-m:narr')).toHaveTextContent(
      'A link can fill lexicon uri. Pick an output to link one.',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Output transcript of Transcribe' }));
    expect(screen.getByRole('button', { name: 'Setting lexicon uri of Narrative' })).toBeEnabled();
    expect(screen.queryByTestId('run-map-settings-note-m:narr')).toBeNull();
  });

  it('removes a link from its edge label and a node with its own control', async () => {
    const onRemoveLink = vi.fn();
    const onRemoveNode = vi.fn();
    render(<Harness onRemoveLink={onRemoveLink} onRemoveNode={onRemoveNode} />);
    await userEvent.click(
      await screen.findByRole('button', {
        name: 'Remove link transcript from Transcribe to Dictionary',
      }),
    );
    expect(onRemoveLink).toHaveBeenCalledWith(0);
    await userEvent.click(screen.getByRole('button', { name: 'Remove Dictionary from run' }));
    expect(onRemoveNode).toHaveBeenCalledWith('n2');
  });

  it('disables removing the last node with the reason', () => {
    render(
      <Harness
        g={{ nodes: [{ key: 'n1', model_id: 'trans', kind: 'flow' }], links: [], edits: [] }}
      />,
    );
    expect(screen.getByRole('button', { name: 'Remove Transcribe from run' })).toBeDisabled();
    expect(screen.getByTestId('run-map-remove-reason-n1')).toHaveTextContent(
      'a graph needs at least one model',
    );
    expect(screen.getByTestId('run-map-status-n1')).toHaveTextContent('runs on its own');
  });

  it('draws a suggestion that is accepted with a click', async () => {
    const onAccept = vi.fn();
    render(<Harness onAccept={onAccept} />);
    await userEvent.click(
      await screen.findByRole('button', {
        name: 'Add suggested link transcript from Transcribe to Narrative',
      }),
    );
    expect(onAccept).toHaveBeenCalledWith('n1:0>m:narr:in-n');
  });

  it('locks every control while a save is in flight', () => {
    render(<Harness locked />);
    expect(screen.getByRole('button', { name: 'Add Narrative to run' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Output transcript of Transcribe' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove Dictionary from run' })).toBeDisabled();
  });

  it('draws the Outcome marker as not a link, and says when no node in the run reaches it', () => {
    const { unmount } = render(<Harness outcome="sv:transcript" />);
    expect(screen.getByTestId('run-map-outcome')).toHaveTextContent(
      'would satisfy the outcome (not a link)',
    );
    expect(screen.queryByTestId('run-map-outcome-unreached')).not.toBeInTheDocument();
    unmount();
    render(<Harness outcome="sv:nothing" />);
    expect(screen.getByTestId('run-map-outcome-unreached')).toHaveTextContent(
      'No model in this run produces it.',
    );
  });

  it('shows a graph node whose model left the thread as a missing model', () => {
    render(
      <Harness
        g={{ ...graph, nodes: [...graph.nodes, { key: 'n3', model_id: 'gone', kind: 'flow' }] }}
      />,
    );
    expect(screen.getByTestId('run-map-node-n3')).toHaveTextContent('Missing model');
    expect(screen.getByTestId('run-map-node-n3')).toHaveTextContent(
      'This model is not part of the thread.',
    );
  });
});

describe('RunMapDetails', () => {
  it('lists a model node’s inputs, outputs and formats', () => {
    const view = buildRunMapView({
      graph,
      models: [
        {
          ...trans,
          description: 'Speech to text',
          outputContracts: [{ id: 'sv:transcript', label: 'transcript', format: 'json' }],
        },
      ],
    });
    render(<RunMapDetails node={view.nodes[0]!} />);
    const details = screen.getByTestId('run-map-details');
    expect(details).toHaveTextContent('Speech to text');
    expect(details).toHaveTextContent('sv:audio');
    expect(details).toHaveTextContent('transcript · json');
  });

  it('explains a missing model', () => {
    const view = buildRunMapView({ graph, models: [] });
    render(<RunMapDetails node={view.nodes[0]!} />);
    expect(screen.getByTestId('run-map-details')).toHaveTextContent('not part of the thread');
  });
});

describe('RunMap controls and flags', () => {
  const drawn = (over: Partial<Parameters<typeof buildRunMapView>[0]> = {}) =>
    buildRunMapView({
      graph: {
        ...graph,
        nodes: [...graph.nodes, { key: 'n3', model_id: 'gone', kind: 'flow' }],
      },
      models: [trans, dict, narr],
      ...over,
    });

  function renderMap(view: ReturnType<typeof drawn>, onRemoveMissing = vi.fn()) {
    render(
      <RunMap
        view={view}
        pending={null}
        locked={false}
        selectedId={null}
        onPickOutput={vi.fn()}
        onPickTarget={vi.fn()}
        onAdd={vi.fn()}
        onRemoveNode={vi.fn()}
        onRemoveLink={vi.fn()}
        onAcceptSuggestion={vi.fn()}
        onSelect={vi.fn()}
        onRemoveMissing={onRemoveMissing}
        onCancel={vi.fn()}
      />,
    );
    return onRemoveMissing;
  }

  it('draws Add to run and Remove from run as labelled buttons', () => {
    renderMap(drawn());
    const add = screen.getByRole('button', { name: 'Add Narrative to run' });
    expect(add).toHaveTextContent('Add to run');
    expect(screen.getByRole('button', { name: 'Remove Dictionary from run' })).toHaveTextContent(
      'Remove from run',
    );
  });

  it('offers one Remove missing models button that names the missing models', async () => {
    const onRemoveMissing = renderMap(drawn({ catalog: { gone: { name: 'Old model' } } }));
    expect(screen.getByTestId('run-map-missing')).toHaveTextContent('Old model');
    expect(screen.getByTestId('run-map-node-n3')).toHaveTextContent('Old model');
    await userEvent.click(screen.getByRole('button', { name: 'Remove missing models' }));
    expect(onRemoveMissing).toHaveBeenCalledTimes(1);
  });

  it('shows a Retired badge on a retired configuration', () => {
    renderMap(drawn({ models: [{ ...trans, retired: true }, dict, narr] }));
    expect(screen.getByTestId('run-map-retired-n1')).toHaveTextContent('Retired');
    expect(screen.queryByTestId('run-map-retired-n2')).not.toBeInTheDocument();
  });
});
