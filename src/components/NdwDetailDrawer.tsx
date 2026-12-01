import React from 'react';
import {
  AlertTriangle,
  Clock,
  ExternalLink,
  Leaf,
  MapPin,
  X,
  Zap,
} from 'lucide-react';
import { SelectedNdwItem } from '../types/ndw';

interface NdwDetailDrawerProps {
  selected: SelectedNdwItem | null;
  onClose: () => void;
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('nl-NL', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatDuration(min: number | null | undefined): string {
  if (min === null || min === undefined || !Number.isFinite(min)) return '—';
  const r = Math.round(min);
  if (r < 60) return `${r} min`;
  const h = Math.floor(r / 60);
  const m = r % 60;
  return m > 0 ? `${h}u ${m}m` : `${h}u`;
}

function formatPrice(eur: number | null | undefined, suffix: string): string {
  if (eur === null || eur === undefined || !Number.isFinite(eur)) return '—';
  return `€${eur.toFixed(2).replace('.', ',')}${suffix}`;
}

function humanizeEvseStatus(status: string): { label: string; color: string } {
  const up = (status || '').toUpperCase();
  if (up === 'AVAILABLE') return { label: 'Beschikbaar', color: '#22c55e' };
  if (up === 'CHARGING') return { label: 'In gebruik (laden)', color: '#f59e0b' };
  if (up === 'OUTOFORDER' || up === 'INOPERATIVE' || up === 'BLOCKED') {
    return { label: 'Storing / buiten werking', color: '#ef4444' };
  }
  if (up === 'RESERVED') return { label: 'Gereserveerd', color: '#38bdf8' };
  return { label: up || 'Onbekend', color: '#9bb0a4' };
}

export const NdwDetailDrawer: React.FC<NdwDetailDrawerProps> = ({ selected, onClose }) => {
  if (!selected) return null;

  const p = selected.properties;
  const [lon, lat] = selected.lngLat;
  const occupied = Math.max(
    0,
    p.total_connectors - p.available_connectors - p.out_of_order_evses
  );
  const hasOutage = Boolean(p.has_outage || p.out_of_order_evses > 0 || p.status === 'out_of_order');

  const statusColor =
    p.status === 'out_of_order'
      ? '#ef4444'
      : hasOutage
        ? '#f87171'
        : p.available_connectors > 0
          ? '#22c55e'
          : '#f59e0b';

  const statusText =
    p.status === 'out_of_order'
      ? 'Volledig in storing'
      : hasOutage
        ? `Gedeeltelijke storing (${p.out_of_order_evses} defect)`
        : p.available_connectors > 0
          ? `${p.available_connectors} van ${p.total_connectors} laadpunten vrij`
          : `Alle ${p.total_connectors} laadpunten bezet`;

  return (
    <aside className="fixed lg:absolute top-14 lg:top-0 right-0 bottom-0 w-full sm:w-[390px] bg-[#0b1a13] border-l border-[#1b3829] z-40 flex flex-col shadow-2xl">
      {/* Header */}
      <div className="px-4 py-3.5 border-b border-[#1b3829] flex items-start justify-between gap-3 shrink-0">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-[10.5px] font-bold uppercase tracking-wider">
            <span className={p.is_fast_charger ? 'text-[#f59e0b]' : 'text-[#10b981]'}>
              {p.is_fast_charger ? 'Snellader' : 'Reguliere laadpaal'}
            </span>
            <span className="text-[#60756a]">·</span>
            <span className="text-[#9bb0a4] truncate">{p.operator_name}</span>
          </div>
          <h3 className="mt-1 text-[15px] font-extrabold text-[#f5f6f4] leading-snug break-words">
            {p.address || p.name}
          </h3>
          <p className="text-[11.5px] text-[#9bb0a4] mt-0.5">
            {[p.postal_code, p.city].filter(Boolean).join(' ') || 'Steenwijkerland'}
            {p.in_gm1708 ? ' · GM1708' : ''}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="p-1.5 rounded-[4px] border border-[#1b3829] bg-[#060e0a] text-[#9bb0a4] hover:text-[#f5f6f4] hover:border-[#437257] transition-colors cursor-pointer shrink-0"
          aria-label="Sluit details"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto px-4 py-4 space-y-4">
        {/* Status Banner */}
        <div className="bg-[#060e0a] border border-[#1b3829] rounded-[4px] p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-bold" style={{ color: statusColor }}>
              {statusText}
            </span>
            {p.max_power_kw !== null && (
              <span className="inline-flex items-center gap-1 font-mono text-[12px] font-bold text-[#f59e0b]">
                <Zap className="w-3.5 h-3.5" />
                {p.max_power_kw} kW
              </span>
            )}
          </div>

          <div className="mt-2.5 grid grid-cols-3 gap-2 text-center">
            <div className="bg-[#0b1a13] border border-[#1b3829] rounded-[4px] py-1.5 px-2">
              <div className="text-[10px] text-[#9bb0a4]">Vrij</div>
              <div className="font-mono text-[15px] font-bold text-[#22c55e]">
                {p.available_connectors}
              </div>
            </div>
            <div className="bg-[#0b1a13] border border-[#1b3829] rounded-[4px] py-1.5 px-2">
              <div className="text-[10px] text-[#9bb0a4]">Bezet</div>
              <div className="font-mono text-[15px] font-bold text-[#f59e0b]">
                {occupied}
              </div>
            </div>
            <div className="bg-[#0b1a13] border border-[#1b3829] rounded-[4px] py-1.5 px-2">
              <div className="text-[10px] text-[#9bb0a4]">Storing</div>
              <div
                className={`font-mono text-[15px] font-bold ${
                  p.out_of_order_evses > 0 ? 'text-[#ef4444]' : 'text-[#60756a]'
                }`}
              >
                {p.out_of_order_evses}
              </div>
            </div>
          </div>

          {hasOutage && (
            <div className="mt-2.5 flex items-center gap-2 text-[11px] text-[#ef4444] bg-[#ef4444]/10 border border-[#ef4444]/30 rounded-[4px] px-2.5 py-1.5">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              <span>
                {p.out_of_order_evses} van {p.total_connectors} laadpunten meldt een storing in NDW OCPI.
              </span>
            </div>
          )}
        </div>

        {/* Live Bezettingsmeting (GM1708) */}
        {p.in_gm1708 && (
          <section className="bg-[#060e0a] border border-[#1b3829] rounded-[4px] p-3">
            <div className="flex items-center gap-1.5 text-[10.5px] font-bold uppercase tracking-wider text-[#9bb0a4] mb-2.5">
              <Clock className="w-3.5 h-3.5 text-[#f59e0b]" />
              <span>Bezettingsmeting (GM1708)</span>
            </div>
            <dl className="grid grid-cols-2 gap-y-2 gap-x-3 text-[12px]">
              <div>
                <dt className="text-[10.5px] text-[#9bb0a4]">Bezettingsgraad</dt>
                <dd className="font-mono text-[14px] font-bold text-[#f59e0b]">
                  {typeof p.occupancy_pct === 'number' ? `${p.occupancy_pct.toFixed(0)}%` : '—'}
                </dd>
              </div>
              <div>
                <dt className="text-[10.5px] text-[#9bb0a4]">Gem. bezettingstijd</dt>
                <dd className="font-mono text-[14px] font-bold text-[#38bdf8]">
                  {formatDuration(p.avg_session_min)}
                </dd>
              </div>
              <div>
                <dt className="text-[10.5px] text-[#9bb0a4]">Lopende sessie</dt>
                <dd className="font-mono text-[12.5px] font-semibold text-[#f5f6f4]">
                  {formatDuration(p.active_session_min)}
                </dd>
              </div>
              <div>
                <dt className="text-[10.5px] text-[#9bb0a4]">Gemeten sessies</dt>
                <dd className="font-mono text-[12.5px] font-semibold text-[#f5f6f4]">
                  {p.sessions_count ?? 0}
                </dd>
              </div>
            </dl>
          </section>
        )}

        {/* OCPI Tarieven */}
        <section className="bg-[#060e0a] border border-[#1b3829] rounded-[4px] p-3">
          <div className="flex items-center justify-between mb-2">
            <span className="text-[10.5px] font-bold uppercase tracking-wider text-[#9bb0a4]">
              Laadtarief (NDW OCPI)
            </span>
            {p.is_green_energy && (
              <span className="inline-flex items-center gap-1 text-[10.5px] font-semibold text-[#10b981]">
                <Leaf className="w-3 h-3" />
                Groene stroom
              </span>
            )}
          </div>
          <div className="grid grid-cols-3 gap-2">
            <div>
              <div className="text-[10px] text-[#9bb0a4]">Stroomprijs</div>
              <div className="font-mono text-[14px] font-bold text-[#10b981]">
                {formatPrice(p.energy_eur_kwh, '/kWh')}
              </div>
            </div>
            <div>
              <div className="text-[10px] text-[#9bb0a4]">Starttarief</div>
              <div className="font-mono text-[13px] font-semibold text-[#f5f6f4]">
                {p.flat_eur ? formatPrice(p.flat_eur, '') : '€0,00'}
              </div>
            </div>
            <div>
              <div className="text-[10px] text-[#9bb0a4]">Parkeertarief</div>
              <div className="font-mono text-[13px] font-semibold text-[#f5f6f4]">
                {p.parking_eur_h ? formatPrice(p.parking_eur_h, '/u') : 'Geen'}
              </div>
            </div>
          </div>
          {p.tariffs?.[0]?.alt_text && (
            <p className="mt-2 pt-2 border-t border-[#1b3829] text-[11px] text-[#9bb0a4] leading-relaxed">
              {p.tariffs[0].alt_text}
            </p>
          )}
        </section>

        {/* Technische kenmerken */}
        <section className="bg-[#060e0a] border border-[#1b3829] rounded-[4px] p-3">
          <div className="text-[10.5px] font-bold uppercase tracking-wider text-[#9bb0a4] mb-2">
            Specificaties
          </div>
          <dl className="space-y-1.5 text-[11.5px]">
            <div className="flex justify-between gap-2">
              <dt className="text-[#9bb0a4]">Aanbieder (CPO)</dt>
              <dd className="text-[#f5f6f4] font-semibold text-right">{p.operator_name}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-[#9bb0a4]">Aansluitingen</dt>
              <dd className="text-[#f5f6f4] font-mono text-right">
                {p.connector_types.join(', ') || 'Onbekend'}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-[#9bb0a4]">Stroomtype</dt>
              <dd className="text-[#f5f6f4] font-mono text-right">
                {p.power_types.join(', ') || 'Onbekend'}
              </dd>
            </div>
            {p.twentyfourseven !== null && (
              <div className="flex justify-between gap-2">
                <dt className="text-[#9bb0a4]">Toegankelijkheid</dt>
                <dd className="text-[#f5f6f4] font-semibold text-right">
                  {p.twentyfourseven ? '24/7 openbaar' : 'Beperkte openingstijden'}
                </dd>
              </div>
            )}
            <div className="flex justify-between gap-2">
              <dt className="text-[#9bb0a4]">Laatste NDW-update</dt>
              <dd className="text-[#f5f6f4] font-mono text-right">
                {formatDateTime(p.last_updated)}
              </dd>
            </div>
          </dl>
        </section>

        {/* Individual EVSEs (GM1708 OCPI detail) */}
        {p.evses && p.evses.length > 0 && (
          <section className="bg-[#060e0a] border border-[#1b3829] rounded-[4px] p-3">
            <div className="text-[10.5px] font-bold uppercase tracking-wider text-[#9bb0a4] mb-2">
              Individuele laadpunten ({p.evses.length})
            </div>
            <div className="divide-y divide-[#1b3829]">
              {p.evses.map((ev, idx) => {
                const st = humanizeEvseStatus(ev.status);
                return (
                  <div key={ev.uid || idx} className="py-2 first:pt-0 last:pb-0">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-[11px] text-[#f5f6f4] truncate">
                        {ev.evse_id || `Laadpunt ${idx + 1}`}
                      </span>
                      <span className="text-[11px] font-bold shrink-0" style={{ color: st.color }}>
                        {st.label}
                      </span>
                    </div>
                    <div className="mt-0.5 flex items-center justify-between text-[10.5px] text-[#9bb0a4] font-mono">
                      <span>{ev.power_kw ? `${ev.power_kw} kW` : '—'}</span>
                      {ev.last_updated && <span>Update: {formatDateTime(ev.last_updated)}</span>}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}
      </div>

      {/* Footer: Coordinates & Google Maps link */}
      <div className="px-4 py-2.5 border-t border-[#1b3829] bg-[#060e0a] flex items-center justify-between gap-2 shrink-0 text-[11px]">
        <span className="inline-flex items-center gap-1 font-mono text-[#9bb0a4]">
          <MapPin className="w-3.5 h-3.5 text-[#38bdf8]" />
          {lat.toFixed(5)}, {lon.toFixed(5)}
        </span>
        <a
          href={`https://www.google.com/maps/search/?api=1&query=${lat},${lon}`}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-[#f59e0b] hover:text-[#fbbf24] font-semibold"
        >
          <span>Route</span>
          <ExternalLink className="w-3 h-3" />
        </a>
      </div>
    </aside>
  );
};
