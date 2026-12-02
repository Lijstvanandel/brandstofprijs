import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Building2,
  Clock,
  Database,
  Download,
  Euro,
  Filter,
  Loader2,
  Lock,
  LogIn,
  LogOut,
  MapPin,
  Search,
  ShieldCheck,
  TrendingDown,
  TrendingUp,
  Zap,
} from 'lucide-react';
import {
  ChargingAnalyticsResponse,
  ChargingExportFilters,
  ChargingOperatorRanking,
  ChargingPowerFilter,
  ChargingStationSummary,
  ExportDatasetType,
  ExportEventTypeFilter,
  ExportPeriodType,
} from '../types/ndw';
import { ExportFormat, OslUserProfile, buildOslLogoutUiUrl } from '../lib/oslAuth';
import { OccupancyStockChart } from './OccupancyStockChart';

export type AnalyticsTab = 'rankings' | 'fast' | 'operators' | 'outages' | 'tariffs';

interface ChargingAnalyticsViewProps {
  analytics: ChargingAnalyticsResponse | null;
  activeTab: AnalyticsTab;
  onTabChange: (tab: AnalyticsTab) => void;
  onFocusStation: (station: ChargingStationSummary) => void;
  onFilterOperatorOnMap: (operatorName: string) => void;
  onOpenTimeline: (range: 'day' | 'week', weekKey?: string | null) => void;
  onExport: (format: ExportFormat, filters?: ChargingExportFilters) => void;
  isExporting: boolean;
  oslAuthenticated: boolean;
  oslUser: OslUserProfile | null;
  oslAuthenticating: boolean;
  oslAuthError: string | null;
  onOslLogin: () => void;
  onOslLogout: () => void;
}

function formatDuration(min: number | null | undefined): string {
  if (min === null || min === undefined || !Number.isFinite(min)) return '—';
  const r = Math.round(min);
  if (r < 60) return `${r} min`;
  const h = Math.floor(r / 60);
  const m = r % 60;
  return m > 0 ? `${h}u ${m}m` : `${h}u`;
}

function formatPrice(eur: number | null | undefined): string {
  if (eur === null || eur === undefined || !Number.isFinite(eur)) return '—';
  return `€${eur.toFixed(2).replace('.', ',')}`;
}

