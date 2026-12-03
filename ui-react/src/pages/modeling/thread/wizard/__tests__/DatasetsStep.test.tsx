import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { renderWithProviders, screen } from '@/test/utils/render';
import type { Thread } from '@/graphql/generated/modeling';
import type { ModelEnsembleMap, ThreadModel } from '@/graphql/generated/execution';
import type { DataCatalogDataset } from '@/lib/data-catalog';
vi.mock('@/components/datasets/DatasetSpatialMap', () => ({
  DatasetSpatialMap: ({
    value,
    onChange,
  }: {
    value: { xmin: number; xmax: number; ymin: number; ymax: number } | null;
    onChange: (value: { xmin: number; xmax: number; ymin: number; ymax: number } | null) => void;
  }) => (
    <div data-testid="dataset-spatial-map">
      <button
        type="button"
        onClick={() => onChange(value ? null : { xmin: -101, xmax: -99, ymin: 29, ymax: 32 })}
      >
        {value ? 'Clear spatial filter' : 'Draw spatial filter'}
      </button>
    </div>
  ),
}));

import {
  DatasetsStep,
  archiveDateRange,
  assignmentsFromBindings,
  datasetOptionLabel,
  dateCoverage,
  matchesSelectedDatasetContext,
  matchesSpatialBox,
  sortModelInputs,
  splitByRegion,
  timelineTicks,
} from '../DatasetsStep';

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ result: 'success', datasets: [] }),
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    __typename: 'thread',
    id: 't1',
    name: 'Flood extent',
    task_id: 'task1',
    start_date: '2000-01-01',
    end_date: '2026-01-01',
    region_id: 'texas',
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

const models: Record<string, ThreadModel> = {
  cfgA: {
    id: 'cfgA',
    name: 'PIHM Flood A',
    input_files: [
      { id: 'inA', name: 'precipitation', variables: ['sv-precip'], isOptional: false },
    ],
    output_files: [],
    input_parameters: [],
  },
};

const twoInputModels: Record<string, ThreadModel> = {
  cfgA: {
    ...models.cfgA!,
    input_files: [
      { id: 'inA', name: 'precipitation', variables: ['sv-precip'], isOptional: false },
      { id: 'inB', name: 'temperature', variables: ['sv-temp'], isOptional: false },
    ],
  },
};

const ensembles: ModelEnsembleMap = { cfgA: { id: 'tm-1', bindings: {} } };

describe('dateCoverage', () => {
  const req = { start: new Date('2000-01-01'), end: new Date('2026-01-01') };
  it('returns "none" when no requested range is set', () => {
    expect(dateCoverage(null, { start: new Date('2010-01-01'), end: new Date('2012-01-01') })).toBe(
      'none',
    );
  });
  it('returns "full" when the dataset spans the whole window', () => {
    expect(dateCoverage(req, { start: new Date('1999-01-01'), end: new Date('2027-01-01') })).toBe(
      'full',
    );
  });
  it('returns "partial" when the dataset covers only part of the window', () => {
    expect(dateCoverage(req, { start: new Date('2010-01-01'), end: new Date('2012-01-01') })).toBe(
      'partial',
    );
  });
  it('returns "outside" when the dataset does not overlap the window', () => {
    expect(dateCoverage(req, { start: new Date('1990-01-01'), end: new Date('1999-12-31') })).toBe(
      'outside',
    );
  });
  it('returns "unknown" for missing or open-ended coverage', () => {
    expect(dateCoverage(req, null)).toBe('unknown');
    expect(dateCoverage(req, { start: new Date('2010-01-01'), end: null })).toBe('unknown');
  });
  it('treats coverage bounds as inclusive', () => {
    expect(dateCoverage(req, { start: new Date('2000-01-01'), end: new Date('2026-01-01') })).toBe(
      'full',
    );
  });
});

