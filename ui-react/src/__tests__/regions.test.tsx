/**
 * Tests for the Regions pages and utilities.
 *
 * react-leaflet requires a real browser and does not work in jsdom. We mock
 * the entire react-leaflet module so that RegionsEditor can be rendered
 * without hanging or crashing.
 */
import { describe, it, expect, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/utils/render';
import { LIST_REGION_IMPORT_PARENTS } from '@/graphql/queries/regions';
import { importRegions } from '@/lib/region-import-api';

import { RegionsHome } from '../pages/regions/RegionsHome';
import { RegionsManual } from '../pages/regions/RegionsManual';
import { RegionsAdministrative } from '../pages/regions/RegionsAdministrative';
import { RegionsHydrology } from '../pages/regions/RegionsHydrology';
import { RegionsAgriculture } from '../pages/regions/RegionsAgriculture';
import { RegionsEditor } from '../pages/regions/RegionsEditor';
import {
  calculateBoundingBox,
  parseGeoJsonFeatures,
  parseGeometry,
  generateRegionId,
  mergedOutline,
  topLevelRegionId,
} from '../pages/regions/regionUtils';
import type { RegionGeometryData } from '../pages/regions/regionUtils';

vi.mock('@/lib/region-import-api', () => ({
  getRegionImportAccess: vi.fn(async () => true),
  importRegions: vi.fn(async () => ({ count: 1, regions: [] })),
}));

// ─── Mock leaflet + react-leaflet so jsdom doesn't hang ──────────────────────

vi.mock('leaflet', () => ({
  default: {
    geoJSON: vi.fn(() => ({
      getBounds: () => ({ isValid: () => false }),
    })),
    latLngBounds: vi.fn(),
  },
  geoJSON: vi.fn(),
}));

vi.mock('react-leaflet', () => ({
  MapContainer: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="map-container">{children}</div>
  ),
  TileLayer: () => <div data-testid="tile-layer" />,
  GeoJSON: () => <div data-testid="geo-json" />,
  useMapEvents: () => ({}),
}));

vi.mock('leaflet/dist/leaflet.css', () => ({}));

// ─── Mock Google Maps: RegionsHome now carries the region-picker map ─────────

vi.mock('@react-google-maps/api', () => ({
  useJsApiLoader: () => ({ isLoaded: true }),
  GoogleMap: ({ children }: { children?: React.ReactNode }) => (
    <div data-testid="google-map">{children}</div>
  ),
}));

// ─── Utility tests ────────────────────────────────────────────────────────────