function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('nl-NL', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

const RankingTable: React.FC<{
  title: string;
  subtitle: string;
  accentColor: string;
  stations: ChargingStationSummary[];
  emptyMessage: string;
  onFocusStation: (station: ChargingStationSummary) => void;
}> = ({ title, subtitle, accentColor, stations, emptyMessage, onFocusStation }) => {
  return (
    <div className="bg-[#0b1a13] border border-[#1b3829] rounded-[4px] flex flex-col overflow-hidden">
      <div className="px-4 py-3 border-b border-[#1b3829] flex items-center justify-between gap-2">
        <div>
          <h3 className="text-[13.5px] font-extrabold text-[#f5f6f4]" style={{ color: accentColor }}>
            {title}
          </h3>
          <p className="text-[11px] text-[#9bb0a4] mt-0.5">{subtitle}</p>
        </div>
        <span className="font-mono text-[11px] text-[#9bb0a4] shrink-0">
          {stations.length} {stations.length === 1 ? 'locatie' : 'locaties'}
        </span>
      </div>

      {stations.length === 0 ? (
        <div className="p-6 text-center text-[12px] text-[#9bb0a4]">{emptyMessage}</div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[#1b3829] bg-[#060e0a] text-[10px] font-bold uppercase tracking-wider text-[#9bb0a4]">
                <th className="py-2 pl-3 pr-2 w-8">#</th>
                <th className="py-2 px-2">Laadpaal &amp; Aanbieder</th>
                <th className="py-2 px-2 text-right whitespace-nowrap">Bezetting</th>
                <th className="py-2 px-2 text-right whitespace-nowrap">Gem. duur</th>
                <th className="py-2 px-2 text-right whitespace-nowrap">Tarief</th>
                <th className="py-2 pl-2 pr-3 text-right whitespace-nowrap">Nu</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1b3829] text-[12px]">
              {stations.map((st, idx) => (
                <tr
                  key={st.id}
                  onClick={() => onFocusStation(st)}
                  className="hover:bg-[#10251c] transition-colors cursor-pointer group"
                >
                  <td className="py-2.5 pl-3 pr-2 font-mono text-[11px] text-[#60756a] font-bold">
                    {idx + 1}
                  </td>
                  <td className="py-2.5 px-2 min-w-[180px]">
                    <div className="font-semibold text-[#f5f6f4] group-hover:text-[#f59e0b] transition-colors flex items-center gap-1.5">
                      {st.is_fast_charger && (
                        <Zap className="w-3 h-3 text-[#f59e0b] shrink-0" />
                      )}
                      <span className="truncate max-w-[230px]">{st.address}</span>
                      <ArrowUpRight className="w-3 h-3 opacity-0 group-hover:opacity-100 text-[#f59e0b] shrink-0 transition-opacity" />
                    </div>
                    <div className="text-[10.5px] text-[#9bb0a4] truncate max-w-[260px]">
                      {st.city} · {st.operator_name}
                      {st.max_power_kw ? ` · ${st.max_power_kw} kW` : ''}
                    </div>
                  </td>
                  <td className="py-2.5 px-2 text-right font-mono font-bold text-[#f59e0b] whitespace-nowrap">
                    {st.occupancy_pct.toFixed(0)}%
                  </td>
                  <td className="py-2.5 px-2 text-right font-mono text-[#38bdf8] whitespace-nowrap">
                    {formatDuration(st.avg_session_min)}
                  </td>
                  <td className="py-2.5 px-2 text-right font-mono text-[#f5f6f4] whitespace-nowrap">
                    {formatPrice(st.energy_eur_kwh)}
                  </td>
                  <td className="py-2.5 pl-2 pr-3 text-right font-mono whitespace-nowrap">
                    <span
                      className={
                        st.status === 'out_of_order'
                          ? 'text-[#ef4444] font-bold'
                          : st.occupied_connectors > 0
                            ? 'text-[#f59e0b] font-semibold'
                            : 'text-[#22c55e]'
                      }
                    >
                      {st.status === 'out_of_order'
                        ? 'Storing'
                        : `${st.occupied_connectors}/${st.total_connectors} bezet`}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};

export const ChargingAnalyticsView: React.FC<ChargingAnalyticsViewProps> = ({
  analytics,
  activeTab,
  onTabChange,
  onFocusStation,
  onFilterOperatorOnMap,
  onOpenTimeline,
  onExport,
  isExporting,
  oslAuthenticated,
  oslUser,
  oslAuthenticating,
  oslAuthError,
  onOslLogin,
  onOslLogout,
}) => {
  const oslDisplayName =
    oslUser?.name || oslUser?.username || oslUser?.email || (oslUser?.sub ? `ID ${oslUser.sub}` : 'OSL-gebruiker');
  const [regularScope, setRegularScope] = useState<'regular' | 'all'>('regular');
  const [operatorSort, setOperatorSort] = useState<
    'popularity' | 'connectors' | 'occupancy' | 'price'
  >('popularity');
  const [priceSearch, setPriceSearch] = useState('');

  // Export & Logging filter state (defaults to complete accumulated logging!)
  const [exportDataset, setExportDataset] = useState<ExportDatasetType>('complete');
  const [exportPeriod, setExportPeriod] = useState<ExportPeriodType>('all');
  const [exportWeek, setExportWeek] = useState<string>('');
  const [exportFrom, setExportFrom] = useState<string>('');
  const [exportTo, setExportTo] = useState<string>('');
  const [exportEventType, setExportEventType] = useState<ExportEventTypeFilter>('all');
  const [exportPower, setExportPower] = useState<ChargingPowerFilter>('all');
  const [exportOperator, setExportOperator] = useState<string>('');
  const [exportCity, setExportCity] = useState<string>('');

  const availableCities = useMemo(() => {
    const counts = new Map<string, number>();
    const all = analytics?.tariffs?.all_by_price || [];
    for (const s of all) {
      const c = (s.city || '').trim();
      if (!c) continue;
      counts.set(c, (counts.get(c) || 0) + 1);
    }
    return Array.from(counts.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'nl'));
  }, [analytics]);

  const sortedOperators = useMemo<ChargingOperatorRanking[]>(() => {
    if (!analytics?.operators) return [];
    const list = [...analytics.operators];
    if (operatorSort === 'connectors') {
      list.sort((a, b) => b.connectors_count - a.connectors_count);
    } else if (operatorSort === 'occupancy') {
      list.sort((a, b) => b.avg_occupancy_pct - a.avg_occupancy_pct);
    } else if (operatorSort === 'price') {
      list.sort((a, b) => (a.avg_eur_kwh ?? 99) - (b.avg_eur_kwh ?? 99));
    } else {
      list.sort((a, b) => a.rank - b.rank);
    }
    return list;
  }, [analytics, operatorSort]);

  const filteredPriceList = useMemo(() => {
    const all = analytics?.tariffs?.all_by_price || [];
    const q = priceSearch.trim().toLowerCase();
    if (!q) return all;
    return all.filter(
      (s) =>
        s.address.toLowerCase().includes(q) ||
        s.city.toLowerCase().includes(q) ||
        s.operator_name.toLowerCase().includes(q)
    );
  }, [analytics, priceSearch]);

  if (!analytics) {
    return (
      <div className="flex-1 flex items-center justify-center bg-[#060e0a] text-[#9bb0a4] p-8">
        <div className="flex items-center gap-2.5 text-[13px]">
          <Loader2 className="w-4 h-4 animate-spin text-[#f59e0b]" />
          <span>GM1708 laadpalen-statistieken worden geladen...</span>
        </div>
      </div>
    );
  }

  const { totals, occupancy_duration, tariffs, rankings, outages, hourly_trend, hourly_trend_7d, peaks_24h, archive } =
    analytics;
  const operationalConnectors = Math.max(0, totals.total_connectors - totals.out_of_order_connectors);

  const archiveWeeks = archive?.weeks || [];
  const effectiveWeek = exportWeek || archiveWeeks[0]?.week_key || '';

  const buildActiveExportFilters = (format: ExportFormat): ChargingExportFilters => {
    const resolvedDataset: ExportDatasetType =
      exportDataset === 'complete' && format === 'csv' ? 'logs' : exportDataset;
    return {
      dataset: resolvedDataset,
      period: exportPeriod,
      week: exportPeriod === 'week' ? effectiveWeek || null : null,
      day: null,
      from: exportPeriod === 'range' ? exportFrom || null : null,
      to: exportPeriod === 'range' ? exportTo || null : null,
      eventType: exportEventType,
      power: exportPower,
      operator: exportOperator || null,
      city: exportCity || null,
      source: 'live_poll',
    };
  };

  return (
    <div className="flex-1 overflow-y-auto bg-[#060e0a] px-4 lg:px-6 py-5">
      <div className="max-w-[1440px] mx-auto space-y-5">
        {/* Top Header + Export Actions */}
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3 border-b border-[#1b3829] pb-4">
          <div>
            <div className="text-[10.5px] font-bold uppercase tracking-wider text-[#f59e0b]">
              Gemeente Steenwijkerland · GM1708
            </div>
            <h2 className="text-[20px] font-extrabold text-[#f5f6f4] tracking-tight mt-0.5">
              Laadpalen Bezetting, Tarieven, Aanbieders &amp; Storingen
            </h2>
            <p className="text-[12px] text-[#9bb0a4] mt-1">
              {occupancy_duration.measurement_note} · {totals.total_locations} locaties ·{' '}
              {totals.total_connectors} laadpunten ({totals.fast_locations} snelladers)
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => onExport('csv', buildActiveExportFilters('csv'))}
              disabled={isExporting}
              className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[4px] border border-[#1b3829] bg-[#0b1a13] hover:border-[#437257] text-[#f5f6f4] text-[11.5px] font-semibold transition-colors cursor-pointer disabled:opacity-50"
            >
              {!oslAuthenticated ? (
                <Lock className="w-3.5 h-3.5 text-[#f59e0b]" />
              ) : (
                <Download className="w-3.5 h-3.5 text-[#10b981]" />
              )}
              <span>Export CSV</span>
            </button>
            <button
              type="button"
              onClick={() => onExport('json', buildActiveExportFilters('json'))}
              disabled={isExporting}
              className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[4px] border border-[#1b3829] bg-[#0b1a13] hover:border-[#437257] text-[#f5f6f4] text-[11.5px] font-semibold transition-colors cursor-pointer disabled:opacity-50"
            >
              {!oslAuthenticated ? (
                <Lock className="w-3.5 h-3.5 text-[#f59e0b]" />
              ) : (
                <Download className="w-3.5 h-3.5 text-[#38bdf8]" />
              )}
              <span>Export JSON</span>
            </button>
          </div>
        </div>

        {/* OSL SSO Statusbalk (https://onafhankelijksteenwijkerland.nl -> brandstofprijs.onafhankelijksteenwijkerland.nl) */}
        <div className="bg-[#0b1a13] border border-[#1b3829] rounded-[4px] px-4 py-2.5 flex flex-wrap items-center justify-between gap-2.5 text-[11.5px]">
          <div className="flex items-center gap-2 text-[#9bb0a4] min-w-0">
            {oslAuthenticated ? (
              <>
                <ShieldCheck className="w-4 h-4 text-[#10b981] shrink-0" />
                <span className="truncate">
                  OSL SSO actief:{' '}
                  <strong className="text-[#f5f6f4] font-mono">{oslDisplayName}</strong>
                  {oslUser?.email && oslUser.email !== oslDisplayName && (
                    <span className="text-[#60756a]"> ({oslUser.email})</span>
                  )}
                  {oslUser?.role && (
                    <span className="text-[#f59e0b] font-mono"> · {oslUser.role}</span>
                  )}
                </span>
              </>
            ) : (
              <>
                <Lock className="w-3.5 h-3.5 text-[#f59e0b] shrink-0" />
                <span>
                  Dataset-export (.CSV / .JSON) en 4×/8× tijdlijn vereisen eenmalig inloggen via{' '}
                  <strong className="text-[#f5f6f4]">onafhankelijksteenwijkerland.nl</strong>
                </span>
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {oslAuthError && (
              <span className="font-mono text-[10.5px] text-[#ef4444] max-w-[280px] truncate" title={oslAuthError}>
                {oslAuthError}
              </span>
            )}
            {oslAuthenticated ? (
              <>
                <a
                  href={buildOslLogoutUiUrl()}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => onOslLogout()}
                  className="px-2.5 py-1 rounded-[4px] bg-[#060e0a] hover:bg-[#10251c] border border-[#1b3829] text-[#9bb0a4] hover:text-[#f5f6f4] text-[11px] font-semibold transition-colors whitespace-nowrap"
                  title="Log ook uit bij de centrale OSL SSO-server"
                >
                  Centrale uitlog
                </a>
                <button
                  type="button"
                  onClick={onOslLogout}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[4px] bg-[#060e0a] hover:bg-[#ef4444]/15 border border-[#1b3829] hover:border-[#ef4444]/40 text-[#9bb0a4] hover:text-[#f5f6f4] text-[11px] font-semibold transition-colors cursor-pointer whitespace-nowrap"
                >
                  <LogOut className="w-3 h-3" />
                  <span>Uitloggen</span>
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={onOslLogin}
                disabled={oslAuthenticating}
                className="inline-flex items-center gap-1.5 px-3 py-1 rounded-[4px] bg-[#162f23] hover:bg-[#1e3f2f] border border-[#437257] text-[#f59e0b] text-[11px] font-bold transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50"
              >
                {oslAuthenticating ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <LogIn className="w-3.5 h-3.5" />
                )}
                <span>{oslAuthenticating ? 'OSL login open...' : 'Inloggen met OSL'}</span>
              </button>
            )}
          </div>
        </div>

        {/* Opbouwende Logging-archief & Export-filtering */}
        <div className="bg-[#0b1a13] border border-[#1b3829] rounded-[4px] p-3.5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1b3829] pb-2.5">
            <div className="flex items-center gap-2 min-w-0">
              <Database className="w-4 h-4 text-[#f59e0b] shrink-0" />
              <div className="min-w-0">
                <div className="text-[12px] font-extrabold text-[#f5f6f4] tracking-tight">
                  Opbouwende live-logging &amp; export-filter (zuivere 2-min metingen)
                </div>
                {archive && (
                  <div className="text-[11px] text-[#9bb0a4] font-mono">
                    Sinds {formatShortDate(archive.tracking_since)} ·{' '}
                    <span className="text-[#f5f6f4] font-semibold">
                      {archive.total_events_logged.toLocaleString('nl-NL')}
                    </span>{' '}
                    live transities (+{archive.total_plug_ins_logged.toLocaleString('nl-NL')} / -
                    {archive.total_unplugs_logged.toLocaleString('nl-NL')}) ·{' '}
                    <span className="text-[#f5f6f4] font-semibold">
                      {archive.total_hourly_buckets.toLocaleString('nl-NL')}
                    </span>{' '}
                    uurmetingen ·{' '}
                    <span className="text-[#f59e0b] font-semibold">
                      {archive.weeks_count} {archive.weeks_count === 1 ? 'week' : 'weken'}
                    </span>
                  </div>
                )}
              </div>
            </div>

            {archiveWeeks.length > 0 && (
              <button
                type="button"
                onClick={() => onOpenTimeline('week', effectiveWeek || null)}
                className="text-[11px] font-bold text-[#f59e0b] hover:underline cursor-pointer whitespace-nowrap"
              >
                Open weekarchief in Tijdlijn →
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2 text-[11px]">
            {/* 1. Dataset */}
            <label className="flex flex-col gap-1">
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#9bb0a4]">
                Dataset
              </span>
              <select
                value={exportDataset}
                onChange={(e) => setExportDataset(e.target.value as ExportDatasetType)}
                className="h-8 px-2 rounded-[4px] border border-[#1b3829] bg-[#060e0a] text-[#f5f6f4] focus:outline-none focus:border-[#437257] cursor-pointer"
              >
                <option value="complete">Complete logging (events)</option>
                <option value="hourly">Uurlijkse bezettingslog</option>
                <option value="stations">Laadpalen snapshot</option>
              </select>
            </label>

            {/* 2. Periode */}
            <label className="flex flex-col gap-1">
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#9bb0a4]">
                Periode
              </span>
              <select
                value={exportPeriod}
                onChange={(e) => setExportPeriod(e.target.value as ExportPeriodType)}
                className="h-8 px-2 rounded-[4px] border border-[#1b3829] bg-[#060e0a] text-[#f5f6f4] focus:outline-none focus:border-[#437257] cursor-pointer"
              >
                <option value="all">Alle opgenomen logging</option>
                <option value="week">Specifieke week</option>
                <option value="7d">Afgelopen 7 dagen</option>
                <option value="24h">Afgelopen 24 uur</option>
                <option value="range">Eigen datumbereik</option>
              </select>
            </label>

            {/* 2b. Specifieke week of Datumbereik */}
            {exportPeriod === 'week' ? (
              <label className="flex flex-col gap-1">
                <span className="text-[10px] font-bold uppercase tracking-wider text-[#9bb0a4]">
                  Week
                </span>
                <select
                  value={effectiveWeek}
                  onChange={(e) => setExportWeek(e.target.value)}
                  className="h-8 px-2 rounded-[4px] border border-[#1b3829] bg-[#060e0a] text-[#f5f6f4] focus:outline-none focus:border-[#437257] cursor-pointer"
                >
                  {archiveWeeks.map((w) => (
                    <option key={w.week_key} value={w.week_key}>
                      {w.short_label} ({w.events_count} ev.)
                    </option>
                  ))}
                </select>
              </label>
            ) : exportPeriod === 'range' ? (
              <div className="flex flex-col gap-1">
                <span className="text-[10px] font-bold uppercase tracking-wider text-[#9bb0a4]">
                  Van / Tot
                </span>
                <div className="grid grid-cols-2 gap-1">
                  <input
                    type="date"
                    value={exportFrom}
                    onChange={(e) => setExportFrom(e.target.value)}
                    aria-label="Van datum"
                    className="h-8 px-1.5 rounded-[4px] border border-[#1b3829] bg-[#060e0a] text-[#f5f6f4] text-[10.5px] focus:outline-none focus:border-[#437257]"
                  />
                  <input
                    type="date"
                    value={exportTo}
                    onChange={(e) => setExportTo(e.target.value)}
                    aria-label="Tot datum"
                    className="h-8 px-1.5 rounded-[4px] border border-[#1b3829] bg-[#060e0a] text-[#f5f6f4] text-[10.5px] focus:outline-none focus:border-[#437257]"
                  />
                </div>
              </div>
            ) : (
              <label className="flex flex-col gap-1">
                <span className="text-[10px] font-bold uppercase tracking-wider text-[#9bb0a4]">
                  Actie
                </span>
                <select
                  value={exportEventType}
                  onChange={(e) => setExportEventType(e.target.value as ExportEventTypeFilter)}
                  disabled={exportDataset === 'stations' || exportDataset === 'hourly'}
                  className="h-8 px-2 rounded-[4px] border border-[#1b3829] bg-[#060e0a] text-[#f5f6f4] focus:outline-none focus:border-[#437257] cursor-pointer disabled:opacity-40"
                >
                  <option value="all">Alle acties (+/-)</option>
                  <option value="plug_in">Alleen aansluiten (+)</option>
                  <option value="unplug">Alleen loskoppelen (-)</option>
                </select>
              </label>
            )}

            {/* 4. Vermogen */}
            <label className="flex flex-col gap-1">
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#9bb0a4]">
                Laadtype
              </span>
              <select
                value={exportPower}
                onChange={(e) => setExportPower(e.target.value as ChargingPowerFilter)}
                disabled={exportDataset === 'hourly'}
                className="h-8 px-2 rounded-[4px] border border-[#1b3829] bg-[#060e0a] text-[#f5f6f4] focus:outline-none focus:border-[#437257] cursor-pointer disabled:opacity-40"
              >
                <option value="all">Alle laadpalen</option>
                <option value="regular">Regulier (AC)</option>
                <option value="fast">Snelladers (DC)</option>
              </select>
            </label>

            {/* 5. Aanbieder */}
            <label className="flex flex-col gap-1">
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#9bb0a4]">
                Aanbieder
              </span>
              <select
                value={exportOperator}
                onChange={(e) => setExportOperator(e.target.value)}
                disabled={exportDataset === 'hourly'}
                className="h-8 px-2 rounded-[4px] border border-[#1b3829] bg-[#060e0a] text-[#f5f6f4] focus:outline-none focus:border-[#437257] cursor-pointer disabled:opacity-40"
              >
                <option value="">Alle aanbieders ({analytics.operators.length})</option>
                {analytics.operators.map((op) => (
                  <option key={op.operator_name} value={op.operator_name}>
                    {op.operator_name} ({op.locations_count})
                  </option>
                ))}
              </select>
            </label>

            {/* 6. Plaats / Kern */}
            <label className="flex flex-col gap-1">
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#9bb0a4]">
                Plaats / Kern
              </span>
              <select
                value={exportCity}
                onChange={(e) => setExportCity(e.target.value)}
                disabled={exportDataset === 'hourly'}
                className="h-8 px-2 rounded-[4px] border border-[#1b3829] bg-[#060e0a] text-[#f5f6f4] focus:outline-none focus:border-[#437257] cursor-pointer disabled:opacity-40"
              >
                <option value="">Alle kernen ({availableCities.length})</option>
                {availableCities.map((c) => (
                  <option key={c.name} value={c.name}>
                    {c.name} ({c.count})
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>

        {/* 4 Core KPI Cards answering the user's primary questions */}
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
          {/* 1. Gemiddelde bezettingstijd */}
          <div className="bg-[#0b1a13] border border-[#1b3829] rounded-[4px] p-4 flex flex-col justify-between">
            <div className="flex items-center justify-between text-[10.5px] font-bold uppercase tracking-wider text-[#9bb0a4]">
              <span className="inline-flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-[#f59e0b]" />
                Gem. bezettingstijd
              </span>
              <span className="font-mono text-[#10b981]">
                {totals.current_occupancy_pct.toFixed(0)}% bezet
              </span>
            </div>
            <div className="mt-2 font-mono text-[26px] font-extrabold text-[#f59e0b] leading-none">
              {formatDuration(occupancy_duration.avg_session_min)}
            </div>
            <div className="mt-2.5 pt-2 border-t border-[#1b3829] flex items-center justify-between text-[11px] text-[#9bb0a4] font-mono">
              <span>Regulier: {formatDuration(occupancy_duration.avg_regular_session_min)}</span>
              <span>Snellader: {formatDuration(occupancy_duration.avg_fast_session_min)}</span>
            </div>
          </div>

          {/* 2. Goedkoopste laadpaal */}
          <button
            type="button"
            onClick={() => tariffs.cheapest && onFocusStation(tariffs.cheapest)}
            disabled={!tariffs.cheapest}
            className="text-left bg-[#0b1a13] border border-[#1b3829] hover:border-[#10b981]/60 rounded-[4px] p-4 flex flex-col justify-between transition-colors cursor-pointer disabled:cursor-default"
          >
            <div className="flex items-center justify-between text-[10.5px] font-bold uppercase tracking-wider text-[#10b981]">
              <span className="inline-flex items-center gap-1.5">
                <TrendingDown className="w-3.5 h-3.5" />
                Goedkoopste laadpaal
              </span>
              <MapPin className="w-3.5 h-3.5 opacity-70" />
            </div>
            <div className="mt-2 font-mono text-[26px] font-extrabold text-[#10b981] leading-none">
              {formatPrice(tariffs.cheapest?.energy_eur_kwh)}
              <span className="text-[12px] font-normal text-[#9bb0a4]">/kWh</span>
            </div>
            <div className="mt-2.5 pt-2 border-t border-[#1b3829] text-[11.5px] text-[#f5f6f4] truncate">
              {tariffs.cheapest ? (
                <>
                  <span className="font-semibold">{tariffs.cheapest.address}</span>
                  <span className="text-[#9bb0a4]">
                    {' '}
                    · {tariffs.cheapest.city} ({tariffs.cheapest.operator_name})
                  </span>
                </>
              ) : (
                'Geen tariefdata beschikbaar'
              )}
            </div>
          </button>

          {/* 3. Duurste laadpaal */}
          <button
            type="button"
            onClick={() => tariffs.most_expensive && onFocusStation(tariffs.most_expensive)}
            disabled={!tariffs.most_expensive}
            className="text-left bg-[#0b1a13] border border-[#1b3829] hover:border-[#ef4444]/60 rounded-[4px] p-4 flex flex-col justify-between transition-colors cursor-pointer disabled:cursor-default"
          >
            <div className="flex items-center justify-between text-[10.5px] font-bold uppercase tracking-wider text-[#ef4444]">
              <span className="inline-flex items-center gap-1.5">
                <TrendingUp className="w-3.5 h-3.5" />
                Duurste laadpaal
              </span>
              <MapPin className="w-3.5 h-3.5 opacity-70" />
            </div>
            <div className="mt-2 font-mono text-[26px] font-extrabold text-[#ef4444] leading-none">
              {formatPrice(tariffs.most_expensive?.energy_eur_kwh)}
              <span className="text-[12px] font-normal text-[#9bb0a4]">/kWh</span>
            </div>
            <div className="mt-2.5 pt-2 border-t border-[#1b3829] text-[11.5px] text-[#f5f6f4] truncate">
              {tariffs.most_expensive ? (
                <>
                  <span className="font-semibold">{tariffs.most_expensive.address}</span>
                  <span className="text-[#9bb0a4]">
                    {' '}
                    · {tariffs.most_expensive.city} ({tariffs.most_expensive.operator_name})
                  </span>
                </>
              ) : (
                'Geen tariefdata beschikbaar'
              )}
            </div>
          </button>

          {/* 4. Laadpalen met storing */}
          <button
            type="button"
            onClick={() => onTabChange('outages')}
            className="text-left bg-[#0b1a13] border border-[#1b3829] hover:border-[#ef4444]/60 rounded-[4px] p-4 flex flex-col justify-between transition-colors cursor-pointer"
          >
            <div className="flex items-center justify-between text-[10.5px] font-bold uppercase tracking-wider text-[#9bb0a4]">
              <span className="inline-flex items-center gap-1.5">
                <AlertTriangle
                  className={`w-3.5 h-3.5 ${
                    totals.locations_with_outage > 0 ? 'text-[#ef4444]' : 'text-[#10b981]'
                  }`}
                />
                Laadpalen met storing
              </span>
              <span className="font-mono text-[#ef4444]">
                {totals.out_of_order_connectors} punten
              </span>
            </div>
            <div
              className={`mt-2 font-mono text-[26px] font-extrabold leading-none ${
                totals.locations_with_outage > 0 ? 'text-[#ef4444]' : 'text-[#10b981]'
              }`}
            >
              {totals.locations_with_outage}
              <span className="text-[12px] font-normal text-[#9bb0a4]">
                {' '}
                / {totals.total_locations} locaties
              </span>
            </div>
            <div className="mt-2.5 pt-2 border-t border-[#1b3829] flex items-center justify-between text-[11px] text-[#9bb0a4] font-mono">
              <span>{totals.locations_fully_out_of_order} volledig</span>
              <span>{totals.locations_partial_outage} gedeeltelijk</span>
            </div>
          </button>
        </div>

        {/* Navigation Tabs */}
        <div className="flex flex-wrap items-center gap-1.5 border-b border-[#1b3829] pb-3">
          {(
            [
              {
                id: 'rankings',
                label: 'Top 10 Laadpalen',
                icon: TrendingUp,
              },
              {
                id: 'fast',
                label: `Top 10 Snelladers (${totals.fast_locations})`,
                icon: Zap,
              },
              {
                id: 'operators',
                label: `Aanbieders (${analytics.operators.length})`,
                icon: Building2,
              },
              {
                id: 'outages',
                label: `Storingen (${totals.locations_with_outage})`,
                icon: AlertTriangle,
              },
              {
                id: 'tariffs',
                label: `Alle Tarieven (${tariffs.stations_with_tariff})`,
                icon: Euro,
              },
            ] as Array<{ id: AnalyticsTab; label: string; icon: React.ComponentType<any> }>
          ).map((t) => {
            const Icon = t.icon;
            const active = activeTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => onTabChange(t.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[4px] border text-[12px] font-bold transition-colors whitespace-nowrap cursor-pointer ${
                  active
                    ? 'bg-[#162f23] border-[#437257] text-[#f59e0b]'
                    : 'bg-[#0b1a13] border-[#1b3829] text-[#9bb0a4] hover:text-[#f5f6f4]'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>

        {/* TAB 1: Top 10 Laadpalen (Populairste & Minst populairste) */}
        {activeTab === 'rankings' && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-[12px] text-[#9bb0a4]">
                Gerangschikt op gemeten bezettingsgraad, bezette laadtijd en actuele bezetting binnen GM1708. Klik op een laadpaal om deze op de kaart te openen.
              </p>
              <div className="inline-flex rounded-[4px] border border-[#1b3829] bg-[#0b1a13] p-0.5">
                <button
                  type="button"
                  onClick={() => setRegularScope('regular')}
                  className={`px-2.5 py-1 text-[11px] font-semibold rounded-[3px] cursor-pointer ${
                    regularScope === 'regular'
                      ? 'bg-[#162f23] text-[#f5f6f4]'
                      : 'text-[#9bb0a4] hover:text-[#f5f6f4]'
                  }`}
                >
                  Reguliere laadpalen ({totals.regular_locations})
                </button>
                <button
                  type="button"
                  onClick={() => setRegularScope('all')}
                  className={`px-2.5 py-1 text-[11px] font-semibold rounded-[3px] cursor-pointer ${
                    regularScope === 'all'
                      ? 'bg-[#162f23] text-[#f5f6f4]'
                      : 'text-[#9bb0a4] hover:text-[#f5f6f4]'
                  }`}
                >
                  Alle laadpalen ({totals.total_locations})
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
              <RankingTable
                title="Top 10 populairste laadpalen in gebruik"
                subtitle={
                  regularScope === 'regular'
                    ? 'Meest gebruikte reguliere laadpalen (<50 kW) in Steenwijkerland'
                    : 'Meest gebruikte laadpalen (regulier + snelladers) in Steenwijkerland'
                }
                accentColor="#f59e0b"
                stations={
                  regularScope === 'regular'
                    ? rankings.top10_popular_regular
                    : rankings.top10_popular_all
                }
                emptyMessage="Geen laadpalen gevonden in GM1708."
                onFocusStation={onFocusStation}
              />

              <RankingTable
                title="Top 10 minst populaire laadpalen in gebruik"
                subtitle={
                  regularScope === 'regular'
                    ? 'Minst gebruikte operationele reguliere laadpalen (<50 kW) in Steenwijkerland'
                    : 'Minst gebruikte operationele laadpalen in Steenwijkerland'
                }
                accentColor="#38bdf8"
                stations={
                  regularScope === 'regular'
                    ? rankings.top10_least_popular_regular
                    : rankings.top10_least_popular_all
                }
                emptyMessage="Geen laadpalen gevonden in GM1708."
                onFocusStation={onFocusStation}
              />
            </div>

            {/* Interactive Stock-Ticker Style GM1708 Hourly Occupancy Chart */}
            <OccupancyStockChart
              trend24h={hourly_trend}
              trend7d={hourly_trend_7d || []}
              archive={archive}
              currentOccupancyPct={totals.current_occupancy_pct}
              avgOccupancyPct={totals.avg_occupancy_pct}
              totalOperationalConnectors={operationalConnectors}
              trackingSince={analytics.tracking_since}
              observedPolls={analytics.observed_polls}
              peaks24h={peaks_24h}
              onOpenTimeline={onOpenTimeline}
            />
          </div>
        )}

        {/* TAB 2: Top 10 Snelladers */}
        {activeTab === 'fast' && (
          <div className="space-y-4">
            <div className="bg-[#0b1a13] border border-[#1b3829] rounded-[4px] px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-[12px]">
              <div className="text-[#9bb0a4]">
                Gemeente Steenwijkerland telt momenteel{' '}
                <strong className="text-[#f5f6f4] font-mono">{totals.fast_locations}</strong>{' '}
                snellaadlocaties (≥50 kW / DC) met in totaal{' '}
                <strong className="text-[#f5f6f4] font-mono">{totals.fast_connectors}</strong>{' '}
                snellaadpunten.
              </div>
              <div className="flex items-center gap-4 font-mono text-[11.5px]">
                {tariffs.cheapest_fast && (
                  <button
                    type="button"
                    onClick={() => onFocusStation(tariffs.cheapest_fast!)}
                    className="text-[#10b981] hover:underline cursor-pointer"
                  >
                    Goedkoopste snellader: {formatPrice(tariffs.cheapest_fast.energy_eur_kwh)}/kWh
                  </button>
                )}
                {tariffs.most_expensive_fast && (
                  <button
                    type="button"
                    onClick={() => onFocusStation(tariffs.most_expensive_fast!)}
                    className="text-[#ef4444] hover:underline cursor-pointer"
                  >
                    Duurste snellader: {formatPrice(tariffs.most_expensive_fast.energy_eur_kwh)}/kWh
                  </button>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
              <RankingTable
                title="Top 10 populairste snelladers in gebruik"
                subtitle={`Meest gebruikte snelladers ≥50 kW / DC in GM1708 (${rankings.top10_popular_fast.length} beschikbaar)`}
                accentColor="#f59e0b"
                stations={rankings.top10_popular_fast}
                emptyMessage="Geen snelladers gevonden in GM1708."
                onFocusStation={onFocusStation}
              />

              <RankingTable
                title="Top 10 minst populaire snelladers in gebruik"
                subtitle={`Minst gebruikte operationele snelladers ≥50 kW / DC in GM1708 (${rankings.top10_least_popular_fast.length} beschikbaar)`}
                accentColor="#38bdf8"
                stations={rankings.top10_least_popular_fast}
                emptyMessage="Geen snelladers gevonden in GM1708."
                onFocusStation={onFocusStation}
              />
            </div>
          </div>
        )}

        {/* TAB 3: Aanbieders (CPO Ranking + aantallen laders) */}
        {activeTab === 'operators' && (
          <div className="bg-[#0b1a13] border border-[#1b3829] rounded-[4px] overflow-hidden">
            <div className="px-4 py-3 border-b border-[#1b3829] flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-[14px] font-extrabold text-[#f5f6f4]">
                  Ranking van aanbieders (CPO&apos;s) in Steenwijkerland
                </h3>
                <p className="text-[11.5px] text-[#9bb0a4] mt-0.5">
                  Overzicht van populariteit, aantal laadpalen (locaties), aantal individuele laders (laadpunten), bezetting, gemiddeld tarief en storingen per aanbieder.
                </p>
              </div>
              <div className="inline-flex rounded-[4px] border border-[#1b3829] bg-[#060e0a] p-0.5">
                {(
                  [
                    { id: 'popularity', label: 'Populariteit' },
                    { id: 'connectors', label: 'Aantal laders' },
                    { id: 'occupancy', label: 'Bezetting %' },
                    { id: 'price', label: 'Laagste tarief' },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setOperatorSort(opt.id)}
                    className={`px-2.5 py-1 text-[11px] font-semibold rounded-[3px] cursor-pointer ${
                      operatorSort === opt.id
                        ? 'bg-[#162f23] text-[#f59e0b]'
                        : 'text-[#9bb0a4] hover:text-[#f5f6f4]'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-[#1b3829] bg-[#060e0a] text-[10.5px] font-bold uppercase tracking-wider text-[#9bb0a4]">
                    <th className="py-2.5 pl-4 pr-2 w-10">#</th>
                    <th className="py-2.5 px-2">Aanbieder</th>
                    <th className="py-2.5 px-2 text-right whitespace-nowrap">Locaties</th>
                    <th className="py-2.5 px-2 text-right whitespace-nowrap">Aantal laders</th>
                    <th className="py-2.5 px-2 text-right whitespace-nowrap">Snelladers</th>
                    <th className="py-2.5 px-2 text-right whitespace-nowrap">Nu bezet</th>
                    <th className="py-2.5 px-2 text-right whitespace-nowrap">Bezetting %</th>
                    <th className="py-2.5 px-2 text-right whitespace-nowrap">Gem. duur</th>
                    <th className="py-2.5 px-2 text-right whitespace-nowrap">Gem. €/kWh</th>
                    <th className="py-2.5 px-2 text-right whitespace-nowrap">Storingen</th>
                    <th className="py-2.5 pl-2 pr-4 text-right whitespace-nowrap">Kaart</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1b3829] text-[12px]">
                  {sortedOperators.map((op, idx) => (
                    <tr key={op.operator_name} className="hover:bg-[#10251c] transition-colors">
                      <td className="py-2.5 pl-4 pr-2 font-mono font-bold text-[#60756a]">
                        {idx + 1}
                      </td>
                      <td className="py-2.5 px-2 font-bold text-[#f5f6f4]">
                        {op.operator_name}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono text-[#9bb0a4]">
                        {op.locations_count}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono font-bold text-[#f5f6f4]">
                        {op.connectors_count}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono text-[#f59e0b]">
                        {op.fast_connectors_count > 0
                          ? `${op.fast_connectors_count} (${op.fast_locations_count})`
                          : '—'}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono text-[#f59e0b]">
                        {op.occupied_connectors}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono font-bold text-[#10b981]">
                        {op.avg_occupancy_pct.toFixed(0)}%
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono text-[#38bdf8]">
                        {formatDuration(op.avg_session_min)}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono text-[#f5f6f4]">
                        {formatPrice(op.avg_eur_kwh)}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono">
                        {op.locations_with_outage > 0 ? (
                          <span className="text-[#ef4444] font-bold">
                            {op.locations_with_outage} ({op.out_of_order_connectors} pt)
                          </span>
                        ) : (
                          <span className="text-[#60756a]">0</span>
                        )}
                      </td>
                      <td className="py-2.5 pl-2 pr-4 text-right">
                        <button
                          type="button"
                          onClick={() => onFilterOperatorOnMap(op.operator_name)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-[3px] border border-[#1b3829] bg-[#060e0a] hover:border-[#f59e0b] text-[11px] font-semibold text-[#9bb0a4] hover:text-[#f59e0b] transition-colors cursor-pointer"
                        >
                          <Filter className="w-3 h-3" />
                          <span>Toon</span>
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* TAB 4: Storingen */}
        {activeTab === 'outages' && (
          <div className="bg-[#0b1a13] border border-[#1b3829] rounded-[4px] overflow-hidden">
            <div className="px-4 py-3 border-b border-[#1b3829] flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-[14px] font-extrabold text-[#ef4444]">
                  Laadpalen met storing in GM1708 ({outages.length})
                </h3>
                <p className="text-[11.5px] text-[#9bb0a4] mt-0.5">
                  Totaal {totals.out_of_order_connectors} defecte laadpunten op {totals.locations_with_outage} locaties ({totals.locations_fully_out_of_order} volledig buiten werking, {totals.locations_partial_outage} gedeeltelijke storing).
                </p>
              </div>
            </div>

            {outages.length === 0 ? (
              <div className="p-8 text-center text-[13px] text-[#10b981] font-semibold">
                Geen actuele storingen gemeld bij laadpalen in Gemeente Steenwijkerland.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-[#1b3829] bg-[#060e0a] text-[10.5px] font-bold uppercase tracking-wider text-[#9bb0a4]">
                      <th className="py-2.5 pl-4 pr-2">Locatie &amp; Adres</th>
                      <th className="py-2.5 px-2">Plaats</th>
                      <th className="py-2.5 px-2">Aanbieder</th>
                      <th className="py-2.5 px-2">Type</th>
                      <th className="py-2.5 px-2 text-right">Defect / Totaal</th>
                      <th className="py-2.5 px-2">Status</th>
                      <th className="py-2.5 pl-2 pr-4 text-right">Laatste update</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1b3829] text-[12px]">
                    {outages.map((st) => {
                      const isFull = st.status === 'out_of_order';
                      return (
                        <tr
                          key={st.id}
                          onClick={() => onFocusStation(st)}
                          className="hover:bg-[#10251c] transition-colors cursor-pointer group"
                        >
                          <td className="py-2.5 pl-4 pr-2 font-semibold text-[#f5f6f4] group-hover:text-[#f59e0b]">
                            <div className="flex items-center gap-1.5">
                              <span>{st.address}</span>
                              <ArrowUpRight className="w-3 h-3 opacity-0 group-hover:opacity-100 text-[#f59e0b]" />
                            </div>
                          </td>
                          <td className="py-2.5 px-2 text-[#9bb0a4]">{st.city}</td>
                          <td className="py-2.5 px-2 text-[#f5f6f4]">{st.operator_name}</td>
                          <td className="py-2.5 px-2 font-mono text-[11px] text-[#9bb0a4]">
                            {st.is_fast_charger ? `Snellader ${st.max_power_kw ?? ''} kW` : 'Regulier'}
                          </td>
                          <td className="py-2.5 px-2 text-right font-mono font-bold text-[#ef4444]">
                            {st.out_of_order_evses} / {st.total_connectors}
                          </td>
                          <td className="py-2.5 px-2 font-semibold">
                            <span className={isFull ? 'text-[#ef4444]' : 'text-[#f59e0b]'}>
                              {isFull ? 'Volledig buiten werking' : 'Gedeeltelijke storing'}
                            </span>
                          </td>
                          <td className="py-2.5 pl-2 pr-4 text-right font-mono text-[11px] text-[#9bb0a4]">
                            {formatShortDate(st.last_updated)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* TAB 5: Alle Tarieven (Goedkoopst -> Duurst) */}
        {activeTab === 'tariffs' && (
          <div className="bg-[#0b1a13] border border-[#1b3829] rounded-[4px] overflow-hidden">
            <div className="px-4 py-3 border-b border-[#1b3829] flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-[14px] font-extrabold text-[#f5f6f4]">
                  Laadtarieven in Steenwijkerland (goedkoopst → duurst)
                </h3>
                <p className="text-[11.5px] text-[#9bb0a4] mt-0.5">
                  Gemiddeld tarief: <strong className="font-mono text-[#f5f6f4]">{formatPrice(tariffs.avg_eur_kwh)}/kWh</strong> · Mediaan:{' '}
                  <strong className="font-mono text-[#f5f6f4]">{formatPrice(tariffs.median_eur_kwh)}/kWh</strong> · Bron: NDW OCPI Tariffs
                </p>
              </div>
              <div className="relative w-full sm:w-64">
                <Search className="w-3.5 h-3.5 text-[#60756a] absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={priceSearch}
                  onChange={(e) => setPriceSearch(e.target.value)}
                  placeholder="Filter op adres, plaats of aanbieder..."
                  className="w-full h-8 pl-8 pr-3 text-[11.5px] bg-[#060e0a] border border-[#1b3829] focus:border-[#437257] rounded-[4px] text-[#f5f6f4] placeholder:text-[#60756a] outline-none"
                />
              </div>
            </div>

            <div className="overflow-x-auto max-h-[560px] overflow-y-auto">
              <table className="w-full text-left border-collapse">
                <thead className="sticky top-0 z-10">
                  <tr className="border-b border-[#1b3829] bg-[#060e0a] text-[10.5px] font-bold uppercase tracking-wider text-[#9bb0a4]">
                    <th className="py-2.5 pl-4 pr-2 w-10">#</th>
                    <th className="py-2.5 px-2">Adres &amp; Plaats</th>
                    <th className="py-2.5 px-2">Aanbieder</th>
                    <th className="py-2.5 px-2">Type</th>
                    <th className="py-2.5 px-2 text-right">€/kWh</th>
                    <th className="py-2.5 px-2 text-right">Starttarief</th>
                    <th className="py-2.5 pl-2 pr-4 text-right">Bezetting</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1b3829] text-[12px]">
                  {filteredPriceList.map((st, idx) => (
                    <tr
                      key={st.id}
                      onClick={() => onFocusStation(st)}
                      className="hover:bg-[#10251c] transition-colors cursor-pointer group"
                    >
                      <td className="py-2 pl-4 pr-2 font-mono text-[11px] text-[#60756a]">
                        {idx + 1}
                      </td>
                      <td className="py-2 px-2">
                        <div className="font-semibold text-[#f5f6f4] group-hover:text-[#f59e0b]">
                          {st.address}
                        </div>
                        <div className="text-[10.5px] text-[#9bb0a4]">{st.city}</div>
                      </td>
                      <td className="py-2 px-2 text-[#f5f6f4]">{st.operator_name}</td>
                      <td className="py-2 px-2 font-mono text-[11px] text-[#9bb0a4]">
                        {st.is_fast_charger ? (
                          <span className="text-[#f59e0b]">
                            Snellader {st.max_power_kw ?? ''} kW
                          </span>
                        ) : (
                          `Regulier ${st.max_power_kw ? `${st.max_power_kw} kW` : ''}`
                        )}
                      </td>
                      <td
                        className={`py-2 px-2 text-right font-mono font-bold ${
                          idx === 0
                            ? 'text-[#10b981]'
                            : idx === filteredPriceList.length - 1
                              ? 'text-[#ef4444]'
                              : 'text-[#f5f6f4]'
                        }`}
                      >
                        {formatPrice(st.energy_eur_kwh)}
                      </td>
                      <td className="py-2 px-2 text-right font-mono text-[#9bb0a4]">
                        {st.flat_eur ? formatPrice(st.flat_eur) : '€0,00'}
                      </td>
                      <td className="py-2 pl-2 pr-4 text-right font-mono text-[#f59e0b]">
                        {st.occupancy_pct.toFixed(0)}%
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