describe('archiveDateRange', () => {
  it('returns the common coverage across selected archives', () => {
    expect(
      archiveDateRange([
        { start_date: new Date('2000-01-01'), end_date: new Date('2015-01-01') },
        { start_date: new Date('2001-01-01'), end_date: new Date('2010-12-31') },
      ]),
    ).toEqual({ start: new Date('2001-01-01'), end: new Date('2010-12-31') });
  });

  it('does not infer a safe range from an archive with missing bounds', () => {
    expect(
      archiveDateRange([
        { start_date: new Date('2000-01-01'), end_date: new Date('2015-01-01') },
        { start_date: new Date('2001-01-01'), end_date: null },
      ]),
    ).toBeNull();
  });

  it('returns no range when selected archives do not overlap', () => {
    expect(
      archiveDateRange([
        { start_date: new Date('2000-01-01'), end_date: new Date('2001-01-01') },
        { start_date: new Date('2002-01-01'), end_date: new Date('2003-01-01') },
      ]),
    ).toBeNull();
  });
});

describe('timelineTicks', () => {
  const years = (domain: { start: number; end: number }) =>
    timelineTicks(domain).map((tick) => new Date(tick).getUTCFullYear());

  it('keeps long timelines readable while retaining the domain endpoints', () => {
    expect(years({ start: Date.UTC(1931, 0, 1), end: Date.UTC(2060, 0, 1) })).toEqual([
      1931, 1940, 1950, 1960, 1970, 1980, 1990, 2000, 2010, 2020, 2030, 2040, 2050, 2060,
    ]);
  });

  it('uses yearly ticks for short timelines', () => {
    expect(years({ start: Date.UTC(2000, 0, 1), end: Date.UTC(2005, 0, 1) })).toEqual([
      2000, 2001, 2002, 2003, 2004, 2005,
    ]);
  });

  it('aligns intermediate ticks for unaligned domains', () => {
    expect(years({ start: Date.UTC(2001, 0, 1), end: Date.UTC(2022, 0, 1) })).toEqual([
      2001, 2002, 2004, 2006, 2008, 2010, 2012, 2014, 2016, 2018, 2020, 2022,
    ]);
  });

  it('raises the interval when unaligned endpoints would exceed the label cap', () => {
    expect(years({ start: Date.UTC(2001, 0, 1), end: Date.UTC(2031, 0, 1) })).toEqual([
      2001, 2005, 2010, 2015, 2020, 2025, 2030, 2031,
    ]);
  });
});

describe('assignmentsFromBindings', () => {
  it('reads the dataset behind each bound dataslice', () => {
    const out = assignmentsFromBindings(
      { cfgA: { id: 'tm-1', bindings: { inA: ['slice-1'] } } },
      {
        'slice-1': {
          id: 'slice-1',
          name: 'Rainfall for thread',
          dataset: { id: 'ckan-precip', name: 'Rainfall' },
          selected_resources: 2,
          resources: [{ id: 'r1', name: 'a.tif', url: 'http://x/a.tif', selected: true }],
        },
      },
    );
    expect(out['cfgA']?.['inA']).toMatchObject({
      datasetId: 'ckan-precip',
      datasetName: 'Rainfall',
    });
    expect(out['cfgA']?.['inA']?.resources).toHaveLength(1);
  });

  it('ignores a parameter binding, which has no dataslice behind it', () => {
    const out = assignmentsFromBindings(
      { cfgA: { id: 'tm-1', bindings: { 'param-x': ['0.5'] } } },
      {},
    );
    expect(out['cfgA']).toBeUndefined();
  });
});

describe('sortModelInputs', () => {
  it('puts required inputs first and sorts each group alphabetically', () => {
    const inputs: ThreadModel['input_files'] = [
      { id: 'optional-z', name: 'Zeta', isOptional: true },
      { id: 'required-z', name: 'zeta', isOptional: false },
      { id: 'optional-a', name: 'alpha', isOptional: true },
      { id: 'required-a', name: 'Alpha', isOptional: false },
    ];

    expect(sortModelInputs(inputs).map((input) => input.id)).toEqual([
      'required-a',
      'required-z',
      'optional-a',
      'optional-z',
    ]);
  });

  it('does not mutate the model input array', () => {
    const inputs: ThreadModel['input_files'] = [
      { id: 'optional', name: 'Optional', isOptional: true },
      { id: 'required', name: 'Required', isOptional: false },
    ];

    sortModelInputs(inputs);

    expect(inputs.map((input) => input.id)).toEqual(['optional', 'required']);
  });
});

