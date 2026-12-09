import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import type { MockedResponse } from '@apollo/client/testing';
import userEvent from '@testing-library/user-event';
import { renderWithProviders, screen, waitFor, within } from '@/test/utils/render';
import { server } from '@/test/msw/server';
import { setMintConfig } from '@/test/utils/mint-config';
import { clearFlowAvailabilityCache, fetchFlowAvailability } from '@/lib/flow-availability';
import {
  GetModelTreeWithRegionsDocument,
  SetThreadModelsDocument,
  type Thread,
} from '@/graphql/generated/modeling';
import { ModelOutcomeAdapterInferenceDocument, ModelsStep } from '../ModelsStep';

const toastSpy = vi.fn();
vi.mock('@/components/ui/use-toast', () => ({
  useToast: () => ({ toast: toastSpy }),
}));

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    __typename: 'thread',
    id: 't1',
    name: 'Flood extent',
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

function cfg(
  id: string,
  label: string,
  outVarId: string,
  outVarLabel: string,
  format?: string,
  inputVarId = 'sv-precip',
  inputVarLabel = inputVarId,
) {
  return {
    id,
    label,
    regions: [],
    inputs: [
      {
        configuration_id: id,
        input_id: `${id}-in`,
        is_optional: false,
        input: {
          id: `${id}-in`,
          label: 'precipitation',
          has_format: null,
          presentations: [
            {
              dataset_specification_id: `${id}-in`,
              presentation_id: `${id}-vp`,
              presentation: {
                id: `${id}-vp`,
                standard_variable: { id: inputVarId, label: inputVarLabel },
              },
            },
          ],
        },
      },
    ],
    outputs: [
      {
        configuration_id: id,
        output_id: `${id}-out`,
        output: {
          id: `${id}-out`,
          label: outVarLabel,
          has_format: format ?? null,
          presentations: outVarId
            ? [
                {
                  dataset_specification_id: `${id}-out`,
                  presentation_id: `${id}-ovp`,
                  presentation: {
                    id: `${id}-ovp`,
                    standard_variable: { id: outVarId, label: outVarLabel },
                  },
                },
              ]
            : [],
        },
      },
    ],
    child_configurations: [],
  };
}

const treeMock: MockedResponse = {
  request: { query: GetModelTreeWithRegionsDocument },
  result: {
    data: {
      modelcatalog_software: [
        {
          id: 'sw1',
          label: 'PIHM',
          versions: [
            {
              id: 'v1',
              label: 'v4',
              configurations: [
                cfg('cfgA', 'PIHM Flood A', 'sv-flood', 'flood extent'),
                cfg('cfgB', 'Crop Model B', 'sv-crop', 'crop production'),
              ],
            },
          ],
        },
      ],
    },
  },
};

const dfcTreeMock: MockedResponse = {
  request: { query: GetModelTreeWithRegionsDocument },
  result: {
    data: {
      modelcatalog_software: [
        {
          id: 'sw1',
          label: 'MODFLOW',
          versions: [
            {
              id: 'v1',
              label: '6',
              configurations: [
                cfg(
                  'modflow-cbc',
                  'Modflow6 Changes to Well Files',
                  '',
                  'MODFLOW 6 cell-by-cell budget',
                  'cbc-mf6',
                ),
                cfg('unrelated-format', 'Unrelated model', '', 'NetCDF output', 'netcdf'),
              ],
            },
          ],
        },
      ],
    },
  },
};

const dfcAdapterMock: MockedResponse = {
  request: { query: ModelOutcomeAdapterInferenceDocument },
  result: {
    data: {
      adapterTransforms: [
        {
          id: 'ts-flow-m3s-to-cfs',
          name: 'ts-flow-m3s-to-cfs',
          description: 'Convert spring flow units',
          contracts: [
            {
              id: 'c-flow-in',
              role: 'input',
              standard_variable_uri: 'https://w3id.org/okn/i/mint/spring__volume_flow_rate',
              format: 'm3s',
              unit: 'm3s',
            },
            {
              id: 'c-flow-out',
              role: 'output',
              standard_variable_uri: 'https://w3id.org/okn/i/mint/spring__volume_flow_rate',
              format: 'cfs',
              unit: 'cfs',
            },
          ],
        },
        {
          id: 'ts-modflow6-drain-gma-extract',
          name: 'modflow6-drain-gma-extract',
          description: 'Extract spring flow from MODFLOW CBC',
          contracts: [
            {
              id: 'c-mf6-in',
              role: 'input',
              standard_variable_uri: null,
              format: 'cbc-mf6',
              unit: null,
            },
            {
              id: 'c-mf6-out',
              role: 'output',
              standard_variable_uri: 'https://w3id.org/okn/i/mint/spring__volume_flow_rate',
              format: 'm3s',
              unit: 'm3s',
            },
          ],
        },
      ],
    },
  },
};

const emptyAdapterMock: MockedResponse = {
  request: { query: ModelOutcomeAdapterInferenceDocument },
  result: { data: { adapterTransforms: [] } },
};

const treeMocks = [treeMock, emptyAdapterMock];

