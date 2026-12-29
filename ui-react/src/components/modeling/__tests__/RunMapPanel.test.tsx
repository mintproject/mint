import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import type { ThreadGraph } from '@/lib/ensemble-manager';
import {
  buildRunMapView,
  inputHandleId,
  type OfferedLink,
  type RunMapModel,
  type SettingPort,
} from '@/lib/run-map';
import type { RunMapBuildControls } from '../RunMap';
import { RunMapPanel } from '../RunMapPanel';

const need = (id: string, sv: string, optional = false, description?: string) => ({
  id,
  name: id,
  varIds: [sv],
  varLabels: [id],
  optional,
  ...(description ? { description } : {}),
});

const draft: RunMapModel = {
  id: 'draft',
  name: 'Formulation draft',
  isFlow: true,
  description: 'Reads the documents and drafts a lexicon.',
  outputLabels: ['Draft lexicon'],
  outputVarIds: [['sv:lexicon']],
  outputDescriptions: ['The terms the draft found, with definitions.'],
  needs: [],
};
const disc: RunMapModel = {
  id: 'disc',
  name: 'Dictionary',
  isFlow: true,
  outputLabels: ['Discovered lexicon', 'Report'],
  outputVarIds: [['sv:lexicon'], ['sv:report']],
  needs: [],
};
const compare: RunMapModel = {
  id: 'cmp',
  name: 'Compare',
  isFlow: true,
  outputLabels: [],
  needs: [
    need('in-lex', 'sv:lexicon', false, "The lexicon to compare, e.g. Formulation draft's lexicon"),
    need('in-back', 'sv:backbone', true),
  ],
};

const graph: ThreadGraph = {
  nodes: [
    { key: 'a', model_id: 'draft', kind: 'flow' },
    { key: 'b', model_id: 'disc', kind: 'flow' },
    { key: 'c', model_id: 'cmp', kind: 'flow' },
  ],
  links: [{ from: { node: 'b', output: 0 }, to: { node: 'c', input: 'in-lex' } }],
  edits: [],
};

