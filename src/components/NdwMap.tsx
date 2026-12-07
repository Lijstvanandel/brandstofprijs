import React, { useEffect, useRef, useState } from 'react';
import * as maplibregl from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import 'maplibre-gl/dist/maplibre-gl.css';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import {
  AdjacentBoundariesCollection,
  MunicipalityBoundaryFeature,
} from '../types/radar';
import {
  NdwChargingProperties,
  NdwGeoJsonCollection,
  SelectedNdwItem,
} from '../types/ndw';

maplibregl.setWorkerUrl(maplibreWorkerUrl);

export const GM1708_CENTER: [number, number] = [6.03, 52.76];
export const GM1708_ZOOM = 11.15;

type BaseStyleKey = 'dark' | 'positron' | 'satellite';

const SATELLITE_TILE_URL =
  'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
const OSM_TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';

const SATELLITE_STYLE: maplibregl.StyleSpecification = {
  version: 8,
  sources: {
    'esri-satellite': {
      type: 'raster',
      tiles: [SATELLITE_TILE_URL],
      tileSize: 256,
      attribution: '&copy; Esri &copy; Earthstar Geographics',
    },
  },
  layers: [
    {
      id: 'esri-satellite-base',
      type: 'raster',
      source: 'esri-satellite',
      minzoom: 0,
      maxzoom: 19,
    },
  ],
};

// Strictly NO carto.com / cartocdn.com — OpenFreeMap Dark vector style (free, keyless, OpenStreetMap data)
const BASE_STYLES: Record<
  BaseStyleKey,
  { label: string; style: string | maplibregl.StyleSpecification }
> = {
  dark: {
    label: 'Donker',
    style: 'https://tiles.openfreemap.org/styles/dark',
  },
  positron: {
    label: 'Licht',
    style: 'https://tiles.openfreemap.org/styles/positron',
  },
  satellite: {
    label: 'Satelliet',
    style: SATELLITE_STYLE,
  },
};

