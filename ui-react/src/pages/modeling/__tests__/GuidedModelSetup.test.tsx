import userEvent from '@testing-library/user-event';
import { screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { LIST_TOP_REGIONS } from '@/graphql/queries/regions';
import { renderWithProviders } from '@/test/utils/render';
import { GuidedModelSetup } from '../GuidedModelSetup';

const {
  recommendProblemStatement,
  findDatasetsByVariables,
  fetchDatasetDetail,
  ensureDatasetAreaRegion,
  insertProblemStatement,
  updateThread,
  setThreadModels,
  provisionTask,
  useProducedVariables,
} = vi.hoisted(() => ({
  recommendProblemStatement: vi.fn(),
  findDatasetsByVariables: vi.fn(),
  fetchDatasetDetail: vi.fn(),
  ensureDatasetAreaRegion: vi.fn(),
  insertProblemStatement: vi.fn(),
  updateThread: vi.fn(),
  setThreadModels: vi.fn(),
  provisionTask: vi.fn(),
  useProducedVariables: vi.fn(),
}));

vi.mock('@/lib/ensemble-manager', () => ({ ensureDatasetAreaRegion }));

vi.mock('@/lib/modeling/problemStatementRecommendations', () => ({
  recommendProblemStatement,
}));
vi.mock('@/lib/data-catalog', () => ({
  findDatasetsByVariables,
}));
vi.mock('@/lib/datasets/data-catalog-api', () => ({
  fetchDatasetDetail,
}));
vi.mock('@/graphql/generated/modeling', () => ({
  generateModelingId: vi.fn(() => 'ps-1'),
  useInsertProblemStatementMutation: vi.fn(() => [insertProblemStatement]),
  useInsertProblemStatementProvenanceMutation: vi.fn(() => [vi.fn()]),
  useInsertTaskMutation: vi.fn(() => [vi.fn()]),
  useInsertTaskProvenanceMutation: vi.fn(() => [vi.fn()]),
  useInsertThreadMutation: vi.fn(() => [vi.fn()]),
  useInsertThreadProvenanceMutation: vi.fn(() => [vi.fn()]),
  useListProblemStatementsQuery: vi.fn(() => ({ data: { problem_statement: [] }, loading: false })),
  useSetThreadModelsMutation: vi.fn(() => [setThreadModels]),
  useUpdateThreadMutation: vi.fn(() => [updateThread]),
}));
vi.mock('@/lib/modeling/provisionTask', () => ({
  provisionTask,
}));
vi.mock('@/hooks/useProducedVariables', () => ({ useProducedVariables }));

describe('GuidedModelSetup', () => {
  beforeEach(() => {
    recommendProblemStatement.mockReset();
    findDatasetsByVariables.mockReset();
    fetchDatasetDetail.mockReset();
    recommendProblemStatement.mockResolvedValue({
      status: 'ok',
      results: {
        svo: [
          {
            id: 'sv-head',
            label: 'Groundwater hydraulic head',
            description: 'Water level',
            evidence: [{ source: 'model_configuration', label: 'MODFLOW', relation: 'input' }],
          },
        ],
        model_configuration: [
          {
            id: 'model-2',
            label: 'MODFLOW configuration',
            description: 'Groundwater model',
            standard_variables: [
              { id: 'sv-head', label: 'Groundwater hydraulic head', role: 'input' },
            ],
            evidence: [],
          },
        ],
      },
    });
    findDatasetsByVariables.mockResolvedValue([]);
    fetchDatasetDetail.mockResolvedValue(null);
    ensureDatasetAreaRegion.mockReset();
    insertProblemStatement.mockReset();
    updateThread.mockReset();
    setThreadModels.mockReset();
    provisionTask.mockReset();
    provisionTask.mockResolvedValue({ taskId: 'task-1', threadId: 'thread-1' });
    useProducedVariables.mockReset();
    useProducedVariables.mockReturnValue({ variables: [], loading: false });
  });

  it('asks framing questions before requesting recommendations', async () => {
    const user = userEvent.setup();
    renderWithProviders(<GuidedModelSetup />, {
      initialEntries: ['/modeling/problem-statements/start'],
      apolloMocks: [
        {
          request: { query: LIST_TOP_REGIONS },
          result: {
            data: {
              region: [{ id: 'texas', name: 'Texas', model_catalog_uri: null, geometries: [] }],
            },
          },
        },
      ],
    });

    expect(screen.getByRole('button', { name: 'Find recommendations' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /confirm and start setup/i })).toBeNull();
    expect(screen.queryByTestId('models-settled-note')).toBeNull();
    expect(screen.queryByTestId('produced-outcomes')).toBeNull();
    await user.type(
      screen.getByLabelText(/what are you trying/i),
      'Understand groundwater availability',
    );
    await user.click(screen.getByRole('combobox', { name: 'Region' }));
    await user.click(screen.getByRole('option', { name: 'Texas' }));

    await user.click(screen.getByRole('button', { name: 'Find recommendations' }));

    await waitFor(() => expect(recommendProblemStatement).toHaveBeenCalledTimes(1));
    expect(screen.getByText('Groundwater hydraulic head')).toBeInTheDocument();
    expect(screen.getByText('MODFLOW configuration')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /confirm and start setup/i })).toBeDisabled();
  });

  it('preserves and displays initiating model and dataset context', () => {
    renderWithProviders(<GuidedModelSetup />, {
      initialEntries: ['/modeling/problem-statements/start?modelId=model-1&datasetId=dataset-1'],
      apolloMocks: [
        {
          request: { query: LIST_TOP_REGIONS },
          result: { data: { region: [] } },
        },
      ],
    });

    expect(screen.getByRole('button', { name: /model: model-1/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /dataset: dataset-1/i })).toBeInTheDocument();
  });

  it('prefills framing dates and region from selected dataset metadata', async () => {
    fetchDatasetDetail.mockResolvedValue({
      id: 'dataset-1',
      name: 'Texas groundwater observations',
      region: '',
      variables: ['groundwater__hydraulic_head'],
      datatype: 'CSV',
      time_period: {
        start_date: new Date('2012-01-01T00:00:00Z'),
        end_date: new Date('2020-12-31T00:00:00Z'),
      },
      description: '',
      version: '',
      limitations: '',
      source: { name: '', url: '', type: '' },
      resources: [],
      spatial_coverage: {
        type: 'BoundingBox',
        value: { xmin: -106, xmax: -93, ymin: 25, ymax: 37 },
      },
    });

    renderWithProviders(<GuidedModelSetup initialDatasetId="dataset-1" />, {
      initialEntries: ['/modeling/problem-statements/start?datasetId=dataset-1'],
      apolloMocks: [
        {
          request: { query: LIST_TOP_REGIONS },
          result: {
            data: {
              region: [
                {
                  id: 'texas',
                  name: 'Texas',
                  model_catalog_uri: null,
                  geometries: [
                    {
                      geometry: {
                        type: 'Polygon',
                        coordinates: [
                          [
                            [-106, 25],
                            [-93, 25],
                            [-93, 37],
                            [-106, 37],
                            [-106, 25],
                          ],
                        ],
                      },
                    },
                  ],
                },
              ],
            },
          },
        },
      ],
    });

    await waitFor(() => {
      expect(screen.getByLabelText('Start date *')).toHaveValue('2012-01-01');
      expect(screen.getByLabelText('End date *')).toHaveValue('2020-12-31');
      expect(screen.getByRole('combobox', { name: 'Region' })).toHaveTextContent('Texas');
    });
    expect(
      screen.getByText(/region and dates were prefilled from the selected dataset/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/no listed region overlaps/i)).not.toBeInTheDocument();
  });

  const texasRegionsMock = {
    request: { query: LIST_TOP_REGIONS },
    result: {
      data: {
        region: [
          {
            id: 'texas',
            name: 'Texas',
            model_catalog_uri: null,
            geometries: [
              {
                geometry: {
                  type: 'Polygon',
                  coordinates: [
                    [
                      [-106, 25],
                      [-93, 25],
                      [-93, 37],
                      [-106, 37],
                      [-106, 25],
                    ],
                  ],
                },
              },
            ],
          },
        ],
      },
    },
  };

  function datasetDetail(overrides: Record<string, unknown>) {
    return {
      id: 'dataset-1',
      name: 'Corpus',
      region: '',
      variables: [],
      datatype: 'CSV',
      time_period: {
        start_date: new Date('2012-01-01T00:00:00Z'),
        end_date: new Date('2020-12-31T00:00:00Z'),
      },
      description: '',
      version: '',
      limitations: '',
      source: { name: '', url: '', type: '' },
      resources: [],
      ...overrides,
    };
  }

  const BRAZIL = { xmin: -73.31, xmax: -29.75, ymin: -31.59, ymax: 0.77 };
  const BRAZIL_LABEL = 'W −73.31, S −31.59, E −29.75, N 0.77';
  const goalText = 'Understand groundwater';
  const startUrl = (query: string) => `/modeling/problem-statements/start?${query}`;

  it('selects the dataset own area when no listed region overlaps it', async () => {
    // Brazil, from the 2026-12-07 walkthrough (#523).
    fetchDatasetDetail.mockResolvedValue(
      datasetDetail({
        name: 'Brazil wells',
        spatial_coverage: { type: 'BoundingBox', value: BRAZIL },
      }),
    );

    renderWithProviders(<GuidedModelSetup initialDatasetId="dataset-1" />, {
      initialEntries: [startUrl('datasetId=dataset-1')],
      apolloMocks: [texasRegionsMock],
    });

    expect(
      await screen.findByText(
        'No listed region overlaps the area of Brazil wells, so its own area was selected.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Region' })).toHaveTextContent(
      `Area of Brazil wells (${BRAZIL_LABEL})`,
    );
    expect(
      screen.getByText(/^dates were prefilled from the selected dataset/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/region and dates were prefilled/i)).not.toBeInTheDocument();
    expect(
      screen.getByText("The area's coordinates are visible to other signed-in users."),
    ).toBeInTheDocument();
  });

  it('lists the dataset area first, then the listed regions', async () => {
    const user = userEvent.setup();
    fetchDatasetDetail.mockResolvedValue(
      datasetDetail({
        name: 'Brazil wells',
        spatial_coverage: { type: 'BoundingBox', value: BRAZIL },
      }),
    );
    renderWithProviders(<GuidedModelSetup initialDatasetId="dataset-1" />, {
      initialEntries: [startUrl('datasetId=dataset-1')],
      apolloMocks: [texasRegionsMock],
    });
    await screen.findByText(/its own area was selected/i);
    await user.click(screen.getByRole('combobox', { name: 'Region' }));
    const options = screen.getAllByRole('option').map((option) => option.textContent);
    expect(options).toEqual([`Area of Brazil wells (${BRAZIL_LABEL})`, 'Texas']);
  });

  it('keeps a listed region that overlaps as the default and offers the area as an alternative', async () => {
    const user = userEvent.setup();
    fetchDatasetDetail.mockResolvedValue(
      datasetDetail({
        name: 'Texas wells',
        spatial_coverage: {
          type: 'BoundingBox',
          value: { xmin: -100, xmax: -98, ymin: 30, ymax: 31 },
        },
      }),
    );
    renderWithProviders(<GuidedModelSetup initialDatasetId="dataset-1" />, {
      initialEntries: [startUrl('datasetId=dataset-1')],
      apolloMocks: [texasRegionsMock],
    });
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Region' })).toHaveTextContent('Texas'),
    );
    expect(screen.queryByText(/its own area was selected/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/visible to other signed-in users/i)).not.toBeInTheDocument();
    await user.click(screen.getByRole('combobox', { name: 'Region' }));
    expect(screen.getByRole('option', { name: /^Area of Texas wells/ })).toBeInTheDocument();
  });

  it('prefills nothing and asks for a choice when several datasets overlap no region', async () => {
    fetchDatasetDetail.mockImplementation(async (id: string) =>
      datasetDetail({
        id,
        name: id === 'dataset-1' ? 'Brazil wells' : 'Chile wells',
        spatial_coverage: {
          type: 'BoundingBox',
          value: id === 'dataset-1' ? BRAZIL : { xmin: -75, xmax: -70, ymin: -40, ymax: -30 },
        },
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<GuidedModelSetup />, {
      initialEntries: [startUrl('datasetIds=dataset-1,dataset-2')],
      apolloMocks: [texasRegionsMock],
    });

    expect(
      await screen.findByText(/Choose one of their areas or a listed region/i),
    ).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Region' })).toHaveTextContent('Choose a region');
    await user.click(screen.getByRole('combobox', { name: 'Region' }));
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      `Area of Brazil wells (${BRAZIL_LABEL})`,
      'Area of Chile wells (W −75.00, S −40.00, E −70.00, N −30.00)',
      'Texas',
    ]);
  });

  async function chooseArea(user: ReturnType<typeof userEvent.setup>) {
    fetchDatasetDetail.mockResolvedValue(
      datasetDetail({
        name: 'Brazil wells',
        spatial_coverage: { type: 'BoundingBox', value: BRAZIL },
      }),
    );
    renderWithProviders(<GuidedModelSetup />, {
      initialEntries: [startUrl('datasetIds=dataset-1&modelId=model-1')],
      apolloMocks: [texasRegionsMock],
    });
    await screen.findByText(/its own area was selected/i);
    await user.type(screen.getByLabelText(/what are you trying/i), goalText);
  }

  it('asks for recommendations with no region id and the dataset box', async () => {
    const user = userEvent.setup();
    findDatasetsByVariables.mockResolvedValue([]);
    await chooseArea(user);
    await user.click(screen.getByRole('button', { name: /find more models/i }));

    await waitFor(() => expect(recommendProblemStatement).toHaveBeenCalledTimes(1));
    const request = recommendProblemStatement.mock.calls[0]?.[0];
    expect(request.region_id).toBeNull();
    expect(request.region_name).toBeNull();
    expect(request.spatial_conditions).toEqual({
      spatial_scope_type: 'dataset',
      dataset_id: 'dataset-1',
      bbox: [BRAZIL.xmin, BRAZIL.ymin, BRAZIL.xmax, BRAZIL.ymax],
    });
    await waitFor(() => expect(findDatasetsByVariables).toHaveBeenCalled());
    expect(findDatasetsByVariables.mock.calls[0]?.[0].regionGeometry).toEqual({
      type: 'Polygon',
      coordinates: [
        [
          [BRAZIL.xmin, BRAZIL.ymin],
          [BRAZIL.xmax, BRAZIL.ymin],
          [BRAZIL.xmax, BRAZIL.ymax],
          [BRAZIL.xmin, BRAZIL.ymax],
          [BRAZIL.xmin, BRAZIL.ymin],
        ],
      ],
    });
  });

  it('makes the area at confirm and writes its id to the statement, task and thread', async () => {
    const user = userEvent.setup();
    ensureDatasetAreaRegion.mockResolvedValue({ region_id: 'dataset-area-abc', created: true });
    await chooseArea(user);
    const confirm = await screen.findByRole('button', { name: /confirm and start setup/i });
    expect(ensureDatasetAreaRegion).not.toHaveBeenCalled();
    await user.click(confirm);

    await waitFor(() => expect(provisionTask).toHaveBeenCalled());
    expect(ensureDatasetAreaRegion).toHaveBeenCalledWith('dataset-1');
    expect(insertProblemStatement.mock.calls[0]?.[0].variables.regionId).toBe('dataset-area-abc');
    expect(provisionTask.mock.calls[0]?.[1].regionId).toBe('dataset-area-abc');
    expect(updateThread.mock.calls[0]?.[0].variables.regionId).toBe('dataset-area-abc');
  });

  it('shows the error and writes nothing when the area cannot be made', async () => {
    const user = userEvent.setup();
    ensureDatasetAreaRegion.mockRejectedValue(new Error('dataset not found or not visible to you'));
    await chooseArea(user);
    await user.click(await screen.findByRole('button', { name: /confirm and start setup/i }));

    expect(await screen.findByText(/dataset not found or not visible to you/i)).toBeInTheDocument();
    expect(insertProblemStatement).not.toHaveBeenCalled();
    expect(provisionTask).not.toHaveBeenCalled();
    expect(updateThread).not.toHaveBeenCalled();
  });

  it('does not call the ensemble manager for a listed region', async () => {
    const user = userEvent.setup();
    renderWithProviders(<GuidedModelSetup />, {
      initialEntries: [startUrl('modelId=model-1')],
      apolloMocks: [texasRegionsMock],
    });
    await user.type(screen.getByLabelText(/what are you trying/i), goalText);
    await user.click(screen.getByRole('combobox', { name: 'Region' }));
    await user.click(await screen.findByRole('option', { name: 'Texas' }));
    await user.click(screen.getByRole('button', { name: /find more models/i }));
    await screen.findByText('2. Review suggestions');
    await user.click(screen.getByRole('button', { name: /confirm and start setup/i }));

    await waitFor(() => expect(provisionTask).toHaveBeenCalled());
    expect(ensureDatasetAreaRegion).not.toHaveBeenCalled();
    expect(recommendProblemStatement.mock.calls[0]?.[0].region_id).toBe('texas');
    expect(provisionTask.mock.calls[0]?.[1].regionId).toBe('texas');
  });

  it('says the dataset has no spatial coverage instead of claiming a region', async () => {
    fetchDatasetDetail.mockResolvedValue(datasetDetail({ spatial_coverage: undefined }));

    renderWithProviders(<GuidedModelSetup initialDatasetId="dataset-1" />, {
      initialEntries: ['/modeling/problem-statements/start?datasetId=dataset-1'],
      apolloMocks: [texasRegionsMock],
    });

    expect(await screen.findByText(/has no spatial coverage/i)).toBeInTheDocument();
    expect(screen.queryByText(/region and dates were prefilled/i)).not.toBeInTheDocument();
  });

  describe('opened from an upload', () => {
    const entry =
      '/modeling/problem-statements/start?datasetId=my-upload' +
      '&modelIds=flow-1,model-1&closeModelIds=flow-2&variable=precipitation_flux' +
      '&modelNames=' +
      encodeURIComponent(JSON.stringify({ 'flow-1': 'Rain flow', 'flow-2': 'Wet flow' })) +
      '&goal=Rain%202020&startDate=2020-01-01&endDate=2020-12-31';
    const regionsMock = {
      request: { query: LIST_TOP_REGIONS },
      result: { data: { region: [] } },
    };

    it('preselects the dataset and lists recommended models first, with the reason', () => {
      renderWithProviders(<GuidedModelSetup />, {
        initialEntries: [entry],
        apolloMocks: [regionsMock],
      });
      expect(screen.getByRole('button', { name: /dataset: my-upload ✓/i })).toBeInTheDocument();
      expect(fetchDatasetDetail).toHaveBeenCalledWith('my-upload');
      const section = screen.getByRole('region', { name: 'Models for your uploaded data' });
      const text = section.textContent ?? '';
      expect(text.indexOf('Recommended')).toBeLessThan(text.indexOf('Close matches'));
      expect(text.indexOf('Rain flow')).toBeLessThan(text.indexOf('Wet flow'));
      expect(text).toContain('Takes precipitation_flux, the variable of your uploaded data');
      expect(text).toContain('Close match, not an exact fit');
      expect(screen.getByRole('button', { name: /Rain flow/ })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      expect(screen.getByRole('button', { name: /Wet flow/ })).toHaveAttribute(
        'aria-pressed',
        'false',
      );
    });

    it('prefills the question and period, leaves them editable and confirms nothing', async () => {
      const user = userEvent.setup();
      renderWithProviders(<GuidedModelSetup />, {
        initialEntries: [entry],
        apolloMocks: [regionsMock],
      });
      const goal = screen.getByLabelText(/what are you trying/i);
      expect(goal).toHaveValue('Rain 2020');
      expect(screen.getByLabelText('Start date *')).toHaveValue('2020-01-01');
      expect(screen.getByLabelText('End date *')).toHaveValue('2020-12-31');
      await user.clear(goal);
      await user.type(goal, 'Something else');
      expect(goal).toHaveValue('Something else');
      expect(screen.getByRole('button', { name: /confirm and start setup/i })).toBeDisabled();
      expect(screen.getByText(/add a goal, a region and a valid time period/i)).toBeInTheDocument();
      expect(insertProblemStatement).not.toHaveBeenCalled();
    });

    // What an upload sends today: no goal (a dataset title is not a question), a catalog region.
    const settledEntry = `${entry.replace('&goal=Rain%202020', '')}&variableId=sv-precip&regionId=texas`;
    const writeGoal = (user: ReturnType<typeof userEvent.setup>) =>
      user.type(screen.getByLabelText(/what are you trying/i), 'Find themes in the interviews');

    it('says the upload settled the models and confirms them without suggestions', async () => {
      const user = userEvent.setup();
      renderWithProviders(<GuidedModelSetup />, {
        initialEntries: [settledEntry],
        apolloMocks: [regionsMock],
      });
      expect(screen.getByTestId('models-settled-note')).toHaveTextContent(
        'Your upload already chose the models that take precipitation_flux. Finding more models is optional.',
      );
      expect(
        screen.getByRole('button', { name: 'Find more models (optional)' }),
      ).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Find recommendations' })).toBeNull();
      expect(screen.getByText('2. Choose where to save this setup')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /confirm and start setup/i })).toBeDisabled();

      await writeGoal(user);
      await user.click(screen.getByRole('button', { name: /confirm and start setup/i }));

      await waitFor(() => expect(setThreadModels).toHaveBeenCalled());
      expect(recommendProblemStatement).not.toHaveBeenCalled();
      expect(
        setThreadModels.mock.calls[0]?.[0].variables.models.map(
          (model: { modelcatalog_configuration_id: string }) => model.modelcatalog_configuration_id,
        ),
      ).toEqual(['flow-1', 'model-1']);
      const thread = updateThread.mock.calls[0]?.[0].variables;
      expect(thread.regionId).toBe('texas');
      // The upload's variable is a data input, not the thread's driver or outcome.
      expect(thread.drivingVariableId).toBeNull();
      expect(thread.responseVariableId).toBeNull();
    });

    it('searches with the upload variable and does not suggest models already offered', async () => {
      const user = userEvent.setup();
      recommendProblemStatement.mockResolvedValue({
        status: 'ok',
        results: {
          svo: [],
          model_configuration: [
            { id: 'flow-1', label: 'Rain flow', description: 'Offered by the upload' },
            { id: 'flow-2', label: 'Wet flow', description: 'Offered as a close match' },
            { id: 'model-3', label: 'Runoff model', description: 'Not offered yet' },
          ],
        },
      });
      renderWithProviders(<GuidedModelSetup />, {
        initialEntries: [settledEntry],
        apolloMocks: [regionsMock],
      });

      await writeGoal(user);
      await user.click(screen.getByRole('button', { name: 'Find more models (optional)' }));

      await waitFor(() => expect(recommendProblemStatement).toHaveBeenCalledTimes(1));
      const request = recommendProblemStatement.mock.calls[0]?.[0];
      expect(request.selected_variable_ids).toEqual(['sv-precip']);
      expect(request.selected_model_configuration_ids).toEqual(['flow-1', 'model-1']);
      expect(await screen.findByRole('button', { name: /Runoff model/ })).toBeInTheDocument();
      expect(screen.getAllByRole('button', { name: /Rain flow/ })).toHaveLength(1);
      expect(screen.getAllByRole('button', { name: /Wet flow/ })).toHaveLength(1);
      expect(screen.getByText('3. Choose where to save this setup')).toBeInTheDocument();
    });

    it('lists the outcomes the chosen models produce and saves the one picked', async () => {
      const user = userEvent.setup();
      useProducedVariables.mockReturnValue({
        variables: [
          {
            id: 'sv-frames',
            label: 'document_collection_narrative_frame__description',
            description: null,
            producers: 2,
          },
          {
            id: 'sv-report',
            label: 'document_collection__sensemaking_report',
            description: null,
            producers: 1,
          },
        ],
        loading: false,
      });
      renderWithProviders(<GuidedModelSetup />, {
        initialEntries: [settledEntry],
        apolloMocks: [regionsMock],
      });
      expect(useProducedVariables).toHaveBeenLastCalledWith(['flow-1', 'model-1']);
      const outcomes = screen.getByTestId('produced-outcomes');
      expect(outcomes).toHaveTextContent('Outcomes your models produce');
      const report = screen.getByRole('button', {
        name: 'document_collection__sensemaking_report',
      });
      expect(report).toHaveAttribute('aria-pressed', 'false');
      await user.click(report);
      expect(report).toHaveAttribute('aria-pressed', 'true');

      await writeGoal(user);
      await user.click(screen.getByRole('button', { name: /confirm and start setup/i }));

      await waitFor(() => expect(updateThread).toHaveBeenCalled());
      expect(updateThread.mock.calls[0]?.[0].variables.responseVariableId).toBe('sv-report');
      expect(recommendProblemStatement).not.toHaveBeenCalled();
    });

    it('says when the chosen models declare no outputs instead of showing nothing', () => {
      renderWithProviders(<GuidedModelSetup />, {
        initialEntries: [settledEntry],
        apolloMocks: [regionsMock],
      });
      expect(screen.getByTestId('produced-outcomes')).toHaveTextContent(
        'Your models declare no outputs, so there is no outcome to pick here.',
      );
    });

    it('keeps a model the user unticked unticked after finding more', async () => {
      const user = userEvent.setup();
      renderWithProviders(<GuidedModelSetup />, {
        initialEntries: [settledEntry],
        apolloMocks: [regionsMock],
      });
      await user.click(screen.getByRole('button', { name: /Rain flow/ }));
      await writeGoal(user);
      await user.click(screen.getByRole('button', { name: 'Find more models (optional)' }));
      await screen.findByText('2. Review suggestions');
      expect(screen.getByRole('button', { name: /Rain flow/ })).toHaveAttribute(
        'aria-pressed',
        'false',
      );
    });

    it('says when the suggestions add no other model', async () => {
      const user = userEvent.setup();
      recommendProblemStatement.mockResolvedValue({
        status: 'ok',
        results: {
          svo: [],
          model_configuration: [{ id: 'flow-1', label: 'Rain flow', description: '' }],
        },
      });
      renderWithProviders(<GuidedModelSetup />, {
        initialEntries: [settledEntry],
        apolloMocks: [regionsMock],
      });
      await writeGoal(user);
      await user.click(screen.getByRole('button', { name: 'Find more models (optional)' }));
      expect(await screen.findByText('No other models suggested.')).toBeInTheDocument();
    });

    it('lets a close match be added to the selection', async () => {
      const user = userEvent.setup();
      renderWithProviders(<GuidedModelSetup />, {
        initialEntries: [entry],
        apolloMocks: [regionsMock],
      });
      await user.click(screen.getByRole('button', { name: /Wet flow/ }));
      expect(screen.getByRole('button', { name: /Wet flow/ })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
    });
  });

  it('treats a model picked before the page opened as settled too', () => {
    renderWithProviders(<GuidedModelSetup />, {
      initialEntries: ['/modeling/problem-statements/start?modelId=model-1'],
      apolloMocks: [{ request: { query: LIST_TOP_REGIONS }, result: { data: { region: [] } } }],
    });
    expect(screen.getByTestId('models-settled-note')).toHaveTextContent(
      'You started with a model already chosen. Finding more models is optional.',
    );
    expect(screen.getByRole('button', { name: /confirm and start setup/i })).toBeDisabled();
  });
});
