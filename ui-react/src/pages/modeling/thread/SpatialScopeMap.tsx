import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@apollo/client';
import { GeoJSON as LeafletGeoJSON, MapContainer, TileLayer, useMap } from 'react-leaflet';
import type { PathOptions } from 'leaflet';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';

import { parseGeometry } from '@/pages/regions/regionUtils';
import {
  LIST_BOUNDARY_SET_REGIONS,
  LIST_BOUNDARY_SETS,
  boundarySetCounts,
  boundarySetCountsQuery,
  boundarySetKey,
  boundarySetUri,
  boundarySetsFrom,
  parseRegionUri,
  regionWhere,
  type BoundarySetRow,
} from '@/lib/boundary-sets';
import { fetchSpatialLayers, spatialLayersAvailable } from '@/lib/spatial-layers';
import {
  boundaryGroups,
  buildLayerOptions,
  buildRegionOptions,
  findBoundaryOption,
  type BoundaryLabelConfig,
  type BoundaryOption,
} from '@/lib/spatial-boundaries';
import { BoundaryCombobox } from './BoundaryCombobox';

interface SpatialLayerCatalogEntry extends BoundaryLabelConfig {
  id: string;
  label: string;
  uri: string;
  source_type?: string;
  geometry_type?: string;
  default_filter_field?: string;
  crs?: string;
  format?: string;
  tags?: string[];
  /** URI used by the ETL when display geometry comes from registered regions. */
  source_uri?: string;
  registered_category_id?: string;
}

export type SpatialLayerSelection = Pick<
  SpatialLayerCatalogEntry,
  | 'id'
  | 'label'
  | 'uri'
  | 'source_type'
  | 'geometry_type'
  | 'default_filter_field'
  | 'crs'
  | 'format'
  | 'tags'
  | 'source_uri'
  | 'registered_category_id'
>;

export interface SpatialFeatureSelection {
  filterField: string;
  filterValue: string;
  label: string;
  layer?: SpatialLayerSelection;
  geometry?: GeoJSON.Geometry;
}

export interface SpatialSelection {
  layer?: SpatialLayerSelection;
  feature?: SpatialFeatureSelection;
}

interface SpatialScopeMapProps {
  geometries?: unknown[];
  label?: string | null;
  scopeId?: string | null;
  sourceUri?: string | null;
  filterField?: string | null;
  filterValue?: string | null;
  onLayerSelect?: (layer: SpatialLayerSelection) => void;
  onFeatureSelect?: (feature: SpatialFeatureSelection) => void;
  disabled?: boolean;
  height?: string;
}

type RegisteredBoundaryRegion = {
  id: string;
  name: string;
  category_id?: string | null;
  region_category?: {
    id: string;
    name: string;
  } | null;
  geometries: Array<{ geometry: unknown }>;
};

type BoundarySetRegionsData = {
  region: RegisteredBoundaryRegion[];
};

type BoundarySetCountsData = Record<string, { aggregate?: { count?: number | null } | null }>;

/** The set the map opens on when nothing is saved: Texas hydrology, the SUBSIDE default. */
const DEFAULT_SET_KEY = boundarySetKey('texas', 'hydrology');

/** Sentinel for the category select's "All categories" entry. */
const ALL_CATEGORIES = '__all__';

/** A registered region as a map feature, keyed by the source's own id. */
function regionFeatures(regions: RegisteredBoundaryRegion[]): GeoJSON.Feature[] {
  return regions.flatMap((region) =>
    region.geometries.flatMap(({ geometry }) => {
      const parsed = parseGeometry(geometry as string | GeoJSON.Geometry | null | undefined);
      return parsed
        ? [
            {
              type: 'Feature',
              properties: {
                // Imported regions use a parent-prefixed database ID; the suffix preserves
                // the source's stable filter value (for example GMAnum=12) for ETL arguments.
                region_id: region.id.split('__').pop() ?? region.id,
                region_name: region.name,
                category_id: region.category_id,
                category_name: region.region_category?.name ?? region.category_id,
              },
              geometry: parsed,
            } as GeoJSON.Feature,
          ]
        : [];
    }),
  );
}