function escapeHtml(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDuration(min: number | null | undefined): string {
  if (min === null || min === undefined || !Number.isFinite(min)) return '—';
  const r = Math.round(min);
  if (r < 60) return `${r} min`;
  const h = Math.floor(r / 60);
  const m = r % 60;
  return m > 0 ? `${h}u ${m}m` : `${h}u`;
}

function getStationMarkerStyle(p: NdwChargingProperties): {
  fillColor: string;
  strokeColor: string;
  strokeWidth: number;
  radius: number;
  hasOutage: boolean;
} {
  const hasOutage = Boolean(
    p.has_outage || p.out_of_order_evses > 0 || p.status === 'out_of_order'
  );
  const occupied = Number(p.occupied_connectors ?? 0);
  const available = Number(p.available_connectors ?? 0);
  const isPartial = occupied > 0 && available > 0;

  let fillColor = '#60756a';
  if (p.status === 'out_of_order') fillColor = '#ef4444';
  else if (hasOutage) fillColor = '#f87171';
  else if (isPartial) fillColor = '#eab308';
  else if (p.status === 'occupied') fillColor = '#f97316';
  else if (p.status === 'available') fillColor = '#22c55e';

  const strokeColor = p.is_fast_charger
    ? '#fbbf24'
    : isPartial
      ? '#22c55e'
      : '#060e0a';
  const strokeWidth = p.is_fast_charger ? 2.2 : isPartial ? 2.0 : 1.4;
  const radius = p.is_fast_charger ? 8 : 5.6;

  return { fillColor, strokeColor, strokeWidth, radius, hasOutage };
}

function buildChargingPopupHtml(p: NdwChargingProperties): string {
  const hasOutage = Boolean(
    p.has_outage || p.out_of_order_evses > 0 || p.status === 'out_of_order'
  );
  const statusColor = hasOutage
    ? '#ef4444'
    : p.available_connectors > 0
      ? '#22c55e'
      : p.status === 'occupied'
        ? '#f59e0b'
        : '#9bb0a4';

  const statusLabel =
    p.status === 'out_of_order'
      ? 'Buiten werking (storing)'
      : hasOutage
        ? `${p.available_connectors}/${p.total_connectors} vrij · ${p.out_of_order_evses} storing`
        : p.available_connectors > 0
          ? `${p.available_connectors}/${p.total_connectors} vrij`
          : `0/${p.total_connectors} vrij (bezet)`;

  const priceLine =
    typeof p.energy_eur_kwh === 'number'
      ? `€${p.energy_eur_kwh.toFixed(2).replace('.', ',')}/kWh${
          typeof p.flat_eur === 'number' && p.flat_eur > 0
            ? ` + €${p.flat_eur.toFixed(2).replace('.', ',')} start`
            : ''
        }`
      : 'Tarief onbekend';

  const rows: Array<[string, string, string?]> = [
    ['Status', statusLabel, statusColor],
    ['Aanbieder', p.operator_name || 'Onbekend'],
    [
      'Vermogen',
      p.max_power_kw
        ? `${p.max_power_kw} kW${p.is_fast_charger ? ' (Snellader)' : ''}`
        : '—',
    ],
    ['Tarief', priceLine, typeof p.energy_eur_kwh === 'number' ? '#10b981' : undefined],
  ];

  if (typeof p.occupancy_pct === 'number') {
    rows.push(['Bezettingsgraad', `${p.occupancy_pct.toFixed(0)}%`, '#f59e0b']);
  }
  if (typeof p.avg_session_min === 'number') {
    rows.push(['Gem. bezettingstijd', formatDuration(p.avg_session_min), '#38bdf8']);
  }
  if (p.city) {
    rows.push(['Plaats', `${p.postal_code ? `${p.postal_code} ` : ''}${p.city}`]);
  }

  const dl = rows
    .map(
      ([dt, dd, color]) =>
        `<dt>${escapeHtml(dt)}</dt><dd${color ? ` style="color:${color}"` : ''}>${escapeHtml(dd)}</dd>`
    )
    .join('');

  return `
    <div class="ndw-pop">
      <h3>${escapeHtml(p.address || p.name || 'Laadpaal')}</h3>
      <dl>${dl}</dl>
      <div class="ndw-pop-footer">
        <span class="id">${escapeHtml(p.id)}</span>
        <button type="button" class="ndw-detail-btn" data-open-detail="1">Details →</button>
      </div>
    </div>
  `;
}

export interface MapChargingPulseEffect {
  key: string;
  lngLat: [number, number];
  type: 'plug_in' | 'unplug';
  label: string;
  startedAtPerfMs: number;
  durationMs: number;
}

export interface NdwMapProps {
  boundary: MunicipalityBoundaryFeature | null;
  adjacentBoundaries: AdjacentBoundariesCollection | null;
  charging: NdwGeoJsonCollection<NdwChargingProperties>;
  centerTrigger: number;
  flyToRequest: {
    lngLat: [number, number];
    zoom?: number;
    properties?: NdwChargingProperties;
    seq: number;
  } | null;
  pulseEffects?: MapChargingPulseEffect[];
  onSelectFeature: (item: SelectedNdwItem | null) => void;
}

const EMPTY_FC = { type: 'FeatureCollection' as const, features: [] };

export const NdwMap: React.FC<NdwMapProps> = ({
  boundary,
  adjacentBoundaries,
  charging,
  centerTrigger,
  flyToRequest,
  pulseEffects,
  onSelectFeature,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);

  // MapLibre GL JS refs (primary engine when WebGL2 is available)
  const mapRef = useRef<maplibregl.Map | null>(null);
  const styleReadyRef = useRef<boolean>(false);
  const popupRef = useRef<maplibregl.Popup | null>(null);
  const hoverPopupRef = useRef<maplibregl.Popup | null>(null);

  // Leaflet 2D Canvas refs (automatic keyless fallback when WebGL2 is unavailable)
  const leafletMapRef = useRef<L.Map | null>(null);
  const leafletCanvasRef = useRef<L.Canvas | null>(null);
  const leafletTileLayerRef = useRef<L.TileLayer | null>(null);
  const leafletBoundaryLayerRef = useRef<L.GeoJSON | null>(null);
  const leafletAdjacentLayerRef = useRef<L.GeoJSON | null>(null);
  const leafletStationsLayerRef = useRef<L.LayerGroup | null>(null);
  const leafletPulsesLayerRef = useRef<L.LayerGroup | null>(null);
  const leafletHoverPopupRef = useRef<L.Popup | null>(null);
  const leafletStickyPopupRef = useRef<L.Popup | null>(null);

  const [engine, setEngine] = useState<'maplibre' | 'leaflet'>('maplibre');
  const [baseStyle, setBaseStyle] = useState<BaseStyleKey>('dark');
  const currentStyleKeyRef = useRef<BaseStyleKey>('dark');

  const onSelectRef = useRef(onSelectFeature);
  onSelectRef.current = onSelectFeature;

  const chargingByIdRef = useRef<Map<string, NdwChargingProperties>>(new Map());
  const chargingRef = useRef(charging);
  chargingRef.current = charging;

  const boundaryRef = useRef(boundary);
  boundaryRef.current = boundary;
  const adjacentRef = useRef(adjacentBoundaries);
  adjacentRef.current = adjacentBoundaries;
  const pulseEffectsRef = useRef<MapChargingPulseEffect[]>(pulseEffects || []);
  pulseEffectsRef.current = pulseEffects || [];
  const pulseRafRef = useRef<number | null>(null);

  useEffect(() => {
    const m = new Map<string, NdwChargingProperties>();
    for (const f of charging.features) {
      m.set(f.properties.id, f.properties);
    }
    chargingByIdRef.current = m;
  }, [charging]);

  // ---------- MapLibre helpers ----------
  const showStickyPopup = (
    map: maplibregl.Map,
    lngLat: [number, number],
    props: NdwChargingProperties
  ) => {
    hoverPopupRef.current?.remove();
    popupRef.current?.remove();

    const pop = new maplibregl.Popup({
      closeButton: true,
      closeOnClick: true,
      maxWidth: '340px',
      offset: 12,
    })
      .setLngLat(lngLat)
      .setHTML(buildChargingPopupHtml(props))
      .addTo(map);

    const el = pop.getElement();
    const btn = el?.querySelector('[data-open-detail="1"]');
    if (btn) {
      btn.addEventListener('click', () => {
        onSelectRef.current({ properties: props, lngLat });
      });
    }
    popupRef.current = pop;
  };

  const attachOverlayLayers = (map: maplibregl.Map) => {
    if (!map.getSource('adjacent-boundaries')) {
      map.addSource('adjacent-boundaries', {
        type: 'geojson',
        data: (adjacentRef.current || EMPTY_FC) as any,
      });
    }
    if (!map.getLayer('adjacent-boundaries-line')) {
      map.addLayer({
        id: 'adjacent-boundaries-line',
        type: 'line',
        source: 'adjacent-boundaries',
        paint: {
          'line-color': '#2e5140',
          'line-width': 1.1,
          'line-opacity': 0.5,
          'line-dasharray': [3, 3],
        },
      });
    }

    if (!map.getSource('steenwijkerland-boundary')) {
      map.addSource('steenwijkerland-boundary', {
        type: 'geojson',
        data: (boundaryRef.current || EMPTY_FC) as any,
      });
    }
    if (!map.getLayer('gm1708-fill')) {
      map.addLayer({
        id: 'gm1708-fill',
        type: 'fill',
        source: 'steenwijkerland-boundary',
        paint: {
          'fill-color': '#38bdf8',
          'fill-opacity': 0.05,
        },
      });
    }
    if (!map.getLayer('gm1708-line')) {
      map.addLayer({
        id: 'gm1708-line',
        type: 'line',
        source: 'steenwijkerland-boundary',
        paint: {
          'line-color': '#38bdf8',
          'line-width': ['interpolate', ['linear'], ['zoom'], 8, 1.5, 13, 2.6],
          'line-opacity': 0.88,
        },
      });
    }

    if (!map.getSource('ndw-charging')) {
      map.addSource('ndw-charging', {
        type: 'geojson',
        data: (chargingRef.current || EMPTY_FC) as any,
      });
    }

    if (!map.getLayer('ndw-charging-outage-halo')) {
      map.addLayer({
        id: 'ndw-charging-outage-halo',
        type: 'circle',
        source: 'ndw-charging',
        filter: ['==', ['get', 'has_outage'], true],
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 7, 12, 11, 16, 15],
          'circle-color': '#ef4444',
          'circle-opacity': 0.25,
        },
      });
    }

    if (!map.getLayer('ndw-charging-circle')) {
      map.addLayer({
        id: 'ndw-charging-circle',
        type: 'circle',
        source: 'ndw-charging',
        paint: {
          'circle-radius': [
            'interpolate',
            ['linear'],
            ['zoom'],
            8,
            ['case', ['==', ['get', 'is_fast_charger'], true], 5.5, 3.8],
            12,
            ['case', ['==', ['get', 'is_fast_charger'], true], 8.5, 5.8],
            16,
            ['case', ['==', ['get', 'is_fast_charger'], true], 12, 8.2],
          ],
          'circle-color': [
            'case',
            ['==', ['get', 'status'], 'out_of_order'],
            '#ef4444',
            ['==', ['get', 'has_outage'], true],
            '#f87171',
            [
              'all',
              ['>', ['coalesce', ['get', 'occupied_connectors'], 0], 0],
              ['>', ['coalesce', ['get', 'available_connectors'], 0], 0],
            ],
            '#eab308',
            ['==', ['get', 'status'], 'occupied'],
            '#f97316',
            ['==', ['get', 'status'], 'available'],
            '#22c55e',
            '#60756a',
          ],
          'circle-stroke-width': [
            'case',
            ['==', ['get', 'is_fast_charger'], true],
            2.2,
            [
              'all',
              ['>', ['coalesce', ['get', 'occupied_connectors'], 0], 0],
              ['>', ['coalesce', ['get', 'available_connectors'], 0], 0],
            ],
            2.0,
            1.4,
          ],
          'circle-stroke-color': [
            'case',
            ['==', ['get', 'is_fast_charger'], true],
            '#fbbf24',
            [
              'all',
              ['>', ['coalesce', ['get', 'occupied_connectors'], 0], 0],
              ['>', ['coalesce', ['get', 'available_connectors'], 0], 0],
            ],
            '#22c55e',
            '#060e0a',
          ],
          'circle-opacity': 0.94,
        },
      });
    }

    if (!map.getSource('ndw-charging-pulses')) {
      map.addSource('ndw-charging-pulses', {
        type: 'geojson',
        data: EMPTY_FC as any,
      });
    }

    if (!map.getLayer('ndw-charging-pulse-wave1')) {
      map.addLayer({
        id: 'ndw-charging-pulse-wave1',
        type: 'circle',
        source: 'ndw-charging-pulses',
        paint: {
          'circle-radius': ['get', 'r1'],
          'circle-color': ['get', 'color'],
          'circle-opacity': ['get', 'fillOpacity1'],
          'circle-stroke-width': 2.6,
          'circle-stroke-color': ['get', 'color'],
          'circle-stroke-opacity': ['get', 'strokeOpacity1'],
        },
      });
    }

    if (!map.getLayer('ndw-charging-pulse-wave2')) {
      map.addLayer({
        id: 'ndw-charging-pulse-wave2',
        type: 'circle',
        source: 'ndw-charging-pulses',
        paint: {
          'circle-radius': ['get', 'r2'],
          'circle-color': ['get', 'color'],
          'circle-opacity': 0,
          'circle-stroke-width': 1.8,
          'circle-stroke-color': ['get', 'accentColor'],
          'circle-stroke-opacity': ['get', 'strokeOpacity2'],
        },
      });
    }

    if (!map.getLayer('ndw-charging-pulse-label')) {
      map.addLayer({
        id: 'ndw-charging-pulse-label',
        type: 'symbol',
        source: 'ndw-charging-pulses',
        layout: {
          'text-field': ['get', 'label'],
          'text-size': 11,
          'text-offset': [0, -1.75],
          'text-anchor': 'bottom',
          'text-allow-overlap': true,
          'text-ignore-placement': true,
        },
        paint: {
          'text-color': ['get', 'accentColor'],
          'text-halo-color': '#060e0a',
          'text-halo-width': 2,
          'text-opacity': ['get', 'labelOpacity'],
        },
      });
    }

    if (!map.getLayer('ndw-charging-label')) {
      map.addLayer({
        id: 'ndw-charging-label',
        type: 'symbol',
        source: 'ndw-charging',
        minzoom: 13.5,
        layout: {
          'text-field': [
            'case',
            ['has', 'energy_eur_kwh'],
            ['concat', '€', ['to-string', ['get', 'energy_eur_kwh']]],
            '',
          ],
          'text-size': 10.5,
          'text-offset': [0, 1.45],
          'text-anchor': 'top',
          'text-allow-overlap': false,
        },
        paint: {
          'text-color': currentStyleKeyRef.current === 'positron' ? '#060e0a' : '#f5f6f4',
          'text-halo-color': currentStyleKeyRef.current === 'positron' ? '#f5f6f4' : '#060e0a',
          'text-halo-width': 1.5,
        },
      });
    }
  };

  // ---------- Leaflet 2D Canvas helpers ----------
  const applyLeafletTileLayer = (lMap: L.Map, styleKey: BaseStyleKey) => {
    if (leafletTileLayerRef.current) {
      lMap.removeLayer(leafletTileLayerRef.current);
      leafletTileLayerRef.current = null;
    }

    const containerEl = lMap.getContainer();
    if (styleKey === 'dark') {
      containerEl.classList.add('ndw-leaflet-dark');
    } else {
      containerEl.classList.remove('ndw-leaflet-dark');
    }

    const url = styleKey === 'satellite' ? SATELLITE_TILE_URL : OSM_TILE_URL;
    const attribution =
      styleKey === 'satellite'
        ? '&copy; Esri &copy; Earthstar Geographics'
        : '&copy; OpenStreetMap-bijdragers';

    const tile = L.tileLayer(url, {
      maxZoom: 19,
      attribution,
    }).addTo(lMap);
    leafletTileLayerRef.current = tile;
  };

  const showLeafletStickyPopup = (
    lMap: L.Map,
    lngLat: [number, number],
    props: NdwChargingProperties
  ) => {
    if (leafletHoverPopupRef.current) {
      lMap.closePopup(leafletHoverPopupRef.current);
      leafletHoverPopupRef.current = null;
    }
    const pop = L.popup({
      closeButton: true,
      autoClose: true,
      maxWidth: 340,
      offset: [0, -8],
    })
      .setLatLng([lngLat[1], lngLat[0]])
      .setContent(buildChargingPopupHtml(props))
      .openOn(lMap);

    const el = pop.getElement();
    const btn = el?.querySelector('[data-open-detail="1"]');
    if (btn) {
      btn.addEventListener('click', () => {
        onSelectRef.current({ properties: props, lngLat });
      });
    }
    leafletStickyPopupRef.current = pop;
  };

  const syncLeafletBoundaries = (lMap: L.Map) => {
    if (leafletAdjacentLayerRef.current) {
      lMap.removeLayer(leafletAdjacentLayerRef.current);
      leafletAdjacentLayerRef.current = null;
    }
    if (adjacentRef.current && adjacentRef.current.features?.length) {
      leafletAdjacentLayerRef.current = L.geoJSON(adjacentRef.current as any, {
        interactive: false,
        style: {
          color: '#2e5140',
          weight: 1.1,
          opacity: 0.5,
          dashArray: '4 4',
          fillOpacity: 0,
        },
      }).addTo(lMap);
    }

    if (leafletBoundaryLayerRef.current) {
      lMap.removeLayer(leafletBoundaryLayerRef.current);
      leafletBoundaryLayerRef.current = null;
    }
    if (boundaryRef.current) {
      leafletBoundaryLayerRef.current = L.geoJSON(boundaryRef.current as any, {
        interactive: false,
        style: {
          color: '#38bdf8',
          weight: 2.2,
          opacity: 0.88,
          fillColor: '#38bdf8',
          fillOpacity: 0.05,
        },
      }).addTo(lMap);
    }
  };

  const syncLeafletStations = (lMap: L.Map, data: NdwGeoJsonCollection<NdwChargingProperties>) => {
    const group = leafletStationsLayerRef.current;
    const renderer = leafletCanvasRef.current;
    if (!group || !renderer) return;

    group.clearLayers();
    for (const feat of data.features) {
      if (feat.geometry.type !== 'Point') continue;
      const [lon, lat] = feat.geometry.coordinates;
      const props = feat.properties;
      const st = getStationMarkerStyle(props);

      if (st.hasOutage) {
        L.circleMarker([lat, lon], {
          renderer,
          interactive: false,
          radius: st.radius + 5,
          fillColor: '#ef4444',
          fillOpacity: 0.25,
          stroke: false,
        }).addTo(group);
      }

      const marker = L.circleMarker([lat, lon], {
        renderer,
        radius: st.radius,
        fillColor: st.fillColor,
        fillOpacity: 0.94,
        color: st.strokeColor,
        weight: st.strokeWidth,
      });

      marker.on('mouseover', () => {
        if (leafletStickyPopupRef.current && lMap.hasLayer(leafletStickyPopupRef.current)) {
          return;
        }
        const pop = L.popup({
          closeButton: false,
          autoClose: false,
          closeOnClick: false,
          maxWidth: 300,
          offset: [0, -8],
        })
          .setLatLng([lat, lon])
          .setContent(buildChargingPopupHtml(props));
        pop.addTo(lMap);
        leafletHoverPopupRef.current = pop;
      });

      marker.on('mouseout', () => {
        if (leafletHoverPopupRef.current) {
          lMap.removeLayer(leafletHoverPopupRef.current);
          leafletHoverPopupRef.current = null;
        }
      });

      marker.on('click', () => {
        const lngLat: [number, number] = [lon, lat];
        showLeafletStickyPopup(lMap, lngLat, props);
        onSelectRef.current({ properties: props, lngLat });
      });

      marker.addTo(group);
    }
  };

  // Initialize MapLibre GL JS (OpenFreeMap Dark default) with automatic Leaflet 2D Canvas fallback
  useEffect(() => {
    const container = containerRef.current;
    if (!container || mapRef.current || leafletMapRef.current) return;

    const initLeafletFallback = () => {
      container.innerHTML = '';
      setEngine('leaflet');

      const lMap = L.map(container, {
        center: [GM1708_CENTER[1], GM1708_CENTER[0]],
        zoom: Math.round(GM1708_ZOOM),
        minZoom: 6,
        maxZoom: 18,
        zoomControl: false,
        attributionControl: false,
      });

      L.control.zoom({ position: 'topright' }).addTo(lMap);
      L.control.scale({ position: 'bottomleft', imperial: false, maxWidth: 110 }).addTo(lMap);

      applyLeafletTileLayer(lMap, currentStyleKeyRef.current);

      const renderer = L.canvas({ padding: 0.5 });
      leafletCanvasRef.current = renderer;

      syncLeafletBoundaries(lMap);

      const stationsGroup = L.layerGroup().addTo(lMap);
      leafletStationsLayerRef.current = stationsGroup;

      const pulsesGroup = L.layerGroup().addTo(lMap);
      leafletPulsesLayerRef.current = pulsesGroup;

      syncLeafletStations(lMap, chargingRef.current);
      leafletMapRef.current = lMap;
    };

    // Always attempt OpenFreeMap Dark via MapLibre GL JS first (default basemap);
    // only fall back to Leaflet 2D Canvas if WebGL2 initialization throws (e.g. GPUInitializationError).
    try {
      const map = new maplibregl.Map({
        container,
        style: BASE_STYLES.dark.style,
        center: GM1708_CENTER,
        zoom: GM1708_ZOOM,
        minZoom: 6.5,
        maxZoom: 18.5,
        attributionControl: false,
        canvasContextAttributes: {
          failIfMajorPerformanceCaveat: false,
        },
      });

      map.addControl(new maplibregl.NavigationControl({ showCompass: true }), 'top-right');
      map.addControl(
        new maplibregl.ScaleControl({ maxWidth: 110, unit: 'metric' }),
        'bottom-left'
      );

      map.on('style.load', () => {
        styleReadyRef.current = true;
        attachOverlayLayers(map);
      });

      map.on('mouseenter', 'ndw-charging-circle', (e) => {
        map.getCanvas().style.cursor = 'pointer';
        const feat = e.features?.[0];
        if (!feat || feat.geometry.type !== 'Point') return;
        const id = String(feat.properties?.id || '');
        const fullProps = chargingByIdRef.current.get(id);
        if (!fullProps) return;
        const coords = feat.geometry.coordinates as [number, number];

        hoverPopupRef.current?.remove();
        hoverPopupRef.current = new maplibregl.Popup({
          closeButton: false,
          closeOnClick: false,
          maxWidth: '300px',
          offset: 12,
        })
          .setLngLat(coords)
          .setHTML(buildChargingPopupHtml(fullProps))
          .addTo(map);
      });

      map.on('mouseleave', 'ndw-charging-circle', () => {
        map.getCanvas().style.cursor = '';
        hoverPopupRef.current?.remove();
        hoverPopupRef.current = null;
      });

      map.on('click', 'ndw-charging-circle', (e) => {
        const feat = e.features?.[0];
        if (!feat || feat.geometry.type !== 'Point') return;
        const id = String(feat.properties?.id || '');
        const fullProps = chargingByIdRef.current.get(id);
        if (!fullProps) return;
        const coords = feat.geometry.coordinates as [number, number];
        showStickyPopup(map, coords, fullProps);
        onSelectRef.current({ properties: fullProps, lngLat: coords });
      });

      mapRef.current = map;
      setEngine('maplibre');
    } catch {
      initLeafletFallback();
    }

    return () => {
      if (pulseRafRef.current !== null) {
        cancelAnimationFrame(pulseRafRef.current);
        pulseRafRef.current = null;
      }
      hoverPopupRef.current?.remove();
      popupRef.current?.remove();
      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null;
      }
      styleReadyRef.current = false;

      if (leafletMapRef.current) {
        leafletMapRef.current.remove();
        leafletMapRef.current = null;
      }
      leafletTileLayerRef.current = null;
      leafletBoundaryLayerRef.current = null;
      leafletAdjacentLayerRef.current = null;
      leafletStationsLayerRef.current = null;
      leafletPulsesLayerRef.current = null;
      leafletCanvasRef.current = null;
      leafletHoverPopupRef.current = null;
      leafletStickyPopupRef.current = null;
    };
  }, []);

  // Switch basemap style cleanly (OpenFreeMap Dark / Licht / Satelliet, or Leaflet OSM Dark / Licht / Satelliet)
  const handleBaseStyleChange = (nextKey: BaseStyleKey) => {
    setBaseStyle(nextKey);
    currentStyleKeyRef.current = nextKey;

    if (mapRef.current) {
      styleReadyRef.current = false;
      mapRef.current.setStyle(BASE_STYLES[nextKey].style);
    } else if (leafletMapRef.current) {
      applyLeafletTileLayer(leafletMapRef.current, nextKey);
    }
  };

  // Sync boundary sources
  useEffect(() => {
    if (mapRef.current && styleReadyRef.current) {
      if (boundary) {
        const src = mapRef.current.getSource('steenwijkerland-boundary') as
          | maplibregl.GeoJSONSource
          | undefined;
        src?.setData(boundary as any);
      }
    } else if (leafletMapRef.current) {
      syncLeafletBoundaries(leafletMapRef.current);
    }
  }, [boundary, engine]);

  useEffect(() => {
    if (mapRef.current && styleReadyRef.current) {
      if (adjacentBoundaries) {
        const src = mapRef.current.getSource('adjacent-boundaries') as
          | maplibregl.GeoJSONSource
          | undefined;
        src?.setData(adjacentBoundaries as any);
      }
    } else if (leafletMapRef.current) {
      syncLeafletBoundaries(leafletMapRef.current);
    }
  }, [adjacentBoundaries, engine]);

  // Sync charging GeoJSON source
  useEffect(() => {
    if (mapRef.current && styleReadyRef.current) {
      const src = mapRef.current.getSource('ndw-charging') as maplibregl.GeoJSONSource | undefined;
      src?.setData(charging as any);
    } else if (leafletMapRef.current) {
      syncLeafletStations(leafletMapRef.current, charging);
    }
  }, [charging, engine]);

  // 60fps pulse animation loop for plug-in (aansluiten) and unplug (loskoppelen) effects
  useEffect(() => {
    if (pulseRafRef.current !== null) {
      cancelAnimationFrame(pulseRafRef.current);
      pulseRafRef.current = null;
    }

    const activeList = pulseEffects || [];

    // --- MapLibre WebGL2 pulse loop ---
    if (mapRef.current) {
      const map = mapRef.current;
      if (!styleReadyRef.current) return;
      const src = map.getSource('ndw-charging-pulses') as maplibregl.GeoJSONSource | undefined;
      if (!src) return;

      if (activeList.length === 0) {
        src.setData(EMPTY_FC as any);
        return;
      }

      const tick = () => {
        const m = mapRef.current;
        if (!m || !styleReadyRef.current) return;
        const pulseSrc = m.getSource('ndw-charging-pulses') as maplibregl.GeoJSONSource | undefined;
        if (!pulseSrc) return;

        const now = performance.now();
        const features: any[] = [];
        let stillActive = false;

        for (const eff of pulseEffectsRef.current) {
          const elapsed = now - eff.startedAtPerfMs;
          if (elapsed < 0 || elapsed >= eff.durationMs) continue;
          stillActive = true;

          const t = Math.min(1, Math.max(0, elapsed / eff.durationMs));
          const easeOut = 1 - Math.pow(1 - t, 3);
          const t2 = Math.min(1, Math.max(0, (t - 0.16) / 0.84));
          const easeOut2 = 1 - Math.pow(1 - t2, 3);

          const isPlugIn = eff.type === 'plug_in';
          const r1 = isPlugIn ? 7 + easeOut * 30 : 28 - easeOut * 19;
          const r2 = isPlugIn ? 6 + easeOut2 * 22 : 8 + easeOut2 * 24;
          const strokeOpacity1 = Math.max(0, (1 - t) * 0.95);
          const fillOpacity1 = Math.max(0, (1 - t) * (isPlugIn ? 0.34 : 0.22));
          const strokeOpacity2 = t > 0.16 ? Math.max(0, (1 - t2) * 0.8) : 0;
          const labelOpacity = t < 0.15 ? t / 0.15 : t > 0.72 ? Math.max(0, (1 - t) / 0.28) : 1;

          features.push({
            type: 'Feature',
            geometry: { type: 'Point', coordinates: eff.lngLat },
            properties: {
              r1,
              r2,
              color: isPlugIn ? '#f59e0b' : '#10b981',
              accentColor: isPlugIn ? '#fde68a' : '#6ee7b7',
              strokeOpacity1,
              fillOpacity1,
              strokeOpacity2,
              label: eff.label,
              labelOpacity,
            },
          });
        }

        pulseSrc.setData({ type: 'FeatureCollection', features } as any);

        if (stillActive) {
          pulseRafRef.current = requestAnimationFrame(tick);
        } else {
          pulseRafRef.current = null;
        }
      };

      pulseRafRef.current = requestAnimationFrame(tick);
      return () => {
        if (pulseRafRef.current !== null) {
          cancelAnimationFrame(pulseRafRef.current);
          pulseRafRef.current = null;
        }
      };
    }

    // --- Leaflet 2D Canvas pulse loop ---
    if (leafletMapRef.current && leafletPulsesLayerRef.current && leafletCanvasRef.current) {
      const pulsesGroup = leafletPulsesLayerRef.current;
      const renderer = leafletCanvasRef.current;

      if (activeList.length === 0) {
        pulsesGroup.clearLayers();
        return;
      }

      const tickLeaflet = () => {
        if (!leafletMapRef.current || !leafletPulsesLayerRef.current) return;
        pulsesGroup.clearLayers();

        const now = performance.now();
        let stillActive = false;

        for (const eff of pulseEffectsRef.current) {
          const elapsed = now - eff.startedAtPerfMs;
          if (elapsed < 0 || elapsed >= eff.durationMs) continue;
          stillActive = true;

          const t = Math.min(1, Math.max(0, elapsed / eff.durationMs));
          const easeOut = 1 - Math.pow(1 - t, 3);
          const t2 = Math.min(1, Math.max(0, (t - 0.16) / 0.84));
          const easeOut2 = 1 - Math.pow(1 - t2, 3);

          const isPlugIn = eff.type === 'plug_in';
          const color = isPlugIn ? '#f59e0b' : '#10b981';
          const accentColor = isPlugIn ? '#fde68a' : '#6ee7b7';
          const r1 = isPlugIn ? 7 + easeOut * 30 : 28 - easeOut * 19;
          const r2 = isPlugIn ? 6 + easeOut2 * 22 : 8 + easeOut2 * 24;
          const strokeOpacity1 = Math.max(0, (1 - t) * 0.95);
          const fillOpacity1 = Math.max(0, (1 - t) * (isPlugIn ? 0.34 : 0.22));
          const strokeOpacity2 = t > 0.16 ? Math.max(0, (1 - t2) * 0.8) : 0;
          const labelOpacity = t < 0.15 ? t / 0.15 : t > 0.72 ? Math.max(0, (1 - t) / 0.28) : 1;

          const latLng: [number, number] = [eff.lngLat[1], eff.lngLat[0]];

          L.circleMarker(latLng, {
            renderer,
            interactive: false,
            radius: r1,
            color,
            weight: 2.4,
            opacity: strokeOpacity1,
            fillColor: color,
            fillOpacity: fillOpacity1,
          }).addTo(pulsesGroup);

          if (strokeOpacity2 > 0.02) {
            L.circleMarker(latLng, {
              renderer,
              interactive: false,
              radius: r2,
              color: accentColor,
              weight: 1.6,
              opacity: strokeOpacity2,
              fillOpacity: 0,
            }).addTo(pulsesGroup);
          }

          if (eff.label && labelOpacity > 0.05) {
            L.marker(latLng, {
              interactive: false,
              icon: L.divIcon({
                className: 'ndw-leaflet-pulse-label',
                html: `<div style="color:${accentColor};opacity:${labelOpacity.toFixed(2)};font-size:11px;font-weight:700;text-shadow:0 1px 4px #060e0a,0 0 2px #060e0a;transform:translate(-50%,-150%);white-space:nowrap;">${escapeHtml(eff.label)}</div>`,
                iconSize: [0, 0],
              }),
            }).addTo(pulsesGroup);
          }
        }

        if (stillActive) {
          pulseRafRef.current = requestAnimationFrame(tickLeaflet);
        } else {
          pulseRafRef.current = null;
        }
      };

      pulseRafRef.current = requestAnimationFrame(tickLeaflet);
      return () => {
        if (pulseRafRef.current !== null) {
          cancelAnimationFrame(pulseRafRef.current);
          pulseRafRef.current = null;
        }
      };
    }
  }, [pulseEffects, engine]);

  // Center GM1708 trigger
  useEffect(() => {
    if (centerTrigger === 0) return;
    if (mapRef.current) {
      mapRef.current.flyTo({
        center: GM1708_CENTER,
        zoom: GM1708_ZOOM,
        duration: 650,
      });
    } else if (leafletMapRef.current) {
      leafletMapRef.current.flyTo([GM1708_CENTER[1], GM1708_CENTER[0]], Math.round(GM1708_ZOOM), {
        duration: 0.65,
      });
    }
  }, [centerTrigger]);

  // Fly to searched or ranked charging station
  useEffect(() => {
    if (!flyToRequest) return;
    if (mapRef.current) {
      const map = mapRef.current;
      map.flyTo({
        center: flyToRequest.lngLat,
        zoom: flyToRequest.zoom ?? 15.5,
        duration: 750,
      });
      if (flyToRequest.properties) {
        showStickyPopup(map, flyToRequest.lngLat, flyToRequest.properties);
      }
    } else if (leafletMapRef.current) {
      const lMap = leafletMapRef.current;
      lMap.flyTo(
        [flyToRequest.lngLat[1], flyToRequest.lngLat[0]],
        Math.round(flyToRequest.zoom ?? 16),
        { duration: 0.75 }
      );
      if (flyToRequest.properties) {
        showLeafletStickyPopup(lMap, flyToRequest.lngLat, flyToRequest.properties);
      }
    }
  }, [flyToRequest]);

  return (
    <div className="w-full h-full relative isolate">
      <div ref={containerRef} className="w-full h-full" />

      {/* Basemap Style Switcher (OpenFreeMap Dark default / Licht / Satelliet) */}
      <div className="absolute bottom-3 right-3 z-[500] inline-flex rounded-[4px] border border-[#1b3829] bg-[#0b1a13]/95 p-0.5 shadow-lg">
        {(Object.keys(BASE_STYLES) as BaseStyleKey[]).map((key) => (
          <button
            key={key}
            type="button"
            onClick={() => handleBaseStyleChange(key)}
            className={`px-2 py-1 text-[10.5px] font-semibold rounded-[3px] transition-colors cursor-pointer ${
              baseStyle === key
                ? 'bg-[#162f23] text-[#f59e0b]'
                : 'text-[#9bb0a4] hover:text-[#f5f6f4]'
            }`}
          >
            {BASE_STYLES[key].label}
          </button>
        ))}
      </div>
    </div>
  );
};