describe('ModelsStep', () => {
  it('shows "all models" banner and produces chip when no indicator is set', async () => {
    renderWithProviders(
      <ModelsStep
        thread={makeThread()}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
        onBack={vi.fn()}
      />,
      { apolloMocks: treeMocks },
    );
    expect(await screen.findByText('PIHM Flood A')).toBeInTheDocument();
    expect(screen.getByText('Produces: flood extent')).toBeInTheDocument();
    expect(screen.getByTestId('filtered-by-banner')).toHaveTextContent(/all/i);
  });

  it('scrolls the catalog inside its own column instead of lengthening the page', async () => {
    renderWithProviders(
      <ModelsStep
        thread={makeThread()}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
        onBack={vi.fn()}
      />,
      { apolloMocks: treeMocks },
    );
    await screen.findByText('PIHM Flood A');
    expect(screen.getByTestId('build-catalog').className).toMatch(/overflow-y-auto/);
    expect(screen.getByTestId('build-workspace').className).toMatch(/lg:h-\[calc/);
  });

  it('filters model candidates by spatially available input data with an all-models fallback', async () => {
    server.use(
      http.get('*/api/3/action/package_search', () =>
        HttpResponse.json({
          success: true,
          result: {
            count: 1,
            results: [
              {
                name: 'precipitation-data',
                spatial: JSON.stringify({
                  type: 'Polygon',
                  coordinates: [
                    [
                      [-100, 30],
                      [-99, 30],
                      [-99, 31],
                      [-100, 31],
                      [-100, 30],
                    ],
                  ],
                }),
                temporal_coverage_start: '1900-01-01',
                temporal_coverage_end: '1901-01-01',
                resources: [{ id: 'precip-resource', mint_standard_variables: 'sv-precip' }],
              },
            ],
          },
        }),
      ),
    );
    const availabilityTreeMock: MockedResponse = {
      request: { query: GetModelTreeWithRegionsDocument },
      result: {
        data: {
          modelcatalog_software: [
            {
              id: 'sw1',
              label: 'PIHM',
              versions: [
                {
                  id: 'v1',
                  label: 'v4',
                  configurations: [
                    cfg(
                      'cfgA',
                      'PIHM Flood A',
                      'sv-flood',
                      'flood extent',
                      undefined,
                      'https://w3id.org/okn/i/mint/wmobley-standard-variable-precipitation',
                      'sv-precip',
                    ),
                    cfg(
                      'cfgB',
                      'PIHM Flood B',
                      'sv-flood',
                      'flood extent',
                      undefined,
                      'sv-temperature',
                    ),
                  ],
                },
              ],
            },
          ],
        },
      },
    };

    renderWithProviders(
      <ModelsStep
        thread={makeThread({ response_variable_id: 'sv-flood' })}
        regionGeometry={[
          {
            type: 'Polygon',
            coordinates: [
              [
                [-100, 30],
                [-99, 30],
                [-99, 31],
                [-100, 31],
                [-100, 30],
              ],
            ],
          },
        ]}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
        onBack={vi.fn()}
      />,
      { apolloMocks: [availabilityTreeMock, emptyAdapterMock] },
    );

    expect(await screen.findByText('PIHM Flood A')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('PIHM Flood B')).not.toBeInTheDocument());
    expect(screen.getByText(/usable input data for this spatial scope/i)).toBeInTheDocument();
    expect(screen.queryByText(/spatial and time scope/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show all model candidates' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Show all model candidates' }));
    expect(await screen.findByText('PIHM Flood B')).toBeInTheDocument();
  });

  it('filters to models producing the indicator and shows the count', async () => {
    renderWithProviders(
      <ModelsStep
        thread={makeThread({ response_variable_id: 'sv-flood' })}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
        onBack={vi.fn()}
      />,
      { apolloMocks: treeMocks },
    );
    expect(await screen.findByText('PIHM Flood A')).toBeInTheDocument();
    expect(screen.queryByText('Crop Model B')).not.toBeInTheDocument();
    expect(screen.getByTestId('filtered-by-banner')).toHaveTextContent(/1 of 2/i);
  });

  it('includes a MODFLOW model whose format-only output reaches the selected spring outcome', async () => {
    renderWithProviders(
      <ModelsStep
        thread={makeThread({
          response_variable_id: 'https://w3id.org/okn/i/mint/spring__volume_flow_rate',
          response_variable: {
            __typename: 'modelcatalog_standard_variable',
            id: 'https://w3id.org/okn/i/mint/spring__volume_flow_rate',
            label: 'spring__volume_flow_rate',
          },
        })}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
        onBack={vi.fn()}
      />,
      { apolloMocks: [dfcTreeMock, dfcAdapterMock] },
    );
    expect(await screen.findByText('Modflow6 Changes to Well Files')).toBeInTheDocument();
    expect(screen.queryByText('Unrelated model')).not.toBeInTheDocument();
    expect(screen.getByTestId('filtered-by-banner')).toHaveTextContent(/1 of 2/i);
  });

  it('warns when a selected model no longer produces the desired outcome', async () => {
    renderWithProviders(
      <ModelsStep
        thread={makeThread({
          response_variable_id: 'sv-flood',
          response_variable: {
            __typename: 'modelcatalog_standard_variable',
            id: 'sv-flood',
            label: 'flood extent',
          },
          thread_models: [
            {
              __typename: 'thread_model',
              id: 'tm-b',
              thread_id: 't1',
              modelcatalog_configuration_id: 'cfgB',
            },
          ],
        })}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
        onBack={vi.fn()}
      />,
      { apolloMocks: treeMocks },
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(/does not produce flood extent/i);
    expect(screen.getByRole('button', { name: /remove crop model b/i })).toBeInTheDocument();
    expect(screen.getByTestId('step-continue')).toBeDisabled();
  });

  it('gates the outcome alert Remove like the card while a run is moving', async () => {
    toastSpy.mockClear();
    renderWithProviders(
      <ModelsStep
        thread={makeThread({
          response_variable_id: 'sv-flood',
          response_variable: {
            __typename: 'modelcatalog_standard_variable',
            id: 'sv-flood',
            label: 'flood extent',
          },
          thread_models: [
            {
              __typename: 'thread_model',
              id: 'tm-b',
              thread_id: 't1',
              modelcatalog_configuration_id: 'cfgB',
            },
          ],
        })}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
        onBack={vi.fn()}
        execution={{ runActive: true }}
      />,
      { apolloMocks: treeMocks },
    );
    const button = await screen.findByRole('button', { name: 'Remove Crop Model B' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(button);
    expect(toastSpy).not.toHaveBeenCalled();
  });

  // ── An indicator that reaches nothing (monorepo#103) ──────────────────────
  //
  // The Variables step now offers producible indicators only, so an empty list
  // means a STORED value: a thread saved before that rule, or one whose model
  // lost its output. A bare "No models found." gives the user no way to act.

  it('names the indicator that empties the list, instead of "No models found."', async () => {
    renderWithProviders(
      <ModelsStep
        thread={makeThread({
          response_variable_id: 'https://w3id.org/okn/i/mint/DEAD_MOISTURE',
          response_variable: {
            __typename: 'modelcatalog_standard_variable',
            id: 'https://w3id.org/okn/i/mint/DEAD_MOISTURE',
            label: '100hr_dead_moisture',
          },
        })}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
        onBack={vi.fn()}
      />,
      { apolloMocks: treeMocks },
    );
    expect(await screen.findByText(/no model produces/i)).toHaveTextContent('100hr dead moisture');
    expect(screen.queryByText('No models found.')).not.toBeInTheDocument();
  });

  it('prints the indicator label, never its URI', async () => {
    renderWithProviders(
      <ModelsStep
        thread={makeThread({
          response_variable_id: 'https://w3id.org/okn/i/mint/DEAD_MOISTURE',
          response_variable: {
            __typename: 'modelcatalog_standard_variable',
            id: 'https://w3id.org/okn/i/mint/DEAD_MOISTURE',
            label: '100hr_dead_moisture',
          },
        })}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
        onBack={vi.fn()}
      />,
      { apolloMocks: treeMocks },
    );
    await screen.findByText(/no model produces/i);
    expect(screen.queryByText(/w3id\.org/)).not.toBeInTheDocument();
  });

  it('offers a way back to the Variables step when the indicator reaches nothing', async () => {
    const onEditIndicator = vi.fn();
    renderWithProviders(
      <ModelsStep
        thread={makeThread({ response_variable_id: 'sv-nothing' })}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
        onBack={vi.fn()}
        onEditIndicator={onEditIndicator}
      />,
      { apolloMocks: treeMocks },
    );
    await userEvent.click(
      await screen.findByRole('button', { name: /choose a different indicator/i }),
    );
    expect(onEditIndicator).toHaveBeenCalled();
  });

  // A search that matches nothing is a different fault and keeps its own words.
  it('still reports an empty search separately from an empty indicator', async () => {
    renderWithProviders(
      <ModelsStep
        thread={makeThread({ response_variable_id: 'sv-flood' })}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
        onBack={vi.fn()}
      />,
      { apolloMocks: treeMocks },
    );
    await screen.findByText('PIHM Flood A');
    await userEvent.type(screen.getByPlaceholderText(/filter models/i), 'zzzz');
    expect(await screen.findByText('No models match your search.')).toBeInTheDocument();
  });

  it('gates Continue on >=1 model in the run, and cards carry Add or Remove, never a checkbox', async () => {
    const { unmount } = renderWithProviders(
      <ModelsStep
        thread={makeThread()}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
        onBack={vi.fn()}
      />,
      { apolloMocks: treeMocks },
    );
    await screen.findByText('PIHM Flood A');
    expect(screen.getByTestId('step-continue')).toBeDisabled();
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Add PIHM Flood A to the run' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /^Remove PIHM Flood A/ })).toBeNull();
    unmount();

    renderWithProviders(
      <ModelsStep
        thread={makeThread({
          thread_models: [
            {
              __typename: 'thread_model',
              id: 'tm-a',
              thread_id: 't1',
              modelcatalog_configuration_id: 'cfgA',
            },
          ],
        })}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
        onBack={vi.fn()}
      />,
      { apolloMocks: treeMocks },
    );
    await screen.findByText('PIHM Flood A');
    await waitFor(() => expect(screen.getByTestId('step-continue')).toBeEnabled());
    const card = screen.getByTestId('model-card-cfgA');
    expect(card).toHaveTextContent('On the map, in the run');
    expect(screen.getByRole('button', { name: 'Remove PIHM Flood A from the run' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Add PIHM Flood A to the run' })).toBeNull();
    expect(screen.getByText(/1 in the run/)).toBeInTheDocument();
  });

  // ── Saving the selection (monorepo#107) ────────────────────────────────────
  //
  // The four tables that reference thread_model.id are ON DELETE RESTRICT, so
  // the step must never delete a row it means to keep. These assert the
  // outgoing mutation variables, not the component's internal state.

  describe('saving', () => {
    beforeEach(() => toastSpy.mockClear());

    function threadWithModels() {
      return makeThread({
        thread_models: [
          {
            __typename: 'thread_model',
            id: 'tm-a',
            thread_id: 't1',
            modelcatalog_configuration_id: 'cfgA',
          },
          {
            __typename: 'thread_model',
            id: 'tm-b',
            thread_id: 't1',
            modelcatalog_configuration_id: 'cfgB',
          },
        ],
      });
    }

    function saveMock(sent: Record<string, unknown>[]): MockedResponse {
      return {
        request: { query: SetThreadModelsDocument },
        maxUsageCount: Number.MAX_SAFE_INTEGER,
        variableMatcher: (vars) => {
          sent.push(vars);
          return true;
        },
        result: {
          data: {
            delete_thread_model_execution_summary: { affected_rows: 0 },
            delete_thread_model_execution: { affected_rows: 0 },
            delete_thread_model_io: { affected_rows: 0 },
            delete_thread_model_parameter: { affected_rows: 0 },
            delete_thread_model: { affected_rows: 1 },
            insert_thread_model: { returning: [] },
            insert_thread_provenance_one: { thread_id: 't1' },
          },
        },
      };
    }

    it('Continue writes nothing and only moves on', async () => {
      const sent: Record<string, unknown>[] = [];
      const onContinue = vi.fn();
      renderWithProviders(
        <ModelsStep
          thread={threadWithModels()}
          onUpdated={vi.fn()}
          onContinue={onContinue}
          onBack={vi.fn()}
        />,
        { apolloMocks: [treeMock, saveMock(sent)] },
      );
      await screen.findByText('PIHM Flood A');
      await userEvent.click(screen.getByTestId('step-continue'));

      await waitFor(() => expect(onContinue).toHaveBeenCalled());
      expect(sent).toEqual([]);
    });

    it('Remove deletes only that row and re-inserts nothing', async () => {
      const sent: Record<string, unknown>[] = [];
      renderWithProviders(
        <ModelsStep
          thread={threadWithModels()}
          onUpdated={vi.fn()}
          onContinue={vi.fn()}
          onBack={vi.fn()}
        />,
        { apolloMocks: [treeMock, saveMock(sent)] },
      );
      await screen.findByText('Crop Model B');
      await userEvent.click(
        within(screen.getByTestId('model-card-cfgB')).getByRole('button', {
          name: 'Remove Crop Model B from the run',
        }),
      );

      await waitFor(() => expect(sent).toHaveLength(1));
      expect(sent[0]).toMatchObject({ removedIds: ['tm-b'], models: [] });
    });

    it('Add inserts only the new row and deletes nothing', async () => {
      const sent: Record<string, unknown>[] = [];
      const onUpdated = vi.fn();
      const thread = makeThread({
        thread_models: [
          {
            __typename: 'thread_model',
            id: 'tm-a',
            thread_id: 't1',
            modelcatalog_configuration_id: 'cfgA',
          },
        ],
      });
      renderWithProviders(
        <ModelsStep thread={thread} onUpdated={onUpdated} onContinue={vi.fn()} onBack={vi.fn()} />,
        { apolloMocks: [treeMock, saveMock(sent)] },
      );
      await screen.findByText('Crop Model B');
      await userEvent.click(screen.getByRole('button', { name: 'Add Crop Model B to the run' }));

      await waitFor(() => expect(sent).toHaveLength(1));
      expect(sent[0]).toMatchObject({
        removedIds: [],
        models: [{ thread_id: 't1', modelcatalog_configuration_id: 'cfgB' }],
      });
      await waitFor(() => expect(onUpdated).toHaveBeenCalled());
    });

    it('reports a rejected Add instead of failing silently', async () => {
      const failing: MockedResponse = {
        request: { query: SetThreadModelsDocument },
        variableMatcher: () => true,
        error: new Error('Foreign key violation'),
      };
      renderWithProviders(
        <ModelsStep
          thread={makeThread()}
          onUpdated={vi.fn()}
          onContinue={vi.fn()}
          onBack={vi.fn()}
        />,
        { apolloMocks: [treeMock, failing] },
      );
      await screen.findByText('Crop Model B');
      await userEvent.click(screen.getByRole('button', { name: 'Add Crop Model B to the run' }));

      await waitFor(() =>
        expect(toastSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            title: 'The model could not be added',
            variant: 'destructive',
          }),
        ),
      );
    });
  });

  // ── Flows the user may not run ─────────────────────────────────────────────

  describe('flow availability', () => {
    const flowTreeMock: MockedResponse = {
      request: { query: GetModelTreeWithRegionsDocument },
      result: {
        data: {
          modelcatalog_software: [
            {
              id: 'sw1',
              label: 'PIHM',
              versions: [
                {
                  id: 'v1',
                  label: 'v4',
                  configurations: [
                    cfg('cfgA', 'PIHM Flood A', 'sv-flood', 'flood extent'),
                    {
                      ...cfg('flowX', 'Dictionary flow', 'sv-dict', 'dictionary'),
                      flow: {
                        __typename: 'modelcatalog_configuration_flow',
                        configuration_id: 'flowX',
                      },
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    };
    const render = () =>
      renderWithProviders(
        <ModelsStep
          thread={makeThread()}
          onUpdated={vi.fn()}
          onContinue={vi.fn()}
          onBack={vi.fn()}
        />,
        { apolloMocks: [flowTreeMock, emptyAdapterMock] },
      );
    const answer = (body: unknown, ok = true) =>
      vi.fn(async () => ({ ok, status: ok ? 200 : 503, json: async () => body }));

    beforeEach(() => {
      clearFlowAvailabilityCache();
      setMintConfig({ MODEL_CATALOG_API: 'http://catalog/v2.0.0' });
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      delete (window as { __MINT_CONFIG__?: unknown }).__MINT_CONFIG__;
    });

    it('greys an unavailable flow with the reason and does not let it be added', async () => {
      const fetchMock = answer({
        flow_id: 'flowX',
        available: false,
        steps: [{ position: 1, runnable: false, reason: 'not_approved' }],
      });
      vi.stubGlobal('fetch', fetchMock);
      render();
      expect(
        await screen.findByText('A piece of this flow is not approved for your account.'),
      ).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Add Dictionary flow to the run' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Add PIHM Flood A to the run' })).toBeEnabled();
      // One request, for the flow only, as the signed-in user.
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(
        'http://catalog/v2.0.0/flows/flowX/availability',
        expect.objectContaining({
          headers: { Authorization: 'Bearer mock-access-token' },
        }),
      );
    });

    it('says a piece was deleted when the adapter reports it missing', async () => {
      vi.stubGlobal(
        'fetch',
        answer({
          flow_id: 'flowX',
          available: false,
          steps: [{ position: 1, runnable: false, reason: 'piece_missing' }],
        }),
      );
      render();
      expect(await screen.findByText('A piece of this flow was deleted.')).toBeInTheDocument();
    });

    it('leaves the flow addable when the check fails', async () => {
      const fetchMock = answer({}, false);
      vi.stubGlobal('fetch', fetchMock);
      render();
      await screen.findByText('Dictionary flow');
      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      expect(screen.getByRole('button', { name: 'Add Dictionary flow to the run' })).toBeEnabled();
      expect(screen.queryByTestId('flow-unavailable')).not.toBeInTheDocument();
    });

    it('asks nothing for a user who is not signed in', async () => {
      const fetchMock = answer({});
      vi.stubGlobal('fetch', fetchMock);
      expect(await fetchFlowAvailability('flowX', null)).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('makes no availability request when no configuration is a flow', async () => {
      const fetchMock = answer({});
      vi.stubGlobal('fetch', fetchMock);
      renderWithProviders(
        <ModelsStep
          thread={makeThread()}
          onUpdated={vi.fn()}
          onContinue={vi.fn()}
          onBack={vi.fn()}
        />,
        { apolloMocks: treeMocks },
      );
      await screen.findByText('PIHM Flood A');
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
  describe('thread graph', () => {
    beforeEach(() => setMintConfig({ ENSEMBLE_MANAGER_API: 'http://em.test/v1' }));
    afterEach(() => {
      delete (window as { __MINT_CONFIG__?: unknown }).__MINT_CONFIG__;
    });

    const savedThread = () =>
      makeThread({
        thread_models: [
          {
            __typename: 'thread_model',
            id: 'tm-a',
            thread_id: 't1',
            modelcatalog_configuration_id: 'cfgA',
          },
        ],
      });

    const threadModel = (id: string, configuration: string) => ({
      __typename: 'thread_model' as const,
      id,
      thread_id: 't1',
      modelcatalog_configuration_id: configuration,
    });

    it('draws the saved graph in the Run map, with the old Model map gone', async () => {
      server.use(
        http.get('http://em.test/v1/threads/t1/graph', () =>
          HttpResponse.json({
            graph: { nodes: [{ key: '1', model_id: 'cfgA' }], links: [] },
          }),
        ),
      );
      renderWithProviders(
        <ModelsStep
          thread={savedThread()}
          onUpdated={vi.fn()}
          onContinue={vi.fn()}
          onBack={vi.fn()}
        />,
        { apolloMocks: treeMocks },
      );
      const section = await screen.findByTestId('thread-graph');
      expect(section).toHaveTextContent('Run map');
      expect(section).toHaveTextContent('PIHM Flood A');
      expect(screen.queryByTestId('model-map')).not.toBeInTheDocument();
    });

    it('reports the editor graph upward, so the page follows its saves', async () => {
      const graph = { nodes: [{ key: 'n1', model_id: 'cfgA', kind: 'model' }], links: [] };
      server.use(
        http.get('http://em.test/v1/threads/t1/graph', () => HttpResponse.json({ graph })),
      );
      const onGraphChange = vi.fn();
      renderWithProviders(
        <ModelsStep
          thread={savedThread()}
          onUpdated={vi.fn()}
          onContinue={vi.fn()}
          onBack={vi.fn()}
          onGraphChange={onGraphChange}
        />,
        { apolloMocks: treeMocks },
      );
      await screen.findByTestId('thread-graph');
      await waitFor(() =>
        expect(onGraphChange).toHaveBeenLastCalledWith(expect.objectContaining(graph)),
      );
    });

    it('puts every selected model in the run when the thread has no graph yet', async () => {
      server.use(
        http.get('http://em.test/v1/threads/t1/graph', () => HttpResponse.json({ graph: null })),
      );
      renderWithProviders(
        <ModelsStep
          thread={makeThread({
            thread_models: [threadModel('tm-a', 'cfgA'), threadModel('tm-b', 'cfgB')],
          })}
          onUpdated={vi.fn()}
          onContinue={vi.fn()}
          onBack={vi.fn()}
        />,
        { apolloMocks: [treeMock, emptyAdapterMock] },
      );
      expect(await screen.findByTestId('run-map-node-n1')).toHaveAttribute('data-in-run', 'true');
      expect(screen.getByTestId('run-map-node-n2')).toHaveAttribute('data-in-run', 'true');
      expect(screen.getAllByTestId(/^run-map-node-/)).toHaveLength(2);
      expect(screen.queryByTestId('run-map-repair')).not.toBeInTheDocument();
    });

    it('shows the empty map when the thread has no models and no graph', async () => {
      server.use(
        http.get('http://em.test/v1/threads/t1/graph', () => HttpResponse.json({ graph: null })),
      );
      renderWithProviders(
        <ModelsStep
          thread={makeThread()}
          onUpdated={vi.fn()}
          onContinue={vi.fn()}
          onBack={vi.fn()}
        />,
        { apolloMocks: treeMocks },
      );
      await screen.findByText('PIHM Flood A');
      expect(await screen.findByTestId('run-map-empty')).toHaveTextContent(
        'Add a model from the list to start.',
      );
    });

    it('opens a node’s contracts on click and hints at the adapter stages to the outcome', async () => {
      server.use(
        http.get('http://em.test/v1/threads/t1/graph', () =>
          HttpResponse.json({
            graph: { nodes: [{ key: '1', model_id: 'other-model', kind: 'flow' }], links: [] },
          }),
        ),
      );
      renderWithProviders(
        <ModelsStep
          thread={makeThread({
            response_variable_id: 'https://w3id.org/okn/i/mint/spring__volume_flow_rate',
            response_variable: {
              __typename: 'modelcatalog_standard_variable',
              id: 'https://w3id.org/okn/i/mint/spring__volume_flow_rate',
              label: 'spring__volume_flow_rate',
            },
            thread_models: [threadModel('tm-cbc', 'modflow-cbc')],
          })}
          onUpdated={vi.fn()}
          onContinue={vi.fn()}
          onBack={vi.fn()}
        />,
        { apolloMocks: [dfcTreeMock, dfcAdapterMock] },
      );
      expect(await screen.findByTestId('run-map-hint-m:modflow-cbc')).toHaveTextContent(
        'modflow6-drain-gma-extract',
      );
      expect(screen.getByTestId('run-map-outcome')).toBeInTheDocument();
      await userEvent.click(screen.getByTestId('run-map-select-m:modflow-cbc'));
      const details = screen.getByTestId('run-map-details');
      expect(details).toHaveTextContent('Needs');
      await userEvent.click(screen.getByRole('button', { name: 'Show variable ids' }));
      expect(details).toHaveTextContent('MODFLOW 6 CBC output');
    });

    it('shows a flow with a pausing step as outside the run graph, with the reason', async () => {
      server.use(
        http.get('http://em.test/v1/threads/t1/graph', () =>
          HttpResponse.json({
            graph: { nodes: [{ key: '1', model_id: 'other-model', kind: 'flow' }], links: [] },
          }),
        ),
      );
      const pausingTree: MockedResponse = {
        request: { query: GetModelTreeWithRegionsDocument },
        result: {
          data: {
            modelcatalog_software: [
              {
                id: 'sw1',
                label: 'Flows',
                versions: [
                  {
                    id: 'v1',
                    label: '1',
                    configurations: [
                      {
                        ...cfg('flowP', 'Formulation', 'sv-lexicon', 'lexicon'),
                        flow: {
                          __typename: 'modelcatalog_configuration_flow',
                          configuration_id: 'flowP',
                          thread_bindings_json: null,
                          steps: [{ pause_after: false }, { pause_after: true }],
                        },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      };
      renderWithProviders(
        <ModelsStep
          thread={makeThread({ thread_models: [threadModel('tm-p', 'flowP')] })}
          onUpdated={vi.fn()}
          onContinue={vi.fn()}
          onBack={vi.fn()}
        />,
        { apolloMocks: [pausingTree, emptyAdapterMock] },
      );
      expect(await screen.findByTestId('run-map-ineligible-flowP')).toHaveTextContent(
        'Formulation: pauses for review; a run graph cannot take it',
      );
      expect(screen.queryByRole('button', { name: 'Add Formulation to run' })).toBeNull();
    });

    describe('on a saved graph', () => {
      const savedGraph = {
        nodes: [
          { key: 'n1', model_id: 'cfgA', kind: 'flow' },
          { key: 'n2', model_id: 'cfgB', kind: 'flow' },
        ],
        links: [{ from: { node: 'n1', output: 0 }, to: { node: 'n2', input: 'in-1' } }],
        edits: [],
        updated_at: '2026-12-03T10:00:00Z',
      };
      const saveResult = (returning: unknown[] = []) => ({
        data: {
          delete_thread_model_execution_summary: { affected_rows: 0 },
          delete_thread_model_execution: { affected_rows: 0 },
          delete_thread_model_io: { affected_rows: 0 },
          delete_thread_model_parameter: { affected_rows: 0 },
          delete_thread_model: { affected_rows: 1 },
          insert_thread_model: { returning },
          insert_thread_provenance_one: { thread_id: 't1' },
        },
      });

      function setup(
        order: string[],
        options: {
          graph?: unknown;
          threadModels?: string[];
          tree?: MockedResponse;
          returning?: unknown[];
        } = {},
      ) {
        const puts: Record<string, unknown>[] = [];
        const graph = 'graph' in options ? options.graph : savedGraph;
        server.use(
          http.get('http://em.test/v1/threads/t1/graph', () => HttpResponse.json({ graph })),
          http.put('http://em.test/v1/threads/t1/graph', async ({ request }) => {
            puts.push((await request.json()) as Record<string, unknown>);
            order.push('graph');
            return HttpResponse.json({ graph: savedGraph });
          }),
        );
        const sent: Record<string, unknown>[] = [];
        const save: MockedResponse = {
          request: { query: SetThreadModelsDocument },
          maxUsageCount: Number.MAX_SAFE_INTEGER,
          variableMatcher: (vars) => {
            sent.push(vars);
            order.push('models');
            return true;
          },
          result: saveResult(options.returning),
        };
        const onContinue = vi.fn();
        const ids = options.threadModels ?? ['cfgA', 'cfgB'];
        renderWithProviders(
          <ModelsStep
            thread={makeThread({
              thread_models: ids.map((id) => threadModel(`tm-${id}`, id)),
            })}
            onUpdated={vi.fn()}
            onContinue={onContinue}
            onBack={vi.fn()}
          />,
          { apolloMocks: [options.tree ?? treeMock, emptyAdapterMock, save] },
        );
        return { puts, sent, onContinue };
      }

      it('Remove confirms what goes, saves the graph without the node, then the thread models', async () => {
        const order: string[] = [];
        const { puts, sent } = setup(order);
        await screen.findByTestId('run-map-node-n2');
        await userEvent.click(
          within(screen.getByTestId('model-card-cfgB')).getByRole('button', {
            name: 'Remove Crop Model B from the run',
          }),
        );

        const dialog = await screen.findByRole('dialog');
        expect(dialog).toHaveTextContent('Remove Crop Model B?');
        expect(dialog).toHaveTextContent('1 link goes with it');
        expect(puts).toHaveLength(0);
        expect(sent).toHaveLength(0);

        await userEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
        await waitFor(() => expect(sent).toHaveLength(1));
        expect(order).toEqual(['graph', 'models']);
        expect(puts[0]).toEqual({
          nodes: [{ key: 'n1', model_id: 'cfgA', kind: 'flow' }],
          links: [],
          edits: [],
          base_updated_at: '2026-12-03T10:00:00Z',
        });
        expect(sent[0]).toMatchObject({ removedIds: ['tm-cfgB'] });
      });

      it('changes nothing when the Remove confirmation is cancelled', async () => {
        const order: string[] = [];
        setup(order);
        await screen.findByTestId('run-map-node-n2');
        await userEvent.click(
          within(screen.getByTestId('model-card-cfgB')).getByRole('button', {
            name: 'Remove Crop Model B from the run',
          }),
        );
        await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
        expect(order).toEqual([]);
      });

      it('Add inserts the row, then puts the node into the graph', async () => {
        const order: string[] = [];
        const { puts, sent } = setup(order, {
          threadModels: ['cfgA'],
          returning: [{ id: 'tm-new' }],
        });
        await screen.findByTestId('run-map-node-n1');
        await userEvent.click(screen.getByRole('button', { name: 'Add Crop Model B to the run' }));
        await waitFor(() => expect(puts).toHaveLength(1));
        expect(order).toEqual(['models', 'graph']);
        expect(sent[0]).toMatchObject({
          removedIds: [],
          models: [{ modelcatalog_configuration_id: 'cfgB' }],
        });
      });

      it('Continue writes nothing and shows no prune dialog, even with a node left behind', async () => {
        const order: string[] = [];
        const { onContinue } = setup(order, { threadModels: ['cfgA'] });
        await screen.findByTestId('run-map-node-n1');
        await userEvent.click(screen.getByTestId('step-continue'));
        expect(onContinue).toHaveBeenCalled();
        expect(order).toEqual([]);
        expect(screen.queryByRole('dialog')).toBeNull();
      });

      it('shows a second plain model’s reason in place of its button', async () => {
        const order: string[] = [];
        setup(order, {
          graph: { nodes: [{ key: 'n1', model_id: 'cfgA', kind: 'model' }], links: [] },
          threadModels: ['cfgA'],
        });
        await screen.findByTestId('run-map-node-n1');
        const card = screen.getByTestId('model-card-cfgB');
        await waitFor(() =>
          expect(within(card).getByTestId('model-card-reason')).toHaveTextContent(
            'a run graph takes one plain model',
          ),
        );
        expect(screen.queryByRole('button', { name: 'Add Crop Model B to the run' })).toBeNull();
      });

      it('keeps the Add button without a saved graph', async () => {
        const order: string[] = [];
        setup(order, { graph: null, threadModels: ['cfgA'] });
        await screen.findByTestId('run-map-node-n1');
        expect(screen.getByRole('button', { name: 'Add Crop Model B to the run' })).toBeEnabled();
        expect(screen.queryByTestId('model-card-reason')).toBeNull();
      });

      it('shows a pausing flow’s reason in place of its button on a graph sub-task', async () => {
        const flowOf = (id: string, steps: Array<{ pause_after: boolean }>) => ({
          ...cfg(id, id === 'flowP' ? 'Formulation' : 'Transcribe', `sv-${id}`, id),
          flow: {
            __typename: 'modelcatalog_configuration_flow',
            configuration_id: id,
            thread_bindings_json: null,
            steps,
          },
        });
        const tree: MockedResponse = {
          request: { query: GetModelTreeWithRegionsDocument },
          result: {
            data: {
              modelcatalog_software: [
                {
                  id: 'sw1',
                  label: 'Flows',
                  versions: [
                    {
                      id: 'v1',
                      label: '1',
                      configurations: [
                        flowOf('flowQ', [{ pause_after: false }]),
                        flowOf('flowP', [{ pause_after: true }]),
                      ],
                    },
                  ],
                },
              ],
            },
          },
        };
        const order: string[] = [];
        setup(order, {
          tree,
          graph: { nodes: [{ key: 'n1', model_id: 'flowQ', kind: 'flow' }], links: [] },
          threadModels: ['flowQ'],
        });
        await screen.findByTestId('run-map-node-n1');
        const card = screen.getByTestId('model-card-flowP');
        await waitFor(() =>
          expect(within(card).getByTestId('model-card-reason')).toHaveTextContent(
            'pauses for review; a run graph cannot take it',
          ),
        );
        expect(screen.queryByRole('button', { name: 'Add Formulation to the run' })).toBeNull();
      });
    });

    describe('fit lines', () => {
      it('says how a model would fit the map, and when it makes the outcome', async () => {
        const flowCfg = (id: string, label: string, out: string, inp: string) => ({
          ...cfg(id, label, out, `${out} label`, undefined, inp, `${inp} label`),
          flow: {
            __typename: 'modelcatalog_configuration_flow',
            configuration_id: id,
            thread_bindings_json: null,
            steps: [{ pause_after: false }],
          },
        });
        const tree: MockedResponse = {
          request: { query: GetModelTreeWithRegionsDocument },
          result: {
            data: {
              modelcatalog_software: [
                {
                  id: 'sw1',
                  label: 'Flows',
                  versions: [
                    {
                      id: 'v1',
                      label: '1',
                      configurations: [
                        flowCfg('prod', 'Producer', 'sv-x', 'sv-raw'),
                        flowCfg('cons', 'Consumer', 'sv-final', 'sv-x'),
                      ],
                    },
                  ],
                },
              ],
            },
          },
        };
        server.use(
          http.get('http://em.test/v1/threads/t1/graph', () => HttpResponse.json({ graph: null })),
        );
        renderWithProviders(
          <ModelsStep
            thread={makeThread({
              response_variable_id: 'sv-final',
              thread_models: [threadModel('tm-prod', 'prod')],
            })}
            onUpdated={vi.fn()}
            onContinue={vi.fn()}
            onBack={vi.fn()}
          />,
          { apolloMocks: [tree, emptyAdapterMock] },
        );
        const card = await screen.findByTestId('model-card-cons');
        expect(within(card).getByTestId('model-fit-line')).toHaveTextContent(
          'Can take precipitation from Producer',
        );
      });
    });
  });
});
