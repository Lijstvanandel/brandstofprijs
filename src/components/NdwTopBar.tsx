import React, { useMemo, useRef, useState } from 'react';
import {
  Activity,
  BarChart3,
  Code2,
  Crosshair,
  Loader2,
  Lock,
  LogOut,
  Map as MapIcon,
  Menu,
  Play,
  RefreshCw,
  Search,
  X,
  Zap,
} from 'lucide-react';
import { NdwChargingProperties, NdwScope, NdwStatusResponse } from '../types/ndw';
import { OslUserProfile } from '../lib/oslAuth';

export interface SearchCandidate {
  id: string;
  label: string;
  sublabel: string;
  lngLat: [number, number];
  properties: NdwChargingProperties;
}

export type AppViewMode = 'map' | 'timeline' | 'analytics';

interface NdwTopBarProps {
  scope: NdwScope;
  onScopeChange: (scope: NdwScope) => void;
  viewMode: AppViewMode;
  onViewModeChange: (mode: AppViewMode) => void;
  status: NdwStatusResponse | null;
  isRefreshing: boolean;
  onRefresh: () => void;
  onCenterGm1708: () => void;
  onOpenStatus: () => void;
  onOpenEmbed: () => void;
  onToggleSidebar: () => void;
  searchCandidates: SearchCandidate[];
  onSelectSearchResult: (candidate: SearchCandidate) => void;
  oslAuthenticated: boolean;
  oslUser: OslUserProfile | null;
  oslAuthenticating: boolean;
  onOslLogout: () => void;
}

function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });
}