// ─── Region handling (issue #97) ──────────────────────────────────────────────

function dataset(
  id: string,
  region_match: DataCatalogDataset['region_match'],
  time_period: DataCatalogDataset['time_period'] = null,
  spatial_coverage?: DataCatalogDataset['spatial_coverage'],
): DataCatalogDataset {
  return {
    id,
    name: id,
    region: '',
    region_match,
    variables: [],
    datatype: 'csv',
    time_period,
    description: '',
    version: '',
    limitations: '',
    source: { name: '', url: '', type: '' },
    ...(spatial_coverage ? { spatial_coverage } : {}),
    resources: [],
  };
}

describe('splitByRegion', () => {
  it('keeps "no location" apart from "elsewhere": they are different claims', () => {
    const { inRegion, noLocation, outside } = splitByRegion([
      dataset('here', 'inside'),
      dataset('nowhere', 'unknown'),
      dataset('elsewhere', 'outside'),
    ]);
    expect(inRegion.map((d) => d.id)).toEqual(['here']);
    expect(noLocation.map((d) => d.id)).toEqual(['nowhere']);
    expect(outside.map((d) => d.id)).toEqual(['elsewhere']);
  });
});

describe('matchesSpatialBox', () => {
  const box = { xmin: -101, xmax: -99, ymin: 29, ymax: 32 };

  it('matches overlapping declared coverage', () => {
    expect(matchesSpatialBox({ spatial_coverage: { type: 'BoundingBox', value: box } }, box)).toBe(
      true,
    );
  });

  it('keeps datasets without a declared extent available', () => {
    expect(matchesSpatialBox({}, box)).toBe(true);
  });

  it('filters known non-overlapping coverage', () => {
    expect(
      matchesSpatialBox(
        {
          spatial_coverage: {
            type: 'BoundingBox',
            value: { xmin: -110, xmax: -109, ymin: 40, ymax: 41 },
          },
        },
        box,
      ),
    ).toBe(false);
  });
});

describe('matchesSelectedDatasetContext', () => {
  const selected = {
    datasetId: 'selected',
    datasetName: 'Selected dataset',
    timePeriod: {
      start_date: new Date('2000-01-01'),
      end_date: new Date('2010-01-01'),
    },
    spatialCoverage: {
      type: 'BoundingBox',
      value: { xmin: -101, xmax: -99, ymin: 29, ymax: 32 },
    },
  };

  it('keeps candidates that overlap in both space and time', () => {
    expect(
      matchesSelectedDatasetContext(
        dataset(
          'candidate',
          'inside',
          { start_date: new Date('2005-01-01'), end_date: new Date('2015-01-01') },
          { type: 'BoundingBox', value: { xmin: -100.5, xmax: -99.5, ymin: 30, ymax: 31 } },
        ),
        [selected],
      ),
    ).toBe(true);
  });

  it('filters candidates that are outside the selected dataset in space or time', () => {
    expect(
      matchesSelectedDatasetContext(
        dataset(
          'far-away',
          'inside',
          { start_date: new Date('2005-01-01'), end_date: new Date('2015-01-01') },
          { type: 'BoundingBox', value: { xmin: -110, xmax: -109, ymin: 40, ymax: 41 } },
        ),
        [selected],
      ),
    ).toBe(false);
    expect(
      matchesSelectedDatasetContext(
        dataset(
          'out-of-time',
          'inside',
          { start_date: new Date('2015-01-01'), end_date: new Date('2020-01-01') },
          selected.spatialCoverage,
        ),
        [selected],
      ),
    ).toBe(false);
  });

  it('keeps candidates when either dataset has unknown coverage', () => {
    expect(matchesSelectedDatasetContext(dataset('unknown', 'unknown'), [selected])).toBe(true);
    expect(
      matchesSelectedDatasetContext(
        dataset(
          'open-ended',
          'inside',
          { start_date: new Date('2005-01-01'), end_date: null },
          selected.spatialCoverage,
        ),
        [selected],
      ),
    ).toBe(true);
  });
});