function controls(over: Partial<RunMapBuildControls> = {}): RunMapBuildControls {
  return {
    offers: [],
    autoIndexes: new Set<number>(),
    datasetInputs: new Set<string>(),
    emptyInputs: new Set<string>(),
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

function renderPanel({
  g = graph,
  list = [draft, disc, compare],
  nodeId = 'c',
  build = controls(),
  focusedPort,
  settings = {},
  locked = false,
}: {
  g?: ThreadGraph | null;
  list?: RunMapModel[];
  nodeId?: string;
  build?: RunMapBuildControls;
  focusedPort?: string;
  settings?: Record<string, SettingPort[]>;
  locked?: boolean;
} = {}) {
  const view = buildRunMapView({ graph: g, models: list, settingPortsByModel: settings });
  const node = view.nodes.find((item) => item.id === nodeId)!;
  render(
    <RunMapPanel
      node={node}
      view={view}
      graph={g}
      build={build}
      focusedPort={focusedPort ?? null}
      locked={locked}
      removeReason={null}
      onClose={vi.fn()}
      onRemove={vi.fn()}
      onReuse={vi.fn()}
      onRemoveEdit={vi.fn()}
    />,
  );
  return build;
}

const source = (id: string) => screen.getByTestId(`run-map-source-${id}`);

describe('RunMapPanel', () => {
  it('says what the model does, or that it has no description yet', () => {
    renderPanel({ nodeId: 'a' });
    expect(screen.getByTestId('run-map-panel-description')).toHaveTextContent(
      'Reads the documents and drafts a lexicon.',
    );
  });

  it('opens how to read the results when the model has notes, and offers nothing when not', async () => {
    renderPanel({
      nodeId: 'a',
      list: [{ ...draft, usageNotes: '**What a frame is.** A recurring way.' }, disc, compare],
    });
    expect(screen.queryByTestId('usage-notes')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'How to read the results' }));
    expect(screen.getByTestId('usage-notes')).toHaveTextContent(
      'What a frame is. A recurring way.',
    );
  });

  it('offers no notes for a model without them', () => {
    renderPanel({ nodeId: 'a' });
    expect(screen.queryByTestId('run-map-panel-notes-toggle')).toBeNull();
  });

  it('says so when the model has no description', () => {
    renderPanel();
    expect(screen.getByTestId('run-map-panel-description')).toHaveTextContent(
      'No description yet.',
    );
  });

  it('opens the first row that needs the person, with what it takes and why', () => {
    renderPanel();
    const lex = source('c-in-in-lex');
    expect(lex).toHaveAttribute('data-kind', 'check');
    expect(within(lex).getByRole('button', { name: /in-lex/ })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(lex).toHaveTextContent(
      "This input takes: The lexicon to compare, e.g. Formulation draft's lexicon",
    );
    expect(screen.getByTestId('run-map-source-state-c-in-in-lex')).toHaveTextContent(
      'names Formulation draft, but it is linked from Dictionary',
    );
    // The optional backbone stays closed.
    expect(within(source('c-in-in-back')).getByRole('button', { name: /in-back/ })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('lists each source with what it is, the recommended one and the one linked now', () => {
    renderPanel();
    const lex = source('c-in-in-lex');
    const draftOption = within(lex).getByRole('radio', { name: /Draft lexicon/ });
    const discOption = within(lex).getByRole('radio', { name: /Discovered lexicon/ });
    expect(draftOption.closest('label')).toHaveTextContent('Recommended');
    expect(draftOption.closest('label')).toHaveTextContent(
      'The terms the draft found, with definitions.',
    );
    expect(discOption).toBeChecked();
    expect(discOption.closest('label')).toHaveTextContent('Linked now');
    expect(discOption.closest('label')).toHaveTextContent('No description yet.');
  });

  it('keeps outputs that do not fit behind a toggle', async () => {
    renderPanel();
    const lex = source('c-in-in-lex');
    expect(within(lex).queryByRole('radio', { name: /Report/ })).toBeNull();
    await userEvent.click(within(lex).getByRole('button', { name: 'Show 1 other output' }));
    expect(within(lex).getByRole('radio', { name: /Report/ })).toBeInTheDocument();
  });

  it('links the chosen source only when Use is pressed', async () => {
    const build = renderPanel();
    const lex = source('c-in-in-lex');
    const use = screen.getByTestId('run-map-source-use-c-in-in-lex');
    expect(use).toBeDisabled();
    await userEvent.click(within(lex).getByRole('radio', { name: /Draft lexicon/ }));
    expect(use).toHaveTextContent('Use Draft lexicon');
    expect(build.onChooseSource).not.toHaveBeenCalled();
    await userEvent.click(use);
    expect(build.onChooseSource).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: 'cmp' }),
      { input: 'in-lex' },
      expect.objectContaining({ kind: 'output', value: 'a#0' }),
    );
  });

  it('opens the row chosen on the card', () => {
    renderPanel({ focusedPort: inputHandleId('in-back') });
    expect(within(source('c-in-in-back')).getByRole('button', { name: /in-back/ })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(source('c-in-in-back')).toHaveTextContent('No description yet.');
    expect(
      within(source('c-in-in-back')).getByRole('radio', {
        name: "Leave empty (the flow's default)",
      }),
    ).toBeInTheDocument();
  });

  it('offers Undo on a link made automatically', async () => {
    const build = renderPanel({
      g: {
        ...graph,
        links: [{ from: { node: 'a', output: 0 }, to: { node: 'c', input: 'in-lex' } }],
      },
      build: controls({ autoIndexes: new Set([0]) }),
      focusedPort: inputHandleId('in-lex'),
    });
    await userEvent.click(
      screen.getByRole('button', { name: /Undo the automatic link of in-lex/ }),
    );
    expect(build.onUndoAuto).toHaveBeenCalledWith(expect.objectContaining({ index: 0 }));
  });

  it('offers Accept on a suggested link', async () => {
    const offer = {
      from: { modelId: 'draft', output: 0 },
      to: { modelId: 'cmp', input: 'in-back' },
      uri: 'sv:backbone',
      label: 'Draft lexicon',
      fromName: 'Formulation draft',
      toName: 'Compare',
      inputLabel: 'in-back',
    } satisfies OfferedLink;
    const build = renderPanel({
      build: controls({ offers: [offer] }),
      focusedPort: inputHandleId('in-back'),
    });
    expect(source('c-in-in-back')).toHaveAttribute('data-kind', 'suggested');
    await userEvent.click(screen.getByRole('button', { name: /Link in-back of Compare/ }));
    expect(build.onAcceptOffer).toHaveBeenCalledWith(offer);
  });

  it('lists every setting a link can fill, with what it does and its value', () => {
    renderPanel({
      settings: {
        cmp: [
          {
            name: 'min_assoc',
            label: 'Minimum association',
            description: 'Drop pairs weaker than this.',
            valueText: '0.3',
          },
        ],
      },
      focusedPort: 'set:min_assoc',
    });
    const setting = source('c-setting-min_assoc');
    expect(setting).toHaveTextContent('Minimum association · setting');
    expect(setting).toHaveTextContent('What it does: Drop pairs weaker than this.');
    expect(setting).toHaveTextContent('Uses "0.3"');
    expect(within(setting).getByRole('radio', { name: "The flow's default" })).toBeChecked();
  });

  it('locks the choices while a save is in flight', () => {
    renderPanel({ locked: true });
    for (const radio of within(source('c-in-in-lex')).getAllByRole('radio')) {
      expect(radio).toBeDisabled();
    }
  });
});
