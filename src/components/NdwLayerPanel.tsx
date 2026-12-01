import React from 'react';
import {
  AlertTriangle,
  ArrowRight,
  BarChart3,
  Clock,
  Lock,
  TrendingDown,
  TrendingUp,
  X,
  Zap,
} from 'lucide-react';
import {
  ChargingAnalyticsResponse,
  ChargingPowerFilter,
  ChargingStationSummary,
  ChargingStatusFilter,
  NdwLayerVisibility,
  NdwScope,
} from '../types/ndw';

interface NdwLayerPanelProps {
  open: boolean;
  onClose: () => void;
  scope: NdwScope;
  onScopeChange: (scope: NdwScope) => void;
  visibility: NdwLayerVisibility;
  onVisibilityChange: (next: NdwLayerVisibility) => void;
  analytics: ChargingAnalyticsResponse | null;
  filteredCount: number;
  onFocusStation: (station: ChargingStationSummary) => void;
  onOpenAnalytics: (tab?: 'rankings' | 'fast' | 'operators' | 'outages' | 'tariffs') => void;
  oslAuthenticated: boolean;
}

function formatDuration(min: number | null | undefined): string {
  if (min === null || min === undefined || !Number.isFinite(min)) return '—';
  const rounded = Math.round(min);
  if (rounded < 60) return `${rounded} min`;
  const h = Math.floor(rounded / 60);
  const m = rounded % 60;
  return m > 0 ? `${h}u ${m}m` : `${h}u`;
}

function formatPrice(eur: number | null | undefined): string {
  if (eur === null || eur === undefined || !Number.isFinite(eur)) return '—';
  return `€${eur.toFixed(2).replace('.', ',')}/kWh`;
}

