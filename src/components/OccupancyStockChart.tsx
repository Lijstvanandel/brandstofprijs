import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownRight,
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Play,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import {
  ChargingHourlyArchiveResponse,
  ChargingHourlyTrendPoint,
  ChargingLogArchiveSummary,
  ChargingTimelinePeaksSummary,
} from '../types/ndw';

interface OccupancyStockChartProps {
  trend24h: ChargingHourlyTrendPoint[];
  trend7d: ChargingHourlyTrendPoint[];
  archive?: ChargingLogArchiveSummary;
  currentOccupancyPct: number;
  avgOccupancyPct: number;
  totalOperationalConnectors: number;
  trackingSince: string;
  observedPolls: number;
  peaks24h?: ChargingTimelinePeaksSummary;
  onOpenTimeline?: (range: 'day' | 'week', weekKey?: string | null) => void;
}

type StockTimeframe = '24h' | '7d' | 'week' | 'all';

function formatPctNl(v: number): string {
  return `${v.toFixed(1).replace('.', ',')}%`;
}

function formatSignedPp(v: number): string {
  const sign = v > 0 ? '+' : '';
  return `${sign}${v.toFixed(1).replace('.', ',')} pp`;
}

function formatShortTrackingDate(iso: string | null | undefined): string {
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

export const OccupancyStockChart: React.FC<OccupancyStockChartProps> = ({
  trend24h,
  trend7d,
  archive,
  currentOccupancyPct,
  avgOccupancyPct,
  totalOperationalConnectors,
  trackingSince,
  observedPolls,
  peaks24h,
  onOpenTimeline,
}) => {
  const [timeframe, setTimeframe] = useState<StockTimeframe>('24h');
  const [selectedWeekKey, setSelectedWeekKey] = useState<string | null>(null);
  const [archivedPoints, setArchivedPoints] = useState<ChargingHourlyTrendPoint[] | null>(null);
  const [archivedLabel, setArchivedLabel] = useState<string | null>(null);
  const [isLoadingArchive, setIsLoadingArchive] = useState<boolean>(false);
  const [showRangeBand, setShowRangeBand] = useState<boolean>(true);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [chartWidth, setChartWidth] = useState<number>(820);

  const availableWeeks = archive?.weeks || [];

  // Fetch historical week or full recorded archive when selected
  useEffect(() => {
    if (timeframe !== 'week' && timeframe !== 'all') {
      setArchivedPoints(null);
      setArchivedLabel(null);
      setIsLoadingArchive(false);
      return;
    }

    let cancelled = false;
    setIsLoadingArchive(true);
    const params = new URLSearchParams({ mode: timeframe });
    if (timeframe === 'week' && selectedWeekKey) {
      params.set('week', selectedWeekKey);
    }

    fetch(`/api/ndw/charging/hourly?${params.toString()}`, { cache: 'no-store' })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<ChargingHourlyArchiveResponse>;
      })
      .then((data) => {
        if (cancelled) return;
        setArchivedPoints(data.points || []);
        setArchivedLabel(data.period_label || null);
      })
      .catch(() => {
        if (!cancelled) {
          setArchivedPoints([]);
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoadingArchive(false);
      });

    return () => {
      cancelled = true;
    };
  }, [timeframe, selectedWeekKey]);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const update = () => {
      const w = el.clientWidth;
      if (w > 240) setChartWidth(w);
    };
    update();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => update());
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  const series = useMemo(() => {
    if (timeframe === 'week' || timeframe === 'all') {
      return archivedPoints ?? [];
    }
    const raw = timeframe === '7d' && trend7d.length > 0 ? trend7d : trend24h;
    return raw;
  }, [timeframe, trend24h, trend7d, archivedPoints]);

  const currentWeekIdx = useMemo(() => {
    if (!selectedWeekKey) return -1;
    return availableWeeks.findIndex((w) => w.week_key === selectedWeekKey);
  }, [availableWeeks, selectedWeekKey]);

  const handleSelectWeek = (wk: string) => {
    setSelectedWeekKey(wk);
    setTimeframe('week');
    setHoverIdx(null);
  };

  const handleStepWeek = (direction: 'older' | 'newer') => {
    if (availableWeeks.length === 0) return;
    if (timeframe !== 'week' || currentWeekIdx === -1) {
      handleSelectWeek(availableWeeks[0].week_key);
      return;
    }
    // availableWeeks is sorted newest first (0 = newest)
    const nextIdx = direction === 'older' ? currentWeekIdx + 1 : currentWeekIdx - 1;
    if (nextIdx >= 0 && nextIdx < availableWeeks.length) {
      handleSelectWeek(availableWeeks[nextIdx].week_key);
    }
  };

  const stats = useMemo(() => {
    if (series.length === 0) {
      return {
        open: currentOccupancyPct,
        close: currentOccupancyPct,
        high: currentOccupancyPct,
        low: currentOccupancyPct,
        highIdx: 0,
        lowIdx: 0,
        avg: avgOccupancyPct,
        totalPlugIns: 0,
        totalUnplugs: 0,
        peakPlugInLabel: '—',
        peakPlugInCount: 0,
        peakUnplugLabel: '—',
        peakUnplugCount: 0,
      };
    }

    const open = series[0].open_occupancy_pct ?? series[0].avg_occupancy_pct;
    const last = series[series.length - 1];
    const close = last.close_occupancy_pct ?? currentOccupancyPct;

    let high = -Infinity;
    let low = Infinity;
    let highIdx = 0;
    let lowIdx = 0;
    let sum = 0;
    let totalPlugIns = 0;
    let totalUnplugs = 0;
    let peakPlugInCount = 0;
    let peakPlugInLabel = '—';
    let peakUnplugCount = 0;
    let peakUnplugLabel = '—';

    series.forEach((pt, idx) => {
      const val = pt.close_occupancy_pct ?? pt.avg_occupancy_pct;
      const hi = pt.high_occupancy_pct ?? val;
      const lo = pt.low_occupancy_pct ?? val;
      if (hi > high) {
        high = hi;
        highIdx = idx;
      }
      if (lo < low) {
        low = lo;
        lowIdx = idx;
      }
      sum += val;
      totalPlugIns += pt.plug_ins || 0;
      totalUnplugs += pt.unplugs || 0;
      if ((pt.plug_ins || 0) > peakPlugInCount) {
        peakPlugInCount = pt.plug_ins;
        peakPlugInLabel = timeframe === '7d' ? `${pt.day_label} ${pt.label}` : pt.label;
      }
      if ((pt.unplugs || 0) > peakUnplugCount) {
        peakUnplugCount = pt.unplugs;
        peakUnplugLabel = timeframe === '7d' ? `${pt.day_label} ${pt.label}` : pt.label;
      }
    });

    return {
      open,
      close,
      high: Number.isFinite(high) ? high : currentOccupancyPct,
      low: Number.isFinite(low) ? low : currentOccupancyPct,
      highIdx,
      lowIdx,
      avg: sum / series.length,
      totalPlugIns,
      totalUnplugs,
      peakPlugInLabel,
      peakPlugInCount,
      peakUnplugLabel,
      peakUnplugCount,
    };
  }, [series, currentOccupancyPct, avgOccupancyPct, timeframe]);

  // Active point for live stock-style header readout
  const activeIdx =
    hoverIdx !== null && hoverIdx >= 0 && hoverIdx < series.length
      ? hoverIdx
      : series.length - 1;
  const activePoint = series[activeIdx] || null;
  const displayPct = activePoint
    ? activePoint.close_occupancy_pct ?? activePoint.avg_occupancy_pct
    : currentOccupancyPct;
  const deltaPp = displayPct - stats.open;
  const isPositive = deltaPp >= 0;
  const strokeColor = isPositive ? '#10b981' : '#ef4444';

  // Layout geometry
  const height = 276;
  const padLeft = 12;
  const padRight = 54;
  const padTop = 18;
  const priceHeight = 166;
  const volTop = padTop + priceHeight + 14;
  const volHeight = 44;
  const padBottom = 26;
  const plotW = Math.max(120, chartWidth - padLeft - padRight);

  const yDomain = useMemo(() => {
    const rawMin = Math.min(stats.low, stats.open);
    const rawMax = Math.max(stats.high, stats.open, 10);
    const spread = Math.max(6, rawMax - rawMin);
    const min = Math.max(0, Math.floor((rawMin - spread * 0.16) / 2) * 2);
    const max = Math.min(100, Math.ceil((rawMax + spread * 0.18) / 2) * 2);
    return { min, max: Math.max(min + 8, max) };
  }, [stats]);

  const maxVol = useMemo(() => {
    let m = 2;
    for (const pt of series) {
      const v = Math.max(pt.plug_ins || 0, pt.unplugs || 0);
      if (v > m) m = v;
    }
    return m;
  }, [series]);

  const xForIdx = (idx: number) => {
    if (series.length <= 1) return padLeft + plotW / 2;
    return padLeft + (idx / (series.length - 1)) * plotW;
  };

  const yForPct = (pct: number) => {
    const ratio = (pct - yDomain.min) / (yDomain.max - yDomain.min);
    return padTop + priceHeight - Math.max(0, Math.min(1, ratio)) * priceHeight;
  };

  // Build SVG paths
  const { linePath, areaPath, rangeBandPath } = useMemo(() => {
    if (series.length === 0) {
      return { linePath: '', areaPath: '', rangeBandPath: '' };
    }
    const pts = series.map((pt, i) => ({
      x: xForIdx(i),
      y: yForPct(pt.close_occupancy_pct ?? pt.avg_occupancy_pct),
      yHi: yForPct(pt.high_occupancy_pct ?? pt.avg_occupancy_pct),
      yLo: yForPct(pt.low_occupancy_pct ?? pt.avg_occupancy_pct),
    }));

    const line = pts
      .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
      .join(' ');
    const baseY = padTop + priceHeight;
    const area = `${line} L ${pts[pts.length - 1].x.toFixed(1)} ${baseY.toFixed(1)} L ${pts[0].x.toFixed(1)} ${baseY.toFixed(1)} Z`;

    const upper = pts
      .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.yHi.toFixed(1)}`)
      .join(' ');
    const lower = [...pts]
      .reverse()
      .map((p) => `L ${p.x.toFixed(1)} ${p.yLo.toFixed(1)}`)
      .join(' ');
    const band = `${upper} ${lower} Z`;

    return { linePath: line, areaPath: area, rangeBandPath: band };
  }, [series, chartWidth, yDomain]);

  // Grid ticks
  const yTicks = useMemo(() => {
    const steps = 4;
    const out: number[] = [];
    for (let i = 0; i <= steps; i++) {
      out.push(yDomain.min + ((yDomain.max - yDomain.min) * i) / steps);
    }
    return out;
  }, [yDomain]);

  const xTickIndices = useMemo(() => {
    if (series.length === 0) return [];
    const targetTicks = chartWidth < 520 ? 5 : timeframe === '7d' ? 7 : 8;
    const step = Math.max(1, Math.floor((series.length - 1) / (targetTicks - 1)));
    const indices: number[] = [];
    for (let i = 0; i < series.length; i += step) {
      indices.push(i);
    }
    if (indices[indices.length - 1] !== series.length - 1) {
      indices.push(series.length - 1);
    }
    return indices;
  }, [series.length, chartWidth, timeframe]);

  const handlePointerMove = (clientX: number, rect: DOMRect) => {
    if (series.length === 0) return;
    const relX = clientX - rect.left - padLeft;
    const ratio = Math.max(0, Math.min(1, relX / plotW));
    const idx = Math.round(ratio * (series.length - 1));
    setHoverIdx(idx);
  };

  const openLineY = yForPct(stats.open);
  const activeX = activePoint ? xForIdx(activeIdx) : padLeft;
  const activeY = activePoint ? yForPct(displayPct) : padTop + priceHeight;
  const barSlotW = series.length > 0 ? Math.max(2, plotW / series.length) : 8;
  const singleBarW = Math.max(1.5, Math.min(6, barSlotW * 0.36));

  return (
    <div className="bg-[#0b1a13] border border-[#1b3829] rounded-[4px] overflow-hidden">
      {/* Top Stock-Ticker Header */}
      <div className="px-4 py-3.5 border-b border-[#1b3829] flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <h3 className="text-[13.5px] font-extrabold text-[#f5f6f4] tracking-tight">
              Verloop bezettingsgraad GM1708 per uur
            </h3>
            <span className="text-[11px] text-[#9bb0a4]">
              NDW OCPI live-koers · {observedPolls} metingen sinds {formatShortTrackingDate(trackingSince)}
            </span>
          </div>

          <div className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <span className="font-mono tabular-nums text-[28px] font-extrabold leading-none text-[#f5f6f4]">
              {formatPctNl(displayPct)}
            </span>

            <span
              className={`inline-flex items-center gap-1 font-mono tabular-nums text-[12.5px] font-bold ${
                isPositive ? 'text-[#10b981]' : 'text-[#ef4444]'
              }`}
            >
              {isPositive ? (
                <ArrowUpRight className="w-4 h-4 shrink-0" />
              ) : (
                <ArrowDownRight className="w-4 h-4 shrink-0" />
              )}
              <span>{formatSignedPp(deltaPp)}</span>
              <span className="text-[#9bb0a4] font-normal">
                t.o.v. start{' '}
                {timeframe === '24h'
                  ? '24u'
                  : timeframe === '7d'
                    ? '7d'
                    : timeframe === 'week' && selectedWeekKey
                      ? selectedWeekKey
                      : 'archief'}
              </span>
            </span>

            {activePoint && (
              <span className="font-mono tabular-nums text-[11.5px] text-[#9bb0a4]">
                ·{' '}
                {hoverIdx !== null ? (
                  <strong className="text-[#f5f6f4]">
                    {activePoint.day_label} {activePoint.label}
                  </strong>
                ) : (
                  <strong className="text-[#10b981]">
                    {timeframe === 'week' && archivedLabel
                      ? archivedLabel
                      : `Actueel (${activePoint.label})`}
                  </strong>
                )}{' '}
                · {Math.round(activePoint.avg_occupied_connectors)}/{totalOperationalConnectors}{' '}
                laadpunten bezet
                {(activePoint.plug_ins > 0 || activePoint.unplugs > 0) && (
                  <>
                    {' '}
                    · <span className="text-[#f59e0b]">+{activePoint.plug_ins} aansl.</span>{' '}
                    <span className="text-[#10b981]">-{activePoint.unplugs} afk.</span>
                  </>
                )}
              </span>
            )}
          </div>
        </div>

        {/* Controls: 24U / 7D / ALLE + Week Navigator + Band toggle + Open Timeline */}
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <div className="inline-flex rounded-[4px] border border-[#1b3829] bg-[#060e0a] p-0.5">
            <button
              type="button"
              onClick={() => {
                setTimeframe('24h');
                setHoverIdx(null);
              }}
              className={`px-2.5 py-1 text-[11px] font-bold rounded-[3px] transition-colors cursor-pointer whitespace-nowrap ${
                timeframe === '24h'
                  ? 'bg-[#162f23] text-[#f59e0b]'
                  : 'text-[#9bb0a4] hover:text-[#f5f6f4]'
              }`}
            >
              24U
            </button>
            <button
              type="button"
              onClick={() => {
                setTimeframe('7d');
                setHoverIdx(null);
              }}
              className={`px-2.5 py-1 text-[11px] font-bold rounded-[3px] transition-colors cursor-pointer whitespace-nowrap ${
                timeframe === '7d'
                  ? 'bg-[#162f23] text-[#f59e0b]'
                  : 'text-[#9bb0a4] hover:text-[#f5f6f4]'
              }`}
            >
              7D
            </button>
            <button
              type="button"
              onClick={() => {
                setTimeframe('all');
                setHoverIdx(null);
              }}
              className={`px-2.5 py-1 text-[11px] font-bold rounded-[3px] transition-colors cursor-pointer whitespace-nowrap ${
                timeframe === 'all'
                  ? 'bg-[#162f23] text-[#f59e0b]'
                  : 'text-[#9bb0a4] hover:text-[#f5f6f4]'
              }`}
              title="Toon alle opgebouwde historie vanaf start logging"
            >
              ALLE
            </button>
          </div>

          {availableWeeks.length > 0 && (
            <div className="inline-flex items-center rounded-[4px] border border-[#1b3829] bg-[#060e0a] h-[29px]">
              <button
                type="button"
                onClick={() => handleStepWeek('older')}
                disabled={timeframe === 'week' && currentWeekIdx >= availableWeeks.length - 1}
                className="px-1.5 h-full text-[#9bb0a4] hover:text-[#f5f6f4] disabled:opacity-30 cursor-pointer"
                title="Vorige opgenomen week"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              <select
                value={timeframe === 'week' && selectedWeekKey ? selectedWeekKey : ''}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val) handleSelectWeek(val);
                  else {
                    setTimeframe('7d');
                    setHoverIdx(null);
                  }
                }}
                aria-label="Kies opgenomen week"
                className="bg-transparent text-[11px] font-mono font-semibold text-[#f5f6f4] px-1.5 h-full focus:outline-none cursor-pointer max-w-[175px]"
              >
                <option value="" className="bg-[#0b1a13] text-[#9bb0a4]">
                  Kies week ({availableWeeks.length})...
                </option>
                {availableWeeks.map((w) => (
                  <option key={w.week_key} value={w.week_key} className="bg-[#0b1a13] text-[#f5f6f4]">
                    {w.short_label} · {w.events_count} ev.
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => handleStepWeek('newer')}
                disabled={timeframe !== 'week' || currentWeekIdx <= 0}
                className="px-1.5 h-full text-[#9bb0a4] hover:text-[#f5f6f4] disabled:opacity-30 cursor-pointer"
                title="Volgende opgenomen week"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={() => setShowRangeBand((v) => !v)}
            className={`px-2.5 py-1.5 text-[11px] font-semibold rounded-[4px] border transition-colors cursor-pointer whitespace-nowrap ${
              showRangeBand
                ? 'bg-[#162f23] border-[#437257] text-[#f5f6f4]'
                : 'bg-[#060e0a] border-[#1b3829] text-[#9bb0a4] hover:text-[#f5f6f4]'
            }`}
          >
            Hoog/Laag-band
          </button>

          {onOpenTimeline && (
            <button
              type="button"
              onClick={() =>
                onOpenTimeline(
                  timeframe === '24h' ? 'day' : 'week',
                  timeframe === 'week' ? selectedWeekKey : null
                )
              }
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-bold rounded-[4px] bg-[#f59e0b] hover:bg-[#fbbf24] text-[#060e0a] transition-colors cursor-pointer whitespace-nowrap"
            >
              <Play className="w-3 h-3 fill-current" />
              <span>Tijdlijn afspelen</span>
            </button>
          )}
        </div>
      </div>

      {/* Interactive SVG Stock Chart */}
      <div ref={wrapRef} className="relative px-2 pt-2 pb-1 bg-[#060e0a]/60 select-none">
        {isLoadingArchive ? (
          <div className="h-[240px] flex items-center justify-center gap-2 text-[12px] text-[#9bb0a4]">
            <Loader2 className="w-4 h-4 animate-spin text-[#f59e0b]" />
            <span>Historisch bezettingsverloop laden...</span>
          </div>
        ) : series.length === 0 ? (
          <div className="h-[240px] flex items-center justify-center text-[12px] text-[#9bb0a4]">
            Bezettingsverloop wordt opgebouwd uit live NDW OCPI-metingen...
          </div>
        ) : (
          <svg
            width={chartWidth}
            height={height}
            viewBox={`0 0 ${chartWidth} ${height}`}
            className="block w-full overflow-visible cursor-crosshair touch-none"
            onMouseMove={(e) => handlePointerMove(e.clientX, e.currentTarget.getBoundingClientRect())}
            onMouseLeave={() => setHoverIdx(null)}
            onTouchMove={(e) => {
              const t = e.touches[0];
              if (t) handlePointerMove(t.clientX, e.currentTarget.getBoundingClientRect());
            }}
            onTouchEnd={() => setHoverIdx(null)}
          >
            <defs>
              <linearGradient id="occStockGradUp" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#10b981" stopOpacity="0.28" />
                <stop offset="100%" stopColor="#10b981" stopOpacity="0.01" />
              </linearGradient>
              <linearGradient id="occStockGradDown" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#ef4444" stopOpacity="0.26" />
                <stop offset="100%" stopColor="#ef4444" stopOpacity="0.01" />
              </linearGradient>
            </defs>

            {/* Horizontal grid lines & Right Y-Axis labels (TradingView / Stock style) */}
            {yTicks.map((tickVal) => {
              const y = yForPct(tickVal);
              return (
                <g key={tickVal}>
                  <line
                    x1={padLeft}
                    y1={y}
                    x2={padLeft + plotW}
                    y2={y}
                    stroke="#1b3829"
                    strokeWidth="1"
                    strokeDasharray="2 3"
                  />
                  <text
                    x={padLeft + plotW + 8}
                    y={y + 3.5}
                    fill="#9bb0a4"
                    fontSize="10"
                    fontFamily="JetBrains Mono, monospace"
                  >
                    {tickVal.toFixed(0)}%
                  </text>
                </g>
              );
            })}

            {/* Period Open baseline reference */}
            <line
              x1={padLeft}
              y1={openLineY}
              x2={padLeft + plotW}
              y2={openLineY}
              stroke="#60756a"
              strokeWidth="1"
              strokeDasharray="4 4"
            />
            <text
              x={padLeft + 4}
              y={Math.max(padTop + 10, openLineY - 4)}
              fill="#60756a"
              fontSize="9.5"
              fontFamily="JetBrains Mono, monospace"
            >
              Open {formatPctNl(stats.open)}
            </text>

            {/* Area fill beneath line */}
            <path
              d={areaPath}
              fill={isPositive ? 'url(#occStockGradUp)' : 'url(#occStockGradDown)'}
            />

            {/* Optional Intraday High/Low Band */}
            {showRangeBand && (
              <path
                d={rangeBandPath}
                fill={isPositive ? '#10b981' : '#ef4444'}
                fillOpacity="0.11"
              />
            )}

            {/* Main price/occupancy line */}
            <path
              d={linePath}
              fill="none"
              stroke={strokeColor}
              strokeWidth="2.2"
              strokeLinejoin="round"
              strokeLinecap="round"
            />

            {/* High / Low annotations on the chart */}
            {series.length > 2 && stats.high > stats.low && (
              <>
                <circle
                  cx={xForIdx(stats.highIdx)}
                  cy={yForPct(stats.high)}
                  r="3"
                  fill="#f59e0b"
                  stroke="#060e0a"
                  strokeWidth="1.2"
                />
                <text
                  x={Math.min(padLeft + plotW - 58, Math.max(padLeft + 4, xForIdx(stats.highIdx) - 24))}
                  y={Math.max(padTop + 10, yForPct(stats.high) - 6)}
                  fill="#fbbf24"
                  fontSize="9.5"
                  fontFamily="JetBrains Mono, monospace"
                >
                  H {formatPctNl(stats.high)}
                </text>
              </>
            )}

            {/* Separator between Price chart & Activity Volume bars */}
            <line
              x1={padLeft}
              y1={volTop - 6}
              x2={padLeft + plotW}
              y2={volTop - 6}
              stroke="#1b3829"
              strokeWidth="1"
            />
            <text
              x={padLeft + plotW + 8}
              y={volTop + 8}
              fill="#60756a"
              fontSize="9"
              fontFamily="JetBrains Mono, monospace"
            >
              Aansl.
            </text>
            <text
              x={padLeft + plotW + 8}
              y={volTop + 21}
              fill="#60756a"
              fontSize="9"
              fontFamily="JetBrains Mono, monospace"
            >
              /Afk.
            </text>

            {/* Volume sub-chart: Plug-in (amber) & Unplug (emerald) bars per hour */}
            {series.map((pt, i) => {
              const cx = xForIdx(i);
              const inH = pt.plug_ins > 0 ? Math.max(2, (pt.plug_ins / maxVol) * volHeight) : 0;
              const outH = pt.unplugs > 0 ? Math.max(2, (pt.unplugs / maxVol) * volHeight) : 0;
              const isHov = hoverIdx === i;
              return (
                <g key={pt.hour_iso}>
                  {inH > 0 && (
                    <rect
                      x={cx - singleBarW - 0.5}
                      y={volTop + volHeight - inH}
                      width={singleBarW}
                      height={inH}
                      fill="#f59e0b"
                      fillOpacity={isHov ? 1 : 0.72}
                      rx="1"
                    />
                  )}
                  {outH > 0 && (
                    <rect
                      x={cx + 0.5}
                      y={volTop + volHeight - outH}
                      width={singleBarW}
                      height={outH}
                      fill="#10b981"
                      fillOpacity={isHov ? 1 : 0.65}
                      rx="1"
                    />
                  )}
                </g>
              );
            })}

            {/* X-Axis labels */}
            {xTickIndices.map((idx) => {
              const pt = series[idx];
              if (!pt) return null;
              const x = xForIdx(idx);
              const label =
                timeframe === '7d'
                  ? `${pt.day_label.slice(0, 2)} ${pt.label.slice(0, 2)}u`
                  : pt.label;
              return (
                <text
                  key={`x_${idx}`}
                  x={x}
                  y={height - 6}
                  textAnchor={
                    idx === 0 ? 'start' : idx === series.length - 1 ? 'end' : 'middle'
                  }
                  fill="#60756a"
                  fontSize="10"
                  fontFamily="JetBrains Mono, monospace"
                >
                  {label}
                </text>
              );
            })}

            {/* Live rightmost pulsing marker when not hovering */}
            {hoverIdx === null && series.length > 0 && (
              <g>
                <circle
                  cx={activeX}
                  cy={activeY}
                  r="8"
                  fill={strokeColor}
                  fillOpacity="0.22"
                />
                <circle
                  cx={activeX}
                  cy={activeY}
                  r="4"
                  fill={strokeColor}
                  stroke="#060e0a"
                  strokeWidth="1.5"
                />
              </g>
            )}

            {/* Active Crosshair when hovering/scrubbing */}
            {hoverIdx !== null && activePoint && (
              <g pointerEvents="none">
                <line
                  x1={activeX}
                  y1={padTop}
                  x2={activeX}
                  y2={volTop + volHeight}
                  stroke="#9bb0a4"
                  strokeWidth="1"
                  strokeDasharray="3 3"
                />
                <line
                  x1={padLeft}
                  y1={activeY}
                  x2={padLeft + plotW}
                  y2={activeY}
                  stroke={strokeColor}
                  strokeWidth="1"
                  strokeDasharray="3 3"
                  strokeOpacity="0.7"
                />
                <circle
                  cx={activeX}
                  cy={activeY}
                  r="7"
                  fill={strokeColor}
                  fillOpacity="0.25"
                />
                <circle
                  cx={activeX}
                  cy={activeY}
                  r="4"
                  fill={strokeColor}
                  stroke="#060e0a"
                  strokeWidth="1.5"
                />
                {/* Right-axis price tag */}
                <rect
                  x={padLeft + plotW + 2}
                  y={activeY - 9}
                  width={48}
                  height={18}
                  rx="2"
                  fill={strokeColor}
                />
                <text
                  x={padLeft + plotW + 26}
                  y={activeY + 3.5}
                  textAnchor="middle"
                  fill="#060e0a"
                  fontSize="10"
                  fontWeight="700"
                  fontFamily="JetBrains Mono, monospace"
                >
                  {displayPct.toFixed(1)}%
                </text>
              </g>
            )}
          </svg>
        )}

        {/* Floating crosshair tooltip */}
        {hoverIdx !== null && activePoint && (
          <div
            className="pointer-events-none absolute top-3 z-20 bg-[#0b1a13]/95 border border-[#437257] rounded-[4px] px-3 py-2 text-[11px] shadow-xl"
            style={{
              left:
                activeX > chartWidth * 0.62
                  ? Math.max(12, activeX - 215)
                  : Math.min(chartWidth - 220, activeX + 14),
            }}
          >
            <div className="font-mono font-bold text-[#f5f6f4] flex items-center justify-between gap-3">
              <span>
                {activePoint.day_label} · {activePoint.label}
              </span>
              <span style={{ color: strokeColor }}>{formatPctNl(displayPct)}</span>
            </div>
            <div className="mt-1 grid grid-cols-2 gap-x-4 gap-y-0.5 font-mono text-[10.5px] text-[#9bb0a4] tabular-nums">
              <span>Hoog: {formatPctNl(activePoint.high_occupancy_pct)}</span>
              <span>Laag: {formatPctNl(activePoint.low_occupancy_pct)}</span>
              <span className="text-[#f59e0b]">+{activePoint.plug_ins} aangesloten</span>
              <span className="text-[#10b981]">-{activePoint.unplugs} losgekoppeld</span>
            </div>
          </div>
        )}
      </div>

      {/* Stock-style Metrics & Peaks Footer Strip */}
      <div className="px-4 py-2.5 border-t border-[#1b3829] bg-[#0b1a13] grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-x-4 gap-y-2 text-[11px]">
        <div>
          <div className="text-[#60756a]">Open / Gem.</div>
          <div className="font-mono tabular-nums font-bold text-[#f5f6f4]">
            {formatPctNl(stats.open)} / {formatPctNl(stats.avg)}
          </div>
        </div>
        <div>
          <div className="text-[#60756a]">Hoog / Laag</div>
          <div className="font-mono tabular-nums font-bold text-[#f5f6f4]">
            <span className="text-[#f59e0b]">{formatPctNl(stats.high)}</span>
            <span className="text-[#60756a]"> / </span>
            <span className="text-[#38bdf8]">{formatPctNl(stats.low)}</span>
          </div>
        </div>
        <div>
          <div className="text-[#60756a]">Aansluitingen ({timeframe === '24h' ? '24u' : '7d'})</div>
          <div className="font-mono tabular-nums font-bold text-[#f59e0b] inline-flex items-center gap-1">
            <TrendingUp className="w-3 h-3" />
            <span>+{stats.totalPlugIns}</span>
          </div>
        </div>
        <div>
          <div className="text-[#60756a]">Afkoppelingen ({timeframe === '24h' ? '24u' : '7d'})</div>
          <div className="font-mono tabular-nums font-bold text-[#10b981] inline-flex items-center gap-1">
            <TrendingDown className="w-3 h-3" />
            <span>-{stats.totalUnplugs}</span>
          </div>
        </div>
        <div>
          <div className="text-[#60756a]">Piek aansluiting</div>
          <div className="font-mono tabular-nums font-bold text-[#f59e0b] truncate">
            {timeframe === '24h' && peaks24h?.peak_plug_in
              ? `${peaks24h.peak_plug_in.label} (${peaks24h.peak_plug_in.count}×)`
              : stats.peakPlugInCount > 0
                ? `${stats.peakPlugInLabel} (${stats.peakPlugInCount}×)`
                : '—'}
          </div>
        </div>
        <div>
          <div className="text-[#60756a]">Piek afkoppeling</div>
          <div className="font-mono tabular-nums font-bold text-[#10b981] truncate">
            {timeframe === '24h' && peaks24h?.peak_unplug
              ? `${peaks24h.peak_unplug.label} (${peaks24h.peak_unplug.count}×)`
              : stats.peakUnplugCount > 0
                ? `${stats.peakUnplugLabel} (${stats.peakUnplugCount}×)`
                : '—'}
          </div>
        </div>
      </div>
    </div>
  );
};