export const NdwTopBar: React.FC<NdwTopBarProps> = ({
  scope,
  onScopeChange,
  viewMode,
  onViewModeChange,
  status,
  isRefreshing,
  onRefresh,
  onCenterGm1708,
  onOpenStatus,
  onOpenEmbed,
  onToggleSidebar,
  searchCandidates,
  onSelectSearchResult,
  oslAuthenticated,
  oslUser,
  oslAuthenticating,
  onOslLogout,
}) => {
  const [query, setQuery] = useState('');
  const [focused, setFocused] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const out: SearchCandidate[] = [];
    for (const c of searchCandidates) {
      if (
        c.label.toLowerCase().includes(q) ||
        c.sublabel.toLowerCase().includes(q)
      ) {
        out.push(c);
        if (out.length >= 12) break;
      }
    }
    return out;
  }, [query, searchCandidates]);

  const errorCount = status ? Object.keys(status.errors || {}).length : 0;
  const ready = status?.layers?.charging?.ready ?? false;
  const latestUpdate = status?.layers?.charging?.updated ?? null;
  const gmCount = status?.layers?.charging?.count_gm1708 ?? 0;

  return (
    <header className="h-14 shrink-0 bg-[#0b1a13] border-b border-[#1b3829] px-3 lg:px-4 flex items-center justify-between gap-2.5 z-30 relative">
      {/* Left: Hamburger + Brand */}
      <div className="flex items-center gap-2.5 min-w-0">
        {viewMode === 'map' && (
          <button
            type="button"
            onClick={onToggleSidebar}
            className="lg:hidden p-1.5 rounded-[4px] border border-[#1b3829] bg-[#060e0a] text-[#9bb0a4] hover:text-[#f5f6f4] hover:border-[#437257] transition-colors cursor-pointer"
            title="Filterpaneel openen"
            aria-label="Filterpaneel openen"
          >
            <Menu className="w-4 h-4" />
          </button>
        )}

        <div className="flex items-center gap-2.5 min-w-0">
          <img
            src="/logo-osl.webp"
            alt="Onafhankelijk Steenwijkerland"
            className="w-8 h-8 rounded-[4px] object-contain shrink-0 border border-[#1b3829] bg-[#060e0a] p-0.5"
          />
          <div className="min-w-0 leading-tight">
            <div className="flex items-center gap-2">
              <h1 className="text-[14px] sm:text-[15px] font-extrabold tracking-tight text-[#f5f6f4] truncate">
                Brandstof in Steenwijkerland
              </h1>
              <span className="hidden sm:inline font-mono text-[10px] font-semibold text-[#f59e0b]">
                GM1708
              </span>
            </div>
            <p className="text-[10.5px] text-[#9bb0a4] truncate hidden md:block">
              NDW Laadpalen (OCPI) · Bezetting, tarieven &amp; storingen · {gmCount} locaties
            </p>
          </div>
        </div>
      </div>

      {/* Center: Primary View Switcher + Search */}
      <div className="flex items-center gap-2 flex-1 max-w-2xl justify-center">
        {/* Kaart / Analyse & Rankings Switcher */}
        <div
          className="inline-flex rounded-[4px] border border-[#1b3829] bg-[#060e0a] p-0.5 shrink-0"
          role="tablist"
          aria-label="Weergave"
        >
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'map'}
            onClick={() => onViewModeChange('map')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-[11.5px] font-semibold rounded-[3px] transition-colors whitespace-nowrap cursor-pointer ${
              viewMode === 'map'
                ? 'bg-[#162f23] text-[#f5f6f4]'
                : 'text-[#9bb0a4] hover:text-[#f5f6f4]'
            }`}
          >
            <MapIcon className="w-3.5 h-3.5 text-[#10b981]" />
            <span>Kaart</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'timeline'}
            onClick={() => onViewModeChange('timeline')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-[11.5px] font-semibold rounded-[3px] transition-colors whitespace-nowrap cursor-pointer ${
              viewMode === 'timeline'
                ? 'bg-[#162f23] text-[#38bdf8]'
                : 'text-[#9bb0a4] hover:text-[#f5f6f4]'
            }`}
          >
            <Play className="w-3.5 h-3.5 text-[#38bdf8]" />
            <span>Tijdlijn</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'analytics'}
            onClick={() => onViewModeChange('analytics')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-[11.5px] font-semibold rounded-[3px] transition-colors whitespace-nowrap cursor-pointer ${
              viewMode === 'analytics'
                ? 'bg-[#162f23] text-[#f59e0b]'
                : 'text-[#9bb0a4] hover:text-[#f5f6f4]'
            }`}
          >
            <BarChart3 className="w-3.5 h-3.5 text-[#f59e0b]" />
            <span>Bezetting &amp; Rankings</span>
          </button>
        </div>

        {/* Search charging stations */}
        <div className="relative flex-1 max-w-sm hidden md:block">
          <Search className="w-3.5 h-3.5 text-[#60756a] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onFocus={() => setFocused(true)}
            onBlur={() => setTimeout(() => setFocused(false), 160)}
            placeholder="Zoek adres, plaats, aanbieder, snellader..."
            className="w-full h-8 pl-8 pr-7 text-[12px] bg-[#060e0a] border border-[#1b3829] focus:border-[#437257] rounded-[4px] text-[#f5f6f4] placeholder:text-[#60756a] outline-none transition-colors"
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                inputRef.current?.focus();
              }}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-[#60756a] hover:text-[#f5f6f4] cursor-pointer"
              aria-label="Zoekopdracht wissen"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}

          {focused && query.trim().length > 0 && (
            <div className="absolute left-0 right-0 top-9 bg-[#0b1a13] border border-[#437257] rounded-[4px] shadow-2xl overflow-hidden z-50 max-h-80 overflow-y-auto">
              {matches.length === 0 ? (
                <div className="px-3 py-2.5 text-[11.5px] text-[#9bb0a4]">
                  Geen laadpalen gevonden voor &ldquo;{query.trim()}&rdquo;
                </div>
              ) : (
                matches.map((m) => {
                  const p = m.properties;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        onSelectSearchResult(m);
                        setQuery('');
                        setFocused(false);
                      }}
                      className="w-full text-left px-3 py-2 border-b border-[#1b3829] last:border-b-0 hover:bg-[#10251c] transition-colors flex items-center justify-between gap-2 cursor-pointer"
                    >
                      <div className="min-w-0">
                        <div className="text-[12px] font-semibold text-[#f5f6f4] truncate flex items-center gap-1.5">
                          {p.is_fast_charger && (
                            <Zap className="w-3 h-3 text-[#f59e0b] shrink-0" />
                          )}
                          <span className="truncate">{m.label}</span>
                        </div>
                        <div className="text-[10.5px] text-[#9bb0a4] truncate">
                          {m.sublabel}
                        </div>
                      </div>
                      <span
                        className={`font-mono text-[10.5px] font-semibold shrink-0 ${
                          p.has_outage
                            ? 'text-[#ef4444]'
                            : p.available_connectors > 0
                              ? 'text-[#10b981]'
                              : 'text-[#f59e0b]'
                        }`}
                      >
                        {p.available_connectors}/{p.total_connectors} vrij
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          )}
        </div>
      </div>

      {/* Right: Scope, Actions & Status */}
      <div className="flex items-center gap-1.5 shrink-0">
        {viewMode === 'map' && (
          <div className="hidden xl:flex items-center gap-1">
            <div className="inline-flex rounded-[4px] border border-[#1b3829] bg-[#060e0a] p-0.5">
              <button
                type="button"
                onClick={() => onScopeChange('gm1708')}
                className={`px-2 py-1 text-[11px] font-semibold rounded-[3px] transition-colors whitespace-nowrap cursor-pointer ${
                  scope === 'gm1708'
                    ? 'bg-[#162f23] text-[#38bdf8]'
                    : 'text-[#9bb0a4] hover:text-[#f5f6f4]'
                }`}
              >
                Alleen GM1708
              </button>
              <button
                type="button"
                onClick={() => onScopeChange('all')}
                disabled={oslAuthenticating}
                title={
                  oslAuthenticated
                    ? `Ingelogd via OSL SSO${oslUser?.name ? ` (${oslUser.name})` : ''}`
                    : 'OSL SSO-login vereist voor Heel NL'
                }
                className={`inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold rounded-[3px] transition-colors whitespace-nowrap cursor-pointer ${
                  scope === 'all'
                    ? 'bg-[#162f23] text-[#f59e0b]'
                    : 'text-[#9bb0a4] hover:text-[#f5f6f4]'
                }`}
              >
                {oslAuthenticating ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : !oslAuthenticated ? (
                  <Lock className="w-3 h-3 text-[#f59e0b]" />
                ) : null}
                <span>Heel NL</span>
              </button>
            </div>
          </div>
        )}

        {oslAuthenticated && (
          <button
            type="button"
            onClick={onOslLogout}
            title={`Uitloggen uit OSL SSO (${oslUser?.name || oslUser?.email || 'ingelogd'})`}
            className="inline-flex items-center justify-center h-8 w-8 rounded-[4px] border border-[#1b3829] bg-[#060e0a] text-[#9bb0a4] hover:text-[#ef4444] hover:border-[#ef4444]/40 transition-colors cursor-pointer"
            aria-label="Uitloggen OSL SSO"
          >
            <LogOut className="w-3.5 h-3.5" />
          </button>
        )}

        {(viewMode === 'map' || viewMode === 'timeline') && (
          <button
            type="button"
            onClick={onCenterGm1708}
            title="Centreer kaart op Gemeente Steenwijkerland (GM1708)"
            className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-[4px] border border-[#1b3829] bg-[#060e0a] text-[#9bb0a4] hover:text-[#f5f6f4] hover:border-[#437257] text-[11.5px] font-semibold transition-colors whitespace-nowrap cursor-pointer"
          >
            <Crosshair className="w-3.5 h-3.5 text-[#38bdf8]" />
            <span className="hidden sm:inline">GM1708</span>
          </button>
        )}

        <button
          type="button"
          onClick={onOpenStatus}
          title="NDW OCPI feedstatus bekijken"
          className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-[4px] border border-[#1b3829] bg-[#060e0a] text-[#9bb0a4] hover:text-[#f5f6f4] hover:border-[#437257] text-[11.5px] font-semibold transition-colors whitespace-nowrap cursor-pointer"
        >
          <Activity
            className={`w-3.5 h-3.5 ${
              errorCount > 0 ? 'text-[#f59e0b]' : ready ? 'text-[#10b981]' : 'text-[#60756a]'
            }`}
          />
          <span className="hidden sm:inline font-mono text-[11px]">
            {formatShortTime(latestUpdate)}
          </span>
        </button>

        <button
          type="button"
          onClick={onRefresh}
          disabled={isRefreshing}
          title="NDW laadpalen handmatig verversen"
          className="inline-flex items-center justify-center h-8 w-8 rounded-[4px] border border-[#1b3829] bg-[#060e0a] text-[#9bb0a4] hover:text-[#f5f6f4] hover:border-[#437257] disabled:opacity-50 transition-colors cursor-pointer"
          aria-label="Verversen"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin text-[#f59e0b]' : ''}`} />
        </button>

        <button
          type="button"
          onClick={onOpenEmbed}
          title="Dataproduct insluiten op een website"
          className="hidden sm:inline-flex items-center gap-1.5 h-8 px-2.5 rounded-[4px] border border-[#1b3829] bg-[#060e0a] text-[#9bb0a4] hover:text-[#f59e0b] hover:border-[#f59e0b]/40 text-[11.5px] font-semibold transition-colors whitespace-nowrap cursor-pointer"
        >
          <Code2 className="w-3.5 h-3.5" />
          <span className="hidden lg:inline">Insluiten</span>
        </button>
      </div>
    </header>
  );
};
