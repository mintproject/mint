import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { renderWithProviders, screen, within } from '@/test/utils/render';
import type { Thread } from '@/graphql/generated/modeling';
import type { ModelEnsembleMap, ThreadModel } from '@/graphql/generated/execution';

vi.mock('@/components/datasets/DatasetSpatialMap', () => ({
  DatasetSpatialMap: () => <div data-testid="dataset-spatial-map" />,
}));

import { DatasetsStep } from '../DatasetsStep';

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, result: { count: 0, results: [] } }),
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const thread: Thread = {
  __typename: 'thread',
  id: 't1',
  name: 'Wildfire',
  task_id: 'task1',
  start_date: '2021-01-01',
  end_date: '2022-01-01',
  region_id: null,
  driving_variable_id: null,
  response_variable_id: null,
  events: [],
  permissions: [{ __typename: 'thread_permission', user_id: 'testuser', read: true, write: true }],
  thread_models: [],
};

const docs = (id: string, name: string): ThreadModel => ({
  id,
  name,
  input_files: [
    {
      id: `${id}-docs`,
      name: 'documents',
      variables: ['documents'],
      variableIds: ['sv:documents'],
      isOptional: false,
    },
  ],
  output_files: [],
  input_parameters: [],
});

const models: Record<string, ThreadModel> = {
  draft: docs('draft', 'Formulation draft'),
  narr: docs('narr', 'Narrative'),
};

const slice = (id: string, datasetId: string, name: string) => ({
  id,
  name,
  dataset: { id: datasetId, name },
  selected_resources: 1,
  resources: [],
});

function renderStep(ensembles: ModelEnsembleMap, persistedData: Record<string, unknown> = {}) {
  return renderWithProviders(
    <DatasetsStep
      thread={thread}
      models={models}
      ensembles={ensembles}
      persistedData={persistedData as never}
      onUpdated={vi.fn()}
      onContinue={vi.fn()}
      onBack={vi.fn()}
    />,
  );
}

describe('DatasetsStep: inputs that share a variable', () => {
  it('picks the dataset once, on the first card, for every model that takes the input', async () => {
    renderStep(
      {
        draft: { id: 'tm-1', bindings: { 'draft-docs': ['s1'] } },
        narr: { id: 'tm-2', bindings: {} },
      },
      { s1: slice('s1', 'ckan-docs', 'Marshall Fire PDFs') },
    );
    const shared = await screen.findByTestId('shared-input-draft-draft-docs');
    expect(within(shared).getByRole('checkbox', { name: 'Same dataset for all 2' })).toBeChecked();
    expect(shared).toHaveTextContent('Narrative take the same input');
    const follower = screen.getByTestId('shared-follower-narr-narr-docs');
    expect(follower).toHaveTextContent('Same dataset as Formulation draft: Marshall Fire PDFs.');
    // The follower reads the group's dataset, so both models count it as assigned.
    expect(screen.getAllByText('1 / 1 inputs')).toHaveLength(2);
  });

  it('splits the group when a card picks separately', async () => {
    const user = userEvent.setup();
    renderStep({ draft: { id: 'tm-1', bindings: {} }, narr: { id: 'tm-2', bindings: {} } });
    const follower = await screen.findByTestId('shared-follower-narr-narr-docs');
    await user.click(within(follower).getByRole('button', { name: 'Pick separately' }));
    expect(screen.queryByTestId('shared-follower-narr-narr-docs')).toBeNull();
    expect(
      within(screen.getByTestId('shared-input-narr-narr-docs')).getByRole('checkbox'),
    ).not.toBeChecked();
    expect(
      screen.getAllByRole('button', { name: 'Minimize dataset card for documents' }),
    ).toHaveLength(2);
  });

  it('shows members that read different datasets apart, and ticking gives them one', async () => {
    const user = userEvent.setup();
    renderStep(
      {
        draft: { id: 'tm-1', bindings: { 'draft-docs': ['s1'] } },
        narr: { id: 'tm-2', bindings: { 'narr-docs': ['s2'] } },
      },
      {
        s1: slice('s1', 'ckan-docs', 'Marshall Fire PDFs'),
        s2: slice('s2', 'ckan-other', 'Other PDFs'),
      },
    );
    const lead = await screen.findByTestId('shared-input-draft-draft-docs');
    expect(within(lead).getByRole('checkbox')).not.toBeChecked();
    expect(lead).toHaveTextContent('read a different dataset');
    await user.click(within(lead).getByRole('checkbox'));
    expect(screen.getByTestId('shared-follower-narr-narr-docs')).toHaveTextContent(
      'Same dataset as Formulation draft: Marshall Fire PDFs.',
    );
  });

  it('leaves an input with no partner on another model as it was', async () => {
    renderWithProviders(
      <DatasetsStep
        thread={thread}
        models={{ draft: models.draft! }}
        ensembles={{ draft: { id: 'tm-1', bindings: {} } }}
        persistedData={{}}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
        onBack={vi.fn()}
      />,
    );
    await screen.findByText('Formulation draft');
    expect(screen.queryByTestId(/^shared-/)).toBeNull();
  });
});
