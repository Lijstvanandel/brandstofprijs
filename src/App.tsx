import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ChargingExportFilters,
  ChargingStationSummary,
  ChargingTimelineRange,
  DEFAULT_NDW_VISIBILITY,
  NdwChargingProperties,
  NdwGeoJsonCollection,
  NdwLayerVisibility,
  NdwScope,
  SelectedNdwItem,
} from './types/ndw';
import { useMunicipalityBoundary } from './hooks/useMunicipalityBoundary';
import { useNdwData } from './hooks/useNdwData';
import { useOslAuth } from './hooks/useOslAuth';
import { ExportFormat } from './lib/oslAuth';
import { AppViewMode, NdwTopBar, SearchCandidate } from './components/NdwTopBar';
import { NdwLayerPanel } from './components/NdwLayerPanel';
import { NdwMap } from './components/NdwMap';
import { NdwDetailDrawer } from './components/NdwDetailDrawer';
import { NdwStatusModal } from './components/NdwStatusModal';
import { AnalyticsTab, ChargingAnalyticsView } from './components/ChargingAnalyticsView';
import { ChargingTimelineView, SpeedMultiplier } from './components/ChargingTimelineView';
import { AttributionFooter } from './components/AttributionFooter';
import { EmbedDataproductModal } from './components/EmbedDataproductModal';

