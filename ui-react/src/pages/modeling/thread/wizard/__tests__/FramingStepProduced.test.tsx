/**
 * The Framing outcome lists what the selected models produce first, and starts
 * from it when there is exactly one (mint #527).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { renderWithProviders, screen, waitFor } from '@/test/utils/render';
import type { Thread } from '@/graphql/generated/modeling';
import { GetIndicatorVariableOptionsDocument } from '@/graphql/generated/graphql';
import { IndicatorAdapterInferenceDocument } from '@/components/autocomplete/useScopedStandardVariables';
import { FramingStep } from '../FramingStep';

vi.mock('@/lib/modeling/problemStatementRecommendations', () => ({
  recommendProblemStatement: vi.fn().mockResolvedValue({
    status: 'empty',
    results: { svo: [], model_configuration: [] },
  }),
}));
vi.mock('../../SpatialScopeMap', () => ({
  SpatialScopeMap: () => <div data-testid="spatial-scope-map" />,
}));

const produced = vi.hoisted(() => ({
  variables: [] as Array<{ id: string; label: string; description: null; producers: number }>,
}));
vi.mock('@/hooks/useProducedVariables', () => ({
  useProducedVariables: () => ({ variables: produced.variables, loading: false }),
}));

const sv = (id: string, label: string) => ({
  __typename: 'modelcatalog_standard_variable',
  id,
  label,
  description: null,
});
const row = (id: string, label: string) => ({
  __typename: 'modelcatalog_dataset_specification_presentation',
  dataset_specification_id: `ds-${id}`,
  presentation_id: `p-${id}`,
  presentation: {
    __typename: 'modelcatalog_variable_presentation',
    id: `p-${id}`,
    standard_variable: sv(id, label),
  },
});

/** The indicator list holds three variables; the selected models produce some. */
const mocks = [
  {
    request: { query: GetIndicatorVariableOptionsDocument },
    result: {
      data: {
        modelcatalog_dataset_specification_presentation: [
          row('sv-a', 'aardvark__count'),
          row('sv-report', 'document_collection__sensemaking_report'),
          row('sv-terms', 'lexicon__term_set'),
        ],
      },
    },
  },
  {
    request: { query: IndicatorAdapterInferenceDocument },
    result: { data: { adapterTransforms: [] } },
  },
];

const made = (id: string, label: string, producers = 1) => ({
  id,
  label,
  description: null,
  producers,
});
const REPORT = made('sv-report', 'document_collection__sensemaking_report');
const TERMS = made('sv-terms', 'lexicon__term_set');

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    __typename: 'thread',
    id: 't1',
    name: 'Understand the interviews',
    task_id: 'task1',
    start_date: '2000-01-01',
    end_date: '2026-01-01',
    region_id: null,
    driving_variable_id: null,
    response_variable_id: null,
    events: [],
    permissions: [
      { __typename: 'thread_permission', user_id: 'testuser', read: true, write: true },
    ],
    thread_models: [
      {
        __typename: 'thread_model',
        modelcatalog_configuration_id: 'cfg-a',
      } as unknown as NonNullable<Thread['thread_models']>[number],
    ],
    ...overrides,
  };
}

function renderStep(thread: Thread) {
  return renderWithProviders(
    <FramingStep thread={thread} onUpdated={vi.fn()} onContinue={vi.fn()} />,
    { apolloMocks: mocks },
  );
}

const outcomeTrigger = async () => (await screen.findAllByRole('combobox'))[0]!;

beforeEach(() => {
  produced.variables = [];
});

describe('FramingStep produced outcomes', () => {
  it('lists the produced outcomes first under their heading, with a status line', async () => {
    produced.variables = [REPORT, TERMS];
    renderStep(makeThread());
    expect(
      screen.getByText('Outcomes the selected models produce are listed first.'),
    ).toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByRole('combobox')[0]).toBeEnabled());
    await userEvent.click(await outcomeTrigger());
    const heading = await screen.findByText('Produced by the selected models');
    const group = heading.closest('[cmdk-group]') as HTMLElement;
    expect(group.textContent).toContain('Sensemaking report');
    expect(group.textContent).toContain('Term set');
    expect(group.textContent).not.toContain('Aardvark');
    expect(screen.getByText('Other')).toBeInTheDocument();
  });

  it('shows no pinned group or status line when nothing is produced', async () => {
    renderStep(makeThread({ thread_models: [] }));
    await userEvent.click(await outcomeTrigger());
    expect(screen.queryByText('Produced by the selected models')).toBeNull();
    expect(screen.queryByText(/listed first/)).toBeNull();
  });

  it('starts from the one produced outcome when none is saved', async () => {
    produced.variables = [REPORT];
    renderStep(makeThread());
    await waitFor(() =>
      expect(screen.getByTestId('framing-outcome')).toHaveTextContent('Sensemaking report'),
    );
    expect(screen.getByTestId('framing-outcome')).toHaveTextContent(
      /Build the run lists the models that produce/,
    );
  });

  it('does not preselect when several outcomes are produced', async () => {
    produced.variables = [REPORT, TERMS];
    renderStep(makeThread());
    await outcomeTrigger();
    expect(screen.getByTestId('framing-outcome')).not.toHaveTextContent(/lists the models/);
  });

  it('does not preselect for a reader who cannot save the thread', async () => {
    produced.variables = [REPORT];
    renderStep(
      makeThread({
        permissions: [
          { __typename: 'thread_permission', user_id: 'testuser', read: true, write: false },
        ],
      }),
    );
    await outcomeTrigger();
    expect(screen.getByTestId('framing-outcome')).not.toHaveTextContent(/lists the models/);
  });

  it('never overrides a saved outcome', async () => {
    produced.variables = [REPORT];
    renderStep(
      makeThread({
        response_variable_id: 'sv-terms',
        response_variable: {
          __typename: 'modelcatalog_standard_variable',
          id: 'sv-terms',
          label: 'lexicon__term_set',
        } as unknown as Thread['response_variable'],
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('framing-outcome')).toHaveTextContent('lexicon__term_set'),
    );
    expect(screen.getByTestId('framing-outcome')).not.toHaveTextContent('Sensemaking report');
  });

  it('does not preselect again after the person clears the outcome', async () => {
    produced.variables = [REPORT];
    renderStep(makeThread());
    await waitFor(() =>
      expect(screen.getByTestId('framing-outcome')).toHaveTextContent(/lists the models/),
    );
    await waitFor(() => expect(screen.getAllByRole('combobox')[0]).toBeEnabled());
    await userEvent.click(await outcomeTrigger());
    // Picking the selected row again clears it.
    await userEvent.click(await screen.findByRole('option', { name: /Sensemaking report/ }));
    await waitFor(() =>
      expect(screen.getByTestId('framing-outcome')).not.toHaveTextContent(/lists the models/),
    );
    // Give any stray effect a chance to run.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByTestId('framing-outcome')).not.toHaveTextContent(/lists the models/);
  });
});
