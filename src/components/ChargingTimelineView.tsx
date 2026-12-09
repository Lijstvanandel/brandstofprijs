import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Calendar,
  ChevronLeft,
  ChevronRight,
  Clock,
  Download,
  Flame,
  History,
  Loader2,
  Lock,
  PanelLeft,
  Pause,
  Play,
  RotateCcw,
  SkipBack,
  SkipForward,
  TrendingDown,
  TrendingUp,
  Unplug,
  X,
  Zap,
} from 'lucide-react';
import {
  AdjacentBoundariesCollection,
  MunicipalityBoundaryFeature,
} from '../types/radar';
import {
  ChargingExportFilters,
  ChargingOccupancyEvent,
  ChargingTimelineRange,
  ChargingTimelineResponse,
  NdwChargingProperties,
  NdwGeoJsonCollection,
  SelectedNdwItem,
} from '../types/ndw';
import { ExportFormat } from '../lib/oslAuth';
import { MapChargingPulseEffect, NdwMap } from './NdwMap';
import { NdwDetailDrawer } from './NdwDetailDrawer';

export type SpeedMultiplier = 1 | 2 | 4 | 8;

interface ChargingTimelineViewProps {
  initialRange?: ChargingTimelineRange;
  initialWeekKey?: string | null;
  requestedSpeed?: SpeedMultiplier | null;
  onConsumeRequestedSpeed?: () => void;
  boundary: MunicipalityBoundaryFeature | null;
  adjacentBoundaries: AdjacentBoundariesCollection | null;
  liveCharging: NdwGeoJsonCollection<NdwChargingProperties>;
  centerTrigger: number;
  oslAuthenticated: boolean;
  oslAuthenticating: boolean;
  onRequestSsoSpeed: (speed: 4 | 8, range: ChargingTimelineRange) => void;
  onExport?: (format: ExportFormat, filters?: ChargingExportFilters) => void;
  isExporting?: boolean;
}

type EventFilterMode = 'all' | 'plug_in' | 'unplug';

const SPEED_OPTIONS: SpeedMultiplier[] = [1, 2, 4, 8];

function formatClockNl(tsMs: number, includeDay: boolean): string {
  const d = new Date(tsMs);
  if (Number.isNaN(d.getTime())) return '—';
  if (includeDay) {
    return d.toLocaleString('nl-NL', {
      weekday: 'short',
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'Europe/Amsterdam',
    });
  }
  return d.toLocaleTimeString('nl-NL', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Europe/Amsterdam',
  });
}

function formatEventPulseLabel(ev: ChargingOccupancyEvent): string {
  const cap = Math.max(ev.total_connectors, ev.new_occupied, 1);
  if (ev.type === 'plug_in') {
    return `⚡ +${ev.delta} (${ev.new_occupied}/${cap})`;
  }
  return `✓ -${ev.delta} (${ev.new_occupied}/${cap})`;
}

function getSimulatedMsPerRealSec(range: ChargingTimelineRange, speed: SpeedMultiplier): number {
  // Day (24h): 1x = 15 min/s (96s total), 2x = 30 min/s (48s), 4x = 1h/s (24s), 8x = 2h/s (12s)
  // Week (7d): 1x = 2h/s (84s total), 2x = 4h/s (42s), 4x = 8h/s (21s), 8x = 16h/s (10.5s)
  const baseMsPerSec = range === 'week' ? 2 * 3_600_000 : 15 * 60_000;
  return baseMsPerSec * speed;
}