describe('datasetOptionLabel', () => {
  const requested = { start: new Date('2000-01-01'), end: new Date('2026-01-01') };

  it('badges a dataset that declares no location', () => {
    expect(datasetOptionLabel(dataset('x', 'unknown'), null)).toContain('! no location');
  });

  it('badges a dataset that declares no dates, as the date rule already implied', () => {
    expect(datasetOptionLabel(dataset('x', 'inside'), requested)).toContain('! no dates');
  });

  it('says nothing about location for a dataset inside the region', () => {
    const label = datasetOptionLabel(
      dataset('x', 'inside', {
        start_date: new Date('1999-01-01'),
        end_date: new Date('2027-01-01'),
      }),
      requested,
    );
    expect(label).not.toContain('no location');
    expect(label).toContain('dates full');
  });
});

describe('DatasetsStep region filter', () => {
  /** Two annotated packages: one in the box, one far outside, one with no `spatial`. */
  const TEXAS_POLYGON = {
    type: 'Polygon',
    coordinates: [
      [
        [-106, 26],
        [-94, 26],
        [-94, 36],
        [-106, 36],
        [-106, 26],
      ],
    ],
  };

  function ckanPackage(name: string, spatial?: unknown) {
    return {
      id: `uuid-${name}`,
      name,
      title: name,
      ...(spatial ? { spatial: JSON.stringify(spatial) } : {}),
      resources: [{ id: `r-${name}`, format: 'csv', mint_standard_variables: 'sv-precip' }],
    };
  }

  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          result: {
            count: 3,
            results: [
              ckanPackage('austin-rain', TEXAS_POLYGON),
              ckanPackage('bethel-elevation', { type: 'Point', coordinates: [-161.7, 60.79] }),
              ckanPackage('gam-model-files'),
            ],
          },
        }),
      }),
    );
  });

  function renderStep() {
    return renderWithProviders(
      <DatasetsStep
        thread={makeThread()}
        models={models}
        ensembles={ensembles}
        persistedData={{}}
        regionGeometry={[TEXAS_POLYGON]}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
        onBack={vi.fn()}
      />,
    );
  }

  it('offers the in-region dataset and the one with no location, and badges the latter', async () => {
    renderStep();
    const picker = await screen.findByLabelText('Choose dataset');
    expect(picker).toHaveTextContent('austin-rain');
    expect(picker).toHaveTextContent('gam-model-files · ! no location');
    // 11 of TACC's 33 annotated packages have no extent; ext_bbox hid all of them.
    expect(picker).toHaveTextContent('Choose · 2 options');
  });

  it('hides the dataset that is positively elsewhere, behind a counted link', async () => {
    renderStep();
    const picker = await screen.findByLabelText('Choose dataset');
    expect(picker).not.toHaveTextContent('bethel-elevation');
    expect(
      screen.getByRole('button', { name: /Show 1 dataset outside this region/ }),
    ).toBeInTheDocument();
  });

  it('reveals the outside dataset when the link is used', async () => {
    renderStep();
    await screen.findByLabelText('Choose dataset');
    await userEvent.click(screen.getByRole('button', { name: /Show 1 dataset/ }));
    expect(screen.getByLabelText('Choose dataset')).toHaveTextContent('bethel-elevation');
  });

  it('searches candidates without clearing the coverage view', async () => {
    renderStep();
    await screen.findByLabelText('Choose dataset');
    await userEvent.type(screen.getByLabelText('Search datasets'), 'austin');
    expect(screen.getByLabelText('Choose dataset')).toHaveTextContent('austin-rain');
    expect(screen.getByLabelText('Choose dataset')).not.toHaveTextContent('gam-model-files');
  });

  it('applies no region filter when the thread region carries no geometry', async () => {
    renderWithProviders(
      <DatasetsStep
        thread={makeThread()}
        models={models}
        ensembles={ensembles}
        persistedData={{}}
        regionGeometry={[]}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
        onBack={vi.fn()}
      />,
    );
    const picker = await screen.findByLabelText('Choose dataset');
    expect(picker).toHaveTextContent('Choose · 3 options');
    expect(screen.getByTestId('filtered-by-banner')).toHaveTextContent(/no extent, not applied/);
  });

  it('down-selects candidates using the shared spatial bounding box', async () => {
    renderWithProviders(
      <DatasetsStep
        thread={makeThread()}
        models={models}
        ensembles={ensembles}
        persistedData={{}}
        regionGeometry={[]}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
        onBack={vi.fn()}
      />,
    );
    const picker = await screen.findByLabelText('Choose dataset');
    expect(picker).toHaveTextContent('Choose · 3 options');

    await userEvent.click(screen.getByRole('button', { name: 'Draw spatial filter' }));

    const filteredPicker = await screen.findByLabelText('Choose dataset');
    expect(filteredPicker).toHaveTextContent('Choose · 2 options');
    expect(screen.getByText(/outside the drawn box/)).toBeInTheDocument();
  });

  it('filters other input pickers after a dataset is selected', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          result: {
            count: 3,
            results: [
              {
                id: 'uuid-compatible',
                name: 'compatible',
                title: 'compatible',
                temporal_coverage_start: '2000-01-01',
                temporal_coverage_end: '2010-01-01',
                spatial: JSON.stringify({
                  type: 'Point',
                  coordinates: [-100, 30],
                }),
                resources: [
                  {
                    id: 'r-compatible',
                    format: 'csv',
                    mint_standard_variables: 'sv-precip,sv-temp',
                  },
                ],
              },
              {
                id: 'uuid-incompatible',
                name: 'incompatible',
                title: 'incompatible',
                temporal_coverage_start: '2000-01-01',
                temporal_coverage_end: '2010-01-01',
                spatial: JSON.stringify({
                  type: 'Point',
                  coordinates: [-160, 60],
                }),
                resources: [
                  {
                    id: 'r-incompatible',
                    format: 'csv',
                    mint_standard_variables: 'sv-precip,sv-temp',
                  },
                ],
              },
              {
                id: 'uuid-unknown',
                name: 'unknown-coverage',
                title: 'unknown-coverage',
                resources: [
                  {
                    id: 'r-unknown',
                    format: 'csv',
                    mint_standard_variables: 'sv-precip,sv-temp',
                  },
                ],
              },
            ],
          },
        }),
      }),
    );

    renderWithProviders(
      <DatasetsStep
        thread={makeThread()}
        models={twoInputModels}
        ensembles={ensembles}
        persistedData={{}}
        regionGeometry={[]}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
        onBack={vi.fn()}
      />,
    );

    const pickers = await screen.findAllByLabelText('Choose dataset');
    expect(pickers).toHaveLength(2);
    await userEvent.click(screen.getAllByRole('radio', { name: /compatible/ })[0]!);

    const filteredPickers = await screen.findAllByLabelText('Choose dataset');
    expect(filteredPickers[1]).not.toHaveTextContent('incompatible');
    expect(filteredPickers[1]).toHaveTextContent('unknown-coverage');
    expect(
      screen.getAllByText(/coverage is incompatible with a dataset already selected/i),
    ).toHaveLength(2);
  });
});