export const NdwLayerPanel: React.FC<NdwLayerPanelProps> = ({
  open,
  onClose,
  scope,
  onScopeChange,
  visibility,
  onVisibilityChange,
  analytics,
  filteredCount,
  onFocusStation,
  onOpenAnalytics,
  oslAuthenticated,
}) => {
  const totals = analytics?.totals;
  const duration = analytics?.occupancy_duration;
  const cheapest = analytics?.tariffs?.cheapest ?? null;
  const mostExpensive = analytics?.tariffs?.most_expensive ?? null;
  const operators = analytics?.operators ?? [];

  const setStatusFilter = (statusFilter: ChargingStatusFilter) => {
    onVisibilityChange({ ...visibility, statusFilter });
  };

  const setPowerFilter = (powerFilter: ChargingPowerFilter) => {
    onVisibilityChange({ ...visibility, powerFilter });
  };

  const setOperatorFilter = (operatorFilter: string | null) => {
    onVisibilityChange({ ...visibility, operatorFilter });
  };

  const hasActiveFilter =
    visibility.statusFilter !== 'all' ||
    visibility.powerFilter !== 'all' ||
    visibility.operatorFilter !== null;

  return (
    <>
      {open && (
        <div
          className="fixed inset-0 bg-black/60 z-30 lg:hidden"
          onClick={onClose}
        />
      )}

      <aside
        className={`fixed lg:static top-14 bottom-0 left-0 w-[332px] shrink-0 bg-[#0b1a13] border-r border-[#1b3829] flex flex-col z-40 transition-transform duration-200 ${
          open ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'
        }`}
      >
        {/* Header */}
        <div className="px-4 py-3 border-b border-[#1b3829] flex items-center justify-between gap-2 shrink-0">
          <div>
            <h2 className="text-[13px] font-extrabold text-[#f5f6f4] tracking-tight">
              Laadpalen in GM1708
            </h2>
            <p className="text-[11px] text-[#9bb0a4] mt-0.5">
              NDW Open Data (OCPI) · {filteredCount} zichtbaar op kaart
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="lg:hidden p-1 text-[#9bb0a4] hover:text-[#f5f6f4] cursor-pointer"
            aria-label="Sluit paneel"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Mobile/Tablet Scope Switcher */}
        <div className="px-4 py-2.5 border-b border-[#1b3829] xl:hidden shrink-0">
          <div className="grid grid-cols-2 rounded-[4px] border border-[#1b3829] bg-[#060e0a] p-0.5">
            <button
              type="button"
              onClick={() => onScopeChange('gm1708')}
              className={`py-1.5 text-[11px] font-semibold rounded-[3px] transition-colors cursor-pointer ${
                scope === 'gm1708' ? 'bg-[#162f23] text-[#38bdf8]' : 'text-[#9bb0a4]'
              }`}
            >
              Alleen GM1708
            </button>
            <button
              type="button"
              onClick={() => onScopeChange('all')}
              className={`inline-flex items-center justify-center gap-1 py-1.5 text-[11px] font-semibold rounded-[3px] transition-colors cursor-pointer ${
                scope === 'all' ? 'bg-[#162f23] text-[#f59e0b]' : 'text-[#9bb0a4]'
              }`}
            >
              {!oslAuthenticated && <Lock className="w-3 h-3 text-[#f59e0b]" />}
              <span>Heel NL</span>
            </button>
          </div>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto px-4 py-3.5 space-y-4">
          {/* KPI Summary Grid (GM1708) */}
          <section>
            <div className="flex items-center justify-between mb-2">
              <span className="text-[10.5px] font-bold uppercase tracking-wider text-[#9bb0a4]">
                Actueel overzicht GM1708
              </span>
              {totals && (
                <span className="font-mono text-[10.5px] text-[#10b981]">
                  {totals.current_occupancy_pct.toFixed(0)}% bezet
                </span>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div className="bg-[#060e0a] border border-[#1b3829] rounded-[4px] p-2.5">
                <div className="text-[10px] font-semibold uppercase tracking-wide text-[#9bb0a4]">
                  Laadpalen / Punten
                </div>
                <div className="mt-1 font-mono text-[16px] font-bold text-[#f5f6f4]">
                  {totals ? totals.total_locations : '—'}
                  <span className="text-[11px] font-normal text-[#9bb0a4]">
                    {' '}
                    / {totals ? totals.total_connectors : '—'}
                  </span>
                </div>
                <div className="mt-0.5 text-[10.5px] text-[#10b981] font-mono">
                  {totals ? `${totals.available_connectors} vrij · ${totals.occupied_connectors} bezet` : 'Laden...'}
                </div>
              </div>

              <div className="bg-[#060e0a] border border-[#1b3829] rounded-[4px] p-2.5">
                <div className="text-[10px] font-semibold uppercase tracking-wide text-[#9bb0a4] flex items-center gap-1">
                  <Clock className="w-3 h-3 text-[#f59e0b]" />
                  <span>Gem. bezettingstijd</span>
                </div>
                <div className="mt-1 font-mono text-[16px] font-bold text-[#f59e0b]">
                  {formatDuration(duration?.avg_session_min)}
                </div>
                <div className="mt-0.5 text-[10.5px] text-[#9bb0a4] font-mono">
                  {duration
                    ? `${duration.active_sessions_count + duration.completed_sessions_count} sessies`
                    : 'Meten...'}
                </div>
              </div>
            </div>

            {/* Outage Alert Bar (clickable) */}
            <button
              type="button"
              onClick={() => onOpenAnalytics('outages')}
              className={`mt-2 w-full flex items-center justify-between px-3 py-2 rounded-[4px] border text-left transition-colors cursor-pointer ${
                (totals?.locations_with_outage ?? 0) > 0
                  ? 'bg-[#ef4444]/10 border-[#ef4444]/35 hover:bg-[#ef4444]/15'
                  : 'bg-[#060e0a] border-[#1b3829] hover:border-[#437257]'
              }`}
            >
              <div className="flex items-center gap-2 min-w-0">
                <AlertTriangle
                  className={`w-3.5 h-3.5 shrink-0 ${
                    (totals?.locations_with_outage ?? 0) > 0
                      ? 'text-[#ef4444]'
                      : 'text-[#10b981]'
                  }`}
                />
                <div className="min-w-0">
                  <div className="text-[11.5px] font-bold text-[#f5f6f4]">
                    {totals ? totals.locations_with_outage : 0} laadpalen met storing
                  </div>
                  <div className="text-[10px] text-[#9bb0a4] font-mono">
                    {totals
                      ? `${totals.out_of_order_connectors} defecte laadpunten (${totals.locations_fully_out_of_order} volledig)`
                      : '—'}
                  </div>
                </div>
              </div>
              <ArrowRight className="w-3.5 h-3.5 text-[#9bb0a4] shrink-0" />
            </button>
          </section>

          {/* Goedkoopste & Duurste laadpaal in GM1708 */}
          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[10.5px] font-bold uppercase tracking-wider text-[#9bb0a4]">
                Tarieven GM1708
              </span>
              {analytics?.tariffs?.avg_eur_kwh !== null &&
                analytics?.tariffs?.avg_eur_kwh !== undefined && (
                  <span className="font-mono text-[10.5px] text-[#9bb0a4]">
                    Gem. {formatPrice(analytics.tariffs.avg_eur_kwh)}
                  </span>
                )}
            </div>

            {cheapest && (
              <button
                type="button"
                onClick={() => onFocusStation(cheapest)}
                className="w-full text-left bg-[#060e0a] border border-[#1b3829] hover:border-[#10b981]/60 rounded-[4px] p-2.5 transition-colors cursor-pointer"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wide text-[#10b981]">
                    <TrendingDown className="w-3 h-3" />
                    Goedkoopste laadpaal
                  </span>
                  <span className="font-mono text-[12.5px] font-bold text-[#10b981]">
                    {formatPrice(cheapest.energy_eur_kwh)}
                  </span>
                </div>
                <div className="mt-1 text-[12px] font-semibold text-[#f5f6f4] truncate">
                  {cheapest.address}
                </div>
                <div className="text-[10.5px] text-[#9bb0a4] truncate">
                  {cheapest.city} · {cheapest.operator_name}
                </div>
              </button>
            )}

            {mostExpensive && (
              <button
                type="button"
                onClick={() => onFocusStation(mostExpensive)}
                className="w-full text-left bg-[#060e0a] border border-[#1b3829] hover:border-[#ef4444]/60 rounded-[4px] p-2.5 transition-colors cursor-pointer"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wide text-[#ef4444]">
                    <TrendingUp className="w-3 h-3" />
                    Duurste laadpaal
                  </span>
                  <span className="font-mono text-[12.5px] font-bold text-[#ef4444]">
                    {formatPrice(mostExpensive.energy_eur_kwh)}
                  </span>
                </div>
                <div className="mt-1 text-[12px] font-semibold text-[#f5f6f4] truncate">
                  {mostExpensive.address}
                </div>
                <div className="text-[10.5px] text-[#9bb0a4] truncate">
                  {mostExpensive.city} · {mostExpensive.operator_name}
                </div>
              </button>
            )}
          </section>

          {/* Filters */}
          <section className="space-y-3 pt-2 border-t border-[#1b3829]">
            <div className="flex items-center justify-between">
              <span className="text-[10.5px] font-bold uppercase tracking-wider text-[#9bb0a4]">
                Kaartfilters
              </span>
              {hasActiveFilter && (
                <button
                  type="button"
                  onClick={() =>
                    onVisibilityChange({
                      charging: true,
                      statusFilter: 'all',
                      powerFilter: 'all',
                      operatorFilter: null,
                    })
                  }
                  className="text-[10.5px] font-semibold text-[#f59e0b] hover:underline cursor-pointer"
                >
                  Wis filters
                </button>
              )}
            </div>

            {/* Status Filter */}
            <div>
              <label className="block text-[10.5px] font-semibold text-[#9bb0a4] mb-1.5">
                Status
              </label>
              <div className="grid grid-cols-2 gap-1.5">
                {(
                  [
                    { id: 'all', label: 'Alle statussen' },
                    { id: 'available', label: 'Vrij beschikbaar' },
                    { id: 'occupied', label: 'In gebruik' },
                    { id: 'outage', label: 'Met storing' },
                  ] as Array<{ id: ChargingStatusFilter; label: string }>
                ).map((item) => {
                  const active = visibility.statusFilter === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setStatusFilter(item.id)}
                      className={`px-2.5 py-1.5 rounded-[4px] border text-[11px] font-semibold transition-colors text-left cursor-pointer ${
                        active
                          ? 'bg-[#162f23] border-[#437257] text-[#f5f6f4]'
                          : 'bg-[#060e0a] border-[#1b3829] text-[#9bb0a4] hover:text-[#f5f6f4]'
                      }`}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Power / Charger Type Filter */}
            <div>
              <label className="block text-[10.5px] font-semibold text-[#9bb0a4] mb-1.5">
                Type lader
              </label>
              <div className="grid grid-cols-3 gap-1.5">
                {(
                  [
                    { id: 'all', label: 'Alle' },
                    { id: 'regular', label: 'Regulier' },
                    { id: 'fast', label: 'Snellader' },
                  ] as Array<{ id: ChargingPowerFilter; label: string }>
                ).map((item) => {
                  const active = visibility.powerFilter === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setPowerFilter(item.id)}
                      className={`px-2 py-1.5 rounded-[4px] border text-[11px] font-semibold transition-colors text-center cursor-pointer ${
                        active
                          ? 'bg-[#162f23] border-[#f59e0b]/60 text-[#f59e0b]'
                          : 'bg-[#060e0a] border-[#1b3829] text-[#9bb0a4] hover:text-[#f5f6f4]'
                      }`}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Operator Filter */}
            <div>
              <label
                htmlFor="operator-filter-select"
                className="block text-[10.5px] font-semibold text-[#9bb0a4] mb-1.5"
              >
                Aanbieder (CPO)
              </label>
              <select
                id="operator-filter-select"
                value={visibility.operatorFilter || ''}
                onChange={(e) => setOperatorFilter(e.target.value || null)}
                className="w-full h-8 px-2.5 text-[11.5px] bg-[#060e0a] border border-[#1b3829] focus:border-[#437257] rounded-[4px] text-[#f5f6f4] outline-none cursor-pointer"
              >
                <option value="">Alle aanbieders ({operators.length})</option>
                {operators.map((op) => (
                  <option key={op.operator_name} value={op.operator_name}>
                    {op.operator_name} ({op.locations_count} palen · {op.connectors_count} laders)
                  </option>
                ))}
              </select>
            </div>
          </section>

          {/* Compact Map Legend */}
          <section className="pt-2 border-t border-[#1b3829]">
            <div className="text-[10.5px] font-bold uppercase tracking-wider text-[#9bb0a4] mb-2">
              Kaartlegenda
            </div>
            <div className="grid grid-cols-2 gap-y-1.5 gap-x-2 text-[11px] text-[#9bb0a4]">
              <div className="flex items-center gap-2">
                <span className="w-2.5 h-2.5 rounded-full bg-[#22c55e] border border-[#060e0a] shrink-0" />
                <span>Beschikbaar</span>
              </div>
              <div className="flex items-center gap-2">
                <span className="w-2.5 h-2.5 rounded-full bg-[#f59e0b] border border-[#060e0a] shrink-0" />
                <span>In gebruik</span>
              </div>
              <div className="flex items-center gap-2">
                <span className="w-2.5 h-2.5 rounded-full bg-[#ef4444] border border-[#060e0a] shrink-0" />
                <span>Storing</span>
              </div>
              <div className="flex items-center gap-2">
                <span className="w-3 h-3 rounded-full bg-[#22c55e] border-2 border-[#fbbf24] shrink-0" />
                <span className="inline-flex items-center gap-1">
                  <Zap className="w-3 h-3 text-[#f59e0b]" />
                  Snellader ≥50 kW
                </span>
              </div>
            </div>
          </section>
        </div>

        {/* Footer CTA to full Analytics & Rankings */}
        <div className="p-3 border-t border-[#1b3829] bg-[#060e0a] shrink-0">
          <button
            type="button"
            onClick={() => onOpenAnalytics('rankings')}
            className="w-full py-2 px-3 rounded-[4px] bg-[#f59e0b] hover:bg-[#fbbf24] text-[#060e0a] text-[12px] font-extrabold flex items-center justify-center gap-2 transition-colors cursor-pointer"
          >
            <BarChart3 className="w-4 h-4" />
            <span>Open Top 10, Aanbieders &amp; Tarieven</span>
          </button>
        </div>
      </aside>
    </>
  );
};