describe('regionUtils', () => {
  describe('calculateBoundingBox', () => {
    it('returns null for empty array', () => {
      expect(calculateBoundingBox([])).toBeNull();
    });

    it('returns correct bounding box for a simple polygon geometry', () => {
      const geometries: RegionGeometryData[] = [
        {
          id: 1,
          geometry: JSON.stringify({
            type: 'Polygon',
            coordinates: [
              [
                [10, 20],
                [30, 20],
                [30, 40],
                [10, 40],
                [10, 20],
              ],
            ],
          }),
        },
      ];
      const bbox = calculateBoundingBox(geometries);
      expect(bbox).not.toBeNull();
      expect(bbox!.xmin).toBe(10);
      expect(bbox!.xmax).toBe(30);
      expect(bbox!.ymin).toBe(20);
      expect(bbox!.ymax).toBe(40);
    });

    it('returns null for invalid geometry JSON', () => {
      const geometries: RegionGeometryData[] = [{ id: 1, geometry: 'not-json' }];
      expect(calculateBoundingBox(geometries)).toBeNull();
    });

    // Hasura returns jsonb geometry columns as already-parsed objects, not
    // strings. The bounding box (and map) must handle that shape.
    it('handles geometry returned as a parsed object (Hasura jsonb)', () => {
      const geometries = [
        {
          id: 1,
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [10, 20],
                [30, 20],
                [30, 40],
                [10, 40],
                [10, 20],
              ],
            ],
          },
        },
      ] as unknown as RegionGeometryData[];
      const bbox = calculateBoundingBox(geometries);
      expect(bbox).not.toBeNull();
      expect(bbox!.xmin).toBe(10);
      expect(bbox!.xmax).toBe(30);
      expect(bbox!.ymin).toBe(20);
      expect(bbox!.ymax).toBe(40);
    });
  });

  describe('parseGeometry', () => {
    it('parses a JSON geometry string', () => {
      const geom = parseGeometry(JSON.stringify({ type: 'Point', coordinates: [1, 2] }));
      expect(geom).toEqual({ type: 'Point', coordinates: [1, 2] });
    });

    it('passes through an already-parsed geometry object (Hasura jsonb)', () => {
      const obj = { type: 'Point', coordinates: [1, 2] };
      expect(parseGeometry(obj as unknown as string)).toEqual(obj);
    });

    it('returns null for invalid input', () => {
      expect(parseGeometry('not-json')).toBeNull();
      expect(parseGeometry(null as unknown as string)).toBeNull();
    });
  });

  describe('parseGeoJsonFeatures', () => {
    it('returns one feature per GeoJSON feature', () => {
      const geojson: GeoJSON.FeatureCollection = {
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: { NAME: 'Alpha' },
            geometry: { type: 'Point', coordinates: [0, 0] },
          },
          {
            type: 'Feature',
            properties: { NAME: 'Beta' },
            geometry: { type: 'Point', coordinates: [1, 1] },
          },
        ],
      };
      const result = parseGeoJsonFeatures(geojson);
      expect(result).toHaveLength(2);
      expect(result[0]?.featureProperties).toEqual({ NAME: 'Alpha' });
      expect(result[1]?.featureProperties).toEqual({ NAME: 'Beta' });
    });

    it('handles features with null geometry', () => {
      const geojson: GeoJSON.FeatureCollection<GeoJSON.Geometry | null> = {
        type: 'FeatureCollection',
        features: [{ type: 'Feature', properties: {}, geometry: null }],
      };
      const result = parseGeoJsonFeatures(geojson);
      expect(result).toHaveLength(1);
      expect(result[0]?.geometries).toEqual([]);
    });
  });

  describe('mergedOutline', () => {
    const square = (x: number) =>
      JSON.stringify({
        type: 'Polygon',
        coordinates: [
          [
            [x, 0],
            [x + 1, 0],
            [x + 1, 1],
            [x, 1],
            [x, 0],
          ],
        ],
      });

    it('merges shapes that share a border into one polygon', () => {
      const outline = mergedOutline([square(0), square(1)]);
      expect(outline?.type).toBe('Polygon');
      const xs = (outline as GeoJSON.Polygon).coordinates[0]!.map(([x]) => x as number);
      expect(Math.min(...xs)).toBe(0);
      expect(Math.max(...xs)).toBe(2);
    });

    it('keeps shapes apart as a multipolygon, and has nothing to merge without an area', () => {
      expect(mergedOutline([square(0), square(5)])?.type).toBe('MultiPolygon');
      expect(mergedOutline([JSON.stringify({ type: 'Point', coordinates: [0, 0] })])).toBeNull();
      expect(mergedOutline(['not json'])).toBeNull();
    });
  });

  describe('topLevelRegionId', () => {
    it('makes an id from the name alone', () => {
      expect(topLevelRegionId(' New Mexico ')).toBe('new_mexico');
    });
  });

  describe('generateRegionId', () => {
    it('creates a slug from parent id and name', () => {
      const id = generateRegionId('ethiopia', 'Blue Nile Basin');
      expect(id).toMatch(/^ethiopia__blue_nile_basin__\d+$/);
    });

    it('removes special characters', () => {
      const id = generateRegionId('parent', 'Region #1 (Test)');
      expect(id).toMatch(/^parent__region_1_test__\d+$/);
    });
  });
});

