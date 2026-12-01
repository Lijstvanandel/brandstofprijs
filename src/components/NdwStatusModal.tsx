import React from 'react';
import { Activity, AlertCircle, CheckCircle2, ExternalLink, RefreshCw, X } from 'lucide-react';
import { NdwStatusResponse } from '../types/ndw';

interface NdwStatusModalProps {
  open: boolean;
  onClose: () => void;
  status: NdwStatusResponse | null;
  isRefreshing: boolean;
  onRefresh: () => void;
}

const SOURCE_LABELS: Record<string, { label: string; poll: string; desc: string }> = {
  charging_locations: {
    label: 'Laadpalen beschikbaarheid (GeoJSON)',
    poll: 'Elke 2 min',
    desc: 'Actuele bezetting en beschikbare laadpunten per locatie',
  },
  charging_ocpi: {
    label: 'Laadpalen OCPI locaties & EVSE-status',
    poll: 'Elke 10 min',
    desc: 'Individuele laadpunten (EVSE), vermogens, storingen en adresgegevens',
  },
  charging_tariffs: {
    label: 'Laadpalen OCPI tarieven',
    poll: 'Elke 30 min',
    desc: 'Actuele stroomprijzen (€/kWh), starttarieven en parkeertarieven',
  },
};

function formatTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('nl-NL', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export const NdwStatusModal: React.FC<NdwStatusModalProps> = ({
  open,
  onClose,
  status,
  isRefreshing,
  onRefresh,
}) => {
  if (!open) return null;

  const chargingLayer = status?.layers?.charging;
  const sources = status?.sources;
  const errors = status?.errors || {};
  const errorKeys = Object.keys(errors);

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl bg-[#0b1a13] border border-[#1b3829] rounded-[5px] shadow-2xl overflow-hidden flex flex-col max-h-[88vh]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-3.5 border-b border-[#1b3829] bg-[#162f23] flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Activity className="w-4 h-4 text-[#10b981]" />
            <div>
              <h2 className="text-[14px] font-extrabold text-[#f5f6f4]">
                NDW OCPI Laadpalen — Databronstatus
              </h2>
              <p className="text-[11px] text-[#9bb0a4]">
                Brandstof in Steenwijkerland · Serverstatus op {formatTime(status?.server_time)}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onRefresh}
              disabled={isRefreshing}
              className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[4px] border border-[#1b3829] bg-[#060e0a] text-[11.5px] font-semibold text-[#f5f6f4] hover:border-[#437257] disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin text-[#f59e0b]' : ''}`} />
              <span>Verversen</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-[4px] text-[#9bb0a4] hover:text-[#f5f6f4] hover:bg-[#060e0a] cursor-pointer"
              aria-label="Sluiten"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="p-5 overflow-y-auto space-y-4">
          {/* Layer Summary */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            <div className="bg-[#060e0a] border border-[#1b3829] rounded-[4px] p-3">
              <div className="text-[10px] font-semibold uppercase tracking-wide text-[#9bb0a4]">
                Status
              </div>
              <div className="mt-1 flex items-center gap-1.5 text-[13px] font-bold text-[#10b981]">
                <CheckCircle2 className="w-4 h-4" />
                <span>{chargingLayer?.ready ? 'Actief' : 'Laden...'}</span>
              </div>
            </div>
            <div className="bg-[#060e0a] border border-[#1b3829] rounded-[4px] p-3">
              <div className="text-[10px] font-semibold uppercase tracking-wide text-[#9bb0a4]">
                GM1708 locaties
              </div>
              <div className="mt-1 font-mono text-[15px] font-bold text-[#f5f6f4]">
                {chargingLayer?.count_gm1708 ?? 0}
              </div>
            </div>
            <div className="bg-[#060e0a] border border-[#1b3829] rounded-[4px] p-3">
              <div className="text-[10px] font-semibold uppercase tracking-wide text-[#9bb0a4]">
                Heel NL locaties
              </div>
              <div className="mt-1 font-mono text-[15px] font-bold text-[#f5f6f4]">
                {(chargingLayer?.count ?? 0).toLocaleString('nl-NL')}
              </div>
            </div>
            <div className="bg-[#060e0a] border border-[#1b3829] rounded-[4px] p-3">
              <div className="text-[10px] font-semibold uppercase tracking-wide text-[#9bb0a4]">
                Laatst bijgewerkt
              </div>
              <div className="mt-1 font-mono text-[11.5px] font-semibold text-[#38bdf8]">
                {formatTime(chargingLayer?.updated)}
              </div>
            </div>
          </div>

          {/* Source Feeds Table */}
          <div className="bg-[#060e0a] border border-[#1b3829] rounded-[4px] overflow-hidden">
            <div className="px-3.5 py-2.5 border-b border-[#1b3829] text-[11px] font-bold uppercase tracking-wider text-[#9bb0a4]">
              Officiële NDW Open Data OCPI Feeds (enige actieve databronnen)
            </div>
            <div className="divide-y divide-[#1b3829]">
              {sources &&
                Object.entries(sources).map(([key, src]) => {
                  const meta = SOURCE_LABELS[key] || { label: key, poll: '—', desc: '' };
                  const err = errors[key];
                  return (
                    <div key={key} className="px-3.5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-[12.5px] font-bold text-[#f5f6f4]">
                            {meta.label}
                          </span>
                          <span className="font-mono text-[10.5px] text-[#9bb0a4]">
                            {meta.poll}
                          </span>
                        </div>
                        <p className="text-[11px] text-[#9bb0a4] mt-0.5">{meta.desc}</p>
                        <a
                          href={src.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-[10.5px] font-mono text-[#38bdf8] hover:underline mt-1 break-all"
                        >
                          <span>{src.url}</span>
                          <ExternalLink className="w-3 h-3 shrink-0" />
                        </a>
                        {err && (
                          <div className="mt-1 text-[11px] text-[#ef4444] flex items-center gap-1">
                            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                            <span>{err}</span>
                          </div>
                        )}
                      </div>
                      <div className="text-left sm:text-right font-mono text-[11px] shrink-0">
                        <div className={err ? 'text-[#ef4444] font-bold' : 'text-[#10b981] font-bold'}>
                          HTTP {src.http_status ?? '—'}
                        </div>
                        <div className="text-[#9bb0a4]">
                          Opgehaald: {formatTime(src.fetched_at)}
                        </div>
                      </div>
                    </div>
                  );
                })}
            </div>
          </div>

          {errorKeys.length > 0 && (
            <div className="bg-[#ef4444]/10 border border-[#ef4444]/35 rounded-[4px] p-3 text-[11.5px] text-[#ef4444]">
              Let op: {errorKeys.length} feed(s) meldden een recente fout. De laatste geldige schijfcache blijft zichtbaar tot de volgende geslaagde synchronisatie.
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