describe('DatasetsStep', () => {
  it('counts a binding already written to the database', async () => {
    renderWithProviders(
      <DatasetsStep
        thread={makeThread()}
        models={models}
        ensembles={{ cfgA: { id: 'tm-1', bindings: { inA: ['slice-1'] } } }}
        persistedData={{
          'slice-1': {
            id: 'slice-1',
            name: 'Rainfall for thread',
            dataset: { id: 'ckan-precip', name: 'Rainfall' },
            selected_resources: 1,
            resources: [],
          },
        }}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
        onBack={vi.fn()}
      />,
    );
    expect(await screen.findByText(/1 \/ 1 inputs/i)).toBeInTheDocument();
  });

  it('renders one card per selected model with an inputs counter', async () => {
    renderWithProviders(
      <DatasetsStep
        thread={makeThread()}
        models={models}
        ensembles={ensembles}
        persistedData={{}}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
        onBack={vi.fn()}
      />,
    );
    expect(await screen.findByText('PIHM Flood A')).toBeInTheDocument();
    expect(screen.getByText(/0 \/ 1 inputs/i)).toBeInTheDocument();
  });

  it('can minimize and expand an input card without removing its content', async () => {
    renderWithProviders(
      <DatasetsStep
        thread={makeThread()}
        models={models}
        ensembles={ensembles}
        persistedData={{}}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
        onBack={vi.fn()}
      />,
    );

    const toggle = await screen.findByRole('button', {
      name: 'Minimize dataset card for precipitation',
    });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');

    const panelId = toggle.getAttribute('aria-controls');
    expect(panelId).toBeTruthy();
    const panel = document.getElementById(panelId!);
    expect(panel).not.toBeNull();
    expect(panel).not.toHaveAttribute('hidden');

    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(panel).toHaveAttribute('hidden');

    const expand = screen.getByRole('button', { name: 'Expand dataset card for precipitation' });
    await userEvent.click(expand);
    expect(expand).toHaveAttribute('aria-expanded', 'true');
    expect(panel).not.toHaveAttribute('hidden');
  });

  it('disables Continue until every input is assigned', async () => {
    renderWithProviders(
      <DatasetsStep
        thread={makeThread()}
        models={models}
        ensembles={ensembles}
        persistedData={{}}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
        onBack={vi.fn()}
      />,
    );
    await screen.findByText('PIHM Flood A');
    expect(screen.getByTestId('step-continue')).toBeDisabled();
  });

  it('renders a region + dates banner reflecting Framing', async () => {
    renderWithProviders(
      <DatasetsStep
        thread={makeThread()}
        models={models}
        ensembles={ensembles}
        persistedData={{}}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
        onBack={vi.fn()}
      />,
    );
    const banner = await screen.findByTestId('filtered-by-banner');
    expect(banner).toHaveTextContent(/region/i);
    expect(banner).toHaveTextContent(/dates/i);
  });

  it('shows a guidance message when no models are selected', () => {
    renderWithProviders(
      <DatasetsStep
        thread={makeThread()}
        models={{}}
        ensembles={{}}
        persistedData={{}}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
        onBack={vi.fn()}
      />,
    );
    expect(screen.getByText(/select model\(s\) first/i)).toBeInTheDocument();
  });
});

