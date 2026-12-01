export type NdwScope = 'all' | 'gm1708';

export type ChargingStatusFilter = 'all' | 'available' | 'occupied' | 'outage';
export type ChargingPowerFilter = 'all' | 'regular' | 'fast';

export interface NdwLayerVisibility {
  charging: boolean;
  statusFilter: ChargingStatusFilter;
  powerFilter: ChargingPowerFilter;
  operatorFilter: string | null;
}

export const DEFAULT_NDW_VISIBILITY: NdwLayerVisibility = {
  charging: true,
  statusFilter: 'all',
  powerFilter: 'all',
  operatorFilter: null,
};

export interface NdwChargingTariffSummary {
  id: string;
  currency: string;
  energy_eur_kwh: number | null;
  energy_max_eur_kwh: number | null;
  flat_eur: number | null;
  time_eur_h: number | null;
  parking_eur_h: number | null;
  vat_pct: number | null;
  is_green: boolean | null;
  alt_text: string | null;
  last_updated: string | null;
}

export interface NdwChargingConnectorGroup {
  connector_type: string;
  connector_format: string;
  power_type: string;
  power_kw: number | null;
  total: number;
  available: number;
  tariff_ids: string[];
}

export interface NdwChargingEvseDetail {
  uid: string;
  evse_id: string;
  status: string;
  connector_standard: string;
  connector_format: string;
  power_type: string;
  power_kw: number | null;
  max_voltage: number | null;
  max_amperage: number | null;
  tariff_ids: string[];
  last_updated?: string | null;
}

export interface NdwChargingProperties {
  id: string;
  layer: 'charging';
  name: string;
  address: string;
  city: string;
  postal_code: string;
  cpo_id: string;
  operator_name: string;
  owner_name: string;
  suboperator_name: string | null;
  total_connectors: number;
  available_connectors: number;
  charging_evses: number;
  out_of_order_evses: number;
  has_outage?: boolean;
  status: 'available' | 'occupied' | 'out_of_order' | 'unknown';
  max_power_kw: number | null;
  is_fast_charger: boolean;
  power_types: string[];
  connector_types: string[];
  parking_type: string | null;
  twentyfourseven: boolean | null;
  is_green_energy: boolean | null;
  capabilities: string[];
  energy_eur_kwh: number | null;
  flat_eur: number | null;
  parking_eur_h: number | null;
  tariff_currency: string;
  tariffs: NdwChargingTariffSummary[];
  availabilities: NdwChargingConnectorGroup[];
  evses: NdwChargingEvseDetail[];
  ocpi_enriched: boolean;
  last_updated: string | null;
  in_gm1708: boolean;
  in_region: boolean;
  // Live GM1708 occupancy metrics injected by ChargingStatsStore
  occupied_connectors?: number;
  occupancy_pct?: number | null;
  avg_session_min?: number | null;
  active_session_min?: number | null;
  sessions_count?: number;
}

export type NdwFeatureProperties = NdwChargingProperties;

export interface NdwGeoJsonFeature<P = NdwFeatureProperties> {
  type: 'Feature';
  geometry: { type: 'Point'; coordinates: [number, number] };
  properties: P;
}

export interface NdwGeoJsonCollection<P = NdwFeatureProperties> {
  type: 'FeatureCollection';
  features: Array<NdwGeoJsonFeature<P>>;
}

export interface NdwLayerStatus {
  ready: boolean;
  count: number;
  count_gm1708: number;
  updated: string | null;
  meta: Record<string, any>;
}

export interface NdwSourceStatus {
  url: string;
  last_modified: string | null;
  fetched_at: string | null;
  http_status: number | null;
}

export interface NdwStatusResponse {
  layers: {
    charging: NdwLayerStatus;
  };
  sources: {
    charging_locations: NdwSourceStatus;
    charging_ocpi: NdwSourceStatus;
    charging_tariffs: NdwSourceStatus;
  };
  errors: Record<string, string>;
  server_time: string;
}

export interface SelectedNdwItem {
  properties: NdwChargingProperties;
  lngLat: [number, number];
}

// ============================================================================
// GM1708 Laadpalen Bezetting, Tarieven, Rankings & Storingen Analytics
// ============================================================================

export interface ChargingStationSummary {
  id: string;
  name: string;
  address: string;
  city: string;
  postal_code: string;
  operator_name: string;
  max_power_kw: number | null;
  is_fast_charger: boolean;
  total_connectors: number;
  available_connectors: number;
  occupied_connectors: number;
  out_of_order_evses: number;
  has_outage: boolean;
  status: 'available' | 'occupied' | 'out_of_order' | 'unknown';
  energy_eur_kwh: number | null;
  flat_eur: number | null;
  parking_eur_h: number | null;
  occupancy_pct: number;
  current_occupancy_pct: number;
  avg_session_min: number | null;
  active_session_min: number | null;
  sessions_count: number;
  occupied_minutes_total: number;
  last_updated: string | null;
  lon: number;
  lat: number;
}

