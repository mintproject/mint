import userEvent from '@testing-library/user-event';
import { screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useLocation } from 'react-router-dom';

import { DatasetCompatibilityPanel } from '../DatasetCompatibilityPanel';
import { useGetModelTreeWithRegionsQuery } from '@/graphql/generated/modeling';
import type { DatasetDiscoveryResult } from '@/lib/datasets/types';
import { makeRetiredConfigurationsMock } from '@/test/utils/apollo-mocks';
import { renderWithProviders } from '@/test/utils/render';

const configurationId = 'https://w3id.org/okn/i/mint/modflow_2005_BartonSprings_drought';

vi.mock('@/graphql/generated/modeling', () => ({
  extractModelIO: vi.fn(() => ({
    inputs: [
      {
        id: 'input-1',
        name: 'Groundwater head',
        variableIds: ['groundwater__hydraulic_head'],
        variableLabels: [],
        optional: false,
      },
    ],
    outputs: [],
    producesVariableIds: [],
  })),
  useGetModelTreeWithRegionsQuery: vi.fn(() => ({
    data: {
      modelcatalog_software: [
        {
          id: 'modflow',
          label: 'MODFLOW',
          versions: [
            {
              id: '2005',
              label: '2005',
              configurations: [
                {
                  id: configurationId,
                  label: 'Barton Springs drought setup',
                  regions: [],
                  inputs: [],
                  outputs: [],
                  child_configurations: [],
                },
              ],
            },
          ],
        },
      ],
    },
    loading: false,
    error: undefined,
  })),
}));

const dataset: DatasetDiscoveryResult = {
  id: 'dataset-1',
  name: 'Barton Springs dataset',
  region: 'Texas',
  variables: ['groundwater__hydraulic_head'],
  datatype: 'NetCDF',
  time_period: null,
  description: 'A test dataset.',
  version: '1',
  limitations: '',
  source: { name: 'Test source', url: '', type: 'test' },
  resources: [],
};

function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="location">
      {location.pathname}
      {location.search}
    </output>
  );
}

describe('DatasetCompatibilityPanel', () => {
  it('uses the configuration slug when opening a model', async () => {
    const user = userEvent.setup();

    renderWithProviders(
      <>
        <DatasetCompatibilityPanel dataset={dataset} open onClose={vi.fn()} />
        <LocationProbe />
      </>,
    );

    await user.click(screen.getByRole('button', { name: 'View model' }));

    expect(screen.getByTestId('location')).toHaveTextContent(
      '/modelconfigurations/modflow_2005_BartonSprings_drought',
    );
  });

  it('opens guided model setup with the model and dataset context', async () => {
    const user = userEvent.setup();

    renderWithProviders(
      <>
        <DatasetCompatibilityPanel dataset={dataset} open onClose={vi.fn()} />
        <LocationProbe />
      </>,
    );

    await user.click(screen.getByRole('button', { name: 'Start model setup' }));

    expect(screen.getByTestId('location')).toHaveTextContent(
      `/modeling/problem-statements/start?modelId=${encodeURIComponent(configurationId)}&datasetId=dataset-1`,
    );
  });

  it('shows the software version under the name', () => {
    renderWithProviders(<DatasetCompatibilityPanel dataset={dataset} open onClose={vi.fn()} />);

    expect(screen.getByText('MODFLOW · 2005')).toBeInTheDocument();
  });

  describe('with a retired configuration', () => {
    const configuration = (id: string, label: string) => ({
      id,
      label,
      regions: [],
      inputs: [],
      outputs: [],
      child_configurations: [],
    });
    const tree = {
      modelcatalog_software: [
        {
          id: 'modflow',
          label: 'MODFLOW',
          versions: [
            {
              id: '2005',
              label: '2005',
              configurations: [
                configuration(configurationId, 'Current setup'),
                configuration('old-setup', 'Superseded setup'),
              ],
            },
          ],
        },
      ],
    };
    const original = vi.mocked(useGetModelTreeWithRegionsQuery).getMockImplementation();

    afterEach(() => {
      if (original) vi.mocked(useGetModelTreeWithRegionsQuery).mockImplementation(original);
    });

    it('does not list it', async () => {
      vi.mocked(useGetModelTreeWithRegionsQuery).mockReturnValue({
        data: tree,
        loading: false,
        error: undefined,
      } as unknown as ReturnType<typeof useGetModelTreeWithRegionsQuery>);

      renderWithProviders(<DatasetCompatibilityPanel dataset={dataset} open onClose={vi.fn()} />, {
        apolloMocks: [
          makeRetiredConfigurationsMock([{ id: 'old-setup', valid_until: '2020-01-01' }]),
        ],
      });

      expect(await screen.findByText('Current setup')).toBeInTheDocument();
      await waitFor(() => expect(screen.queryByText('Superseded setup')).not.toBeInTheDocument());
    });
  });
});
