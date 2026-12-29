import { beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { renderWithProviders, screen, waitFor } from '@/test/utils/render';
import type { Thread } from '@/graphql/generated/modeling';
import {
  GetDriverVariableOptionsDocument,
  GetIndicatorVariableOptionsDocument,
} from '@/graphql/generated/graphql';
import { FramingStep } from '../FramingStep';

const { recommendProblemStatement } = vi.hoisted(() => ({
  recommendProblemStatement: vi.fn(),
}));
vi.mock('@/lib/modeling/problemStatementRecommendations', () => ({ recommendProblemStatement }));

beforeEach(() => {
  recommendProblemStatement.mockReset();
  recommendProblemStatement.mockResolvedValue({
    status: 'empty',
    results: { svo: [], model_configuration: [] },
  });
});

/** Each picker asks a different query; the footer names which list it got. */
const scopeMocks = [
  {
    request: { query: GetIndicatorVariableOptionsDocument },
    result: { data: { modelcatalog_dataset_specification_presentation: [] } },
  },
  {
    request: { query: GetDriverVariableOptionsDocument },
    result: { data: { inputs: [], adjusted: [] } },
  },
];

vi.mock('../../SpatialScopeMap', () => ({
  SpatialScopeMap: () => <div data-testid="spatial-scope-map" />,
}));

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    __typename: 'thread',
    id: 't1',
    name: '',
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
    thread_models: [],
    ...overrides,
  };
}

describe('FramingStep', () => {
  it('disables Continue until Goal is non-empty', async () => {
    renderWithProviders(
      <FramingStep thread={makeThread()} onUpdated={vi.fn()} onContinue={vi.fn()} />,
    );
    expect(await screen.findByTestId('step-continue')).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/goal/i), 'Flood extent');
    await waitFor(() => expect(screen.getByTestId('step-continue')).toBeEnabled());
  });

  it('keeps the full spatial catalog available when no region is defined', async () => {
    renderWithProviders(
      <FramingStep thread={makeThread({ name: 'X' })} onUpdated={vi.fn()} onContinue={vi.fn()} />,
    );
    expect(await screen.findByTestId('spatial-scope-map')).toBeInTheDocument();
    await userEvent.click(await screen.findByTestId('toggle-region'));
    expect(screen.getByTestId('spatial-scope-map')).toBeInTheDocument();
  });

  it('renders the spatial map when an existing region is present', async () => {
    renderWithProviders(
      <FramingStep
        thread={makeThread({ name: 'X', region_id: 'texas' })}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
      />,
    );
    expect(await screen.findByTestId('spatial-scope-map')).toBeInTheDocument();
  });
});

// The outcome and driver moved here from the old Variables step.
describe('FramingStep: outcome and driver', () => {
  const named = (overrides: Partial<Thread> = {}) =>
    makeThread({ name: 'Flood extent', ...overrides });

  it('keeps Continue enabled with no outcome (it is optional)', async () => {
    renderWithProviders(<FramingStep thread={named()} onUpdated={vi.fn()} onContinue={vi.fn()} />);
    expect(await screen.findByTestId('framing-outcome')).toHaveTextContent('Outcome (optional)');
    expect(screen.getByTestId('step-continue')).toBeEnabled();
  });

  it('shows the stored outcome by label, not by its URI', async () => {
    renderWithProviders(
      <FramingStep
        thread={named({
          response_variable_id: 'https://w3id.org/okn/i/mint/DRAWDOWN',
          response_variable: {
            __typename: 'modelcatalog_standard_variable',
            id: 'https://w3id.org/okn/i/mint/DRAWDOWN',
            label: 'drawdown',
          },
        })}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
      />,
    );
    expect(await screen.findByText(/lists the models that produce/i)).toHaveTextContent('drawdown');
    expect(screen.queryByText(/w3id\.org/)).not.toBeInTheDocument();
  });

  it('shows the driver only with a plain model, or when one is already saved', async () => {
    const first = renderWithProviders(
      <FramingStep thread={named()} onUpdated={vi.fn()} onContinue={vi.fn()} />,
    );
    await screen.findByTestId('framing-outcome');
    expect(screen.queryByTestId('framing-driver')).not.toBeInTheDocument();
    first.unmount();

    const second = renderWithProviders(
      <FramingStep thread={named()} onUpdated={vi.fn()} onContinue={vi.fn()} hasPlainModel />,
    );
    expect(await screen.findByTestId('framing-driver')).toBeInTheDocument();
    second.unmount();

    renderWithProviders(
      <FramingStep
        thread={named({ driving_variable_id: 'sv-rain' })}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
      />,
    );
    expect(await screen.findByTestId('framing-driver')).toBeInTheDocument();
  });

  it('uses the task name and the saved goal to rank outcomes', async () => {
    renderWithProviders(
      <FramingStep
        thread={named({ name: 'Understand groundwater availability' })}
        taskName="Groundwater availability study"
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
      />,
    );
    await waitFor(() => expect(recommendProblemStatement).toHaveBeenCalledTimes(1));
    expect(recommendProblemStatement).toHaveBeenCalledWith(
      {
        title: 'Groundwater availability study',
        description: 'Understand groundwater availability',
        goals: ['Understand groundwater availability'],
        region_id: null,
        start_date: '2000-01-01',
        end_date: '2026-01-01',
        limit: 10,
      },
      { signal: expect.any(AbortSignal) },
    );
  });

  // monorepo#103: each picker asks for its own list, or most outcome choices dead-end.
  it('asks the outcome picker for the variables a model produces', async () => {
    renderWithProviders(<FramingStep thread={named()} onUpdated={vi.fn()} onContinue={vi.fn()} />, {
      apolloMocks: scopeMocks,
    });
    const [trigger] = await screen.findAllByRole('combobox');
    await userEvent.click(trigger!);
    expect(await screen.findByRole('button', { name: /a model produces/i })).toBeInTheDocument();
  });

  it('asks the driver picker for the variables a model uses or adjusts', async () => {
    renderWithProviders(
      <FramingStep thread={named()} onUpdated={vi.fn()} onContinue={vi.fn()} hasPlainModel />,
      { apolloMocks: scopeMocks },
    );
    const triggers = await screen.findAllByRole('combobox');
    await userEvent.click(triggers[1]!);
    expect(
      await screen.findByRole('button', { name: /a model uses or adjusts/i }),
    ).toBeInTheDocument();
  });
});
