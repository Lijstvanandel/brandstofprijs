import React, { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import {
  AdjacentBoundariesCollection,
  MunicipalityBoundaryFeature,
} from '../types/radar';
import {
  NdwChargingProperties,
  NdwGeoJsonCollection,
  SelectedNdwItem,
} from '../types/ndw';

// [lat, lon] for Leaflet
export const GM1708_CENTER_LATLNG: [number, number] = [52.76, 6.03];
export const GM1708_ZOOM = 11;

// Strictly NO carto.com or cartocdn.com — only free, keyless OpenStreetMap & Esri tiles
type BaseLayerKey = 'osm-dark' | 'osm-light' | 'satellite';

const BASE_LAYERS: Record<
  BaseLayerKey,
  { label: string; url: string; maxZoom: number; className?: string }
> = {
  'osm-dark': {
    label: 'Donker',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    maxZoom: 19,
    className: 'osm-dark-tiles',
  },
  'osm-light': {
    label: 'OSM',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    maxZoom: 19,
  },
  satellite: {
    label: 'Satelliet',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    maxZoom: 18,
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

function buildTooltipHtml(p: NdwChargingProperties): string {
  const price =
    typeof p.energy_eur_kwh === 'number'
      ? ` · €${p.energy_eur_kwh.toFixed(2).replace('.', ',')}/kWh`
      : '';
  const status = p.has_outage
    ? `Storing (${p.out_of_order_evses})`
    : `${p.available_connectors}/${p.total_connectors} vrij`;
  return `<strong>${escapeHtml(p.address || p.name)}</strong><br/><span style="color:#9bb0a4">${escapeHtml(
    p.operator_name
  )} · ${escapeHtml(status)}${escapeHtml(price)}</span>`;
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
  onSelectFeature: (item: SelectedNdwItem | null) => void;
}

export const NdwMap: React.FC<NdwMapProps> = ({
  boundary,
  adjacentBoundaries,
  charging,
  centerTrigger,
  flyToRequest,
  onSelectFeature,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const tileLayerRef = useRef<L.TileLayer | null>(null);
  const canvasRendererRef = useRef<L.Canvas | null>(null);
  const adjacentLayerRef = useRef<L.GeoJSON | null>(null);
  const boundaryLayerRef = useRef<L.GeoJSON | null>(null);
  const chargingGroupRef = useRef<L.LayerGroup | null>(null);
  const activePopupRef = useRef<L.Popup | null>(null);

  const [baseLayer, setBaseLayer] = useState<BaseLayerKey>('osm-dark');

  const onSelectRef = useRef(onSelectFeature);
  onSelectRef.current = onSelectFeature;

  const openStationPopup = (
    map: L.Map,
    lngLat: [number, number],
    props: NdwChargingProperties
  ) => {
    const [lon, lat] = lngLat;
    const popup = L.popup({
      closeButton: true,
      autoPan: true,
      maxWidth: 340,
      offset: [0, -6],
    })
      .setLatLng([lat, lon])
      .setContent(buildChargingPopupHtml(props))
      .openOn(map);

    activePopupRef.current = popup;
    const el = popup.getElement();
    const btn = el?.querySelector('[data-open-detail="1"]');
    if (btn) {
      btn.addEventListener('click', () => {
        onSelectRef.current({ properties: props, lngLat });
      });
    }
  };

  // Initialize Leaflet map once
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = L.map(containerRef.current, {
      center: GM1708_CENTER_LATLNG,
      zoom: GM1708_ZOOM,
      minZoom: 7,
      maxZoom: 19,
      zoomControl: false,
      attributionControl: false,
      preferCanvas: true,
    });

    L.control.zoom({ position: 'topright' }).addTo(map);
    L.control.scale({ position: 'bottomleft', imperial: false, maxWidth: 110 }).addTo(map);

    const cfg = BASE_LAYERS['osm-dark'];
    tileLayerRef.current = L.tileLayer(cfg.url, {
      maxZoom: cfg.maxZoom,
      className: cfg.className || '',
    }).addTo(map);

    canvasRendererRef.current = L.canvas({ padding: 0.5 });
    chargingGroupRef.current = L.layerGroup().addTo(map);

    mapRef.current = map;

    // Ensure Leaflet recalculates dimensions cleanly after flex layout mounts
    const raf = window.requestAnimationFrame(() => {
      map.invalidateSize();
    });

    return () => {
      window.cancelAnimationFrame(raf);
      map.remove();
      mapRef.current = null;
      tileLayerRef.current = null;
      canvasRendererRef.current = null;
      adjacentLayerRef.current = null;
      boundaryLayerRef.current = null;
      chargingGroupRef.current = null;
      activePopupRef.current = null;
    };
  }, []);

  // Switch tile layer cleanly when user toggles Donker / OSM / Satelliet
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (tileLayerRef.current) {
      map.removeLayer(tileLayerRef.current);
    }
    const cfg = BASE_LAYERS[baseLayer];
    tileLayerRef.current = L.tileLayer(cfg.url, {
      maxZoom: cfg.maxZoom,
      className: cfg.className || '',
    }).addTo(map);
    tileLayerRef.current.bringToBack();
  }, [baseLayer]);

  // Render adjacent municipality outlines
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (adjacentLayerRef.current) {
      map.removeLayer(adjacentLayerRef.current);
      adjacentLayerRef.current = null;
    }
    if (!adjacentBoundaries || !adjacentBoundaries.features?.length) return;

    adjacentLayerRef.current = L.geoJSON(adjacentBoundaries as any, {
      interactive: false,
      style: {
        color: '#2e5140',
        weight: 1,
        opacity: 0.5,
        dashArray: '4 4',
        fillOpacity: 0,
      },
    }).addTo(map);
  }, [adjacentBoundaries]);

  // Render GM1708 Steenwijkerland boundary
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (boundaryLayerRef.current) {
      map.removeLayer(boundaryLayerRef.current);
      boundaryLayerRef.current = null;
    }
    if (!boundary) return;

    boundaryLayerRef.current = L.geoJSON(boundary as any, {
      interactive: false,
      style: {
        color: '#38bdf8',
        weight: 2.2,
        opacity: 0.88,
        fillColor: '#38bdf8',
        fillOpacity: 0.045,
      },
    }).addTo(map);
  }, [boundary]);

  // Render charging station markers on high-performance Leaflet Canvas
  useEffect(() => {
    const map = mapRef.current;
    const group = chargingGroupRef.current;
    const renderer = canvasRendererRef.current;
    if (!map || !group || !renderer) return;

    const renderMarkers = () => {
      group.clearLayers();
      const features = charging.features;
      const isLargeNationwide = features.length > 2500;
      const bounds = isLargeNationwide ? map.getBounds().pad(0.15) : null;

      let rendered = 0;
      const maxNationwideMarkers = 3500;

      for (const feat of features) {
        const [lon, lat] = feat.geometry.coordinates;
        if (bounds && !bounds.contains([lat, lon])) continue;
        if (isLargeNationwide && rendered >= maxNationwideMarkers) break;

        const p = feat.properties;
        const hasOutage = Boolean(
          p.has_outage || p.out_of_order_evses > 0 || p.status === 'out_of_order'
        );

        const fillColor =
          p.status === 'out_of_order'
            ? '#ef4444'
            : hasOutage
              ? '#f87171'
              : p.status === 'available'
                ? '#22c55e'
                : p.status === 'occupied'
                  ? '#f59e0b'
                  : '#60756a';

        const radius = p.is_fast_charger ? 8.5 : 6;

        // Subtle red outer ring for stations with outages
        if (hasOutage) {
          L.circleMarker([lat, lon], {
            renderer,
            radius: radius + 4.5,
            stroke: false,
            fillColor: '#ef4444',
            fillOpacity: 0.25,
            interactive: false,
          }).addTo(group);
        }

        const marker = L.circleMarker([lat, lon], {
          renderer,
          radius,
          color: p.is_fast_charger ? '#fbbf24' : '#060e0a',
          weight: p.is_fast_charger ? 2.4 : 1.5,
          fillColor,
          fillOpacity: 0.94,
        });

        marker.bindTooltip(buildTooltipHtml(p), {
          direction: 'top',
          offset: [0, -radius],
          className: 'ndw-leaflet-tooltip',
          opacity: 0.96,
        });

        marker.on('click', () => {
          openStationPopup(map, [lon, lat], p);
          onSelectRef.current({ properties: p, lngLat: [lon, lat] });
        });

        marker.addTo(group);
        rendered++;
      }
    };

    renderMarkers();

    // When showing Heel NL (77k points), re-cull to current map viewport on pan/zoom
    if (charging.features.length > 2500) {
      map.on('moveend', renderMarkers);
      return () => {
        map.off('moveend', renderMarkers);
      };
    }
  }, [charging]);

  // Center GM1708 trigger
  useEffect(() => {
    if (centerTrigger === 0 || !mapRef.current) return;
    mapRef.current.flyTo(GM1708_CENTER_LATLNG, GM1708_ZOOM, { duration: 0.6 });
  }, [centerTrigger]);

  // Fly to searched or ranked charging station
  useEffect(() => {
    if (!flyToRequest || !mapRef.current) return;
    const map = mapRef.current;
    const [lon, lat] = flyToRequest.lngLat;
    const zoom = Math.min(18, Math.round(flyToRequest.zoom ?? 16));
    map.flyTo([lat, lon], zoom, { duration: 0.7 });
    if (flyToRequest.properties) {
      openStationPopup(map, flyToRequest.lngLat, flyToRequest.properties);
    }
  }, [flyToRequest]);

  return (
    <div className="w-full h-full relative">
      <div ref={containerRef} className="w-full h-full" />

      {/* Compact Base Layer Switcher (Donker OSM / Standaard OSM / Satelliet) */}
      <div className="absolute bottom-3 right-3 z-[400] inline-flex rounded-[4px] border border-[#1b3829] bg-[#0b1a13]/95 p-0.5 shadow-lg">
        {(Object.keys(BASE_LAYERS) as BaseLayerKey[]).map((key) => (
          <button
            key={key}
            type="button"
            onClick={() => setBaseLayer(key)}
            className={`px-2 py-1 text-[10.5px] font-semibold rounded-[3px] transition-colors cursor-pointer ${
              baseLayer === key
                ? 'bg-[#162f23] text-[#f59e0b]'
                : 'text-[#9bb0a4] hover:text-[#f5f6f4]'
            }`}
          >
            {BASE_LAYERS[key].label}
          </button>
        ))}
      </div>
    </div>
  );
};