export default function App() {
  const isEmbed = useMemo(() => {
    if (typeof window === 'undefined') return false;
    const params = new URLSearchParams(window.location.search);
    return params.get('embed') === 'true' || params.get('embed') === '1';
  }, []);

  const [scope, setScope] = useState<NdwScope>('gm1708');
  const [viewMode, setViewMode] = useState<AppViewMode>('map');
  const [timelineRange, setTimelineRange] = useState<ChargingTimelineRange>('day');
  const [timelineWeekKey, setTimelineWeekKey] = useState<string | null>(null);
  const [requestedTimelineSpeed, setRequestedTimelineSpeed] = useState<SpeedMultiplier | null>(null);
  const [analyticsTab, setAnalyticsTab] = useState<AnalyticsTab>('rankings');
  const [visibility, setVisibility] = useState<NdwLayerVisibility>(DEFAULT_NDW_VISIBILITY);
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(false);
  const [selected, setSelected] = useState<SelectedNdwItem | null>(null);
  const [statusModalOpen, setStatusModalOpen] = useState<boolean>(false);
  const [embedModalOpen, setEmbedModalOpen] = useState<boolean>(false);
  const [centerTrigger, setCenterTrigger] = useState<number>(0);
  const [flyToRequest, setFlyToRequest] = useState<{
    lngLat: [number, number];
    zoom?: number;
    properties?: NdwChargingProperties;
    seq: number;
  } | null>(null);
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [exportMessage, setExportMessage] = useState<string | null>(null);

  const oslAuth = useOslAuth(isEmbed);
  const { boundary, adjacentBoundaries } = useMunicipalityBoundary();

  const handleScopeUnauthorized = useCallback(() => {
    oslAuth.invalidateSession();
    setScope('gm1708');
  }, [oslAuth]);

  const ndwData = useNdwData(scope, {
    getAccessToken: oslAuth.getValidAccessToken,
    onScopeUnauthorized: handleScopeUnauthorized,
  });

  const executeDownload = useCallback(
    async (format: ExportFormat, filters?: ChargingExportFilters) => {
      const token = await oslAuth.getValidAccessToken();
      if (!token) {
        void oslAuth.startLogin({ type: 'export', format, filters });
        return;
      }

      setIsExporting(true);
      setExportMessage(null);
      try {
        const baseEndpoint = format === 'csv' ? '/api/ndw/export.csv' : '/api/ndw/export.json';
        const params = new URLSearchParams();
        if (filters) {
          if (filters.dataset) params.set('dataset', filters.dataset);
          if (filters.period) params.set('period', filters.period);
          if (filters.week) params.set('week', filters.week);
          if (filters.day) params.set('day', filters.day);
          if (filters.from) params.set('from', filters.from);
          if (filters.to) params.set('to', filters.to);
          if (filters.eventType && filters.eventType !== 'all') {
            params.set('eventType', filters.eventType);
          }
          if (filters.power && filters.power !== 'all') params.set('power', filters.power);
          if (filters.operator) params.set('operator', filters.operator);
          if (filters.city) params.set('city', filters.city);
          if (filters.source && filters.source !== 'all') params.set('source', filters.source);
        }
        const qs = params.toString();
        const endpoint = qs ? `${baseEndpoint}?${qs}` : baseEndpoint;

        const res = await fetch(endpoint, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.status === 401 || res.status === 403) {
          oslAuth.invalidateSession();
          void oslAuth.startLogin({ type: 'export', format, filters });
          return;
        }
        if (!res.ok) {
          throw new Error(`Export mislukt (HTTP ${res.status})`);
        }
        const blob = await res.blob();
        const disposition = res.headers.get('content-disposition') || '';
        const filenameMatch = disposition.match(/filename="?([^"]+)"?/i);
        const downloadName =
          filenameMatch?.[1] || `brandstof-steenwijkerland-gm1708-logging.${format}`;

        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = downloadName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      } catch (err: any) {
        setExportMessage(err?.message || 'Export mislukt');
      } finally {
        setIsExporting(false);
      }
    },
    [oslAuth]
  );

  // Resume pending OSL SSO action after login
  useEffect(() => {
    if (!oslAuth.pendingAction) return;
    const action = oslAuth.pendingAction;
    oslAuth.clearPendingAction();

    if (action.type === 'enable_heel_nl') {
      setScope('all');
    } else if (action.type === 'export') {
      setViewMode('analytics');
      void executeDownload(action.format, action.filters);
    } else if (action.type === 'set_timeline_speed') {
      setTimelineRange(action.range);
      setRequestedTimelineSpeed(action.speed);
      setViewMode('timeline');
    }
  }, [oslAuth, executeDownload]);

  const handleRequestSsoTimelineSpeed = useCallback(
    async (speed: 4 | 8, range: ChargingTimelineRange) => {
      const token = await oslAuth.getValidAccessToken();
      if (!token) {
        void oslAuth.startLogin({ type: 'set_timeline_speed', speed, range });
        return;
      }
      setRequestedTimelineSpeed(speed);
    },
    [oslAuth]
  );

  const handleScopeChange = useCallback(
    async (nextScope: NdwScope) => {
      if (nextScope === 'gm1708') {
        setScope('gm1708');
        return;
      }
      const token = await oslAuth.getValidAccessToken();
      if (!token) {
        void oslAuth.startLogin({ type: 'enable_heel_nl' });
        return;
      }
      setScope('all');
    },
    [oslAuth]
  );

  // Filtered charging stations GeoJSON for the map
  const filteredCharging = useMemo<NdwGeoJsonCollection<NdwChargingProperties>>(() => {
    if (!visibility.charging) {
      return { type: 'FeatureCollection', features: [] };
    }
    const features = ndwData.charging.features.filter((f) => {
      const p = f.properties;
      if (visibility.powerFilter === 'fast' && !p.is_fast_charger) return false;
      if (visibility.powerFilter === 'regular' && p.is_fast_charger) return false;
      if (visibility.operatorFilter && p.operator_name !== visibility.operatorFilter) {
        return false;
      }
      const hasOutage = Boolean(p.has_outage || p.out_of_order_evses > 0 || p.status === 'out_of_order');
      const occupied = Math.max(0, p.total_connectors - p.available_connectors - p.out_of_order_evses);
      if (visibility.statusFilter === 'available' && p.available_connectors <= 0) return false;
      if (visibility.statusFilter === 'occupied' && occupied <= 0) return false;
      if (visibility.statusFilter === 'outage' && !hasOutage) return false;
      return true;
    });
    return { type: 'FeatureCollection', features };
  }, [ndwData.charging, visibility]);

  // Fast search index for charging stations
  const searchCandidates = useMemo<SearchCandidate[]>(() => {
    return ndwData.charging.features.map((f) => {
      const p = f.properties;
      const priceStr =
        typeof p.energy_eur_kwh === 'number'
          ? `€${p.energy_eur_kwh.toFixed(2).replace('.', ',')}/kWh`
          : '';
      return {
        id: p.id,
        label: p.address || p.name,
        sublabel: [
          p.city,
          p.operator_name,
          p.is_fast_charger ? `Snellader ${p.max_power_kw ?? ''} kW` : `${p.max_power_kw ?? ''} kW`,
          priceStr,
        ]
          .filter(Boolean)
          .join(' · '),
        lngLat: f.geometry.coordinates,
        properties: p,
      };
    });
  }, [ndwData.charging]);

  const focusFeatureOnMap = useCallback(
    (lngLat: [number, number], props: NdwChargingProperties) => {
      setViewMode('map');
      setSidebarOpen(false);
      setSelected({ properties: props, lngLat });
      setFlyToRequest((prev) => ({
        lngLat,
        zoom: 16,
        properties: props,
        seq: (prev?.seq ?? 0) + 1,
      }));
    },
    []
  );

  const handleFocusStationSummary = useCallback(
    (station: ChargingStationSummary) => {
      const match = ndwData.charging.features.find((f) => f.properties.id === station.id);
      if (match) {
        // Ensure filters don't hide the target station
        setVisibility(DEFAULT_NDW_VISIBILITY);
        focusFeatureOnMap(match.geometry.coordinates, match.properties);
      } else {
        setViewMode('map');
        setSidebarOpen(false);
        setFlyToRequest((prev) => ({
          lngLat: [station.lon, station.lat],
          zoom: 16,
          seq: (prev?.seq ?? 0) + 1,
        }));
      }
    },
    [ndwData.charging, focusFeatureOnMap]
  );

  const handleSelectSearchResult = useCallback(
    (candidate: SearchCandidate) => {
      setVisibility(DEFAULT_NDW_VISIBILITY);
      focusFeatureOnMap(candidate.lngLat, candidate.properties);
    },
    [focusFeatureOnMap]
  );

  const handleFilterOperatorOnMap = useCallback((operatorName: string) => {
    setVisibility({
      charging: true,
      statusFilter: 'all',
      powerFilter: 'all',
      operatorFilter: operatorName,
    });
    setViewMode('map');
    setSelected(null);
    setCenterTrigger((c) => c + 1);
  }, []);

  const handleOpenAnalytics = useCallback((tab: AnalyticsTab = 'rankings') => {
    setAnalyticsTab(tab);
    setViewMode('analytics');
    setSidebarOpen(false);
  }, []);

  const handleOpenTimeline = useCallback(
    (range: ChargingTimelineRange = 'day', weekKey: string | null = null) => {
      setTimelineRange(range);
      setTimelineWeekKey(weekKey);
      setViewMode('timeline');
      setSidebarOpen(false);
    },
    []
  );

  return (
    <div className="h-screen w-screen flex flex-col bg-[#060e0a] text-[#f5f6f4] overflow-hidden select-none">
      <NdwTopBar
        scope={scope}
        onScopeChange={(s) => void handleScopeChange(s)}
        viewMode={viewMode}
        onViewModeChange={setViewMode}
        status={ndwData.status}
        isRefreshing={ndwData.isRefreshing}
        onRefresh={() => void ndwData.refreshNow()}
        onCenterGm1708={() => setCenterTrigger((c) => c + 1)}
        onOpenStatus={() => setStatusModalOpen(true)}
        onOpenEmbed={() => setEmbedModalOpen(true)}
        onToggleSidebar={() => setSidebarOpen((v) => !v)}
        searchCandidates={searchCandidates}
        onSelectSearchResult={handleSelectSearchResult}
        oslAuthenticated={oslAuth.isAuthenticated}
        oslUser={oslAuth.user}
        oslAuthenticating={oslAuth.isAuthenticating}
        onOslLogout={() => {
          void oslAuth.logout();
          setScope('gm1708');
        }}
      />

      {/* Auth / Export / Error Banner */}
      {(ndwData.error || oslAuth.authError || exportMessage) && (
        <div className="px-4 py-2 bg-[#ef4444]/15 border-b border-[#ef4444]/40 text-[12px] text-[#f5f6f4] flex items-center justify-between gap-3 shrink-0">
          <span>{ndwData.error || oslAuth.authError || exportMessage}</span>
          {exportMessage && (
            <button
              type="button"
              onClick={() => setExportMessage(null)}
              className="text-[11px] font-bold text-[#f59e0b] hover:underline cursor-pointer"
            >
              Sluiten
            </button>
          )}
        </div>
      )}

      {/* Main Workspace */}
      <main className="flex-1 min-h-0 flex relative overflow-hidden">
        {viewMode === 'map' ? (
          <>
            <NdwLayerPanel
              open={sidebarOpen}
              onClose={() => setSidebarOpen(false)}
              scope={scope}
              onScopeChange={(s) => void handleScopeChange(s)}
              visibility={visibility}
              onVisibilityChange={setVisibility}
              analytics={ndwData.analytics}
              filteredCount={filteredCharging.features.length}
              onFocusStation={handleFocusStationSummary}
              onOpenAnalytics={handleOpenAnalytics}
              oslAuthenticated={oslAuth.isAuthenticated}
            />

            <div className="flex-1 min-w-0 relative h-full">
              <NdwMap
                boundary={boundary}
                adjacentBoundaries={adjacentBoundaries}
                charging={filteredCharging}
                centerTrigger={centerTrigger}
                flyToRequest={flyToRequest}
                onSelectFeature={setSelected}
              />

              <NdwDetailDrawer selected={selected} onClose={() => setSelected(null)} />
            </div>
          </>
        ) : viewMode === 'timeline' ? (
          <ChargingTimelineView
            initialRange={timelineRange}
            initialWeekKey={timelineWeekKey}
            requestedSpeed={requestedTimelineSpeed}
            onConsumeRequestedSpeed={() => setRequestedTimelineSpeed(null)}
            boundary={boundary}
            adjacentBoundaries={adjacentBoundaries}
            liveCharging={ndwData.charging}
            centerTrigger={centerTrigger}
            oslAuthenticated={oslAuth.isAuthenticated}
            oslAuthenticating={oslAuth.isAuthenticating}
            onRequestSsoSpeed={(sp, rng) => void handleRequestSsoTimelineSpeed(sp, rng)}
            onExport={(fmt, flt) => void executeDownload(fmt, flt)}
            isExporting={isExporting}
          />
        ) : (
          <ChargingAnalyticsView
            analytics={ndwData.analytics}
            activeTab={analyticsTab}
            onTabChange={setAnalyticsTab}
            onFocusStation={handleFocusStationSummary}
            onFilterOperatorOnMap={handleFilterOperatorOnMap}
            onOpenTimeline={handleOpenTimeline}
            onExport={(fmt, flt) => void executeDownload(fmt, flt)}
            isExporting={isExporting}
            oslAuthenticated={oslAuth.isAuthenticated}
            oslUser={oslAuth.user}
            oslAuthenticating={oslAuth.isAuthenticating}
            oslAuthError={oslAuth.authError}
            onOslLogin={() => void oslAuth.startLogin(null)}
            onOslLogout={() => {
              void oslAuth.logout();
              setScope('gm1708');
            }}
          />
        )}
      </main>

      <AttributionFooter
        isEmbed={isEmbed}
        onOpenEmbedModal={() => setEmbedModalOpen(true)}
      />

      <NdwStatusModal
        open={statusModalOpen}
        onClose={() => setStatusModalOpen(false)}
        status={ndwData.status}
        isRefreshing={ndwData.isRefreshing}
        onRefresh={() => void ndwData.refreshNow()}
      />

      <EmbedDataproductModal
        isOpen={embedModalOpen}
        onClose={() => setEmbedModalOpen(false)}
      />
    </div>
  );
}