export interface ChargingOperatorRanking {
  rank: number;
  operator_name: string;
  locations_count: number;
  connectors_count: number;
  regular_locations_count: number;
  fast_locations_count: number;
  fast_connectors_count: number;
  available_connectors: number;
  occupied_connectors: number;
  out_of_order_connectors: number;
  locations_with_outage: number;
  current_occupancy_pct: number;
  avg_occupancy_pct: number;
  avg_session_min: number | null;
  avg_eur_kwh: number | null;
  min_eur_kwh: number | null;
  max_eur_kwh: number | null;
  sessions_count: number;
  popularity_score: number;
}

export interface ChargingHourlyTrendPoint {
  hour_iso: string;
  ts_ms: number;
  label: string;
  day_label: string;
  samples: number;
  avg_occupancy_pct: number;
  open_occupancy_pct: number;
  high_occupancy_pct: number;
  low_occupancy_pct: number;
  close_occupancy_pct: number;
  avg_occupied_connectors: number;
  avg_outage_locations: number;
  plug_ins: number;
  unplugs: number;
  source: 'live_poll' | 'reconstructed';
}

export type ChargingTimelineRange = 'day' | 'week';

export interface ChargingOccupancyEvent {
  id: string;
  ts_ms: number;
  ts_iso: string;
  station_id: string;
  address: string;
  city: string;
  operator_name: string;
  is_fast_charger: boolean;
  max_power_kw: number | null;
  type: 'plug_in' | 'unplug';
  delta: number;
  prev_occupied: number;
  new_occupied: number;
  total_connectors: number;
  lon: number;
  lat: number;
  source: 'live_poll' | 'ocpi_status';
}

export interface ChargingTimelineBucket {
  bucket_start_ms: number;
  bucket_end_ms: number;
  label: string;
  short_label: string;
  plug_ins: number;
  unplugs: number;
  occupancy_pct: number;
  occupied_connectors: number;
  total_operational: number;
}

export interface ChargingTimelinePeak {
  bucket_start_ms: number;
  bucket_end_ms: number;
  label: string;
  count: number;
  occupancy_pct: number;
  occupied_connectors: number;
}

export interface ChargingTimelinePeaksSummary {
  peak_plug_in: ChargingTimelinePeak | null;
  peak_unplug: ChargingTimelinePeak | null;
  peak_occupancy: ChargingTimelinePeak | null;
  hourly_profile: Array<{
    hour: number;
    label: string;
    plug_ins: number;
    unplugs: number;
  }>;
}

export interface ChargingTimelineResponse {
  municipality: 'GM1708';
  range: ChargingTimelineRange;
  generated_at: string;
  window_start_ms: number;
  window_end_ms: number;
  total_locations: number;
  total_connectors: number;
  total_operational_connectors: number;
  total_plug_ins: number;
  total_unplugs: number;
  live_poll_events: number;
  ocpi_status_events: number;
  baseline_occupied: Record<string, number>;
  events: ChargingOccupancyEvent[];
  buckets: ChargingTimelineBucket[];
  peaks: ChargingTimelinePeaksSummary;
}

export interface ChargingAnalyticsResponse {
  municipality: 'GM1708';
  generated_at: string;
  tracking_since: string;
  observed_polls: number;
  observed_minutes: number;
  totals: {
    total_locations: number;
    total_connectors: number;
    available_connectors: number;
    occupied_connectors: number;
    out_of_order_connectors: number;
    locations_with_outage: number;
    locations_fully_out_of_order: number;
    locations_partial_outage: number;
    regular_locations: number;
    regular_connectors: number;
    fast_locations: number;
    fast_connectors: number;
    current_occupancy_pct: number;
    avg_occupancy_pct: number;
  };
  occupancy_duration: {
    avg_session_min: number | null;
    median_session_min: number | null;
    avg_regular_session_min: number | null;
    avg_fast_session_min: number | null;
    completed_sessions_count: number;
    active_sessions_count: number;
    longest_active_session_min: number | null;
    measurement_note: string;
  };
  tariffs: {
    stations_with_tariff: number;
    avg_eur_kwh: number | null;
    median_eur_kwh: number | null;
    cheapest: ChargingStationSummary | null;
    most_expensive: ChargingStationSummary | null;
    cheapest_fast: ChargingStationSummary | null;
    most_expensive_fast: ChargingStationSummary | null;
    all_by_price: ChargingStationSummary[];
  };
  rankings: {
    top10_popular_regular: ChargingStationSummary[];
    top10_least_popular_regular: ChargingStationSummary[];
    top10_popular_fast: ChargingStationSummary[];
    top10_least_popular_fast: ChargingStationSummary[];
    top10_popular_all: ChargingStationSummary[];
    top10_least_popular_all: ChargingStationSummary[];
  };
  operators: ChargingOperatorRanking[];
  outages: ChargingStationSummary[];
  hourly_trend: ChargingHourlyTrendPoint[];
  hourly_trend_7d: ChargingHourlyTrendPoint[];
  peaks_24h: ChargingTimelinePeaksSummary;
}