describe('DatasetsStep with graph links', () => {
  const linkedModels: Record<string, ThreadModel> = {
    cfgSrc: {
      id: 'cfgSrc',
      name: 'Transcribe only',
      input_files: [{ id: 'audio', name: 'audio', variables: ['sv-audio'], isOptional: false }],
      output_files: [{ id: 'out0', name: 'transcript', variables: ['sv-text'] }],
      input_parameters: [],
    },
    cfgA: models.cfgA!,
  };
  const linkedEnsembles: ModelEnsembleMap = {
    cfgSrc: { id: 'tm-src', bindings: {} },
    cfgA: { id: 'tm-1', bindings: {} },
  };

  it('shows a linked input as fed by its source, and counts only inputs that need data', async () => {
    renderWithProviders(
      <DatasetsStep
        thread={makeThread()}
        models={linkedModels}
        ensembles={linkedEnsembles}
        persistedData={{}}
        linkedInputs={{ cfgA: { inA: { modelId: 'cfgSrc', output: 0 } } }}
        onUpdated={vi.fn()}
        onContinue={vi.fn()}
        onBack={vi.fn()}
      />,
    );
    const card = screen.getByTestId('linked-input');
    expect(card).toHaveTextContent('precipitation');
    expect(card).toHaveTextContent('Comes from Transcribe only (transcript)');
    // Only the source's own input asks for a dataset.
    expect(screen.getAllByText(/no dataset assigned/)).toHaveLength(1);
    expect(screen.getByText(/0 of 1 inputs assigned · 1 fed by linked models/)).toBeInTheDocument();
  });

  it('lets Continue through with nothing to assign when links feed every required input', async () => {
    const onContinue = vi.fn();
    renderWithProviders(
      <DatasetsStep
        thread={makeThread()}
        models={models}
        ensembles={ensembles}
        persistedData={{}}
        linkedInputs={{ cfgA: { inA: { modelId: 'cfgSrc', output: 0 } } }}
        onUpdated={vi.fn()}
        onContinue={onContinue}
        onBack={vi.fn()}
      />,
    );
    expect(screen.queryByText(/no dataset assigned/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled();
  });
});