export const ChargingTimelineView: React.FC<ChargingTimelineViewProps> = ({
  initialRange = 'day',
  initialWeekKey = null,
  requestedSpeed = null,
  onConsumeRequestedSpeed,
  boundary,
  adjacentBoundaries,
  liveCharging,
  centerTrigger,
  oslAuthenticated,
  oslAuthenticating,
  onRequestSsoSpeed,
  onExport,
  isExporting = false,
}) => {
  const [range, setRange] = useState<ChargingTimelineRange>(initialRange);
  const [selectedWeek, setSelectedWeek] = useState<string | null>(initialWeekKey);
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [timeline, setTimeline] = useState<ChargingTimelineResponse | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState<number>(0);

  const [cursorMs, setCursorMs] = useState<number>(Date.now());
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [speed, setSpeed] = useState<SpeedMultiplier>(2);
  const [eventFilter, setEventFilter] = useState<EventFilterMode>('all');
  const [panelOpen, setPanelOpen] = useState<boolean>(false);
  const [selected, setSelected] = useState<SelectedNdwItem | null>(null);
  const [flyToRequest, setFlyToRequest] = useState<{
    lngLat: [number, number];
    zoom?: number;
    properties?: NdwChargingProperties;
    seq: number;
  } | null>(null);

  const [pulseEffects, setPulseEffects] = useState<MapChargingPulseEffect[]>([]);
  const [hoverHourProfile, setHoverHourProfile] = useState<number | null>(null);
  const [scrubberHoverMs, setScrubberHoverMs] = useState<number | null>(null);

  const cursorRef = useRef<number>(cursorMs);
  cursorRef.current = cursorMs;
  const timelineRef = useRef<ChargingTimelineResponse | null>(timeline);
  timelineRef.current = timeline;
  const eventFilterRef = useRef<EventFilterMode>(eventFilter);
  eventFilterRef.current = eventFilter;
  const scrubberRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef<boolean>(false);

  // Sync external initialRange / initialWeekKey changes
  useEffect(() => {
    setRange(initialRange);
    setSelectedWeek(initialWeekKey || null);
    if (initialRange === 'week') {
      setSelectedDay(null);
    }
  }, [initialRange, initialWeekKey]);

  // Apply requested 4x/8x speed after successful OSL SSO login
  useEffect(() => {
    if (!requestedSpeed) return;
    if ((requestedSpeed === 4 || requestedSpeed === 8) && !oslAuthenticated) return;
    setSpeed(requestedSpeed);
    onConsumeRequestedSpeed?.();
  }, [requestedSpeed, oslAuthenticated, onConsumeRequestedSpeed]);

  // Enforce SSO gate: reset 4x/8x back to 2x if user logs out or session expires
  useEffect(() => {
    if (!oslAuthenticated && (speed === 4 || speed === 8)) {
      setSpeed(2);
    }
  }, [oslAuthenticated, speed]);

  // Fetch timeline data for selected range + historical week/day
  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);
    setError(null);
    setIsPlaying(false);
    setPulseEffects([]);

    const params = new URLSearchParams({ range });
    if (range === 'week' && selectedWeek) {
      params.set('week', selectedWeek);
    } else if (range === 'day' && selectedDay) {
      params.set('day', selectedDay);
    }

    fetch(`/api/ndw/charging/timeline?${params.toString()}`, {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    })
      .then(async (res) => {
        const contentType = res.headers.get('content-type') || '';
        const text = await res.text();
        if (!res.ok) {
          let detail = `HTTP ${res.status}`;
          try {
            const parsed = JSON.parse(text);
            if (parsed?.error) detail = parsed.error;
          } catch {
            // keep HTTP status
          }
          throw new Error(detail);
        }
        if (!contentType.includes('application/json') || text.trimStart().startsWith('<')) {
          throw new Error(
            'Tijdlijn-API gaf HTML terug in plaats van JSON. Herstart de Node-backend (server.ts) na git pull / build en controleer of Nginx /api doorstuurt naar de Node-server.'
          );
        }
        return JSON.parse(text) as ChargingTimelineResponse;
      })
      .then((data) => {
        if (cancelled) return;
        setTimeline(data);
        setCursorMs(data.window_start_ms);
        cursorRef.current = data.window_start_ms;
      })
      .catch((err: any) => {
        if (cancelled) return;
        setError(err?.message || 'Kon laadpalen-tijdlijn niet laden');
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [range, selectedWeek, selectedDay, reloadNonce]);

  const archiveWeeks = timeline?.archive?.weeks || [];
  const archiveDays = timeline?.archive?.days || [];

  const handleStepArchive = (direction: 'older' | 'newer') => {
    if (range === 'week') {
      if (archiveWeeks.length === 0) return;
      if (!selectedWeek) {
        if (direction === 'older') setSelectedWeek(archiveWeeks[0].week_key);
        return;
      }
      const idx = archiveWeeks.findIndex((w) => w.week_key === selectedWeek);
      if (idx === -1) {
        setSelectedWeek(archiveWeeks[0].week_key);
        return;
      }
      if (direction === 'older' && idx < archiveWeeks.length - 1) {
        setSelectedWeek(archiveWeeks[idx + 1].week_key);
      } else if (direction === 'newer') {
        if (idx > 0) setSelectedWeek(archiveWeeks[idx - 1].week_key);
        else setSelectedWeek(null); // back to rolling 7d live
      }
    } else {
      if (archiveDays.length === 0) return;
      if (!selectedDay) {
        if (direction === 'older') setSelectedDay(archiveDays[0].day_key);
        return;
      }
      const idx = archiveDays.findIndex((d) => d.day_key === selectedDay);
      if (idx === -1) {
        setSelectedDay(archiveDays[0].day_key);
        return;
      }
      if (direction === 'older' && idx < archiveDays.length - 1) {
        setSelectedDay(archiveDays[idx + 1].day_key);
      } else if (direction === 'newer') {
        if (idx > 0) setSelectedDay(archiveDays[idx - 1].day_key);
        else setSelectedDay(null); // back to rolling 24h live
      }
    }
  };

  const buildCurrentTimelineExportFilters = (format: ExportFormat): ChargingExportFilters => {
    const base: ChargingExportFilters = {
      dataset: format === 'json' ? 'complete' : 'logs',
      period:
        range === 'week'
          ? selectedWeek
            ? 'week'
            : '7d'
          : selectedDay
            ? 'day'
            : '24h',
      week: range === 'week' ? selectedWeek : null,
      day: range === 'day' ? selectedDay : null,
      eventType: eventFilter,
      power: 'all',
      operator: null,
      source: 'live_poll',
    };
    return base;
  };

  // Base GM1708 station features from liveCharging
  const gm1708BaseFeatures = useMemo(() => {
    return liveCharging.features.filter((f) => f.properties.in_gm1708);
  }, [liveCharging]);

  const spawnPulses = useCallback((eventsToEmit: ChargingOccupancyEvent[], durationMs = 1900) => {
    if (eventsToEmit.length === 0) return;
    const nowPerf = performance.now();
    // Cap simultaneous pulses per frame tick to keep map crisp even during intense bursts
    const capped = eventsToEmit.slice(-28);
    const additions: MapChargingPulseEffect[] = capped.map((ev, idx) => ({
      key: `${ev.id}_${Math.round(nowPerf)}_${idx}`,
      lngLat: [ev.lon, ev.lat],
      type: ev.type,
      label: formatEventPulseLabel(ev),
      startedAtPerfMs: nowPerf + idx * 18,
      durationMs,
    }));

    setPulseEffects((prev) => {
      const stillAlive = prev.filter((p) => nowPerf - p.startedAtPerfMs < p.durationMs);
      return [...stillAlive.slice(-40), ...additions];
    });
  }, []);

  // Playback RAF loop
  useEffect(() => {
    if (!isPlaying || !timeline) return;

    let rafId = 0;
    let lastPerf = performance.now();
    const simMsPerSec = getSimulatedMsPerRealSec(range, speed);

    const step = (nowPerf: number) => {
      const dtSec = Math.min(0.12, Math.max(0, (nowPerf - lastPerf) / 1000));
      lastPerf = nowPerf;

      const tl = timelineRef.current;
      if (!tl) return;

      const prevCursor = cursorRef.current;
      let nextCursor = prevCursor + dtSec * simMsPerSec;

      if (nextCursor >= tl.window_end_ms) {
        nextCursor = tl.window_end_ms;
        cursorRef.current = nextCursor;
        setCursorMs(nextCursor);
        setIsPlaying(false);
        return;
      }

      // Collect all events crossed during (prevCursor, nextCursor]
      const filter = eventFilterRef.current;
      const crossed: ChargingOccupancyEvent[] = [];
      for (let i = 0; i < tl.events.length; i++) {
        const ev = tl.events[i];
        if (ev.ts_ms <= prevCursor) continue;
        if (ev.ts_ms > nextCursor) break;
        if (filter !== 'all' && ev.type !== filter) continue;
        crossed.push(ev);
      }

      if (crossed.length > 0) {
        spawnPulses(crossed, 1850);
      }

      cursorRef.current = nextCursor;
      setCursorMs(nextCursor);
      rafId = requestAnimationFrame(step);
    };

    rafId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, range, speed, timeline, spawnPulses]);

  // Reconstruct per-station occupancy state & GeoJSON at current cursorMs
  const { reconstructedCollection, fleetStats, eventsSoFar } = useMemo(() => {
    if (!timeline || gm1708BaseFeatures.length === 0) {
      return {
        reconstructedCollection: {
          type: 'FeatureCollection' as const,
          features: gm1708BaseFeatures,
        },
        fleetStats: {
          occupied: 0,
          operational: 0,
          occupancyPct: 0,
          plugInsSoFar: 0,
          unplugsSoFar: 0,
        },
        eventsSoFar: [] as ChargingOccupancyEvent[],
      };
    }

    const occByStation = new Map<string, number>();
    for (const [id, count] of Object.entries(timeline.baseline_occupied)) {
      occByStation.set(id, count);
    }

    let plugInsSoFar = 0;
    let unplugsSoFar = 0;
    const passed: ChargingOccupancyEvent[] = [];

    for (let i = 0; i < timeline.events.length; i++) {
      const ev = timeline.events[i];
      if (ev.ts_ms > cursorMs) break;
      occByStation.set(ev.station_id, ev.new_occupied);
      if (ev.type === 'plug_in') plugInsSoFar += ev.delta;
      else unplugsSoFar += ev.delta;
      passed.push(ev);
    }

    let totalOccupied = 0;
    let totalOperational = 0;

    const features = gm1708BaseFeatures.map((feat) => {
      const p = feat.properties;
      const total = Math.max(0, p.total_connectors || 0);
      const ooo = Math.max(0, p.out_of_order_evses || 0);
      const operational = Math.max(0, total - ooo);
      const occ = Math.max(0, Math.min(operational, occByStation.get(p.id) ?? 0));
      const avail = Math.max(0, operational - occ);
      totalOccupied += occ;
      totalOperational += operational;

      const status: NdwChargingProperties['status'] =
        p.status === 'out_of_order' || (total > 0 && ooo >= total)
          ? 'out_of_order'
          : avail > 0
            ? 'available'
            : occ > 0
              ? 'occupied'
              : p.status;

      return {
        ...feat,
        properties: {
          ...p,
          available_connectors: avail,
          occupied_connectors: occ,
          charging_evses: occ,
          status,
        },
      };
    });

    const occupancyPct =
      totalOperational > 0 ? Math.round((totalOccupied / totalOperational) * 1000) / 10 : 0;

    return {
      reconstructedCollection: {
        type: 'FeatureCollection' as const,
        features,
      },
      fleetStats: {
        occupied: totalOccupied,
        operational: totalOperational,
        occupancyPct,
        plugInsSoFar,
        unplugsSoFar,
      },
      eventsSoFar: passed,
    };
  }, [timeline, gm1708BaseFeatures, cursorMs]);

  // Recent events feed around cursorMs (most recent first)
  const recentFeedEvents = useMemo(() => {
    const filtered =
      eventFilter === 'all'
        ? eventsSoFar
        : eventsSoFar.filter((e) => e.type === eventFilter);
    return filtered.slice(-30).reverse();
  }, [eventsSoFar, eventFilter]);

  const jumpToTime = useCallback(
    (targetMs: number, autoEmitWindowMs = 0) => {
      const tl = timelineRef.current;
      if (!tl) return;
      const clamped = Math.max(tl.window_start_ms, Math.min(tl.window_end_ms, targetMs));
      cursorRef.current = clamped;
      setCursorMs(clamped);

      if (autoEmitWindowMs > 0) {
        const filter = eventFilterRef.current;
        const nearby = tl.events.filter(
          (ev) =>
            ev.ts_ms >= clamped - autoEmitWindowMs &&
            ev.ts_ms <= clamped + autoEmitWindowMs * 0.25 &&
            (filter === 'all' || ev.type === filter)
        );
        if (nearby.length > 0) {
          spawnPulses(nearby.slice(-14), 2100);
        }
      }
    },
    [spawnPulses]
  );

  const handleTogglePlay = () => {
    if (!timeline) return;
    if (!isPlaying && cursorMs >= timeline.window_end_ms - 5_000) {
      cursorRef.current = timeline.window_start_ms;
      setCursorMs(timeline.window_start_ms);
    }
    setIsPlaying((p) => !p);
  };

  const handleStep = (direction: -1 | 1) => {
    if (!timeline) return;
    const stepMs = range === 'week' ? 3 * 3_600_000 : 30 * 60_000;
    setIsPlaying(false);
    jumpToTime(cursorMs + direction * stepMs, stepMs * 0.6);
  };

  const handleFocusEvent = (ev: ChargingOccupancyEvent) => {
    setIsPlaying(false);
    jumpToTime(ev.ts_ms, 0);
    spawnPulses([ev], 2400);
    const match = reconstructedCollection.features.find((f) => f.properties.id === ev.station_id);
    setFlyToRequest((prev) => ({
      lngLat: [ev.lon, ev.lat],
      zoom: 15.8,
      properties: match?.properties,
      seq: (prev?.seq ?? 0) + 1,
    }));
    if (match) {
      setSelected({ properties: match.properties, lngLat: [ev.lon, ev.lat] });
    }
  };

  const handleScrubAtClientX = useCallback(
    (clientX: number, emitNearby = false) => {
      const el = scrubberRef.current;
      const tl = timelineRef.current;
      if (!el || !tl) return;
      const rect = el.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
      const targetMs = tl.window_start_ms + ratio * (tl.window_end_ms - tl.window_start_ms);
      jumpToTime(targetMs, emitNearby ? (range === 'week' ? 3_600_000 : 20 * 60_000) : 0);
    },
    [jumpToTime, range]
  );

  const progressRatio = useMemo(() => {
    if (!timeline) return 0;
    const span = Math.max(1, timeline.window_end_ms - timeline.window_start_ms);
    return Math.max(0, Math.min(1, (cursorMs - timeline.window_start_ms) / span));
  }, [timeline, cursorMs]);

  // Compute max bucket activity for histogram scaling
  const { maxBucketVol, maxProfileVol, bucketSparklinePath } = useMemo(() => {
    if (!timeline || timeline.buckets.length === 0) {
      return { maxBucketVol: 1, maxProfileVol: 1, bucketSparklinePath: '' };
    }
    let mVol = 1;
    let maxOcc = 15;
    for (const b of timeline.buckets) {
      mVol = Math.max(mVol, b.plug_ins, b.unplugs);
      maxOcc = Math.max(maxOcc, b.occupancy_pct);
    }
    let mProf = 1;
    for (const h of timeline.peaks.hourly_profile) {
      mProf = Math.max(mProf, h.plug_ins, h.unplugs);
    }
    const n = timeline.buckets.length;
    const path = timeline.buckets
      .map((b, i) => {
        const x = n > 1 ? (i / (n - 1)) * 100 : 50;
        const y = 38 - (b.occupancy_pct / maxOcc) * 32;
        return `${i === 0 ? 'M' : 'L'} ${x.toFixed(2)} ${y.toFixed(2)}`;
      })
      .join(' ');
    return { maxBucketVol: mVol, maxProfileVol: mProf, bucketSparklinePath: path };
  }, [timeline]);

  return (
    <div className="flex-1 min-h-0 flex relative overflow-hidden bg-[#060e0a]">
      {/* Mobile overlay backdrop */}
      {panelOpen && (
        <div
          className="fixed inset-0 bg-black/60 z-30 lg:hidden"
          onClick={() => setPanelOpen(false)}
        />
      )}

      {/* Left Sidebar: Peaks, 24h Clock Profile & Live Event Feed */}
      <aside
        className={`fixed lg:static inset-y-14 lg:inset-y-auto left-0 z-40 w-[340px] max-w-[90vw] bg-[#0b1a13] border-r border-[#1b3829] flex flex-col shrink-0 transition-transform duration-200 ${
          panelOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'
        }`}
      >
        {/* Header + Day/Week Switch */}
        <div className="px-4 py-3 border-b border-[#1b3829] shrink-0">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-[13px] font-extrabold text-[#f5f6f4] tracking-tight">
                Tijdlijn &amp; Piekanalyse GM1708
              </h2>
              <p className="text-[11px] text-[#9bb0a4] mt-0.5">
                Aansluiten &amp; loskoppelen van laadstekkers
              </p>
            </div>
            <button
              type="button"
              onClick={() => setPanelOpen(false)}
              className="lg:hidden p-1 text-[#9bb0a4] hover:text-[#f5f6f4] cursor-pointer"
              aria-label="Sluit zijpaneel"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="mt-2.5 grid grid-cols-2 gap-1 p-0.5 rounded-[4px] border border-[#1b3829] bg-[#060e0a]">
            <button
              type="button"
              onClick={() => setRange('day')}
              className={`inline-flex items-center justify-center gap-1.5 py-1.5 text-[11.5px] font-bold rounded-[3px] transition-colors cursor-pointer whitespace-nowrap ${
                range === 'day'
                  ? 'bg-[#162f23] text-[#f59e0b]'
                  : 'text-[#9bb0a4] hover:text-[#f5f6f4]'
              }`}
            >
              <Clock className="w-3.5 h-3.5" />
              <span>Per dag (24u)</span>
            </button>
            <button
              type="button"
              onClick={() => setRange('week')}
              className={`inline-flex items-center justify-center gap-1.5 py-1.5 text-[11.5px] font-bold rounded-[3px] transition-colors cursor-pointer whitespace-nowrap ${
                range === 'week'
                  ? 'bg-[#162f23] text-[#f59e0b]'
                  : 'text-[#9bb0a4] hover:text-[#f5f6f4]'
              }`}
            >
              <Calendar className="w-3.5 h-3.5" />
              <span>Per week (7d)</span>
            </button>
          </div>

          {/* Historical Week / Day Archive Navigator */}
          <div className="mt-2 flex items-center gap-1">
            <button
              type="button"
              onClick={() => handleStepArchive('older')}
              disabled={
                range === 'week'
                  ? archiveWeeks.length === 0 ||
                    (selectedWeek !== null &&
                      archiveWeeks.findIndex((w) => w.week_key === selectedWeek) >=
                        archiveWeeks.length - 1)
                  : archiveDays.length === 0 ||
                    (selectedDay !== null &&
                      archiveDays.findIndex((d) => d.day_key === selectedDay) >=
                        archiveDays.length - 1)
              }
              className="h-7 w-7 shrink-0 inline-flex items-center justify-center rounded-[4px] border border-[#1b3829] bg-[#060e0a] text-[#9bb0a4] hover:text-[#f5f6f4] hover:border-[#437257] disabled:opacity-30 cursor-pointer"
              title={range === 'week' ? 'Vorige week terugkijken' : 'Vorige dag terugkijken'}
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>

            {range === 'week' ? (
              <select
                value={selectedWeek || ''}
                onChange={(e) => setSelectedWeek(e.target.value || null)}
                aria-label="Kies opgenomen week"
                className="flex-1 min-w-0 h-7 px-2 rounded-[4px] border border-[#1b3829] bg-[#060e0a] text-[11px] font-semibold text-[#f5f6f4] focus:outline-none focus:border-[#437257] cursor-pointer"
              >
                <option value="" className="bg-[#0b1a13]">
                  Afgelopen 7 dagen (live)
                </option>
                {archiveWeeks.map((w) => (
                  <option key={w.week_key} value={w.week_key} className="bg-[#0b1a13]">
                    {w.label} ({w.events_count} ev.)
                  </option>
                ))}
              </select>
            ) : (
              <select
                value={selectedDay || ''}
                onChange={(e) => setSelectedDay(e.target.value || null)}
                aria-label="Kies opgenomen dag"
                className="flex-1 min-w-0 h-7 px-2 rounded-[4px] border border-[#1b3829] bg-[#060e0a] text-[11px] font-semibold text-[#f5f6f4] focus:outline-none focus:border-[#437257] cursor-pointer"
              >
                <option value="" className="bg-[#0b1a13]">
                  Afgelopen 24 uur (live)
                </option>
                {archiveDays.map((d) => (
                  <option key={d.day_key} value={d.day_key} className="bg-[#0b1a13]">
                    {d.label} ({d.events_count} ev.)
                  </option>
                ))}
              </select>
            )}

            <button
              type="button"
              onClick={() => handleStepArchive('newer')}
              disabled={range === 'week' ? !selectedWeek : !selectedDay}
              className="h-7 w-7 shrink-0 inline-flex items-center justify-center rounded-[4px] border border-[#1b3829] bg-[#060e0a] text-[#9bb0a4] hover:text-[#f5f6f4] hover:border-[#437257] disabled:opacity-30 cursor-pointer"
              title={range === 'week' ? 'Volgende week' : 'Volgende dag'}
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* Accumulating Archive Summary + Direct Period Export */}
          {timeline?.archive && (
            <div className="mt-2 pt-2 border-t border-[#1b3829]/70 flex items-center justify-between gap-2 text-[10.5px]">
              <span className="inline-flex items-center gap-1 text-[#9bb0a4] font-mono truncate">
                <History className="w-3 h-3 text-[#f59e0b] shrink-0" />
                <span>
                  {timeline.archive.total_events_logged.toLocaleString('nl-NL')} ev. ·{' '}
                  {timeline.archive.weeks_count} wk
                </span>
              </span>

              {onExport && (
                <div className="inline-flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    disabled={isExporting}
                    onClick={() => onExport('csv', buildCurrentTimelineExportFilters('csv'))}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[3px] border border-[#1b3829] bg-[#060e0a] hover:border-[#437257] text-[#f5f6f4] font-mono font-bold text-[10px] cursor-pointer disabled:opacity-50"
                    title="Exporteer geselecteerde periode en filter als .CSV"
                  >
                    {!oslAuthenticated ? (
                      <Lock className="w-2.5 h-2.5 text-[#f59e0b]" />
                    ) : (
                      <Download className="w-2.5 h-2.5 text-[#10b981]" />
                    )}
                    <span>CSV</span>
                  </button>
                  <button
                    type="button"
                    disabled={isExporting}
                    onClick={() => onExport('json', buildCurrentTimelineExportFilters('json'))}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[3px] border border-[#1b3829] bg-[#060e0a] hover:border-[#437257] text-[#f5f6f4] font-mono font-bold text-[10px] cursor-pointer disabled:opacity-50"
                    title="Exporteer geselecteerde periode en filter als .JSON"
                  >
                    {!oslAuthenticated ? (
                      <Lock className="w-2.5 h-2.5 text-[#f59e0b]" />
                    ) : (
                      <Download className="w-2.5 h-2.5 text-[#38bdf8]" />
                    )}
                    <span>JSON</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {isLoading ? (
          <div className="flex-1 flex items-center justify-center text-[#9bb0a4] text-[12px] gap-2 p-6">
            <Loader2 className="w-4 h-4 animate-spin text-[#f59e0b]" />
            <span>Tijdlijn opbouwen...</span>
          </div>
        ) : error ? (
          <div className="p-4 flex flex-col gap-3">
            <div className="text-[12px] text-[#ef4444] leading-relaxed">{error}</div>
            <button
              type="button"
              onClick={() => setReloadNonce((n) => n + 1)}
              className="self-start inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-[11px] font-semibold bg-[#0f2419] border border-[#1b3829] text-[#e8f0ec] hover:bg-[#173626] transition-colors"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Opnieuw proberen</span>
            </button>
          </div>
        ) : timeline ? (
          <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
            {/* Section 1: Peaks (clickable jump-to-peak rows) */}
            <div className="px-4 py-3 border-b border-[#1b3829] shrink-0">
              <div className="flex items-center justify-between gap-2 mb-2">
                <span className="text-[11px] font-bold text-[#9bb0a4] truncate">
                  Pieken ({timeline.period_label})
                </span>
                <span className="font-mono tabular-nums text-[10.5px] text-[#60756a] shrink-0">
                  +{timeline.total_plug_ins} / -{timeline.total_unplugs}
                </span>
              </div>

              <div className="divide-y divide-[#1b3829] border-t border-b border-[#1b3829]">
                {/* Peak Plug-In */}
                <button
                  type="button"
                  disabled={!timeline.peaks.peak_plug_in}
                  onClick={() => {
                    if (!timeline.peaks.peak_plug_in) return;
                    setIsPlaying(false);
                    const mid =
                      (timeline.peaks.peak_plug_in.bucket_start_ms +
                        timeline.peaks.peak_plug_in.bucket_end_ms) /
                      2;
                    jumpToTime(mid, range === 'week' ? 1.5 * 3_600_000 : 35 * 60_000);
                  }}
                  className="w-full py-2 flex items-center justify-between gap-2 text-left hover:bg-[#10251c] transition-colors cursor-pointer disabled:cursor-default disabled:opacity-60"
                >
                  <div className="min-w-0">
                    <div className="text-[11px] font-semibold text-[#f59e0b] flex items-center gap-1.5">
                      <Zap className="w-3.5 h-3.5 shrink-0" />
                      <span>Piek aansluitingen</span>
                    </div>
                    <div className="font-mono text-[11px] text-[#f5f6f4] truncate mt-0.5">
                      {timeline.peaks.peak_plug_in?.label || 'Nog geen piek'}
                    </div>
                  </div>
                  <div className="text-right font-mono tabular-nums shrink-0">
                    <div className="text-[13px] font-extrabold text-[#f59e0b]">
                      {timeline.peaks.peak_plug_in ? `+${timeline.peaks.peak_plug_in.count}` : '—'}
                    </div>
                    <div className="text-[9.5px] text-[#60756a]">spring →</div>
                  </div>
                </button>

                {/* Peak Unplug */}
                <button
                  type="button"
                  disabled={!timeline.peaks.peak_unplug}
                  onClick={() => {
                    if (!timeline.peaks.peak_unplug) return;
                    setIsPlaying(false);
                    const mid =
                      (timeline.peaks.peak_unplug.bucket_start_ms +
                        timeline.peaks.peak_unplug.bucket_end_ms) /
                      2;
                    jumpToTime(mid, range === 'week' ? 1.5 * 3_600_000 : 35 * 60_000);
                  }}
                  className="w-full py-2 flex items-center justify-between gap-2 text-left hover:bg-[#10251c] transition-colors cursor-pointer disabled:cursor-default disabled:opacity-60"
                >
                  <div className="min-w-0">
                    <div className="text-[11px] font-semibold text-[#10b981] flex items-center gap-1.5">
                      <Unplug className="w-3.5 h-3.5 shrink-0" />
                      <span>Piek afkoppelingen</span>
                    </div>
                    <div className="font-mono text-[11px] text-[#f5f6f4] truncate mt-0.5">
                      {timeline.peaks.peak_unplug?.label || 'Nog geen piek'}
                    </div>
                  </div>
                  <div className="text-right font-mono tabular-nums shrink-0">
                    <div className="text-[13px] font-extrabold text-[#10b981]">
                      {timeline.peaks.peak_unplug ? `-${timeline.peaks.peak_unplug.count}` : '—'}
                    </div>
                    <div className="text-[9.5px] text-[#60756a]">spring →</div>
                  </div>
                </button>

                {/* Peak Occupancy */}
                <button
                  type="button"
                  disabled={!timeline.peaks.peak_occupancy}
                  onClick={() => {
                    if (!timeline.peaks.peak_occupancy) return;
                    setIsPlaying(false);
                    const mid =
                      (timeline.peaks.peak_occupancy.bucket_start_ms +
                        timeline.peaks.peak_occupancy.bucket_end_ms) /
                      2;
                    jumpToTime(mid, range === 'week' ? 1.5 * 3_600_000 : 35 * 60_000);
                  }}
                  className="w-full py-2 flex items-center justify-between gap-2 text-left hover:bg-[#10251c] transition-colors cursor-pointer disabled:cursor-default disabled:opacity-60"
                >
                  <div className="min-w-0">
                    <div className="text-[11px] font-semibold text-[#38bdf8] flex items-center gap-1.5">
                      <Flame className="w-3.5 h-3.5 shrink-0" />
                      <span>Hoogste bezetting</span>
                    </div>
                    <div className="font-mono text-[11px] text-[#f5f6f4] truncate mt-0.5">
                      {timeline.peaks.peak_occupancy?.label || '—'}
                    </div>
                  </div>
                  <div className="text-right font-mono tabular-nums shrink-0">
                    <div className="text-[13px] font-extrabold text-[#38bdf8]">
                      {timeline.peaks.peak_occupancy
                        ? `${timeline.peaks.peak_occupancy.occupancy_pct.toFixed(1).replace('.', ',')}%`
                        : '—'}
                    </div>
                    <div className="text-[9.5px] text-[#60756a]">
                      {timeline.peaks.peak_occupancy
                        ? `${timeline.peaks.peak_occupancy.occupied_connectors} pt`
                        : ''}
                    </div>
                  </div>
                </button>
              </div>
            </div>

            {/* Section 2: 24-Hour Clock Profile (Plug-in upward vs Unplug downward) */}
            <div className="px-4 py-3 border-b border-[#1b3829] shrink-0">
              <div className="flex items-center justify-between text-[11px] mb-1.5">
                <span className="font-bold text-[#9bb0a4]">Uurprofiel (00–23u)</span>
                {hoverHourProfile !== null ? (
                  <span className="font-mono tabular-nums text-[10.5px]">
                    <span className="text-[#f5f6f4] font-bold">
                      {String(hoverHourProfile).padStart(2, '0')}:00
                    </span>{' '}
                    <span className="text-[#f59e0b]">
                      +{timeline.peaks.hourly_profile[hoverHourProfile]?.plug_ins ?? 0}
                    </span>{' '}
                    <span className="text-[#10b981]">
                      -{timeline.peaks.hourly_profile[hoverHourProfile]?.unplugs ?? 0}
                    </span>
                  </span>
                ) : (
                  <span className="font-mono text-[10px] text-[#60756a]">
                    <span className="text-[#f59e0b]">▲ aansl.</span> ·{' '}
                    <span className="text-[#10b981]">▼ afk.</span>
                  </span>
                )}
              </div>

              <div className="h-[68px] flex items-center gap-[2px] bg-[#060e0a] border border-[#1b3829] rounded-[4px] px-1.5 py-1 relative">
                <div className="absolute left-1.5 right-1.5 top-1/2 h-px bg-[#1b3829] pointer-events-none" />
                {timeline.peaks.hourly_profile.map((slot) => {
                  const upPct = Math.round((slot.plug_ins / maxProfileVol) * 100);
                  const downPct = Math.round((slot.unplugs / maxProfileVol) * 100);
                  const isHov = hoverHourProfile === slot.hour;
                  return (
                    <button
                      type="button"
                      key={slot.hour}
                      onMouseEnter={() => setHoverHourProfile(slot.hour)}
                      onMouseLeave={() => setHoverHourProfile(null)}
                      onClick={() => {
                        setIsPlaying(false);
                        // Find the latest bucket or event matching this Amsterdam clock hour
                        const matchingEvents = timeline.events.filter((ev) => {
                          const h = Number(
                            new Intl.DateTimeFormat('en-GB', {
                              hour: '2-digit',
                              hour12: false,
                              timeZone: 'Europe/Amsterdam',
                            }).format(new Date(ev.ts_ms))
                          ) % 24;
                          return h === slot.hour;
                        });
                        if (matchingEvents.length > 0) {
                          const target = matchingEvents[matchingEvents.length - 1];
                          jumpToTime(target.ts_ms, 30 * 60_000);
                        }
                      }}
                      className="flex-1 h-full flex flex-col justify-center items-center cursor-pointer focus:outline-none"
                      title={`${slot.label}: +${slot.plug_ins} aangesloten, -${slot.unplugs} losgekoppeld (klik om te springen)`}
                    >
                      <div className="w-full h-1/2 flex items-end justify-center pb-[1px]">
                        {slot.plug_ins > 0 && (
                          <div
                            className={`w-full rounded-t-[1px] transition-colors ${
                              isHov ? 'bg-[#fbbf24]' : 'bg-[#f59e0b]/85'
                            }`}
                            style={{ height: `${Math.max(12, upPct)}%` }}
                          />
                        )}
                      </div>
                      <div className="w-full h-1/2 flex items-start justify-center pt-[1px]">
                        {slot.unplugs > 0 && (
                          <div
                            className={`w-full rounded-b-[1px] transition-colors ${
                              isHov ? 'bg-[#34d399]' : 'bg-[#10b981]/80'
                            }`}
                            style={{ height: `${Math.max(12, downPct)}%` }}
                          />
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
              <div className="flex justify-between font-mono text-[9.5px] text-[#60756a] mt-1">
                <span>00u</span>
                <span>06u</span>
                <span>12u</span>
                <span>18u</span>
                <span>23u</span>
              </div>
            </div>

            {/* Section 3: Recent Plug-in / Unplug Events Feed around Cursor */}
            <div className="px-4 py-2 border-b border-[#1b3829] flex items-center justify-between shrink-0">
              <span className="text-[11px] font-bold text-[#9bb0a4]">
                Gebeurtenissen tot {formatClockNl(cursorMs, range === 'week')}
              </span>
              <span className="font-mono tabular-nums text-[10.5px] text-[#60756a]">
                {eventsSoFar.length} / {timeline.events.length}
              </span>
            </div>

            <div className="flex-1 overflow-y-auto divide-y divide-[#1b3829]">
              {recentFeedEvents.length === 0 ? (
                <div className="p-5 text-center text-[11.5px] text-[#9bb0a4]">
                  Druk op <strong className="text-[#f59e0b]">Afspelen</strong> of sleep de tijdlijn
                  om aansluitingen en afkoppelingen op de kaart te zien.
                </div>
              ) : (
                recentFeedEvents.map((ev) => {
                  const isPlugIn = ev.type === 'plug_in';
                  const cap = Math.max(ev.total_connectors, ev.new_occupied, 1);
                  return (
                    <button
                      key={ev.id}
                      type="button"
                      onClick={() => handleFocusEvent(ev)}
                      className="w-full px-4 py-2 text-left hover:bg-[#10251c] transition-colors cursor-pointer flex items-start justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[#f5f6f4]">
                          {isPlugIn ? (
                            <TrendingUp className="w-3.5 h-3.5 text-[#f59e0b] shrink-0" />
                          ) : (
                            <TrendingDown className="w-3.5 h-3.5 text-[#10b981] shrink-0" />
                          )}
                          <span className="truncate">{ev.address}</span>
                        </div>
                        <div className="text-[10.5px] text-[#9bb0a4] truncate mt-0.5">
                          {ev.city} · {ev.operator_name}
                        </div>
                      </div>
                      <div className="text-right font-mono tabular-nums shrink-0">
                        <div
                          className={`text-[11px] font-bold ${
                            isPlugIn ? 'text-[#f59e0b]' : 'text-[#10b981]'
                          }`}
                        >
                          {isPlugIn ? `+${ev.delta} aangesl.` : `-${ev.delta} los`} · {ev.new_occupied}/{cap}
                        </div>
                        <div className="text-[10px] text-[#60756a]">
                          {formatClockNl(ev.ts_ms, range === 'week')}
                        </div>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        ) : null}
      </aside>

      {/* Main Map + Top HUD + Bottom Playable Scrubber Bar */}
      <div className="flex-1 min-w-0 flex flex-col relative overflow-hidden">
        {/* Map viewport */}
        <div className="flex-1 min-h-0 relative">
          <NdwMap
            boundary={boundary}
            adjacentBoundaries={adjacentBoundaries}
            charging={reconstructedCollection}
            centerTrigger={centerTrigger}
            flyToRequest={flyToRequest}
            pulseEffects={pulseEffects}
            onSelectFeature={setSelected}
          />

          {/* Compact Top-Left Playback Telemetry HUD over Map */}
          <div className="absolute top-3 left-3 right-14 z-20 flex flex-wrap items-center gap-2 pointer-events-none">
            <button
              type="button"
              onClick={() => setPanelOpen(true)}
              className="lg:hidden pointer-events-auto inline-flex items-center gap-1.5 h-8 px-2.5 rounded-[4px] border border-[#1b3829] bg-[#0b1a13]/95 text-[#f5f6f4] text-[11px] font-semibold cursor-pointer"
            >
              <PanelLeft className="w-3.5 h-3.5 text-[#f59e0b]" />
              <span>Pieken</span>
            </button>

            <div className="pointer-events-auto bg-[#0b1a13]/95 border border-[#1b3829] rounded-[4px] px-3 py-1.5 shadow-xl flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px]">
              {(selectedWeek || selectedDay) && timeline && (
                <>
                  <span className="font-mono text-[10.5px] font-bold text-[#f59e0b]">
                    {timeline.period_label}
                  </span>
                  <span className="text-[#1b3829]" aria-hidden="true">
                    |
                  </span>
                </>
              )}
              <span className="font-mono tabular-nums font-extrabold text-[#f5f6f4]">
                {formatClockNl(cursorMs, true)}
              </span>
              <span className="text-[#1b3829]" aria-hidden="true">
                |
              </span>
              <span className="font-mono tabular-nums text-[#38bdf8] font-bold">
                {fleetStats.occupancyPct.toFixed(1).replace('.', ',')}% bezet
                <span className="text-[#9bb0a4] font-normal">
                  {' '}
                  ({fleetStats.occupied}/{fleetStats.operational})
                </span>
              </span>
              <span className="text-[#1b3829] hidden sm:inline" aria-hidden="true">
                |
              </span>
              <span className="font-mono tabular-nums hidden sm:inline">
                <span className="text-[#f59e0b] font-semibold">+{fleetStats.plugInsSoFar} aansl.</span>
                <span className="text-[#60756a]"> · </span>
                <span className="text-[#10b981] font-semibold">-{fleetStats.unplugsSoFar} afk.</span>
              </span>
            </div>

            {/* Compact legend explaining 1/2 partial vs full vs free + shockwave colors */}
            <div className="hidden xl:flex pointer-events-auto bg-[#0b1a13]/90 border border-[#1b3829] rounded-[4px] px-2.5 py-1.5 items-center gap-3 text-[10.5px] text-[#9bb0a4]">
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-[#22c55e] inline-block" />
                <span>Vrij</span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-[#eab308] ring-2 ring-[#22c55e] inline-block" />
                <span>Deels bezet (bijv. 1/2)</span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-[#f97316] inline-block" />
                <span>Vol bezet</span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full border-2 border-[#f59e0b] inline-block" />
                <span className="text-[#f59e0b]">Aangesloten</span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full border-2 border-[#10b981] inline-block" />
                <span className="text-[#10b981]">Losgekoppeld</span>
              </span>
            </div>
          </div>

          <NdwDetailDrawer selected={selected} onClose={() => setSelected(null)} />
        </div>

        {/* Bottom Docked Interactive Timeline Player & Histogram Scrubber */}
        <div className="shrink-0 bg-[#0b1a13] border-t border-[#1b3829] px-3 lg:px-4 py-2.5 z-20">
          {/* Interactive Histogram + Sparkline Scrubber Track */}
          <div className="relative mb-2">
            <div
              ref={scrubberRef}
              onMouseDown={(e) => {
                draggingRef.current = true;
                setIsPlaying(false);
                handleScrubAtClientX(e.clientX, true);
              }}
              onMouseMove={(e) => {
                const el = scrubberRef.current;
                if (el && timeline) {
                  const rect = el.getBoundingClientRect();
                  const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
                  setScrubberHoverMs(
                    timeline.window_start_ms + ratio * (timeline.window_end_ms - timeline.window_start_ms)
                  );
                }
                if (draggingRef.current) {
                  handleScrubAtClientX(e.clientX, false);
                }
              }}
              onMouseUp={() => {
                draggingRef.current = false;
              }}
              onMouseLeave={() => {
                draggingRef.current = false;
                setScrubberHoverMs(null);
              }}
              onTouchStart={(e) => {
                setIsPlaying(false);
                const t = e.touches[0];
                if (t) handleScrubAtClientX(t.clientX, true);
              }}
              onTouchMove={(e) => {
                const t = e.touches[0];
                if (t) handleScrubAtClientX(t.clientX, false);
              }}
              className="h-12 bg-[#060e0a] border border-[#1b3829] hover:border-[#437257] rounded-[4px] relative overflow-hidden cursor-pointer select-none transition-colors"
              role="slider"
              aria-label="Tijdlijn afspeelpositie"
              aria-valuemin={timeline?.window_start_ms ?? 0}
              aria-valuemax={timeline?.window_end_ms ?? 100}
              aria-valuenow={Math.round(cursorMs)}
              tabIndex={0}
            >
              {/* Played progress tint */}
              <div
                className="absolute inset-y-0 left-0 bg-[#162f23]/60 pointer-events-none"
                style={{ width: `${(progressRatio * 100).toFixed(2)}%` }}
              />

              {/* Plug-in (amber) & Unplug (emerald) bucket histogram */}
              {timeline && (
                <div className="absolute inset-0 flex items-center px-1 gap-[2px] pointer-events-none">
                  {timeline.buckets.map((b) => {
                    const upPct = Math.round((b.plug_ins / maxBucketVol) * 100);
                    const downPct = Math.round((b.unplugs / maxBucketVol) * 100);
                    return (
                      <div key={b.bucket_start_ms} className="flex-1 h-full flex flex-col justify-center">
                        <div className="h-1/2 flex items-end pb-[1px]">
                          {b.plug_ins > 0 && (
                            <div
                              className="w-full bg-[#f59e0b]/75 rounded-t-[1px]"
                              style={{ height: `${Math.max(14, upPct)}%` }}
                            />
                          )}
                        </div>
                        <div className="h-1/2 flex items-start pt-[1px]">
                          {b.unplugs > 0 && (
                            <div
                              className="w-full bg-[#10b981]/65 rounded-b-[1px]"
                              style={{ height: `${Math.max(14, downPct)}%` }}
                            />
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Subtle Occupancy Sparkline Overlay */}
              {bucketSparklinePath && (
                <svg
                  viewBox="0 0 100 44"
                  preserveAspectRatio="none"
                  className="absolute inset-0 w-full h-full pointer-events-none"
                >
                  <path
                    d={bucketSparklinePath}
                    fill="none"
                    stroke="#38bdf8"
                    strokeWidth="1.2"
                    strokeOpacity="0.8"
                    vectorEffect="non-scaling-stroke"
                  />
                </svg>
              )}

              {/* Playhead indicator */}
              <div
                className="absolute inset-y-0 w-[2px] bg-[#f59e0b] shadow-[0_0_8px_rgba(245,158,11,0.9)] pointer-events-none"
                style={{ left: `calc(${(progressRatio * 100).toFixed(2)}% - 1px)` }}
              />

              {/* Hover time preview */}
              {scrubberHoverMs !== null && (
                <div className="absolute top-1 right-2 px-1.5 py-0.5 rounded-[2px] bg-[#0b1a13]/90 border border-[#1b3829] font-mono tabular-nums text-[10px] text-[#f5f6f4] pointer-events-none">
                  {formatClockNl(scrubberHoverMs, range === 'week')}
                </div>
              )}
            </div>

            {/* Time scale labels under scrubber */}
            {timeline && timeline.buckets.length > 0 && (
              <div className="flex justify-between font-mono text-[9.5px] text-[#60756a] mt-1 px-0.5">
                <span>{formatClockNl(timeline.window_start_ms, range === 'week')}</span>
                <span className="hidden sm:inline">
                  {formatClockNl(
                    timeline.window_start_ms +
                      (timeline.window_end_ms - timeline.window_start_ms) * 0.25,
                    range === 'week'
                  )}
                </span>
                <span>
                  {formatClockNl(
                    timeline.window_start_ms +
                      (timeline.window_end_ms - timeline.window_start_ms) * 0.5,
                    range === 'week'
                  )}
                </span>
                <span className="hidden sm:inline">
                  {formatClockNl(
                    timeline.window_start_ms +
                      (timeline.window_end_ms - timeline.window_start_ms) * 0.75,
                    range === 'week'
                  )}
                </span>
                <span className="text-[#10b981]">
                  {selectedWeek || selectedDay
                    ? formatClockNl(timeline.window_end_ms - 60_000, range === 'week')
                    : 'Nu'}
                </span>
              </div>
            )}
          </div>

          {/* Transport Controls Row */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setIsPlaying(false);
                  if (timeline) jumpToTime(timeline.window_start_ms, 0);
                }}
                disabled={!timeline}
                title="Terug naar begin"
                className="h-8 w-8 inline-flex items-center justify-center rounded-[4px] border border-[#1b3829] bg-[#060e0a] text-[#9bb0a4] hover:text-[#f5f6f4] hover:border-[#437257] transition-colors cursor-pointer disabled:opacity-40"
              >
                <RotateCcw className="w-3.5 h-3.5" />
              </button>

              <button
                type="button"
                onClick={() => handleStep(-1)}
                disabled={!timeline}
                title={range === 'week' ? '3 uur terug' : '30 min terug'}
                className="h-8 w-8 inline-flex items-center justify-center rounded-[4px] border border-[#1b3829] bg-[#060e0a] text-[#9bb0a4] hover:text-[#f5f6f4] hover:border-[#437257] transition-colors cursor-pointer disabled:opacity-40"
              >
                <SkipBack className="w-3.5 h-3.5" />
              </button>

              <button
                type="button"
                onClick={handleTogglePlay}
                disabled={!timeline}
                className="h-8 px-4 inline-flex items-center gap-1.5 rounded-[4px] bg-[#f59e0b] hover:bg-[#fbbf24] text-[#060e0a] text-[12px] font-extrabold transition-colors cursor-pointer whitespace-nowrap disabled:opacity-40"
              >
                {isPlaying ? (
                  <>
                    <Pause className="w-3.5 h-3.5 fill-current" />
                    <span>Pauzeren</span>
                  </>
                ) : (
                  <>
                    <Play className="w-3.5 h-3.5 fill-current" />
                    <span>Afspelen</span>
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={() => handleStep(1)}
                disabled={!timeline}
                title={range === 'week' ? '3 uur vooruit' : '30 min vooruit'}
                className="h-8 w-8 inline-flex items-center justify-center rounded-[4px] border border-[#1b3829] bg-[#060e0a] text-[#9bb0a4] hover:text-[#f5f6f4] hover:border-[#437257] transition-colors cursor-pointer disabled:opacity-40"
              >
                <SkipForward className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Speed & Event Filter */}
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex items-center rounded-[4px] border border-[#1b3829] bg-[#060e0a] p-0.5">
                {SPEED_OPTIONS.map((sp) => {
                  const requiresSso = sp === 4 || sp === 8;
                  const locked = requiresSso && !oslAuthenticated;
                  return (
                    <button
                      key={sp}
                      type="button"
                      disabled={locked && oslAuthenticating}
                      onClick={() => {
                        if (requiresSso && !oslAuthenticated) {
                          onRequestSsoSpeed(sp, range);
                          return;
                        }
                        setSpeed(sp);
                      }}
                      title={
                        locked
                          ? `OSL SSO-login vereist voor ${sp}× afspeelsnelheid`
                          : `Afspeelsnelheid ${sp}×`
                      }
                      className={`inline-flex items-center gap-1 px-2 py-1 font-mono text-[11px] font-bold rounded-[3px] transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50 ${
                        speed === sp
                          ? 'bg-[#162f23] text-[#f59e0b]'
                          : locked
                            ? 'text-[#60756a] hover:text-[#f59e0b]'
                            : 'text-[#9bb0a4] hover:text-[#f5f6f4]'
                      }`}
                    >
                      {locked &&
                        (oslAuthenticating ? (
                          <Loader2 className="w-2.5 h-2.5 animate-spin text-[#f59e0b]" />
                        ) : (
                          <Lock className="w-2.5 h-2.5 text-[#f59e0b]" />
                        ))}
                      <span>{sp}×</span>
                    </button>
                  );
                })}
              </div>

              <div className="inline-flex items-center rounded-[4px] border border-[#1b3829] bg-[#060e0a] p-0.5">
                {(
                  [
                    { id: 'all', label: 'Alle effecten' },
                    { id: 'plug_in', label: 'Aansluiten' },
                    { id: 'unplug', label: 'Loskoppelen' },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setEventFilter(opt.id)}
                    className={`px-2 py-1 text-[11px] font-semibold rounded-[3px] transition-colors cursor-pointer whitespace-nowrap ${
                      eventFilter === opt.id
                        ? opt.id === 'plug_in'
                          ? 'bg-[#162f23] text-[#f59e0b]'
                          : opt.id === 'unplug'
                            ? 'bg-[#162f23] text-[#10b981]'
                            : 'bg-[#162f23] text-[#f5f6f4]'
                        : 'text-[#9bb0a4] hover:text-[#f5f6f4]'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