/** Cartographic preview of the spatial scope carried by the problem statement. */
export function SpatialScopeMap({
  geometries = [],
  label,
  scopeId,
  sourceUri,
  filterField,
  filterValue,
  onLayerSelect,
  onFeatureSelect,
  disabled = false,
  height = '360px',
}: SpatialScopeMapProps) {
  const layersAvailable = spatialLayersAvailable();
  const [catalogLayers, setCatalogLayers] = useState<SpatialLayerCatalogEntry[]>([]);
  const [chosenLayerId, setChosenLayerId] = useState('');
  const [fetchedFeatures, setFetchedFeatures] = useState<GeoJSON.Feature[]>([]);
  const [selectedFeatureValue, setSelectedFeatureValue] = useState('');
  const [categoryChoice, setCategoryChoice] = useState('');
  const [fetchLoading, setFetchLoading] = useState(false);
  const [layerError, setLayerError] = useState<string | null>(null);

  // Every registered boundary set, without shapes. Shapes load for the chosen set only.
  const { data: setData } = useQuery<{ region: BoundarySetRow[] }>(LIST_BOUNDARY_SETS);
  const boundarySets = useMemo(() => boundarySetsFrom(setData?.region ?? []), [setData]);
  const countsRequest = useMemo(
    () => (boundarySets.length > 0 ? boundarySetCountsQuery(boundarySets) : null),
    [boundarySets],
  );
  const { data: countData } = useQuery<BoundarySetCountsData>(
    countsRequest?.query ?? LIST_BOUNDARY_SETS,
    { variables: countsRequest?.variables, skip: !countsRequest },
  );
  const counts = useMemo(
    () => boundarySetCounts(boundarySets, countData),
    [boundarySets, countData],
  );

  const registeredLayers = useMemo<SpatialLayerCatalogEntry[]>(() => {
    const regionLayer = (
      id: string,
      layerLabel: string,
      uri: string,
      categoryId: string | null,
    ): SpatialLayerCatalogEntry => ({
      id,
      label: layerLabel,
      uri,
      source_type: 'mint-regions',
      geometry_type: 'polygon',
      default_filter_field: 'region_id',
      crs: 'EPSG:4326',
      format: 'geojson',
      tags: ['mint', 'registered', 'boundary'],
      ...(categoryId ? { registered_category_id: categoryId } : {}),
    });
    const setLayers = boundarySets.map((set) => {
      const count = counts[set.key];
      return regionLayer(
        `mint_set_${set.key}`,
        count === undefined ? set.label : `${set.label} (${count.toLocaleString()})`,
        boundarySetUri(set),
        set.categoryId,
      );
    });
    // A selection saved under the older one-category address keeps its layer.
    const saved = parseRegionUri(sourceUri);
    const older =
      saved?.kind === 'category'
        ? [
            regionLayer(
              `mint_registered_${saved.categoryId}`,
              saved.categoryId === 'hydrology'
                ? 'MINT registered boundaries'
                : `Registered ${saved.categoryId} boundaries`,
              `mint://regions/${saved.categoryId}`,
              saved.categoryId,
            ),
          ]
        : [];
    return [...older, ...setLayers];
  }, [boundarySets, counts, sourceUri]);
  const layers = useMemo(
    () => [...registeredLayers, ...catalogLayers],
    [catalogLayers, registeredLayers],
  );

  useEffect(() => {
    if (!layersAvailable) return;
    const controller = new AbortController();
    void fetchSpatialLayers<SpatialLayerCatalogEntry>(controller.signal)
      .then((nextLayers) => {
        if (!controller.signal.aborted) setCatalogLayers(nextLayers);
      })
      .catch((reason: unknown) => {
        if ((reason as { name?: string })?.name !== 'AbortError') {
          setLayerError(reason instanceof Error ? reason.message : String(reason));
        }
      });
    return () => controller.abort();
  }, [layersAvailable]);

  // The layer shown: the user's choice, else the saved selection's, else the default.
  const savedSource = sourceUri?.trim();
  const sourceMatch = savedSource
    ? layers.find((layer) => layer.uri === savedSource || layer.source_uri === savedSource)
    : undefined;
  const defaultLayer =
    layers.find((layer) => layer.id === `mint_set_${DEFAULT_SET_KEY}`) ??
    layers.find(
      (layer) =>
        layer.source_type === 'mint-regions' && layer.registered_category_id === 'hydrology',
    ) ??
    registeredLayers[0] ??
    catalogLayers.find((layer) => layer.tags?.includes('gma')) ??
    catalogLayers[0];
  const selectedLayerId =
    (chosenLayerId && layers.some((layer) => layer.id === chosenLayerId)
      ? chosenLayerId
      : undefined) ??
    sourceMatch?.id ??
    defaultLayer?.id ??
    '';
  const selectedLayer = layers.find((layer) => layer.id === selectedLayerId);

  const activeFilterField = filterField?.trim() || selectedLayer?.default_filter_field;

  const isRegionLayer = selectedLayer?.source_type === 'mint-regions';
  const regionAddress = isRegionLayer ? parseRegionUri(selectedLayer?.uri) : null;
  const { data: setRegionsData, loading: regionsLoading } = useQuery<BoundarySetRegionsData>(
    LIST_BOUNDARY_SET_REGIONS,
    {
      variables: { where: regionAddress ? regionWhere(regionAddress) : {} },
      skip: !regionAddress,
    },
  );
  const layerFeatures = useMemo(
    () =>
      isRegionLayer
        ? regionAddress
          ? regionFeatures(setRegionsData?.region ?? [])
          : []
        : fetchedFeatures,
    // regionAddress is derived from selectedLayer.uri, already a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [isRegionLayer, selectedLayer?.uri, setRegionsData, fetchedFeatures],
  );
  const layerLoading = isRegionLayer ? regionsLoading : fetchLoading;

  const allOptions = useMemo<BoundaryOption[]>(() => {
    if (!activeFilterField) return [];
    return isRegionLayer
      ? buildRegionOptions(layerFeatures, activeFilterField)
      : buildLayerOptions(layerFeatures, activeFilterField, selectedLayer);
  }, [activeFilterField, isRegionLayer, layerFeatures, selectedLayer]);

  // A layer can span several categories. Show one at a time, starting with the saved
  // selection's category, so the map is not a pile of overlaps.
  const categories = useMemo(() => boundaryGroups(allOptions), [allOptions]);
  const savedOption = findBoundaryOption(
    allOptions,
    selectedFeatureValue || filterValue?.trim() || '',
  );
  const activeCategory =
    categories.length > 1 && categoryChoice !== ALL_CATEGORIES
      ? categories.includes(categoryChoice)
        ? categoryChoice
        : (savedOption?.group ?? categories[0] ?? '')
      : '';
  const featureOptions = useMemo(
    () => (activeCategory ? allOptions.filter((o) => o.group === activeCategory) : allOptions),
    [activeCategory, allOptions],
  );
  const visibleFeatures = useMemo(
    () =>
      activeCategory
        ? layerFeatures.filter((f) => f.properties?.category_name === activeCategory)
        : layerFeatures,
    [activeCategory, layerFeatures],
  );
  const selectedOption = findBoundaryOption(allOptions, selectedFeatureValue);
  const selectedValues = useMemo(() => new Set(selectedOption?.values ?? []), [selectedOption]);
  const isSelectedFeature = (feature: GeoJSON.Feature) =>
    selectedValues.has(String(feature.properties?.[activeFilterField ?? '']));

  useEffect(() => {
    const nextValue = filterValue?.trim() ?? '';
    setSelectedFeatureValue(
      nextValue && findBoundaryOption(allOptions, nextValue) ? nextValue : '',
    );
  }, [allOptions, filterValue]);

  const sourceIsCatalogLayer = layers.some(
    (layer) => layer.uri === savedSource || layer.source_uri === savedSource,
  );
  const fetchUri =
    !selectedLayer || isRegionLayer
      ? null
      : savedSource && !sourceIsCatalogLayer
        ? savedSource
        : selectedLayer.uri;

  useEffect(() => {
    if (!fetchUri) {
      setFetchedFeatures([]);
      setFetchLoading(false);
      if (isRegionLayer) setLayerError(null);
      return;
    }
    const queryUrl = spatialLayerQueryUrl(fetchUri);
    if (!queryUrl) {
      setFetchedFeatures([]);
      setLayerError('The selected spatial layer does not expose a GeoJSON query endpoint.');
      return;
    }
    const controller = new AbortController();
    setFetchedFeatures([]);
    setFetchLoading(true);
    setLayerError(null);
    void fetch(queryUrl, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Spatial layer returned ${response.status}`);
        return (await response.json()) as GeoJSON.FeatureCollection;
      })
      .then((payload) => {
        if (!controller.signal.aborted) setFetchedFeatures(payload.features ?? []);
      })
      .catch((reason: unknown) => {
        if ((reason as { name?: string })?.name !== 'AbortError') {
          setFetchedFeatures([]);
          setLayerError(reason instanceof Error ? reason.message : String(reason));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setFetchLoading(false);
      });
    return () => controller.abort();
  }, [fetchUri, isRegionLayer]);

  const selectedScopeFeatures = useMemo<GeoJSON.Feature[]>(() => {
    return geometries.flatMap((value) => {
      const geometry = parseGeometry(value as string | GeoJSON.Geometry | null | undefined);
      return geometry
        ? [
            {
              type: 'Feature',
              properties: {
                spatialScopeName: label ?? scopeId ?? 'Selected spatial scope',
                selectedScope: true,
              },
              geometry,
            } as GeoJSON.Feature,
          ]
        : [];
    });
  }, [geometries, label, scopeId]);

  const featureCollection = useMemo<GeoJSON.FeatureCollection>(
    () => ({
      type: 'FeatureCollection',
      features: [
        ...visibleFeatures.map((feature) => ({
          ...feature,
          properties: {
            ...(feature.properties ?? {}),
            catalogLayer: true,
            selectedBoundary:
              selectedValues.size > 0 &&
              selectedValues.has(String(feature.properties?.[activeFilterField ?? ''])),
          },
        })),
        ...selectedScopeFeatures,
      ],
    }),
    [activeFilterField, selectedValues, selectedScopeFeatures, visibleFeatures],
  );

  const sourceIsCustom = Boolean(
    sourceUri?.trim() &&
    !layers.some(
      (layer) => layer.uri === sourceUri.trim() || layer.source_uri === sourceUri.trim(),
    ),
  );
  const activeLayerLabel = sourceIsCustom ? 'Custom geometry source' : selectedLayer?.label;
  const focusedFeatures = selectedFeatureValue ? visibleFeatures.filter(isSelectedFeature) : [];
  const hasSelection = selectedValues.size > 0;

  const style = (feature?: GeoJSON.Feature): PathOptions =>
    feature?.properties?.selectedBoundary
      ? {
          color: '#b91c1c',
          weight: 3,
          fillColor: '#ef4444',
          fillOpacity: 0.28,
        }
      : feature?.properties?.selectedScope
        ? {
            color: '#64748b',
            weight: 1.5,
            dashArray: '5 4',
            fillOpacity: 0,
            interactive: false,
          }
        : hasSelection
          ? // Everything but the selection is faint, so the choice stands out.
            { color: '#94a3b8', weight: 1, fillColor: '#94a3b8', fillOpacity: 0.04 }
          : {
              color: '#1d4ed8',
              weight: 1.5,
              fillColor: '#3b82f6',
              fillOpacity: 0.08,
            };

  return (
    <div className="space-y-1">
      <div className="text-xs font-semibold">Spatial context map</div>
      {layers.length > 0 && (
        <div className="space-y-1">
          <label className="flex items-center gap-2 text-xs text-gray-600">
            <span>Boundary layer</span>
            <select
              aria-label="Spatial boundary layer"
              className="min-w-0 flex-1 rounded border px-2 py-1 text-xs"
              value={selectedLayerId}
              disabled={disabled}
              onChange={(event) => {
                const nextId = event.target.value;
                setChosenLayerId(nextId);
                setSelectedFeatureValue('');
                setCategoryChoice('');
                const nextLayer = layers.find((layer) => layer.id === nextId);
                if (nextLayer) onLayerSelect?.(nextLayer);
              }}
            >
              {layers.map((layer) => (
                <option key={layer.id} value={layer.id}>
                  {layer.label}
                </option>
              ))}
            </select>
          </label>
          {categories.length > 1 && (
            <label className="flex items-center gap-2 text-xs text-gray-600">
              <span>Category</span>
              <select
                aria-label="Spatial boundary category"
                className="min-w-0 flex-1 rounded border px-2 py-1 text-xs"
                value={activeCategory || ALL_CATEGORIES}
                disabled={disabled}
                onChange={(event) => {
                  setCategoryChoice(event.target.value);
                  setSelectedFeatureValue('');
                }}
              >
                <option value={ALL_CATEGORIES}>All categories</option>
                {categories.map((category) => (
                  <option key={category} value={category}>
                    {category}
                  </option>
                ))}
              </select>
            </label>
          )}
          {allOptions.length > 0 && (
            <div className="flex items-center gap-2 text-xs text-gray-600">
              <span>Boundary</span>
              <BoundaryCombobox
                options={featureOptions}
                value={selectedFeatureValue}
                fallbackLabel={scopeId && label ? label : undefined}
                disabled={disabled}
                onSelect={(option) => {
                  setSelectedFeatureValue(option?.value ?? '');
                  if (!option || !activeFilterField) return;
                  onFeatureSelect?.({
                    filterField: activeFilterField,
                    filterValue: option.value,
                    label: option.label,
                    layer: selectedLayer,
                    geometry: boundaryGeometry(layerFeatures, activeFilterField, option),
                  });
                }}
              />
            </div>
          )}
        </div>
      )}
      <div className="relative overflow-hidden rounded-md border" style={{ height, zIndex: 0 }}>
        <MapContainer
          center={[31, -99]}
          zoom={5}
          style={{ width: '100%', height: '100%' }}
          scrollWheelZoom
        >
          <TileLayer
            attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
            url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
          />
          <LeafletGeoJSON
            key={`${selectedLayerId}-${sourceUri ?? ''}-${label ?? 'scope'}-${featureCollection.features.length}-${selectedFeatureValue}`}
            data={featureCollection}
            style={style}
            onEachFeature={(feature, layer) => {
              const isStoredScope = Boolean(feature.properties?.selectedScope);
              const featureValue = activeFilterField
                ? feature.properties?.[activeFilterField]
                : undefined;
              const option =
                featureValue == null
                  ? undefined
                  : findBoundaryOption(allOptions, String(featureValue));
              const scopeName =
                option?.label ?? (featureValue == null ? activeLayerLabel : String(featureValue));
              if (scopeName && (!isStoredScope || layerFeatures.length === 0)) {
                layer.bindTooltip(String(scopeName), { sticky: true });
              }
              if (
                !disabled &&
                activeFilterField &&
                feature.properties?.[activeFilterField] != null
              ) {
                layer.on('click', () => {
                  const value = String(feature.properties?.[activeFilterField]);
                  const option = findBoundaryOption(allOptions, value);
                  setSelectedFeatureValue(value);
                  onFeatureSelect?.({
                    filterField: activeFilterField,
                    filterValue: value,
                    label: option?.label ?? value,
                    layer: selectedLayer,
                    geometry: feature.geometry ?? undefined,
                  });
                });
              }
            }}
          />
          <FitSpatialScope
            featureCollection={featureCollection}
            focusedFeatures={focusedFeatures}
          />
        </MapContainer>
        {featureCollection.features.length === 0 && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-white/90 px-2 py-1 text-xs text-gray-600">
            No stored boundary geometry is available for this spatial scope.
          </div>
        )}
      </div>
      <div className="flex justify-between gap-2 text-[11px] text-gray-500">
        <span>
          {activeLayerLabel ?? 'Stored region geometry'}
          {scopeId && label ? ` · ${label}` : ''}
        </span>
        <span>{layerLoading ? 'Loading layer…' : (layerError ?? 'OpenStreetMap base map')}</span>
      </div>
    </div>
  );
}

/** The geometry a boundary option stands for: one feature's, or the union of a family's parts. */
function boundaryGeometry(
  features: GeoJSON.Feature[],
  filterField: string,
  option: BoundaryOption,
): GeoJSON.Geometry | undefined {
  const values = new Set(option.values);
  const geometries = features
    .filter((feature) => values.has(String(feature.properties?.[filterField])))
    .flatMap((feature) => (feature.geometry ? [feature.geometry] : []));
  if (geometries.length <= 1) return geometries[0];
  return { type: 'GeometryCollection', geometries };
}

function spatialLayerQueryUrl(uri: string): string | null {
  try {
    const url = new URL(uri);
    if (!/(FeatureServer|MapServer)\/\d+\/?$/i.test(url.pathname)) return null;
    url.pathname = `${url.pathname.replace(/\/$/, '')}/query`;
    url.search = new URLSearchParams({
      where: '1=1',
      outFields: '*',
      returnGeometry: 'true',
      f: 'geojson',
    }).toString();
    return url.toString();
  } catch {
    return null;
  }
}

function FitSpatialScope({
  featureCollection,
  focusedFeatures,
}: {
  featureCollection: GeoJSON.FeatureCollection;
  focusedFeatures: GeoJSON.Feature[];
}) {
  const map = useMap();

  useEffect(() => {
    const featuresToFit = focusedFeatures.length > 0 ? focusedFeatures : featureCollection.features;
    if (featuresToFit.length === 0) return;
    const focusCollection: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: featuresToFit,
    };
    const layer = L.geoJSON(focusCollection);
    const bounds = layer.getBounds();
    if (bounds.isValid()) map.fitBounds(bounds, { padding: [20, 20] });
  }, [featureCollection, focusedFeatures, map]);

  return null;
}