// ─── Page render tests ────────────────────────────────────────────────────────

describe('RegionsHome', () => {
  it('renders the main h1 heading', () => {
    renderWithProviders(<RegionsHome />);
    expect(screen.getByRole('heading', { level: 1, name: 'Regions' })).toBeInTheDocument();
  });

  it('renders three category card headings', () => {
    renderWithProviders(<RegionsHome />);
    expect(
      screen.getByRole('heading', { level: 4, name: 'Agricultural Regions' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { level: 4, name: 'Hydrological Regions' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { level: 4, name: 'Administrative Regions' }),
    ).toBeInTheDocument();
  });

  it('renders explore links for each category', () => {
    renderWithProviders(<RegionsHome />);
    expect(screen.getByRole('link', { name: /explore agricultural/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /explore hydrological/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /explore administrative/i })).toBeInTheDocument();
  });

  it('does not offer a map', () => {
    renderWithProviders(<RegionsHome />);
    expect(screen.queryByRole('heading', { name: /map/i })).not.toBeInTheDocument();
  });
});

describe('RegionsManual', () => {
  it('renders the in-progress message', () => {
    renderWithProviders(<RegionsManual />);
    expect(screen.getByText(/this page is in progress/i)).toBeInTheDocument();
  });
});

describe('RegionsAdministrative', () => {
  it('renders without crashing', () => {
    renderWithProviders(<RegionsAdministrative />, {
      initialEntries: ['/regions/administrative'],
    });
    // Administrative page renders the editor which shows map container placeholder
    // The map is mocked so it renders as a div
    expect(document.body).toBeTruthy();
  });
});

describe('RegionsHydrology', () => {
  it('renders without crashing', () => {
    renderWithProviders(<RegionsHydrology />, {
      initialEntries: ['/regions/hydrology'],
    });
    expect(document.body).toBeTruthy();
  });
});

describe('RegionsAgriculture', () => {
  it('renders without crashing', () => {
    renderWithProviders(<RegionsAgriculture />, {
      initialEntries: ['/regions/agriculture'],
    });
    expect(document.body).toBeTruthy();
  });
});

describe('RegionsEditor add regions dialog', () => {
  const parentsMock = {
    request: { query: LIST_REGION_IMPORT_PARENTS },
    result: {
      data: {
        region: [
          { __typename: 'region', id: 'ethiopia', name: 'Ethiopia' },
          { __typename: 'region', id: 'texas', name: 'Texas' },
        ],
      },
    },
  };
  const geojsonFile = new File(
    [
      JSON.stringify({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: { NAME: 'Travis' },
            geometry: { type: 'Point', coordinates: [-97.7, 30.3] },
          },
        ],
      }),
    ],
    'regions.geojson',
    { type: 'application/geo+json' },
  );

  async function openDialog(ui: React.ReactElement) {
    const user = userEvent.setup();
    renderWithProviders(ui, { apolloMocks: [parentsMock] });
    const addButton = await screen.findByRole('button', { name: /add regions/i });
    await waitFor(() => expect(addButton).toBeEnabled());
    await user.click(addButton);
    await screen.findByRole('option', { name: 'Texas' });
    return user;
  }

  it('requires a parent region when the page does not supply one', async () => {
    vi.mocked(importRegions).mockClear();
    const user = await openDialog(<RegionsEditor />);

    const parentSelect = screen.getByLabelText('Parent region');
    expect(parentSelect).toHaveValue('');

    await user.upload(
      document.querySelector('input[type="file"]') as HTMLInputElement,
      geojsonFile,
    );
    await user.type(await screen.findByPlaceholderText('Region name'), 'Travis');
    expect(screen.getByRole('button', { name: /add 1 region$/i })).toBeDisabled();

    await user.selectOptions(parentSelect, 'texas');
    await user.click(screen.getByRole('button', { name: /add 1 region$/i }));

    await waitFor(() => expect(importRegions).toHaveBeenCalledTimes(1));
    const payload = vi.mocked(importRegions).mock.calls[0]![0];
    expect(payload.parent_region_id).toBe('texas');
    expect(payload.regions[0]!.id).toMatch(/^texas__travis__/);
  });

  const twoCounties = () =>
    new File(
      [
        JSON.stringify({
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              properties: { NAME: 'West', GEOID: '08001' },
              geometry: {
                type: 'Polygon',
                coordinates: [
                  [
                    [0, 0],
                    [1, 0],
                    [1, 1],
                    [0, 1],
                    [0, 0],
                  ],
                ],
              },
            },
            {
              type: 'Feature',
              properties: { NAME: 'East', GEOID: '08002' },
              geometry: {
                type: 'Polygon',
                coordinates: [
                  [
                    [1, 0],
                    [2, 0],
                    [2, 1],
                    [1, 1],
                    [1, 0],
                  ],
                ],
              },
            },
          ],
        }),
      ],
      'counties.geojson',
      { type: 'application/geo+json' },
    );

  async function loadCounties(user: ReturnType<typeof userEvent.setup>) {
    await user.upload(
      document.querySelector('input[type="file"]') as HTMLInputElement,
      twoCounties(),
    );
    await user.selectOptions(await screen.findByLabelText(/auto-fill names/i), 'NAME');
    await user.selectOptions(screen.getByLabelText(/stable identifier/i), 'GEOID');
  }

  it('with no parent, merges the shapes into a named outline that becomes their parent', async () => {
    vi.mocked(importRegions).mockClear();
    const user = await openDialog(<RegionsEditor />);
    await user.selectOptions(screen.getByLabelText('Parent region'), '__none__');
    await loadCounties(user);

    // Merging is the default; it needs the outline's name.
    expect(screen.getByTestId('no-parent-merge')).toBeChecked();
    expect(screen.getByRole('button', { name: /add 2 regions$/i })).toBeDisabled();
    await user.type(screen.getByTestId('outline-name'), 'Colorado');
    await user.click(screen.getByRole('button', { name: /add 2 regions$/i }));

    await waitFor(() => expect(importRegions).toHaveBeenCalledTimes(1));
    const payload = vi.mocked(importRegions).mock.calls[0]![0];
    expect(payload.parent_region_id).toBeUndefined();
    expect(payload.new_parent?.id).toBe('colorado');
    expect(payload.new_parent?.name).toBe('Colorado');
    const outline = JSON.parse(payload.new_parent!.geometries[0] as string);
    expect(outline.type).toBe('Polygon');
    expect(payload.category_id).toBe('administrative');
    expect(payload.regions.map((region) => region.id)).toEqual([
      'colorado__08001',
      'colorado__08002',
    ]);
  });

  it('with no parent, can make each shape a top-level region, grouped by its category', async () => {
    vi.mocked(importRegions).mockClear();
    const user = await openDialog(<RegionsEditor />);
    await user.selectOptions(screen.getByLabelText('Parent region'), '__none__');
    await loadCounties(user);
    await user.click(screen.getByTestId('no-parent-each'));
    expect(screen.getByLabelText('Category')).toHaveValue('administrative');
    await user.click(screen.getByRole('button', { name: /add 2 regions$/i }));

    await waitFor(() => expect(importRegions).toHaveBeenCalledTimes(1));
    const payload = vi.mocked(importRegions).mock.calls[0]![0];
    expect(payload).toEqual({
      category_id: 'administrative',
      regions: [
        expect.objectContaining({ id: '08001', name: 'West' }),
        expect.objectContaining({ id: '08002', name: 'East' }),
      ],
    });
  });

  it('preselects the parent region the page supplies', async () => {
    await openDialog(<RegionsEditor regionId="ethiopia" />);
    expect(screen.getByLabelText('Parent region')).toHaveValue('ethiopia');
  });
});
