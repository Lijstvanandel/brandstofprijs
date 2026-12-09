import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ChargingAnalyticsResponse,
  ChargingArchiveDaySummary,
  ChargingArchiveWeekSummary,
  ChargingExportFilters,
  ChargingHourlyArchiveResponse,
  ChargingHourlyTrendPoint,
  ChargingLogArchiveSummary,
  ChargingOccupancyEvent,
  ChargingOperatorRanking,
  ChargingStationSummary,
  ChargingTimelineBucket,
  ChargingTimelinePeak,
  ChargingTimelinePeaksSummary,
  ChargingTimelineRange,
  ChargingTimelineResponse,
  NdwChargingProperties,
  NdwGeoJsonFeature,
} from '../types/ndw';
import {
  ISO_DAY_RE,
  ISO_WEEK_RE,
  formatNlDateTimeFull,
  getAmsterdamDayKey,
  getAmsterdamIsoWeekKey,
  parseDayKeyToBoundsMs,
  parseIsoWeekKeyToBoundsMs,
} from './timeArchiveHelpers';
import { normalizeGm1708City } from './ndwChargingParser';

interface ActiveSlotSession {
  slotKey: string;
  startedAtMs: number;
  lastSeenMs: number;
  isFast: boolean;
  seededFromOcpi: boolean;
}

interface PersistedStationStats {
  id: string;
  isFast: boolean;
  pollCount: number;
  observedMinutes: number;
  occupiedConnectorMinutes: number;
  totalConnectorMinutes: number;
  outageMinutes: number;
  completedSessionsCount: number;
  completedSessionMinutesSum: number;
  recentSessionDurationsMin: number[]; // rolling window up to 60 completed sessions
  activeSlots: Record<string, ActiveSlotSession>;
  lastOccupiedCount: number;
  lastPolledAtMs: number;
}

interface PersistedHourlyBucket {
  hourKey: string; // e.g. '2026-12-01T15'
  hourIso: string;
  samples: number;
  occupancyPctSum: number;
  openOccupancyPct?: number;
  highOccupancyPct?: number;
  lowOccupancyPct?: number;
  closeOccupancyPct?: number;
  occupiedConnectorsSum: number;
  outageLocationsSum: number;
  plugIns?: number;
  unplugs?: number;
}

interface PersistedChargingEvent {
  id: string;
  dedupKey: string;
  tsMs: number;
  stationId: string;
  type: 'plug_in' | 'unplug';
  delta: number;
  prevOccupied: number;
  newOccupied: number;
  totalConnectors: number;
  source: 'live_poll' | 'ocpi_status';
  // Snapshot station metadata so historical archives remain complete even if NDW changes later
  address?: string;
  city?: string;
  operatorName?: string;
  isFastCharger?: boolean;
  maxPowerKw?: number | null;
  lon?: number;
  lat?: number;
}

interface PersistedChargingStoreState {
  version: number;
  trackingSinceIso: string;
  lastPollAtMs: number;
  observedPolls: number;
  observedMinutes: number;
  stations: Record<string, PersistedStationStats>;
  hourly: Record<string, PersistedHourlyBucket>;
  // Legacy v2 events array (migrated to logs/events-YYYY-Www.ndjson in v3)
  events?: PersistedChargingEvent[];
}

interface WeekArchiveMeta {
  weekKey: string;
  eventsCount: number;
  plugIns: number;
  unplugs: number;
  livePollEvents: number;
  earliestTsMs: number | null;
  latestTsMs: number | null;
}

interface DayArchiveMeta {
  dayKey: string;
  weekKey: string;
  eventsCount: number;
  plugIns: number;
  unplugs: number;
}

export interface TimelineQueryOptions {
  range: ChargingTimelineRange;
  weekKey?: string | null;
  dayKey?: string | null;
}

export interface HourlyArchiveQueryOptions {
  mode: '24h' | '7d' | 'week' | 'all';
  weekKey?: string | null;
}

const STORE_VERSION = 3;
const MAX_GAP_MINUTES = 30;
const MAX_REASONABLE_SESSION_MIN = 18 * 60; // 18 hours cap for OCPI-seeded or completed sessions
const MIN_COMPLETED_SESSION_MIN = 2; // ignore sub-2m noise flips
const MAX_HOURLY_BUCKETS = 24 * 365 * 2; // 2 years of accumulating hourly OHLC buckets (17,520)
const MAX_CACHED_WEEKS_IN_MEM = 16;

const DEFAULT_SEED_CSV_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../public/assets/aistudio/brandstof-gm1708-logging-compleet-2026-12-08_cbac3547.csv'
);

const CSV_STEENWIJKERLAND_STATION_CITY_FALLBACK: Record<string, string> = {
  'NL-505-91057331': 'Giethoorn',
  'NL-VLN-64087749': 'Steenwijk',
  'NL-VLN-64087751': 'Steenwijk',
  'NL-NUO-87031319-8e18-49b6-bdc8-2ee0d6e39e45': 'Steenwijk',
};

export interface ChargingStatsStoreOptions {
  seedCsvPaths?: string[];
}

function parseSemicolonCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ';') {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function isCleanLivePollEvent(ev: PersistedChargingEvent | null | undefined): ev is PersistedChargingEvent {
  if (!ev || typeof ev.tsMs !== 'number' || !Number.isFinite(ev.tsMs) || !ev.stationId) {
    return false;
  }
  // Strictly reject legacy ocpi_status / ocpi_loc_ snapshot-bias & heartbeat artifacts
  if (ev.source !== 'live_poll') return false;
  if (typeof ev.id === 'string' && ev.id.startsWith('ocpi_')) return false;
  if (typeof ev.dedupKey === 'string' && ev.dedupKey.startsWith('ocpi')) return false;
  return true;
}

function resolveCanonicalEventCity(
  evCity: string | null | undefined,
  liveCity: string | null | undefined,
  livePostalCode?: string | null
): string {
  const normLive = normalizeGm1708City(liveCity, livePostalCode);
  if (normLive && normLive !== 'Steenwijkerland') return normLive;
  const normEv = normalizeGm1708City(evCity, livePostalCode);
  if (normEv) return normEv;
  return normLive || 'Steenwijkerland';
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const val = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  return round1(val);
}

function formatHourKey(date: Date): { key: string; iso: string } {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  const h = String(date.getUTCHours()).padStart(2, '0');
  return {
    key: `${y}-${m}-${d}T${h}`,
    iso: `${y}-${m}-${d}T${h}:00:00.000Z`,
  };
}

function formatNlHourLabel(isoOrMs: string | number): string {
  try {
    const dt = new Date(isoOrMs);
    return dt.toLocaleTimeString('nl-NL', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'Europe/Amsterdam',
    });
  } catch {
    return typeof isoOrMs === 'string' ? isoOrMs.slice(11, 16) : '00:00';
  }
}

function formatNlDayLabel(isoOrMs: string | number): string {
  try {
    const dt = new Date(isoOrMs);
    return dt.toLocaleDateString('nl-NL', {
      weekday: 'short',
      day: '2-digit',
      month: 'short',
      timeZone: 'Europe/Amsterdam',
    });
  } catch {
    return '';
  }
}

function getAmsterdamHour(tsMs: number): number {
  try {
    const str = new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit',
      hour12: false,
      timeZone: 'Europe/Amsterdam',
    }).format(new Date(tsMs));
    const parsed = Number(str);
    if (Number.isFinite(parsed)) return parsed % 24;
  } catch {
    // fallback below
  }
  return new Date(tsMs).getUTCHours();
}

function parseReasonableStartMs(iso: string | null | undefined, nowMs: number): number | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return null;
  const ageMin = (nowMs - ts) / 60_000;
  if (ageMin >= 0.5 && ageMin <= MAX_REASONABLE_SESSION_MIN) {
    return ts;
  }
  return null;
}

function computeOccupiedCount(p: NdwChargingProperties): number {
  const total = Math.max(0, Number(p.total_connectors) || 0);
  const avail = Math.max(0, Number(p.available_connectors) || 0);
  const ooo = Math.max(0, Number(p.out_of_order_evses) || 0);
  if (total === 0) return 0;
  const operational = Math.max(0, total - ooo);
  const derivedOccupied = Math.max(0, operational - avail);
  if (derivedOccupied > 0) return Math.min(operational, derivedOccupied);
  if (avail === 0 && ooo < total) return Math.max(1, operational);
  return 0;
}

function slugifyFilenamePart(raw: string): string {
  return raw
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
}

export class ChargingStatsStore {
  private readonly filePath: string;
  private readonly backupFilePath: string;
  private readonly logsDir: string;
  private state: PersistedChargingStoreState;
  private dirty = false;
  private lastSavedAt = 0;

  // Persistent multi-week NDJSON archive index + bounded week cache + pending append buffers
  private weekMetaMap = new Map<string, WeekArchiveMeta>();
  private dayMetaMap = new Map<string, DayArchiveMeta>();
  private weekEventsCache = new Map<string, PersistedChargingEvent[]>();
  private weekDedupSets = new Map<string, Set<string>>();
  private pendingWeekAppends = new Map<string, PersistedChargingEvent[]>();

  constructor(cacheDir: string, options?: ChargingStatsStoreOptions) {
    this.filePath = path.join(cacheDir, 'gm1708-charging-occupancy.json');
    this.backupFilePath = path.join(cacheDir, 'gm1708-charging-occupancy.bak.json');
    this.logsDir = path.join(cacheDir, 'logs');
    this.state = this.loadFromDisk();
    this.ensureLogsDir();
    this.scanExistingLogArchives();
    this.migrateLegacyInlineEvents();
    const seedPaths = options?.seedCsvPaths ?? [DEFAULT_SEED_CSV_PATH];
    this.importSeedCsvArchives(seedPaths);
  }

  private ensureLogsDir(): void {
    try {
      if (!fs.existsSync(this.logsDir)) {
        fs.mkdirSync(this.logsDir, { recursive: true });
      }
    } catch (err) {
      console.warn('Kon laadpalen-logging map niet aanmaken:', err);
    }
  }

  private getWeekLogFilePath(weekKey: string): string | null {
    if (!ISO_WEEK_RE.test(weekKey)) return null;
    return path.join(this.logsDir, `events-${weekKey}.ndjson`);
  }

  private createEmptyState(): PersistedChargingStoreState {
    return {
      version: STORE_VERSION,
      trackingSinceIso: new Date().toISOString(),
      lastPollAtMs: 0,
      observedPolls: 0,
      observedMinutes: 0,
      stations: {},
      hourly: {},
    };
  }

  private tryParseStateFile(targetPath: string): PersistedChargingStoreState | null {
    try {
      if (!fs.existsSync(targetPath)) return null;
      const raw = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
      if (
        !raw ||
        (raw.version !== STORE_VERSION && raw.version !== 2 && raw.version !== 1) ||
        typeof raw.stations !== 'object'
      ) {
        return null;
      }
      return {
        version: STORE_VERSION,
        trackingSinceIso:
          typeof raw.trackingSinceIso === 'string' ? raw.trackingSinceIso : new Date().toISOString(),
        lastPollAtMs: Number(raw.lastPollAtMs) || 0,
        observedPolls: Number(raw.observedPolls) || 0,
        observedMinutes: Number(raw.observedMinutes) || 0,
        stations: raw.stations || {},
        hourly: raw.hourly || {},
        events: Array.isArray(raw.events) ? raw.events : undefined,
      };
    } catch {
      return null;
    }
  }

  private loadFromDisk(): PersistedChargingStoreState {
    const primary = this.tryParseStateFile(this.filePath);
    if (primary) return primary;

    const backup = this.tryParseStateFile(this.backupFilePath);
    if (backup) {
      console.warn('Hoofd-bezettingsbestand hersteld vanuit gm1708-charging-occupancy.bak.json');
      return backup;
    }

    return this.createEmptyState();
  }

  private indexEventInMeta(ev: PersistedChargingEvent, weekKey: string): void {
    let wm = this.weekMetaMap.get(weekKey);
    if (!wm) {
      wm = {
        weekKey,
        eventsCount: 0,
        plugIns: 0,
        unplugs: 0,
        livePollEvents: 0,
        earliestTsMs: null,
        latestTsMs: null,
      };
      this.weekMetaMap.set(weekKey, wm);
    }
    wm.eventsCount += 1;
    if (ev.type === 'plug_in') wm.plugIns += ev.delta;
    else wm.unplugs += ev.delta;
    if (ev.source === 'live_poll') wm.livePollEvents += 1;
    if (wm.earliestTsMs === null || ev.tsMs < wm.earliestTsMs) wm.earliestTsMs = ev.tsMs;
    if (wm.latestTsMs === null || ev.tsMs > wm.latestTsMs) wm.latestTsMs = ev.tsMs;

    const dayKey = getAmsterdamDayKey(ev.tsMs);
    let dm = this.dayMetaMap.get(dayKey);
    if (!dm) {
      dm = {
        dayKey,
        weekKey,
        eventsCount: 0,
        plugIns: 0,
        unplugs: 0,
      };
      this.dayMetaMap.set(dayKey, dm);
    }
    dm.eventsCount += 1;
    if (ev.type === 'plug_in') dm.plugIns += ev.delta;
    else dm.unplugs += ev.delta;
  }

  private readWeekFileClean(weekKey: string): {
    events: PersistedChargingEvent[];
    hadDirtyRows: boolean;
    purgedCount: number;
  } {
    const filePath = this.getWeekLogFilePath(weekKey);
    if (!filePath || !fs.existsSync(filePath)) {
      return { events: [], hadDirtyRows: false, purgedCount: 0 };
    }
    try {
      const content = fs.readFileSync(filePath, 'utf8');
      if (!content) return { events: [], hadDirtyRows: false, purgedCount: 0 };
      const lines = content.split('\n');
      const seen = new Set<string>();
      const events: PersistedChargingEvent[] = [];
      let hadDirtyRows = false;
      let purgedCount = 0;

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as PersistedChargingEvent;
          if (!isCleanLivePollEvent(parsed)) {
            hadDirtyRows = true;
            purgedCount += 1;
            continue;
          }
          const dk = parsed.dedupKey || parsed.id;
          if (dk && seen.has(dk)) {
            hadDirtyRows = true;
            purgedCount += 1;
            continue;
          }
          if (dk) seen.add(dk);

          if (parsed.city) {
            const normalizedCity = normalizeGm1708City(parsed.city);
            if (normalizedCity && normalizedCity !== parsed.city) {
              parsed.city = normalizedCity;
              hadDirtyRows = true;
            }
          }
          events.push(parsed);
        } catch {
          hadDirtyRows = true;
          purgedCount += 1;
        }
      }
      events.sort((a, b) => a.tsMs - b.tsMs);
      return { events, hadDirtyRows, purgedCount };
    } catch (err) {
      console.warn(`Kon logbestand voor week ${weekKey} niet lezen:`, err);
      return { events: [], hadDirtyRows: false, purgedCount: 0 };
    }
  }

  private readWeekFileRaw(weekKey: string): PersistedChargingEvent[] {
    return this.readWeekFileClean(weekKey).events;
  }

  private rewriteCleanWeekFile(weekKey: string, events: PersistedChargingEvent[]): void {
    const filePath = this.getWeekLogFilePath(weekKey);
    if (!filePath) return;
    try {
      if (events.length === 0) {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        return;
      }
      const tmp = `${filePath}.clean.tmp`;
      const payload = events.map((ev) => JSON.stringify(ev)).join('\n') + '\n';
      fs.writeFileSync(tmp, payload, 'utf8');
      fs.renameSync(tmp, filePath);
    } catch (err) {
      console.warn(`Kon opgeschoond logbestand voor ${weekKey} niet wegschrijven:`, err);
    }
  }

  private scanExistingLogArchives(): void {
    try {
      if (!fs.existsSync(this.logsDir)) return;
      const files = fs
        .readdirSync(this.logsDir)
        .filter((f) => f.startsWith('events-') && f.endsWith('.ndjson'))
        .sort();

      const currentWeekKey = getAmsterdamIsoWeekKey(Date.now());
      const prevWeekKey = getAmsterdamIsoWeekKey(Date.now() - 7 * 86_400_000);
      let totalPurged = 0;
      let totalKept = 0;

      for (const fname of files) {
        const weekKey = fname.slice('events-'.length, -'.ndjson'.length);
        if (!ISO_WEEK_RE.test(weekKey)) continue;
        const { events, hadDirtyRows, purgedCount } = this.readWeekFileClean(weekKey);
        if (hadDirtyRows) {
          this.rewriteCleanWeekFile(weekKey, events);
          totalPurged += purgedCount;
        }
        if (events.length === 0) continue;

        totalKept += events.length;
        const dedup = new Set<string>();
        for (const ev of events) {
          if (ev.dedupKey) dedup.add(ev.dedupKey);
          this.indexEventInMeta(ev, weekKey);
        }
        // Keep current and previous weeks hot in memory; older weeks stay indexed and load on demand
        if (weekKey === currentWeekKey || weekKey === prevWeekKey || files.length <= 6) {
          this.weekEventsCache.set(weekKey, events);
          this.weekDedupSets.set(weekKey, dedup);
        }
      }

      if (totalPurged > 0) {
        console.log(
          `GM1708 logarchief opgeschoond: ${totalPurged} ocpi_status/duplicaat-regels verwijderd, ${totalKept} zuivere live_poll events behouden.`
        );
      }
    } catch (err) {
      console.warn('Kon bestaande laadpalen-logarchieven niet indexeren:', err);
    }
  }

  private migrateLegacyInlineEvents(): void {
    const legacy = this.state.events;
    if (!Array.isArray(legacy) || legacy.length === 0) {
      delete this.state.events;
      return;
    }
    let migrated = 0;
    for (const ev of legacy) {
      if (!isCleanLivePollEvent(ev)) continue;
      if (ev.city) ev.city = normalizeGm1708City(ev.city) || ev.city;
      if (this.recordEvent(ev)) {
        migrated += 1;
      }
    }
    // Remove inline array from v3 snapshot once migrated to weekly NDJSON files
    delete this.state.events;
    this.dirty = true;
    this.saveToDisk(true);
    if (migrated > 0) {
      console.log(`Gemigreerd naar opbouwend weekarchief: ${migrated} zuivere live_poll events.`);
    }
  }

  private estimateFleetOperationalForBackfill(): number {
    const stationList = Object.values(this.state.stations);
    if (stationList.length >= 100 && this.state.observedMinutes > 0) {
      let sumOperational = 0;
      for (const st of stationList) {
        if (st.observedMinutes > 0) {
          sumOperational += st.totalConnectorMinutes / st.observedMinutes;
        }
      }
      const rounded = Math.round(sumOperational);
      if (rounded >= 200) return rounded;
    }
    return 472;
  }

  private importSeedCsvArchives(seedCsvPaths: string[]): void {
    const parsedSeedEvents: PersistedChargingEvent[] = [];
    const seenSeedKeys = new Set<string>();

    for (const csvPath of seedCsvPaths) {
      if (!csvPath || !fs.existsSync(csvPath)) continue;
      try {
        const raw = fs.readFileSync(csvPath, 'utf8').replace(/^\uFEFF/, '');
        const lines = raw.split(/\r?\n/);
        if (lines.length < 2) continue;

        const headerCols = parseSemicolonCsvLine(lines[0].trim()).map((h) => h.trim().toLowerCase());
        const colIdx = new Map<string, number>();
        headerCols.forEach((h, i) => colIdx.set(h, i));

        const idxIso = colIdx.get('tijdstip_iso') ?? 0;
        const idxEventId = colIdx.get('event_id') ?? 4;
        const idxStationId = colIdx.get('station_id') ?? 5;
        const idxAddress = colIdx.get('adres') ?? 6;
        const idxCity = colIdx.get('plaats') ?? 7;
        const idxOperator = colIdx.get('aanbieder') ?? 8;
        const idxType = colIdx.get('type_laadpaal') ?? 9;
        const idxMaxKw = colIdx.get('max_vermogen_kw') ?? 10;
        const idxAction = colIdx.get('actie') ?? 11;
        const idxDelta = colIdx.get('delta') ?? 12;
        const idxPrevOcc = colIdx.get('bezet_voor') ?? 13;
        const idxNewOcc = colIdx.get('bezet_na') ?? 14;
        const idxTotalConn = colIdx.get('totaal_laadpunten') ?? 15;
        const idxSource = colIdx.get('bron') ?? 16;
        const idxLat = colIdx.get('lat') ?? 17;
        const idxLon = colIdx.get('lon') ?? 18;

        for (let i = 1; i < lines.length; i++) {
          const line = lines[i].trim();
          if (!line) continue;
          const cols = parseSemicolonCsvLine(line);
          if (cols.length < 17) continue;

          const source = (cols[idxSource] || '').trim();
          if (source !== 'live_poll') continue;

          const tsMs = Date.parse((cols[idxIso] || '').trim());
          const stationId = (cols[idxStationId] || '').trim();
          if (!Number.isFinite(tsMs) || tsMs <= 0 || !stationId) continue;

          const rawAction = (cols[idxAction] || '').trim().toLowerCase();
          const evType: 'plug_in' | 'unplug' | null =
            rawAction === 'aansluiten' || rawAction === 'plug_in'
              ? 'plug_in'
              : rawAction === 'loskoppelen' || rawAction === 'afkoppelen' || rawAction === 'unplug'
                ? 'unplug'
                : null;
          if (!evType) continue;

          const delta = Math.max(1, Math.round(Number(cols[idxDelta]) || 1));
          const prevOccupied = Math.max(0, Math.round(Number(cols[idxPrevOcc]) || 0));
          const newOccupied = Math.max(0, Math.round(Number(cols[idxNewOcc]) || 0));
          const totalConnectors = Math.max(0, Math.round(Number(cols[idxTotalConn]) || 0));

          const evId = (cols[idxEventId] || '').trim() || `ev_${stationId}_${tsMs}_${evType}`;
          if (evId.startsWith('ocpi_')) continue;

          const minuteBucket = Math.floor(tsMs / 60_000);
          const dedupKey = `live|${stationId}|${evType}|${minuteBucket}`;
          if (seenSeedKeys.has(dedupKey)) continue;
          seenSeedKeys.add(dedupKey);

          const rawCity = (cols[idxCity] || '').trim();
          let city = normalizeGm1708City(rawCity);
          if ((!city || city === 'Steenwijkerland') && CSV_STEENWIJKERLAND_STATION_CITY_FALLBACK[stationId]) {
            city = CSV_STEENWIJKERLAND_STATION_CITY_FALLBACK[stationId];
          }

          const rawPowerType = (cols[idxType] || '').trim().toLowerCase();
          const maxKwRaw = (cols[idxMaxKw] || '').trim().replace(',', '.');
          const maxPowerKw = maxKwRaw !== '' && Number.isFinite(Number(maxKwRaw)) ? Number(maxKwRaw) : null;
          const isFastCharger = rawPowerType.includes('snellader') || rawPowerType.includes('fast');

          const latNum = Number((cols[idxLat] || '').trim().replace(',', '.'));
          const lonNum = Number((cols[idxLon] || '').trim().replace(',', '.'));

          const ev: PersistedChargingEvent = {
            id: evId,
            dedupKey,
            tsMs,
            stationId,
            type: evType,
            delta,
            prevOccupied,
            newOccupied,
            totalConnectors,
            source: 'live_poll',
            address: (cols[idxAddress] || '').trim() || 'Laadpaal',
            city: city || 'Steenwijkerland',
            operatorName: (cols[idxOperator] || '').trim() || 'Onbekende aanbieder',
            isFastCharger,
            maxPowerKw,
            lon: Number.isFinite(lonNum) ? lonNum : undefined,
            lat: Number.isFinite(latNum) ? latNum : undefined,
          };
          if (!isCleanLivePollEvent(ev)) continue;
          parsedSeedEvents.push(ev);
        }
      } catch (err) {
        console.warn(`Kon historisch CSV-seedbestand (${csvPath}) niet verwerken:`, err);
      }
    }

    if (parsedSeedEvents.length === 0) return;
    parsedSeedEvents.sort((a, b) => a.tsMs - b.tsMs);

    // Group candidate events by ISO week and merge idempotently into NDJSON logs without touching existing rows
    const candidatesByWeek = new Map<string, PersistedChargingEvent[]>();
    for (const ev of parsedSeedEvents) {
      const wk = getAmsterdamIsoWeekKey(ev.tsMs);
      let arr = candidatesByWeek.get(wk);
      if (!arr) {
        arr = [];
        candidatesByWeek.set(wk, arr);
      }
      arr.push(ev);
    }

    let importedEventsCount = 0;
    const touchedWeeks: string[] = [];

    for (const [weekKey, candidates] of candidatesByWeek.entries()) {
      const { events, dedup } = this.ensureWeekLoaded(weekKey);
      const existingIds = new Set<string>(events.map((e) => e.id));
      let addedToWeek = 0;

      for (const ev of candidates) {
        if ((ev.dedupKey && dedup.has(ev.dedupKey)) || existingIds.has(ev.id)) {
          continue;
        }
        if (ev.dedupKey) dedup.add(ev.dedupKey);
        existingIds.add(ev.id);
        events.push(ev);
        this.indexEventInMeta(ev, weekKey);
        addedToWeek += 1;
      }

      if (addedToWeek > 0) {
        events.sort((a, b) => a.tsMs - b.tsMs);
        this.rewriteCleanWeekFile(weekKey, events);
        importedEventsCount += addedToWeek;
        touchedWeeks.push(weekKey);
      }
    }

    // Backfill missing hourly OHLC buckets within the CSV's recorded span from exact ground-truth station states
    // Never overwrite hours that already have live polled samples.
    let backfilledHours = 0;
    const hourMs = 3_600_000;
    const firstHour = Math.floor(parsedSeedEvents[0].tsMs / hourMs) * hourMs;
    const lastHour = Math.floor(parsedSeedEvents[parsedSeedEvents.length - 1].tsMs / hourMs) * hourMs;
    const fleetOperational = this.estimateFleetOperationalForBackfill();

    const stationOcc = new Map<string, number>();
    for (const ev of parsedSeedEvents) {
      if (!stationOcc.has(ev.stationId)) {
        stationOcc.set(ev.stationId, ev.prevOccupied);
      }
    }
    let runningOcc = 0;
    for (const v of stationOcc.values()) {
      runningOcc += v;
    }

    let evIdx = 0;
    for (let hTs = firstHour; hTs <= lastHour; hTs += hourMs) {
      const openOcc = runningOcc;
      let highOcc = openOcc;
      let lowOcc = openOcc;
      let plugIns = 0;
      let unplugs = 0;

      while (evIdx < parsedSeedEvents.length && parsedSeedEvents[evIdx].tsMs < hTs + hourMs) {
        const ev = parsedSeedEvents[evIdx++];
        const prev = stationOcc.get(ev.stationId) ?? ev.prevOccupied;
        stationOcc.set(ev.stationId, ev.newOccupied);
        runningOcc = Math.max(0, Math.min(fleetOperational, runningOcc + (ev.newOccupied - prev)));
        if (runningOcc > highOcc) highOcc = runningOcc;
        if (runningOcc < lowOcc) lowOcc = runningOcc;
        if (ev.type === 'plug_in') plugIns += ev.delta;
        else unplugs += ev.delta;
      }

      const closeOcc = runningOcc;
      const { key: hourKey, iso: hourIso } = formatHourKey(new Date(hTs));
      const existingBucket = this.state.hourly[hourKey];
      if (!existingBucket || existingBucket.samples <= 0) {
        const avgOcc = (openOcc + closeOcc) / 2;
        const pct = (occ: number) =>
          fleetOperational > 0 ? round1((occ / fleetOperational) * 100) : 0;
        const avgPct = pct(avgOcc);
        const openPct = pct(openOcc);
        const highPct = Math.max(pct(highOcc), openPct, avgPct);
        const lowPct = Math.min(pct(lowOcc), openPct, avgPct);
        const closePct = pct(closeOcc);

        this.state.hourly[hourKey] = {
          hourKey,
          hourIso,
          samples: 1,
          occupancyPctSum: avgPct,
          openOccupancyPct: openPct,
          highOccupancyPct: highPct,
          lowOccupancyPct: lowPct,
          closeOccupancyPct: closePct,
          occupiedConnectorsSum: round1(avgOcc),
          outageLocationsSum: 0,
          plugIns,
          unplugs,
        };
        backfilledHours += 1;
      }
    }

    // Ensure trackingSinceIso covers the earliest archived live_poll event
    let updatedTrackingSince = false;
    let earliestArchivedMs: number | null = null;
    for (const wm of this.weekMetaMap.values()) {
      if (wm.earliestTsMs !== null && (earliestArchivedMs === null || wm.earliestTsMs < earliestArchivedMs)) {
        earliestArchivedMs = wm.earliestTsMs;
      }
    }
    const curTrackingMs = Date.parse(this.state.trackingSinceIso);
    if (
      earliestArchivedMs !== null &&
      (!Number.isFinite(curTrackingMs) || earliestArchivedMs < curTrackingMs)
    ) {
      this.state.trackingSinceIso = new Date(earliestArchivedMs).toISOString();
      updatedTrackingSince = true;
    }

    if (importedEventsCount > 0 || backfilledHours > 0 || updatedTrackingSince) {
      this.dirty = true;
      this.saveToDisk(true);
      console.log(
        `Historisch GM1708-archief samengevoegd: +${importedEventsCount} live_poll events (${touchedWeeks.join(', ') || 'geen nieuwe weken'}), +${backfilledHours} uur-buckets hersteld.`
      );
    }
  }

  private ensureWeekLoaded(weekKey: string): {
    events: PersistedChargingEvent[];
    dedup: Set<string>;
  } {
    let events = this.weekEventsCache.get(weekKey);
    let dedup = this.weekDedupSets.get(weekKey);
    if (events && dedup) {
      // Refresh LRU insertion order
      this.weekEventsCache.delete(weekKey);
      this.weekEventsCache.set(weekKey, events);
      return { events, dedup };
    }

    events = this.readWeekFileRaw(weekKey);
    dedup = new Set<string>();
    for (const ev of events) {
      if (ev.dedupKey) dedup.add(ev.dedupKey);
    }

    // Merge any unflushed pending appends for this week
    const pending = this.pendingWeekAppends.get(weekKey);
    if (pending && pending.length > 0) {
      for (const ev of pending) {
        if (ev.dedupKey && dedup.has(ev.dedupKey)) continue;
        if (ev.dedupKey) dedup.add(ev.dedupKey);
        events.push(ev);
      }
      events.sort((a, b) => a.tsMs - b.tsMs);
    }

    // Evict oldest cached week if cache exceeds bound (never evict a week with pending writes)
    if (this.weekEventsCache.size >= MAX_CACHED_WEEKS_IN_MEM) {
      for (const oldestKey of this.weekEventsCache.keys()) {
        if (oldestKey !== weekKey && !this.pendingWeekAppends.has(oldestKey)) {
          this.weekEventsCache.delete(oldestKey);
          this.weekDedupSets.delete(oldestKey);
          break;
        }
      }
    }

    this.weekEventsCache.set(weekKey, events);
    this.weekDedupSets.set(weekKey, dedup);
    return { events, dedup };
  }

  private recordEvent(ev: PersistedChargingEvent): boolean {
    if (!Number.isFinite(ev.tsMs) || ev.tsMs <= 0) return false;
    const weekKey = getAmsterdamIsoWeekKey(ev.tsMs);
    const { events, dedup } = this.ensureWeekLoaded(weekKey);
    if (ev.dedupKey && dedup.has(ev.dedupKey)) return false;

    if (ev.dedupKey) dedup.add(ev.dedupKey);
    events.push(ev);

    let pending = this.pendingWeekAppends.get(weekKey);
    if (!pending) {
      pending = [];
      this.pendingWeekAppends.set(weekKey, pending);
    }
    pending.push(ev);

    this.indexEventInMeta(ev, weekKey);
    this.dirty = true;
    return true;
  }

  private flushPendingEventLogs(): void {
    if (this.pendingWeekAppends.size === 0) return;
    this.ensureLogsDir();
    for (const [weekKey, batch] of this.pendingWeekAppends.entries()) {
      if (batch.length === 0) continue;
      const filePath = this.getWeekLogFilePath(weekKey);
      if (!filePath) continue;
      try {
        const lines = batch.map((ev) => JSON.stringify(ev)).join('\n') + '\n';
        fs.appendFileSync(filePath, lines, 'utf8');
        this.pendingWeekAppends.delete(weekKey);
      } catch (err) {
        console.warn(`Kon laadpalen-events voor ${weekKey} niet wegschrijven:`, err);
      }
    }
  }

  public saveToDisk(force = false): void {
    if (!this.dirty && this.pendingWeekAppends.size === 0 && !force) return;
    const now = Date.now();
    if (!force && now - this.lastSavedAt < 30_000) return;

    this.flushPendingEventLogs();

    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const snapshot: PersistedChargingStoreState = {
        version: STORE_VERSION,
        trackingSinceIso: this.state.trackingSinceIso,
        lastPollAtMs: this.state.lastPollAtMs,
        observedPolls: this.state.observedPolls,
        observedMinutes: this.state.observedMinutes,
        stations: this.state.stations,
        hourly: this.state.hourly,
      };
      const serialized = JSON.stringify(snapshot);
      if (fs.existsSync(this.filePath) && this.state.observedPolls > 0) {
        try {
          fs.copyFileSync(this.filePath, this.backupFilePath);
        } catch {
          // best-effort backup before atomic replace
        }
      }
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, serialized, 'utf8');
      fs.renameSync(tmp, this.filePath);
      this.dirty = false;
      this.lastSavedAt = now;
    } catch (err) {
      console.warn('Kon GM1708 laadpaal-bezettingsstatistieken niet opslaan:', err);
    }
  }

  /**
   * Loads all archived events intersecting [startMs, endMs].
   * Pass startMs = 0 and endMs = Infinity to read the complete accumulated log archive.
   */
  private getEventsInRange(startMs: number, endMs: number): PersistedChargingEvent[] {
    const weekKeys = Array.from(this.weekMetaMap.keys()).sort();
    const out: PersistedChargingEvent[] = [];

    for (const wk of weekKeys) {
      const bounds = parseIsoWeekKeyToBoundsMs(wk);
      if (bounds) {
        if (bounds.endMs < startMs || bounds.startMs > endMs) continue;
      }
      const { events } = this.ensureWeekLoaded(wk);
      for (const ev of events) {
        if (ev.tsMs >= startMs && ev.tsMs <= endMs) {
          out.push(ev);
        }
      }
    }

    out.sort((a, b) => a.tsMs - b.tsMs);
    return out;
  }

  /**
   * Builds the full summary of all recorded ISO weeks and calendar days in the persistent log archive.
   */
  public getArchiveSummary(nowMs = Date.now()): ChargingLogArchiveSummary {
    const currentWeekKey = getAmsterdamIsoWeekKey(nowMs);
    const todayDayKey = getAmsterdamDayKey(nowMs);

    // Also include weeks that have recorded hourly buckets even if zero events happened in that week
    const hourlyByWeek = new Map<
      string,
      { bucketsCount: number; occPctSum: number; occSamples: number }
    >();
    const allWeekKeys = new Set<string>(this.weekMetaMap.keys());
    allWeekKeys.add(currentWeekKey);

    for (const bucket of Object.values(this.state.hourly)) {
      const ts = Date.parse(bucket.hourIso);
      if (!Number.isFinite(ts)) continue;
      const wk = getAmsterdamIsoWeekKey(ts);
      allWeekKeys.add(wk);
      let entry = hourlyByWeek.get(wk);
      if (!entry) {
        entry = { bucketsCount: 0, occPctSum: 0, occSamples: 0 };
        hourlyByWeek.set(wk, entry);
      }
      entry.bucketsCount += 1;
      if (bucket.samples > 0) {
        entry.occPctSum += bucket.occupancyPctSum;
        entry.occSamples += bucket.samples;
      }
    }

    let totalEvents = 0;
    let totalPlugIns = 0;
    let totalUnplugs = 0;
    let totalLivePoll = 0;
    let earliestTs: number | null = null;
    let latestTs: number | null = null;

    const weeks: ChargingArchiveWeekSummary[] = [];
    for (const wk of Array.from(allWeekKeys)) {
      const bounds = parseIsoWeekKeyToBoundsMs(wk);
      if (!bounds) continue;
      const wm = this.weekMetaMap.get(wk);
      const hm = hourlyByWeek.get(wk);
      const eventsCount = wm?.eventsCount ?? 0;
      const plugIns = wm?.plugIns ?? 0;
      const unplugs = wm?.unplugs ?? 0;
      const livePoll = wm?.livePollEvents ?? 0;

      totalEvents += eventsCount;
      totalPlugIns += plugIns;
      totalUnplugs += unplugs;
      totalLivePoll += livePoll;

      if (wm?.earliestTsMs !== null && wm?.earliestTsMs !== undefined) {
        if (earliestTs === null || wm.earliestTsMs < earliestTs) earliestTs = wm.earliestTsMs;
      }
      if (wm?.latestTsMs !== null && wm?.latestTsMs !== undefined) {
        if (latestTs === null || wm.latestTsMs > latestTs) latestTs = wm.latestTsMs;
      }

      const avgOcc =
        hm && hm.occSamples > 0 ? round1(hm.occPctSum / hm.occSamples) : null;

      weeks.push({
        week_key: wk,
        label: bounds.label,
        short_label: bounds.shortLabel,
        start_ms: bounds.startMs,
        end_ms: bounds.endMs,
        start_iso: new Date(bounds.startMs).toISOString(),
        end_iso: new Date(bounds.endMs).toISOString(),
        events_count: eventsCount,
        plug_ins: plugIns,
        unplugs,
        live_poll_events: livePoll,
        hourly_buckets_count: hm?.bucketsCount ?? 0,
        avg_occupancy_pct: avgOcc,
        is_current: wk === currentWeekKey,
      });
    }

    // Sort newest week first
    weeks.sort((a, b) => b.start_ms - a.start_ms);

    const days: ChargingArchiveDaySummary[] = [];
    const allDayKeys = new Set<string>(this.dayMetaMap.keys());
    allDayKeys.add(todayDayKey);

    for (const dk of Array.from(allDayKeys)) {
      const bounds = parseDayKeyToBoundsMs(dk);
      if (!bounds) continue;
      const dm = this.dayMetaMap.get(dk);
      days.push({
        day_key: dk,
        week_key: dm?.weekKey || getAmsterdamIsoWeekKey(bounds.startMs + 12 * 3_600_000),
        label: bounds.label,
        start_ms: bounds.startMs,
        end_ms: bounds.endMs,
        events_count: dm?.eventsCount ?? 0,
        plug_ins: dm?.plugIns ?? 0,
        unplugs: dm?.unplugs ?? 0,
        is_today: dk === todayDayKey,
      });
    }
    days.sort((a, b) => b.start_ms - a.start_ms);

    const trackingStartMs = Date.parse(this.state.trackingSinceIso);
    const effectiveTrackingSince =
      earliestTs !== null && (!Number.isFinite(trackingStartMs) || earliestTs < trackingStartMs)
        ? new Date(earliestTs).toISOString()
        : this.state.trackingSinceIso;

    return {
      tracking_since: effectiveTrackingSince,
      earliest_event_iso: earliestTs !== null ? new Date(earliestTs).toISOString() : null,
      latest_event_iso: latestTs !== null ? new Date(latestTs).toISOString() : null,
      total_events_logged: totalEvents,
      total_plug_ins_logged: totalPlugIns,
      total_unplugs_logged: totalUnplugs,
      total_live_poll_events: totalLivePoll,
      total_hourly_buckets: Object.keys(this.state.hourly).length,
      weeks_count: weeks.length,
      days_count: days.length,
      weeks,
      days,
    };
  }

  /**
   * Ingests a fresh snapshot of GM1708 charging stations, tracking per-connector sessions,
   * elapsed occupancy durations, occupancy ratios, persistent weekly event logs, and hourly fleet trends.
   */
  public ingest(
    gm1708Features: Array<NdwGeoJsonFeature<NdwChargingProperties>>,
    nowMs = Date.now()
  ): void {
    if (gm1708Features.length === 0) return;

    const prevPollMs = this.state.lastPollAtMs;
    const rawDeltaMin = prevPollMs > 0 ? (nowMs - prevPollMs) / 60_000 : 0;
    const isGap = prevPollMs > 0 && rawDeltaMin > MAX_GAP_MINUTES;
    const stepMin =
      prevPollMs === 0 ? 2 : isGap ? 2 : Math.max(0.25, Math.min(MAX_GAP_MINUTES, rawDeltaMin));

    // Prevent double-ingesting identical timestamps within 15 seconds unless first boot
    if (prevPollMs > 0 && nowMs - prevPollMs < 15_000) {
      return;
    }

    this.state.observedPolls += 1;
    this.state.observedMinutes = round1(this.state.observedMinutes + stepMin);
    this.state.lastPollAtMs = nowMs;

    let fleetTotalOperational = 0;
    let fleetOccupied = 0;
    let fleetOutageLocations = 0;
    let pollPlugIns = 0;
    let pollUnplugs = 0;

    for (const feat of gm1708Features) {
      const p = feat.properties;
      const [lon, lat] = feat.geometry.coordinates;
      const total = Math.max(0, Number(p.total_connectors) || 0);
      const ooo = Math.max(0, Number(p.out_of_order_evses) || 0);
      const operational = Math.max(0, total - ooo);
      const occupied = computeOccupiedCount(p);
      const hasOutage = ooo > 0 || p.status === 'out_of_order';

      const canonicalCity = normalizeGm1708City(p.city, p.postal_code) || 'Steenwijkerland';
      const snapMeta = {
        address: p.address || p.name || 'Laadpaal',
        city: canonicalCity,
        operatorName: p.operator_name || 'Onbekende aanbieder',
        isFastCharger: Boolean(p.is_fast_charger),
        maxPowerKw: p.max_power_kw ?? null,
        lon,
        lat,
      };

      fleetTotalOperational += operational;
      fleetOccupied += occupied;
      if (hasOutage) fleetOutageLocations += 1;

      let st = this.state.stations[p.id];
      const isNewStation = !st;
      if (!st) {
        st = {
          id: p.id,
          isFast: Boolean(p.is_fast_charger),
          pollCount: 0,
          observedMinutes: 0,
          occupiedConnectorMinutes: 0,
          totalConnectorMinutes: 0,
          outageMinutes: 0,
          completedSessionsCount: 0,
          completedSessionMinutesSum: 0,
          recentSessionDurationsMin: [],
          activeSlots: {},
          lastOccupiedCount: occupied,
          lastPolledAtMs: 0,
        };
        this.state.stations[p.id] = st;
      }

      const prevOccupied = st.lastOccupiedCount;
      st.isFast = Boolean(p.is_fast_charger);
      st.pollCount += 1;
      st.observedMinutes = round1(st.observedMinutes + stepMin);
      st.occupiedConnectorMinutes = round1(st.occupiedConnectorMinutes + occupied * stepMin);
      st.totalConnectorMinutes = round1(st.totalConnectorMinutes + operational * stepMin);
      if (hasOutage) {
        st.outageMinutes = round1(st.outageMinutes + stepMin);
      }

      // Live state-transition event detection (pure live_poll diffs only — zero ocpi_status snapshot-bias,
      // zero ocpi_loc_ duplicates, zero backend heartbeat spikes, and skip unenriched snapshots where
      // out_of_order_evses would momentarily drop to 0)
      const ocpiReadyForDiff = p.ocpi_enriched !== false || total <= 1;
      if (!isNewStation && st.pollCount > 1 && !isGap && ocpiReadyForDiff && occupied !== prevOccupied) {
        const diff = occupied - prevOccupied;
        const evType: 'plug_in' | 'unplug' = diff > 0 ? 'plug_in' : 'unplug';
        const absDelta = Math.abs(diff);
        const minuteBucket = Math.floor(nowMs / 60_000);
        const dedupKey = `live|${p.id}|${evType}|${minuteBucket}`;
        const recorded = this.recordEvent({
          id: `ev_${p.id}_${nowMs}_${evType}`,
          dedupKey,
          tsMs: nowMs,
          stationId: p.id,
          type: evType,
          delta: absDelta,
          prevOccupied,
          newOccupied: occupied,
          totalConnectors: total,
          source: 'live_poll',
          ...snapMeta,
        });
        if (recorded) {
          if (evType === 'plug_in') pollPlugIns += absDelta;
          else pollUnplugs += absDelta;
        }
      }

      // If there was a server downtime gap, close stale active sessions at their lastSeenMs
      if (isGap) {
        for (const slotKey of Object.keys(st.activeSlots)) {
          const sess = st.activeSlots[slotKey];
          const durMin = (sess.lastSeenMs - sess.startedAtMs) / 60_000;
          if (durMin >= MIN_COMPLETED_SESSION_MIN && durMin <= MAX_REASONABLE_SESSION_MIN) {
            this.recordCompletedSession(st, durMin);
          }
          delete st.activeSlots[slotKey];
        }
      }

      const chargingEvses = Array.isArray(p.evses)
        ? p.evses.filter((ev) => String(ev.status || '').toUpperCase() === 'CHARGING')
        : [];
      const useEvseKeys = chargingEvses.length > 0 && chargingEvses.length === occupied;

      const currentSlotStarts = new Map<string, { startHintMs: number | null; seeded: boolean }>();
      if (useEvseKeys) {
        for (const ev of chargingEvses) {
          const key = ev.uid || ev.evse_id || 'evse';
          const hint =
            parseReasonableStartMs(ev.last_updated, nowMs) ??
            parseReasonableStartMs(p.last_updated, nowMs);
          currentSlotStarts.set(key, { startHintMs: hint, seeded: hint !== null });
        }
      } else {
        const locationHint = parseReasonableStartMs(p.last_updated, nowMs);
        const existingKeys = Object.keys(st.activeSlots).sort();
        for (let i = 0; i < occupied; i++) {
          const key = existingKeys[i] || `slot_${i + 1}`;
          currentSlotStarts.set(key, { startHintMs: locationHint, seeded: locationHint !== null });
        }
      }

      for (const existingKey of Object.keys(st.activeSlots)) {
        if (!currentSlotStarts.has(existingKey)) {
          const sess = st.activeSlots[existingKey];
          const durMin = (nowMs - sess.startedAtMs) / 60_000;
          if (durMin >= MIN_COMPLETED_SESSION_MIN && durMin <= MAX_REASONABLE_SESSION_MIN) {
            this.recordCompletedSession(st, durMin);
          }
          delete st.activeSlots[existingKey];
        }
      }

      for (const [slotKey, info] of currentSlotStarts.entries()) {
        const existing = st.activeSlots[slotKey];
        if (existing) {
          existing.lastSeenMs = nowMs;
          existing.isFast = Boolean(p.is_fast_charger);
          if ((nowMs - existing.startedAtMs) / 60_000 > MAX_REASONABLE_SESSION_MIN) {
            existing.startedAtMs = nowMs - MAX_REASONABLE_SESSION_MIN * 60_000;
          }
        } else {
          const canSeed = st.pollCount === 1 || isGap;
          const startedAtMs = canSeed && info.startHintMs ? info.startHintMs : nowMs;
          st.activeSlots[slotKey] = {
            slotKey,
            startedAtMs,
            lastSeenMs: nowMs,
            isFast: Boolean(p.is_fast_charger),
            seededFromOcpi: canSeed && info.startHintMs !== null,
          };
        }
      }

      st.lastOccupiedCount = occupied;
      st.lastPolledAtMs = nowMs;
    }

    // Record accumulating hourly OHLC + event trend bucket (kept up to 2 years!)
    const { key: hourKey, iso: hourIso } = formatHourKey(new Date(nowMs));
    const currentOccPct =
      fleetTotalOperational > 0 ? round1((fleetOccupied / fleetTotalOperational) * 100) : 0;

    let bucket = this.state.hourly[hourKey];
    if (!bucket) {
      bucket = {
        hourKey,
        hourIso,
        samples: 0,
        occupancyPctSum: 0,
        openOccupancyPct: currentOccPct,
        highOccupancyPct: currentOccPct,
        lowOccupancyPct: currentOccPct,
        closeOccupancyPct: currentOccPct,
        occupiedConnectorsSum: 0,
        outageLocationsSum: 0,
        plugIns: 0,
        unplugs: 0,
      };
      this.state.hourly[hourKey] = bucket;
    }
    if (typeof bucket.openOccupancyPct !== 'number') bucket.openOccupancyPct = currentOccPct;
    bucket.highOccupancyPct = Math.max(bucket.highOccupancyPct ?? currentOccPct, currentOccPct);
    bucket.lowOccupancyPct = Math.min(bucket.lowOccupancyPct ?? currentOccPct, currentOccPct);
    bucket.closeOccupancyPct = currentOccPct;
    bucket.samples += 1;
    bucket.occupancyPctSum += currentOccPct;
    bucket.occupiedConnectorsSum += fleetOccupied;
    bucket.outageLocationsSum += fleetOutageLocations;
    bucket.plugIns = (bucket.plugIns || 0) + pollPlugIns;
    bucket.unplugs = (bucket.unplugs || 0) + pollUnplugs;

    // Trim only beyond 2 full years of hourly history
    const hourKeys = Object.keys(this.state.hourly).sort();
    if (hourKeys.length > MAX_HOURLY_BUCKETS) {
      for (const oldKey of hourKeys.slice(0, hourKeys.length - MAX_HOURLY_BUCKETS)) {
        delete this.state.hourly[oldKey];
      }
    }

    this.dirty = true;
    this.saveToDisk();
  }

  private recordCompletedSession(st: PersistedStationStats, durationMin: number): void {
    const clamped = round1(
      Math.max(MIN_COMPLETED_SESSION_MIN, Math.min(MAX_REASONABLE_SESSION_MIN, durationMin))
    );
    st.completedSessionsCount += 1;
    st.completedSessionMinutesSum = round1(st.completedSessionMinutesSum + clamped);
    st.recentSessionDurationsMin.push(clamped);
    if (st.recentSessionDurationsMin.length > 60) {
      st.recentSessionDurationsMin.shift();
    }
  }

  public enrichFeatures(
    features: Array<NdwGeoJsonFeature<NdwChargingProperties>>,
    nowMs = Date.now()
  ): void {
    for (const feat of features) {
      const p = feat.properties;
      const occupied = computeOccupiedCount(p);
      p.occupied_connectors = occupied;
      if (!p.in_gm1708) continue;
      const st = this.state.stations[p.id];
      const total = Math.max(0, p.total_connectors || 0);
      const operational = Math.max(0, total - (p.out_of_order_evses || 0));
      const currentPct = operational > 0 ? round1((occupied / operational) * 100) : 0;

      if (!st) {
        p.occupancy_pct = currentPct;
        p.avg_session_min = null;
        p.active_session_min = null;
        p.sessions_count = occupied > 0 ? occupied : 0;
        continue;
      }

      const historicalPct =
        st.totalConnectorMinutes > 0
          ? round1((st.occupiedConnectorMinutes / st.totalConnectorMinutes) * 100)
          : currentPct;

      const activeDurations = Object.values(st.activeSlots)
        .map((s) => Math.max(1, (nowMs - s.startedAtMs) / 60_000))
        .filter((d) => d <= MAX_REASONABLE_SESSION_MIN);

      const activeAvg =
        activeDurations.length > 0
          ? round1(activeDurations.reduce((a, b) => a + b, 0) / activeDurations.length)
          : null;

      let avgSessionMin: number | null = null;
      const totalSessionCount = st.completedSessionsCount + activeDurations.length;
      if (totalSessionCount > 0) {
        const combinedSum =
          st.completedSessionMinutesSum + activeDurations.reduce((a, b) => a + b, 0);
        avgSessionMin = round1(combinedSum / totalSessionCount);
      }

      p.occupancy_pct = historicalPct;
      p.avg_session_min = avgSessionMin;
      p.active_session_min = activeAvg;
      p.sessions_count = totalSessionCount;
    }
  }

  public computeAnalytics(
    gm1708Features: Array<NdwGeoJsonFeature<NdwChargingProperties>>,
    nowMs = Date.now()
  ): ChargingAnalyticsResponse {
    const summaries: ChargingStationSummary[] = [];

    let totalConnectors = 0;
    let availableConnectors = 0;
    let occupiedConnectors = 0;
    let outOfOrderConnectors = 0;
    let locationsWithOutage = 0;
    let locationsFullyOutOfOrder = 0;
    let locationsPartialOutage = 0;
    let regularLocations = 0;
    let regularConnectors = 0;
    let fastLocations = 0;
    let fastConnectors = 0;

    let sumOccConnMin = 0;
    let sumTotalConnMin = 0;

    const allSessionDurations: number[] = [];
    const regularSessionDurations: number[] = [];
    const fastSessionDurations: number[] = [];
    let totalCompletedSessions = 0;
    let totalActiveSessions = 0;
    let longestActiveSessionMin: number | null = null;

    interface OpAgg {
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
      occConnMin: number;
      totalConnMin: number;
      prices: number[];
      sessionDurations: number[];
      sessionsCount: number;
    }
    const opMap = new Map<string, OpAgg>();

    for (const feat of gm1708Features) {
      const p = feat.properties;
      const [lon, lat] = feat.geometry.coordinates;
      const total = Math.max(0, Number(p.total_connectors) || 0);
      const avail = Math.max(0, Number(p.available_connectors) || 0);
      const ooo = Math.max(0, Number(p.out_of_order_evses) || 0);
      const operational = Math.max(0, total - ooo);
      const occupied = computeOccupiedCount(p);
      const hasOutage = ooo > 0 || p.status === 'out_of_order';
      const isFullOutage = p.status === 'out_of_order' || (total > 0 && ooo >= total);

      totalConnectors += total;
      availableConnectors += avail;
      occupiedConnectors += occupied;
      outOfOrderConnectors += ooo;
      if (hasOutage) {
        locationsWithOutage += 1;
        if (isFullOutage) locationsFullyOutOfOrder += 1;
        else locationsPartialOutage += 1;
      }

      if (p.is_fast_charger) {
        fastLocations += 1;
        fastConnectors += total;
      } else {
        regularLocations += 1;
        regularConnectors += total;
      }

      const st = this.state.stations[p.id];
      const currentOccPct = operational > 0 ? round1((occupied / operational) * 100) : 0;

      const stationOccMin = st ? st.occupiedConnectorMinutes : occupied * 2;
      const stationTotalMin = st ? st.totalConnectorMinutes : operational * 2;
      sumOccConnMin += stationOccMin;
      sumTotalConnMin += stationTotalMin;

      const occupancyPct =
        stationTotalMin > 0 ? round1((stationOccMin / stationTotalMin) * 100) : currentOccPct;

      const activeDurs: number[] = st
        ? Object.values(st.activeSlots)
            .map((s) => round1(Math.max(1, (nowMs - s.startedAtMs) / 60_000)))
            .filter((d) => d <= MAX_REASONABLE_SESSION_MIN)
        : [];

      const completedDurs: number[] = st ? st.recentSessionDurationsMin : [];
      const completedCount = st ? st.completedSessionsCount : 0;
      totalCompletedSessions += completedCount;
      totalActiveSessions += activeDurs.length;

      for (const d of activeDurs) {
        if (longestActiveSessionMin === null || d > longestActiveSessionMin) {
          longestActiveSessionMin = d;
        }
      }

      const combinedDurs = [...completedDurs, ...activeDurs];
      for (const d of combinedDurs) {
        allSessionDurations.push(d);
        if (p.is_fast_charger) fastSessionDurations.push(d);
        else regularSessionDurations.push(d);
      }

      const sessionsCount = completedCount + activeDurs.length;
      const activeSessionMin =
        activeDurs.length > 0
          ? round1(activeDurs.reduce((a, b) => a + b, 0) / activeDurs.length)
          : null;

      let avgSessionMin: number | null = null;
      if (sessionsCount > 0) {
        const sumDur =
          (st ? st.completedSessionMinutesSum : 0) + activeDurs.reduce((a, b) => a + b, 0);
        avgSessionMin = round1(sumDur / sessionsCount);
      }

      const summary: ChargingStationSummary = {
        id: p.id,
        name: p.name || p.address || 'Laadpaal',
        address: p.address || p.name || 'Onbekend adres',
        city: normalizeGm1708City(p.city, p.postal_code) || 'Steenwijkerland',
        postal_code: p.postal_code || '',
        operator_name: p.operator_name || 'Onbekende aanbieder',
        max_power_kw: p.max_power_kw,
        is_fast_charger: Boolean(p.is_fast_charger),
        total_connectors: total,
        available_connectors: avail,
        occupied_connectors: occupied,
        out_of_order_evses: ooo,
        has_outage: hasOutage,
        status: p.status,
        energy_eur_kwh: p.energy_eur_kwh,
        flat_eur: p.flat_eur,
        parking_eur_h: p.parking_eur_h,
        occupancy_pct: occupancyPct,
        current_occupancy_pct: currentOccPct,
        avg_session_min: avgSessionMin,
        active_session_min: activeSessionMin,
        sessions_count: sessionsCount,
        occupied_minutes_total: round1(stationOccMin),
        last_updated: p.last_updated,
        lon,
        lat,
      };
      summaries.push(summary);

      const opName = summary.operator_name;
      let op = opMap.get(opName);
      if (!op) {
        op = {
          operator_name: opName,
          locations_count: 0,
          connectors_count: 0,
          regular_locations_count: 0,
          fast_locations_count: 0,
          fast_connectors_count: 0,
          available_connectors: 0,
          occupied_connectors: 0,
          out_of_order_connectors: 0,
          locations_with_outage: 0,
          occConnMin: 0,
          totalConnMin: 0,
          prices: [],
          sessionDurations: [],
          sessionsCount: 0,
        };
        opMap.set(opName, op);
      }
      op.locations_count += 1;
      op.connectors_count += total;
      if (p.is_fast_charger) {
        op.fast_locations_count += 1;
        op.fast_connectors_count += total;
      } else {
        op.regular_locations_count += 1;
      }
      op.available_connectors += avail;
      op.occupied_connectors += occupied;
      op.out_of_order_connectors += ooo;
      if (hasOutage) op.locations_with_outage += 1;
      op.occConnMin += stationOccMin;
      op.totalConnMin += stationTotalMin;
      if (typeof p.energy_eur_kwh === 'number' && Number.isFinite(p.energy_eur_kwh)) {
        op.prices.push(p.energy_eur_kwh);
      }
      op.sessionDurations.push(...combinedDurs);
      op.sessionsCount += sessionsCount;
    }

    const withPrice = summaries.filter(
      (s) => typeof s.energy_eur_kwh === 'number' && Number.isFinite(s.energy_eur_kwh)
    );
    const byPriceAsc = [...withPrice].sort((a, b) => {
      const diff = (a.energy_eur_kwh ?? 999) - (b.energy_eur_kwh ?? 999);
      if (diff !== 0) return diff;
      return (a.flat_eur ?? 0) - (b.flat_eur ?? 0);
    });
    const byPriceDesc = [...withPrice].sort((a, b) => {
      const diff = (b.energy_eur_kwh ?? -1) - (a.energy_eur_kwh ?? -1);
      if (diff !== 0) return diff;
      return (b.flat_eur ?? 0) - (a.flat_eur ?? 0);
    });
    const fastWithPriceAsc = byPriceAsc.filter((s) => s.is_fast_charger);
    const fastWithPriceDesc = byPriceDesc.filter((s) => s.is_fast_charger);
    const priceValues = withPrice.map((s) => s.energy_eur_kwh as number);
    const avgEurKwh =
      priceValues.length > 0
        ? round2(priceValues.reduce((a, b) => a + b, 0) / priceValues.length)
        : null;
    const medianEurKwh =
      priceValues.length > 0
        ? (() => {
            const s = [...priceValues].sort((a, b) => a - b);
            const m = Math.floor(s.length / 2);
            return round2(s.length % 2 === 0 ? (s[m - 1] + s[m]) / 2 : s[m]);
          })()
        : null;

    const sortMostPopular = (a: ChargingStationSummary, b: ChargingStationSummary) => {
      if (b.occupancy_pct !== a.occupancy_pct) return b.occupancy_pct - a.occupancy_pct;
      if (b.occupied_minutes_total !== a.occupied_minutes_total) {
        return b.occupied_minutes_total - a.occupied_minutes_total;
      }
      if (b.occupied_connectors !== a.occupied_connectors) {
        return b.occupied_connectors - a.occupied_connectors;
      }
      const durDiff = (b.avg_session_min ?? 0) - (a.avg_session_min ?? 0);
      if (durDiff !== 0) return durDiff;
      return b.total_connectors - a.total_connectors;
    };

    const sortLeastPopular = (a: ChargingStationSummary, b: ChargingStationSummary) => {
      const aBroken = a.status === 'out_of_order' ? 1 : 0;
      const bBroken = b.status === 'out_of_order' ? 1 : 0;
      if (aBroken !== bBroken) return aBroken - bBroken;
      if (a.occupancy_pct !== b.occupancy_pct) return a.occupancy_pct - b.occupancy_pct;
      if (a.occupied_minutes_total !== b.occupied_minutes_total) {
        return a.occupied_minutes_total - b.occupied_minutes_total;
      }
      if (a.occupied_connectors !== b.occupied_connectors) {
        return a.occupied_connectors - b.occupied_connectors;
      }
      return b.total_connectors - a.total_connectors;
    };

    const regularStations = summaries.filter((s) => !s.is_fast_charger);
    const fastStations = summaries.filter((s) => s.is_fast_charger);

    const operatorRows: ChargingOperatorRanking[] = Array.from(opMap.values()).map((op) => {
      const operational = Math.max(0, op.connectors_count - op.out_of_order_connectors);
      const currentOccPct =
        operational > 0 ? round1((op.occupied_connectors / operational) * 100) : 0;
      const avgOccPct =
        op.totalConnMin > 0 ? round1((op.occConnMin / op.totalConnMin) * 100) : currentOccPct;
      const avgSess =
        op.sessionDurations.length > 0
          ? round1(op.sessionDurations.reduce((a, b) => a + b, 0) / op.sessionDurations.length)
          : null;
      const avgPrice =
        op.prices.length > 0
          ? round2(op.prices.reduce((a, b) => a + b, 0) / op.prices.length)
          : null;
      const minPrice = op.prices.length > 0 ? round2(Math.min(...op.prices)) : null;
      const maxPrice = op.prices.length > 0 ? round2(Math.max(...op.prices)) : null;

      const popularityScore = round1(
        op.occupied_connectors * 10 + op.sessionsCount * 4 + avgOccPct * 0.5 + op.occConnMin * 0.05
      );

      return {
        rank: 0,
        operator_name: op.operator_name,
        locations_count: op.locations_count,
        connectors_count: op.connectors_count,
        regular_locations_count: op.regular_locations_count,
        fast_locations_count: op.fast_locations_count,
        fast_connectors_count: op.fast_connectors_count,
        available_connectors: op.available_connectors,
        occupied_connectors: op.occupied_connectors,
        out_of_order_connectors: op.out_of_order_connectors,
        locations_with_outage: op.locations_with_outage,
        current_occupancy_pct: currentOccPct,
        avg_occupancy_pct: avgOccPct,
        avg_session_min: avgSess,
        avg_eur_kwh: avgPrice,
        min_eur_kwh: minPrice,
        max_eur_kwh: maxPrice,
        sessions_count: op.sessionsCount,
        popularity_score: popularityScore,
      };
    });

    operatorRows.sort((a, b) => {
      if (b.popularity_score !== a.popularity_score) return b.popularity_score - a.popularity_score;
      if (b.occupied_connectors !== a.occupied_connectors) {
        return b.occupied_connectors - a.occupied_connectors;
      }
      return b.connectors_count - a.connectors_count;
    });
    operatorRows.forEach((op, idx) => {
      op.rank = idx + 1;
    });

    const outages = summaries
      .filter((s) => s.has_outage)
      .sort((a, b) => {
        const aFull = a.status === 'out_of_order' ? 1 : 0;
        const bFull = b.status === 'out_of_order' ? 1 : 0;
        if (bFull !== aFull) return bFull - aFull;
        if (b.out_of_order_evses !== a.out_of_order_evses) {
          return b.out_of_order_evses - a.out_of_order_evses;
        }
        return a.address.localeCompare(b.address, 'nl');
      });

    const operationalTotal = Math.max(0, totalConnectors - outOfOrderConnectors);
    const currentFleetOccupancyPct =
      operationalTotal > 0 ? round1((occupiedConnectors / operationalTotal) * 100) : 0;
    const avgFleetOccupancyPct =
      sumTotalConnMin > 0 ? round1((sumOccConnMin / sumTotalConnMin) * 100) : currentFleetOccupancyPct;

    const hourlyTrend24h = this.buildHourlyTrendSeriesWindow(
      gm1708Features,
      Math.floor(nowMs / 3_600_000) * 3_600_000 - 23 * 3_600_000,
      nowMs,
      nowMs
    );
    const hourlyTrend7d = this.buildHourlyTrendSeriesWindow(
      gm1708Features,
      Math.floor(nowMs / 3_600_000) * 3_600_000 - 167 * 3_600_000,
      nowMs,
      nowMs
    );
    const archive = this.getArchiveSummary(nowMs);
    const timelineDay = this.computeTimeline(gm1708Features, { range: 'day' }, nowMs);

    const avgSessionMin =
      allSessionDurations.length > 0
        ? round1(allSessionDurations.reduce((a, b) => a + b, 0) / allSessionDurations.length)
        : null;
    const avgRegularSessionMin =
      regularSessionDurations.length > 0
        ? round1(
            regularSessionDurations.reduce((a, b) => a + b, 0) / regularSessionDurations.length
          )
        : null;
    const avgFastSessionMin =
      fastSessionDurations.length > 0
        ? round1(fastSessionDurations.reduce((a, b) => a + b, 0) / fastSessionDurations.length)
        : null;

    const measurementNote =
      totalCompletedSessions > 0
        ? `Gemeten uit ${totalCompletedSessions} afgeronde en ${totalActiveSessions} lopende laadsessies (NDW OCPI opbouwende monitoring).`
        : `Gebaseerd op ${totalActiveSessions} lopende laadsessies (starttijd uit NDW OCPI-statusupdates + live 2-minuten monitoring).`;

    return {
      municipality: 'GM1708',
      generated_at: new Date(nowMs).toISOString(),
      tracking_since: archive.tracking_since,
      observed_polls: this.state.observedPolls,
      observed_minutes: this.state.observedMinutes,
      totals: {
        total_locations: summaries.length,
        total_connectors: totalConnectors,
        available_connectors: availableConnectors,
        occupied_connectors: occupiedConnectors,
        out_of_order_connectors: outOfOrderConnectors,
        locations_with_outage: locationsWithOutage,
        locations_fully_out_of_order: locationsFullyOutOfOrder,
        locations_partial_outage: locationsPartialOutage,
        regular_locations: regularLocations,
        regular_connectors: regularConnectors,
        fast_locations: fastLocations,
        fast_connectors: fastConnectors,
        current_occupancy_pct: currentFleetOccupancyPct,
        avg_occupancy_pct: avgFleetOccupancyPct,
      },
      occupancy_duration: {
        avg_session_min: avgSessionMin,
        median_session_min: median(allSessionDurations),
        avg_regular_session_min: avgRegularSessionMin,
        avg_fast_session_min: avgFastSessionMin,
        completed_sessions_count: totalCompletedSessions,
        active_sessions_count: totalActiveSessions,
        longest_active_session_min: longestActiveSessionMin,
        measurement_note: measurementNote,
      },
      tariffs: {
        stations_with_tariff: withPrice.length,
        avg_eur_kwh: avgEurKwh,
        median_eur_kwh: medianEurKwh,
        cheapest: byPriceAsc[0] || null,
        most_expensive: byPriceDesc[0] || null,
        cheapest_fast: fastWithPriceAsc[0] || null,
        most_expensive_fast: fastWithPriceDesc[0] || null,
        all_by_price: byPriceAsc,
      },
      rankings: {
        top10_popular_regular: [...regularStations].sort(sortMostPopular).slice(0, 10),
        top10_least_popular_regular: [...regularStations].sort(sortLeastPopular).slice(0, 10),
        top10_popular_fast: [...fastStations].sort(sortMostPopular).slice(0, 10),
        top10_least_popular_fast: [...fastStations].sort(sortLeastPopular).slice(0, 10),
        top10_popular_all: [...summaries].sort(sortMostPopular).slice(0, 10),
        top10_least_popular_all: [...summaries].sort(sortLeastPopular).slice(0, 10),
      },
      operators: operatorRows,
      outages,
      hourly_trend: hourlyTrend24h,
      hourly_trend_7d: hourlyTrend7d,
      peaks_24h: timelineDay.peaks,
      archive,
    };
  }

  /**
   * Builds a continuous hourly OHLC + event-volume series for any historical or live [startMs, endMs] window.
   */
  public buildHourlyTrendSeriesWindow(
    gm1708Features: Array<NdwGeoJsonFeature<NdwChargingProperties>>,
    windowStartMs: number,
    windowEndMs: number,
    nowMs = Date.now()
  ): ChargingHourlyTrendPoint[] {
    const hourMs = 3_600_000;
    const firstHourStart = Math.floor(windowStartMs / hourMs) * hourMs;
    const clampedEnd = Math.min(windowEndMs, nowMs);
    const lastHourStart = Math.floor(Math.max(firstHourStart, clampedEnd) / hourMs) * hourMs;
    const hoursCount = Math.min(
      24 * 365,
      Math.max(1, Math.floor((lastHourStart - firstHourStart) / hourMs) + 1)
    );

    let fleetOperational = 0;
    let fleetOccupiedNow = 0;
    let fleetOutageLocationsNow = 0;
    const validIds = new Set<string>();
    for (const f of gm1708Features) {
      const p = f.properties;
      validIds.add(p.id);
      const total = Math.max(0, Number(p.total_connectors) || 0);
      const ooo = Math.max(0, Number(p.out_of_order_evses) || 0);
      fleetOperational += Math.max(0, total - ooo);
      fleetOccupiedNow += computeOccupiedCount(p);
      if (ooo > 0 || p.status === 'out_of_order') fleetOutageLocationsNow += 1;
    }

    // Load events from firstHourStart up to nowMs so backward reconstruction anchors cleanly even for past weeks
    const eventsToNow = this.getEventsInRange(firstHourStart, nowMs + 60_000);
    const eventsByHour = new Map<string, { plugIns: number; unplugs: number; netDelta: number }>();
    let netDeltaAfterWindow = 0;

    for (const ev of eventsToNow) {
      if (validIds.size > 0 && !validIds.has(ev.stationId)) continue;
      const signed = ev.type === 'plug_in' ? ev.delta : -ev.delta;
      if (ev.tsMs > lastHourStart + hourMs - 1) {
        netDeltaAfterWindow += signed;
        continue;
      }
      const { key } = formatHourKey(new Date(ev.tsMs));
      let entry = eventsByHour.get(key);
      if (!entry) {
        entry = { plugIns: 0, unplugs: 0, netDelta: 0 };
        eventsByHour.set(key, entry);
      }
      if (ev.type === 'plug_in') {
        entry.plugIns += ev.delta;
        entry.netDelta += ev.delta;
      } else {
        entry.unplugs += ev.delta;
        entry.netDelta -= ev.delta;
      }
    }

    const hourTimestamps: number[] = [];
    for (let i = 0; i < hoursCount; i++) {
      hourTimestamps.push(firstHourStart + i * hourMs);
    }

    // Anchor end occupancy from the last recorded live bucket if window is historical, otherwise walk back from live
    const lastBucketKey = formatHourKey(new Date(lastHourStart)).key;
    const lastPolled = this.state.hourly[lastBucketKey];
    let runningClose =
      lastPolled && lastPolled.samples > 0
        ? Math.round(lastPolled.occupiedConnectorsSum / lastPolled.samples)
        : Math.max(0, Math.min(fleetOperational, fleetOccupiedNow - netDeltaAfterWindow));

    const reconstructedClose = new Array<number>(hoursCount).fill(runningClose);
    const reconstructedOpen = new Array<number>(hoursCount).fill(runningClose);

    for (let i = hoursCount - 1; i >= 0; i--) {
      const { key } = formatHourKey(new Date(hourTimestamps[i]));
      const polled = this.state.hourly[key];
      if (polled && polled.samples > 0) {
        const polledAvg = Math.round(polled.occupiedConnectorsSum / polled.samples);
        reconstructedClose[i] = polledAvg;
        reconstructedOpen[i] = polledAvg;
        runningClose = polledAvg;
        continue;
      }
      const evStats = eventsByHour.get(key);
      const net = evStats ? evStats.netDelta : 0;
      const openVal = Math.max(0, Math.min(fleetOperational, runningClose - net));
      reconstructedClose[i] = runningClose;
      reconstructedOpen[i] = openVal;
      runningClose = openVal;
    }

    const points: ChargingHourlyTrendPoint[] = [];
    for (let i = 0; i < hoursCount; i++) {
      const ts = hourTimestamps[i];
      const { key, iso } = formatHourKey(new Date(ts));
      const polled = this.state.hourly[key];
      const evStats = eventsByHour.get(key);
      const plugIns = Math.max(evStats?.plugIns ?? 0, polled?.plugIns ?? 0);
      const unplugs = Math.max(evStats?.unplugs ?? 0, polled?.unplugs ?? 0);

      if (polled && polled.samples > 0) {
        const avgPct = round1(polled.occupancyPctSum / polled.samples);
        const openPct = round1(polled.openOccupancyPct ?? avgPct);
        const closePct = round1(polled.closeOccupancyPct ?? avgPct);
        const highPct = round1(
          Math.max(polled.highOccupancyPct ?? avgPct, openPct, closePct, avgPct)
        );
        const lowPct = round1(
          Math.min(polled.lowOccupancyPct ?? avgPct, openPct, closePct, avgPct)
        );

        points.push({
          hour_iso: iso,
          ts_ms: ts,
          label: formatNlHourLabel(ts),
          day_label: formatNlDayLabel(ts),
          samples: polled.samples,
          avg_occupancy_pct: avgPct,
          open_occupancy_pct: openPct,
          high_occupancy_pct: highPct,
          low_occupancy_pct: lowPct,
          close_occupancy_pct: closePct,
          avg_occupied_connectors: round1(polled.occupiedConnectorsSum / polled.samples),
          avg_outage_locations: round1(polled.outageLocationsSum / polled.samples),
          plug_ins: plugIns,
          unplugs,
          source: 'live_poll',
        });
      } else {
        const openOcc = reconstructedOpen[i];
        const closeOcc = reconstructedClose[i];
        const avgOcc = (openOcc + closeOcc) / 2;
        const openPct = fleetOperational > 0 ? round1((openOcc / fleetOperational) * 100) : 0;
        const closePct = fleetOperational > 0 ? round1((closeOcc / fleetOperational) * 100) : 0;
        const avgPct = fleetOperational > 0 ? round1((avgOcc / fleetOperational) * 100) : 0;
        const peakOcc = Math.min(
          fleetOperational,
          Math.max(openOcc, closeOcc) + Math.min(plugIns, 3)
        );
        const troughOcc = Math.max(0, Math.min(openOcc, closeOcc) - Math.min(unplugs, 3));
        const highPct = fleetOperational > 0 ? round1((peakOcc / fleetOperational) * 100) : avgPct;
        const lowPct = fleetOperational > 0 ? round1((troughOcc / fleetOperational) * 100) : avgPct;

        points.push({
          hour_iso: iso,
          ts_ms: ts,
          label: formatNlHourLabel(ts),
          day_label: formatNlDayLabel(ts),
          samples: 0,
          avg_occupancy_pct: avgPct,
          open_occupancy_pct: openPct,
          high_occupancy_pct: Math.max(highPct, openPct, closePct),
          low_occupancy_pct: Math.min(lowPct, openPct, closePct),
          close_occupancy_pct: closePct,
          avg_occupied_connectors: round1(avgOcc),
          avg_outage_locations: fleetOutageLocationsNow,
          plug_ins: plugIns,
          unplugs,
          source: 'reconstructed',
        });
      }
    }

    return points;
  }

  public getHourlyArchive(
    gm1708Features: Array<NdwGeoJsonFeature<NdwChargingProperties>>,
    options: HourlyArchiveQueryOptions,
    nowMs = Date.now()
  ): ChargingHourlyArchiveResponse {
    const hourMs = 3_600_000;
    const currentHourStart = Math.floor(nowMs / hourMs) * hourMs;

    if (options.mode === 'week' && options.weekKey && ISO_WEEK_RE.test(options.weekKey)) {
      const bounds = parseIsoWeekKeyToBoundsMs(options.weekKey);
      if (bounds) {
        const endMs = Math.min(bounds.endMs - 1, nowMs);
        const startMs = Math.min(bounds.startMs, endMs);
        return {
          municipality: 'GM1708',
          mode: 'week',
          week_key: bounds.weekKey,
          period_label: bounds.label,
          generated_at: new Date(nowMs).toISOString(),
          points: this.buildHourlyTrendSeriesWindow(gm1708Features, startMs, endMs, nowMs),
        };
      }
    }

    if (options.mode === 'all') {
      const archive = this.getArchiveSummary(nowMs);
      const hourlyKeys = Object.keys(this.state.hourly).sort();
      const firstHourlyMs =
        hourlyKeys.length > 0 ? Date.parse(this.state.hourly[hourlyKeys[0]].hourIso) : NaN;
      const earliestEventMs = archive.earliest_event_iso ? Date.parse(archive.earliest_event_iso) : NaN;
      const candidates = [firstHourlyMs, earliestEventMs].filter((v) => Number.isFinite(v));
      const startMs =
        candidates.length > 0 ? Math.min(...candidates) : currentHourStart - 167 * hourMs;
      return {
        municipality: 'GM1708',
        mode: 'all',
        week_key: null,
        period_label: `Alle opgenomen historie (sinds ${formatNlDayLabel(startMs)})`,
        generated_at: new Date(nowMs).toISOString(),
        points: this.buildHourlyTrendSeriesWindow(gm1708Features, startMs, nowMs, nowMs),
      };
    }

    if (options.mode === '7d') {
      return {
        municipality: 'GM1708',
        mode: '7d',
        week_key: null,
        period_label: 'Afgelopen 7 dagen',
        generated_at: new Date(nowMs).toISOString(),
        points: this.buildHourlyTrendSeriesWindow(
          gm1708Features,
          currentHourStart - 167 * hourMs,
          nowMs,
          nowMs
        ),
      };
    }

    return {
      municipality: 'GM1708',
      mode: '24h',
      week_key: null,
      period_label: 'Afgelopen 24 uur',
      generated_at: new Date(nowMs).toISOString(),
      points: this.buildHourlyTrendSeriesWindow(
        gm1708Features,
        currentHourStart - 23 * hourMs,
        nowMs,
        nowMs
      ),
    };
  }

  /**
   * Computes a playable Day (24h or specific calendar day) or Week (7d or specific historical ISO week)
   * timeline for GM1708 charging stations from the persistent multi-week log archive.
   */
  public computeTimeline(
    gm1708Features: Array<NdwGeoJsonFeature<NdwChargingProperties>>,
    options: TimelineQueryOptions | ChargingTimelineRange,
    nowMs = Date.now()
  ): ChargingTimelineResponse {
    const opts: TimelineQueryOptions =
      typeof options === 'string' ? { range: options } : options;

    let effectiveRange: ChargingTimelineRange = opts.range === 'week' ? 'week' : 'day';
    let selectedWeek: string | null = null;
    let selectedDay: string | null = null;
    let windowStartMs: number;
    let windowEndMs: number;
    let periodLabel: string;

    const weekBounds =
      opts.weekKey && ISO_WEEK_RE.test(opts.weekKey)
        ? parseIsoWeekKeyToBoundsMs(opts.weekKey)
        : null;
    const dayBounds =
      opts.dayKey && ISO_DAY_RE.test(opts.dayKey) ? parseDayKeyToBoundsMs(opts.dayKey) : null;

    if (effectiveRange === 'week' && weekBounds) {
      selectedWeek = weekBounds.weekKey;
      windowStartMs = weekBounds.startMs;
      windowEndMs = Math.min(weekBounds.endMs, nowMs);
      if (windowEndMs <= windowStartMs) {
        windowEndMs = weekBounds.endMs;
      }
      periodLabel = weekBounds.label;
    } else if (effectiveRange === 'day' && dayBounds) {
      selectedDay = dayBounds.dayKey;
      windowStartMs = dayBounds.startMs;
      windowEndMs = Math.min(dayBounds.endMs, nowMs);
      if (windowEndMs <= windowStartMs) {
        windowEndMs = dayBounds.endMs;
      }
      periodLabel = dayBounds.label;
    } else {
      const windowDurationMs = effectiveRange === 'week' ? 7 * 24 * 3_600_000 : 24 * 3_600_000;
      windowEndMs = nowMs;
      windowStartMs = windowEndMs - windowDurationMs;
      periodLabel = effectiveRange === 'week' ? 'Afgelopen 7 dagen (live)' : 'Afgelopen 24 uur (live)';
    }

    const stationMeta = new Map<
      string,
      {
        feature: NdwGeoJsonFeature<NdwChargingProperties>;
        total: number;
        operational: number;
        liveOccupied: number;
      }
    >();

    let totalConnectors = 0;
    let totalOperational = 0;

    for (const feat of gm1708Features) {
      const p = feat.properties;
      const total = Math.max(0, Number(p.total_connectors) || 0);
      const ooo = Math.max(0, Number(p.out_of_order_evses) || 0);
      const operational = Math.max(0, total - ooo);
      const liveOccupied = computeOccupiedCount(p);
      totalConnectors += total;
      totalOperational += operational;
      stationMeta.set(p.id, { feature: feat, total, operational, liveOccupied });
    }

    // Load all archived events from windowStartMs through nowMs so historical baseline reconstruction is accurate
    const eventsFromStartToNow = this.getEventsInRange(windowStartMs, Math.max(windowEndMs, nowMs));

    const windowEventsByStation = new Map<string, PersistedChargingEvent[]>();
    const postWindowEventsByStation = new Map<string, PersistedChargingEvent[]>();

    for (const ev of eventsFromStartToNow) {
      if (!stationMeta.has(ev.stationId)) continue;
      if (ev.tsMs <= windowEndMs) {
        let arr = windowEventsByStation.get(ev.stationId);
        if (!arr) {
          arr = [];
          windowEventsByStation.set(ev.stationId, arr);
        }
        arr.push(ev);
      } else {
        let arr = postWindowEventsByStation.get(ev.stationId);
        if (!arr) {
          arr = [];
          postWindowEventsByStation.set(ev.stationId, arr);
        }
        arr.push(ev);
      }
    }

    const baselineOccupied: Record<string, number> = {};
    const consistentEvents: ChargingOccupancyEvent[] = [];

    for (const [stationId, meta] of stationMeta.entries()) {
      const stEvents = windowEventsByStation.get(stationId) || [];
      const postEvents = postWindowEventsByStation.get(stationId) || [];
      const maxCap = Math.max(1, meta.operational || meta.total);

      // Determine exact occupancy at windowEndMs & windowStartMs:
      // Prefer postEvents[0].prevOccupied (unaffected by later downtime gaps) or recorded ground-truth
      // stEvents bounds when an unlogged downtime gap separates this historical window from later polls.
      let occAtEnd = meta.liveOccupied;
      const postGapMs =
        postEvents.length > 0 ? postEvents[0].tsMs - windowEndMs : nowMs - windowEndMs;
      if (postEvents.length > 0 && Number.isFinite(postEvents[0].prevOccupied)) {
        occAtEnd = Math.max(0, Math.min(maxCap, postEvents[0].prevOccupied));
      }

      if (stEvents.length === 0) {
        baselineOccupied[stationId] = occAtEnd;
        continue;
      }

      // Walk backwards across window events to reach windowStartMs
      let occBack = occAtEnd;
      for (let i = stEvents.length - 1; i >= 0; i--) {
        const ev = stEvents[i];
        if (ev.type === 'plug_in') {
          occBack = Math.max(0, occBack - ev.delta);
        } else {
          occBack = Math.min(maxCap, occBack + ev.delta);
        }
      }

      // If this historical window had a downtime gap afterwards (so post-window anchor drifted from
      // the logged end state), anchor cleanly to the logged ground-truth chain start.
      const lastInWindow = stEvents[stEvents.length - 1];
      const firstInWindow = stEvents[0];
      if (
        postGapMs > 2 * 3_600_000 &&
        Number.isFinite(firstInWindow.prevOccupied) &&
        Number.isFinite(lastInWindow.newOccupied) &&
        occAtEnd !== Math.max(0, Math.min(maxCap, lastInWindow.newOccupied))
      ) {
        occBack = Math.max(0, Math.min(maxCap, firstInWindow.prevOccupied));
      }
      baselineOccupied[stationId] = occBack;

      let occFwd = occBack;
      const p = meta.feature.properties;
      const [lon, lat] = meta.feature.geometry.coordinates;

      for (const ev of stEvents) {
        const prev = occFwd;
        let next = prev;
        if (ev.type === 'plug_in') {
          next = Math.min(maxCap, prev + ev.delta);
          if (next === prev && maxCap > 0) {
            next = maxCap;
          }
        } else {
          next = Math.max(0, prev - ev.delta);
        }
        const effectivePrev =
          ev.type === 'plug_in' && prev === next && next > 0
            ? next - 1
            : ev.type === 'unplug' && prev === next && next < maxCap
              ? next + 1
              : prev;
        occFwd = next;

        consistentEvents.push({
          id: ev.id,
          ts_ms: ev.tsMs,
          ts_iso: new Date(ev.tsMs).toISOString(),
          station_id: stationId,
          address: ev.address || p.address || p.name || 'Laadpaal',
          city: resolveCanonicalEventCity(ev.city, p.city, p.postal_code),
          operator_name: ev.operatorName || p.operator_name || 'Onbekende aanbieder',
          is_fast_charger:
            typeof ev.isFastCharger === 'boolean' ? ev.isFastCharger : Boolean(p.is_fast_charger),
          max_power_kw: ev.maxPowerKw !== undefined ? ev.maxPowerKw : p.max_power_kw,
          type: ev.type,
          delta: ev.delta,
          prev_occupied: effectivePrev,
          new_occupied: next,
          total_connectors: meta.total,
          lon: typeof ev.lon === 'number' ? ev.lon : lon,
          lat: typeof ev.lat === 'number' ? ev.lat : lat,
          source: ev.source,
        });
      }
    }

    consistentEvents.sort((a, b) => a.ts_ms - b.ts_ms);

    let totalPlugIns = 0;
    let totalUnplugs = 0;
    let livePollEvents = 0;
    let ocpiStatusEvents = 0;

    const hourlyProfile = Array.from({ length: 24 }, (_, h) => ({
      hour: h,
      label: `${String(h).padStart(2, '0')}:00`,
      plug_ins: 0,
      unplugs: 0,
    }));

    for (const ev of consistentEvents) {
      if (ev.type === 'plug_in') totalPlugIns += ev.delta;
      else totalUnplugs += ev.delta;
      if (ev.source === 'live_poll') livePollEvents += 1;
      else ocpiStatusEvents += 1;

      const amsHour = getAmsterdamHour(ev.ts_ms);
      if (ev.type === 'plug_in') hourlyProfile[amsHour].plug_ins += ev.delta;
      else hourlyProfile[amsHour].unplugs += ev.delta;
    }

    const bucketSizeMs = effectiveRange === 'week' ? 3 * 3_600_000 : 3_600_000;
    const spanMs = Math.max(bucketSizeMs, windowEndMs - windowStartMs);
    const bucketCount = Math.max(1, Math.min(56, Math.ceil(spanMs / bucketSizeMs)));
    const buckets: ChargingTimelineBucket[] = [];

    let runningFleetOcc = Object.values(baselineOccupied).reduce((a, b) => a + b, 0);
    let evIdx = 0;

    for (let i = 0; i < bucketCount; i++) {
      const bStart = windowStartMs + i * bucketSizeMs;
      const bEnd = i === bucketCount - 1 ? windowEndMs : Math.min(windowEndMs, bStart + bucketSizeMs);
      let bPlugIns = 0;
      let bUnplugs = 0;

      while (evIdx < consistentEvents.length && consistentEvents[evIdx].ts_ms <= bEnd) {
        const ev = consistentEvents[evIdx];
        const deltaOcc = ev.new_occupied - ev.prev_occupied;
        runningFleetOcc = Math.max(0, Math.min(totalOperational, runningFleetOcc + deltaOcc));
        if (ev.type === 'plug_in') bPlugIns += ev.delta;
        else bUnplugs += ev.delta;
        evIdx += 1;
      }

      // If we have real recorded hourly poll buckets inside [bStart, bEnd], use their real measured occupancy!
      let polledOccSum = 0;
      let polledSamples = 0;
      for (let hTs = Math.floor(bStart / 3_600_000) * 3_600_000; hTs < bEnd; hTs += 3_600_000) {
        const hKey = formatHourKey(new Date(hTs)).key;
        const hb = this.state.hourly[hKey];
        if (hb && hb.samples > 0) {
          polledOccSum += hb.occupiedConnectorsSum;
          polledSamples += hb.samples;
        }
      }
      const displayOcc =
        polledSamples > 0 ? Math.round(polledOccSum / polledSamples) : runningFleetOcc;
      const occPct = totalOperational > 0 ? round1((displayOcc / totalOperational) * 100) : 0;

      const startTime = formatNlHourLabel(bStart);
      const endTime = formatNlHourLabel(bEnd);
      const dayLabel = formatNlDayLabel(bStart);

      buckets.push({
        bucket_start_ms: bStart,
        bucket_end_ms: bEnd,
        label:
          effectiveRange === 'week'
            ? `${dayLabel} ${startTime}–${endTime}`
            : `${startTime}–${endTime}`,
        short_label:
          effectiveRange === 'week' ? `${dayLabel.slice(0, 2)} ${startTime.slice(0, 2)}u` : startTime,
        plug_ins: bPlugIns,
        unplugs: bUnplugs,
        occupancy_pct: occPct,
        occupied_connectors: displayOcc,
        total_operational: totalOperational,
      });
    }

    let peakPlugIn: ChargingTimelinePeak | null = null;
    let peakUnplug: ChargingTimelinePeak | null = null;
    let peakOccupancy: ChargingTimelinePeak | null = null;

    for (const b of buckets) {
      if (b.plug_ins > 0 && (!peakPlugIn || b.plug_ins > peakPlugIn.count)) {
        peakPlugIn = {
          bucket_start_ms: b.bucket_start_ms,
          bucket_end_ms: b.bucket_end_ms,
          label: b.label,
          count: b.plug_ins,
          occupancy_pct: b.occupancy_pct,
          occupied_connectors: b.occupied_connectors,
        };
      }
      if (b.unplugs > 0 && (!peakUnplug || b.unplugs > peakUnplug.count)) {
        peakUnplug = {
          bucket_start_ms: b.bucket_start_ms,
          bucket_end_ms: b.bucket_end_ms,
          label: b.label,
          count: b.unplugs,
          occupancy_pct: b.occupancy_pct,
          occupied_connectors: b.occupied_connectors,
        };
      }
      if (!peakOccupancy || b.occupancy_pct > peakOccupancy.occupancy_pct) {
        peakOccupancy = {
          bucket_start_ms: b.bucket_start_ms,
          bucket_end_ms: b.bucket_end_ms,
          label: b.label,
          count: b.occupied_connectors,
          occupancy_pct: b.occupancy_pct,
          occupied_connectors: b.occupied_connectors,
        };
      }
    }

    return {
      municipality: 'GM1708',
      range: effectiveRange,
      selected_week: selectedWeek,
      selected_day: selectedDay,
      period_label: periodLabel,
      generated_at: new Date(nowMs).toISOString(),
      window_start_ms: windowStartMs,
      window_end_ms: windowEndMs,
      total_locations: gm1708Features.length,
      total_connectors: totalConnectors,
      total_operational_connectors: totalOperational,
      total_plug_ins: totalPlugIns,
      total_unplugs: totalUnplugs,
      live_poll_events: livePollEvents,
      ocpi_status_events: ocpiStatusEvents,
      baseline_occupied: baselineOccupied,
      events: consistentEvents,
      buckets,
      peaks: {
        peak_plug_in: peakPlugIn,
        peak_unplug: peakUnplug,
        peak_occupancy: peakOccupancy,
        hourly_profile: hourlyProfile,
      },
      archive: this.getArchiveSummary(nowMs),
    };
  }

  private resolveExportWindow(
    filters: ChargingExportFilters,
    nowMs: number
  ): { startMs: number; endMs: number; periodSlug: string; periodLabel: string } {
    const period = filters.period || 'all';

    if (period === 'week' && filters.week && ISO_WEEK_RE.test(filters.week)) {
      const wb = parseIsoWeekKeyToBoundsMs(filters.week);
      if (wb) {
        return {
          startMs: wb.startMs,
          endMs: Math.min(wb.endMs, nowMs),
          periodSlug: wb.weekKey.toLowerCase(),
          periodLabel: wb.label,
        };
      }
    }

    if (period === 'day' && filters.day && ISO_DAY_RE.test(filters.day)) {
      const db = parseDayKeyToBoundsMs(filters.day);
      if (db) {
        return {
          startMs: db.startMs,
          endMs: Math.min(db.endMs, nowMs),
          periodSlug: db.dayKey,
          periodLabel: db.label,
        };
      }
    }

    if (period === '24h') {
      return {
        startMs: nowMs - 24 * 3_600_000,
        endMs: nowMs,
        periodSlug: '24u',
        periodLabel: 'Afgelopen 24 uur',
      };
    }

    if (period === '7d' || period === 'week') {
      return {
        startMs: nowMs - 7 * 24 * 3_600_000,
        endMs: nowMs,
        periodSlug: '7d',
        periodLabel: 'Afgelopen 7 dagen',
      };
    }

    if (period === 'day') {
      return {
        startMs: nowMs - 24 * 3_600_000,
        endMs: nowMs,
        periodSlug: '24u',
        periodLabel: 'Afgelopen 24 uur',
      };
    }

    if (period === 'range') {
      const fromBounds =
        filters.from && ISO_DAY_RE.test(filters.from) ? parseDayKeyToBoundsMs(filters.from) : null;
      const toBounds =
        filters.to && ISO_DAY_RE.test(filters.to) ? parseDayKeyToBoundsMs(filters.to) : null;
      const startMs = fromBounds ? fromBounds.startMs : 0;
      const endMs = toBounds ? Math.min(toBounds.endMs, nowMs) : nowMs;
      const slug = `${fromBounds ? fromBounds.dayKey : 'start'}_tot_${toBounds ? toBounds.dayKey : new Date(nowMs).toISOString().slice(0, 10)}`;
      return {
        startMs,
        endMs: Math.max(startMs, endMs),
        periodSlug: slug,
        periodLabel: `${fromBounds ? fromBounds.dayKey : 'start'} t/m ${toBounds ? toBounds.dayKey : 'nu'}`,
      };
    }

    return {
      startMs: 0,
      endMs: nowMs,
      periodSlug: 'compleet',
      periodLabel: 'Complete opgenomen logging',
    };
  }

  private getFilteredEventsForExport(
    gm1708Features: Array<NdwGeoJsonFeature<NdwChargingProperties>>,
    filters: ChargingExportFilters,
    startMs: number,
    endMs: number
  ): ChargingOccupancyEvent[] {
    const featureById = new Map<string, NdwGeoJsonFeature<NdwChargingProperties>>();
    for (const f of gm1708Features) {
      featureById.set(f.properties.id, f);
    }

    const rawEvents = this.getEventsInRange(startMs, endMs);
    const opFilterLower = filters.operator ? filters.operator.trim().toLowerCase() : null;
    const cityFilterLower = filters.city
      ? normalizeGm1708City(filters.city).toLowerCase() || filters.city.trim().toLowerCase()
      : null;
    const powerFilter = filters.power || 'all';
    const eventTypeFilter = filters.eventType || 'all';
    const sourceFilter = filters.source || 'all';

    const result: ChargingOccupancyEvent[] = [];
    for (const ev of rawEvents) {
      if (!isCleanLivePollEvent(ev)) continue;
      if (eventTypeFilter !== 'all' && ev.type !== eventTypeFilter) continue;
      if (sourceFilter !== 'all' && ev.source !== sourceFilter) continue;

      const feat = featureById.get(ev.stationId);
      const p = feat?.properties;

      const address = ev.address || p?.address || p?.name || 'Laadpaal';
      const city = resolveCanonicalEventCity(ev.city, p?.city, p?.postal_code);
      const operatorName = ev.operatorName || p?.operator_name || 'Onbekende aanbieder';
      const isFast =
        typeof ev.isFastCharger === 'boolean' ? ev.isFastCharger : Boolean(p?.is_fast_charger);
      const maxPowerKw = ev.maxPowerKw !== undefined ? ev.maxPowerKw : (p?.max_power_kw ?? null);
      const lon = typeof ev.lon === 'number' ? ev.lon : (feat?.geometry.coordinates[0] ?? 0);
      const lat = typeof ev.lat === 'number' ? ev.lat : (feat?.geometry.coordinates[1] ?? 0);

      if (powerFilter === 'fast' && !isFast) continue;
      if (powerFilter === 'regular' && isFast) continue;
      if (opFilterLower && operatorName.toLowerCase() !== opFilterLower) continue;
      if (cityFilterLower && city.toLowerCase() !== cityFilterLower) continue;

      result.push({
        id: ev.id,
        ts_ms: ev.tsMs,
        ts_iso: new Date(ev.tsMs).toISOString(),
        station_id: ev.stationId,
        address,
        city,
        operator_name: operatorName,
        is_fast_charger: isFast,
        max_power_kw: maxPowerKw,
        type: ev.type,
        delta: ev.delta,
        prev_occupied: ev.prevOccupied,
        new_occupied: ev.newOccupied,
        total_connectors: ev.totalConnectors || p?.total_connectors || 0,
        lon,
        lat,
        source: ev.source,
      });
    }

    return result;
  }

  private getFilteredHourlyLogForExport(startMs: number, endMs: number): Array<{
    hour_iso: string;
    ts_ms: number;
    week_key: string;
    day_key: string;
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
  }> {
    const rows: Array<{
      hour_iso: string;
      ts_ms: number;
      week_key: string;
      day_key: string;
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
    }> = [];

    const sortedKeys = Object.keys(this.state.hourly).sort();
    for (const k of sortedKeys) {
      const b = this.state.hourly[k];
      const ts = Date.parse(b.hourIso);
      if (!Number.isFinite(ts)) continue;
      if (ts < startMs || ts > endMs) continue;
      if (b.samples <= 0) continue;

      const avgPct = round1(b.occupancyPctSum / b.samples);
      const openPct = round1(b.openOccupancyPct ?? avgPct);
      const closePct = round1(b.closeOccupancyPct ?? avgPct);
      const highPct = round1(Math.max(b.highOccupancyPct ?? avgPct, openPct, closePct, avgPct));
      const lowPct = round1(Math.min(b.lowOccupancyPct ?? avgPct, openPct, closePct, avgPct));

      rows.push({
        hour_iso: b.hourIso,
        ts_ms: ts,
        week_key: getAmsterdamIsoWeekKey(ts),
        day_key: getAmsterdamDayKey(ts),
        samples: b.samples,
        avg_occupancy_pct: avgPct,
        open_occupancy_pct: openPct,
        high_occupancy_pct: highPct,
        low_occupancy_pct: lowPct,
        close_occupancy_pct: closePct,
        avg_occupied_connectors: round1(b.occupiedConnectorsSum / b.samples),
        avg_outage_locations: round1(b.outageLocationsSum / b.samples),
        plug_ins: b.plugIns ?? 0,
        unplugs: b.unplugs ?? 0,
      });
    }

    return rows;
  }

  private filterStationsForExport(
    gm1708Features: Array<NdwGeoJsonFeature<NdwChargingProperties>>,
    filters: ChargingExportFilters
  ): Array<NdwGeoJsonFeature<NdwChargingProperties>> {
    const powerFilter = filters.power || 'all';
    const opFilterLower = filters.operator ? filters.operator.trim().toLowerCase() : null;
    const cityFilterLower = filters.city
      ? normalizeGm1708City(filters.city).toLowerCase() || filters.city.trim().toLowerCase()
      : null;
    return gm1708Features.filter((f) => {
      const p = f.properties;
      if (powerFilter === 'fast' && !p.is_fast_charger) return false;
      if (powerFilter === 'regular' && p.is_fast_charger) return false;
      if (opFilterLower && (p.operator_name || '').toLowerCase() !== opFilterLower) return false;
      if (cityFilterLower) {
        const stationCity = (normalizeGm1708City(p.city, p.postal_code) || '').toLowerCase();
        if (stationCity !== cityFilterLower) return false;
      }
      return true;
    });
  }

  private buildExportFilename(
    ext: 'csv' | 'json',
    dataset: string,
    periodSlug: string,
    filters: ChargingExportFilters
  ): string {
    const stamp = new Date().toISOString().slice(0, 10);
    const parts = ['brandstof-gm1708', dataset, periodSlug];
    if (filters.power && filters.power !== 'all') parts.push(filters.power);
    if (filters.eventType && filters.eventType !== 'all') parts.push(filters.eventType);
    if (filters.city) {
      const slug = slugifyFilenamePart(filters.city);
      if (slug) parts.push(slug);
    }
    if (filters.operator) {
      const slug = slugifyFilenamePart(filters.operator);
      if (slug) parts.push(slug);
    }
    if (periodSlug === 'compleet' || periodSlug === '24u' || periodSlug === '7d') {
      parts.push(stamp);
    }
    return `${parts.join('-')}.${ext}`;
  }

  public exportCsv(
    gm1708Features: Array<NdwGeoJsonFeature<NdwChargingProperties>>,
    rawFilters?: Partial<ChargingExportFilters>,
    nowMs = Date.now()
  ): { filename: string; content: string } {
    const filters: ChargingExportFilters = {
      dataset: rawFilters?.dataset || 'logs',
      period: rawFilters?.period || 'all',
      week: rawFilters?.week || null,
      day: rawFilters?.day || null,
      from: rawFilters?.from || null,
      to: rawFilters?.to || null,
      eventType: rawFilters?.eventType || 'all',
      power: rawFilters?.power || 'all',
      operator: rawFilters?.operator || null,
      city: rawFilters?.city || null,
      source: rawFilters?.source || 'live_poll',
    };

    const esc = (v: unknown) => {
      const s = v === null || v === undefined ? '' : String(v);
      return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };

    const { startMs, endMs, periodSlug } = this.resolveExportWindow(filters, nowMs);

    if (filters.dataset === 'hourly') {
      const hourlyRows = this.getFilteredHourlyLogForExport(startMs, endMs);
      const header = [
        'uur_iso',
        'tijdstip_nl',
        'week',
        'dag',
        'samples',
        'bezetting_gem_pct',
        'bezetting_open_pct',
        'bezetting_hoog_pct',
        'bezetting_laag_pct',
        'bezetting_slot_pct',
        'gem_bezette_laadpunten',
        'gem_storing_locaties',
        'aansluitingen',
        'afkoppelingen',
      ].join(';');

      const lines = hourlyRows.map((r) =>
        [
          esc(r.hour_iso),
          esc(formatNlDateTimeFull(r.ts_ms)),
          esc(r.week_key),
          esc(r.day_key),
          esc(r.samples),
          esc(r.avg_occupancy_pct),
          esc(r.open_occupancy_pct),
          esc(r.high_occupancy_pct),
          esc(r.low_occupancy_pct),
          esc(r.close_occupancy_pct),
          esc(r.avg_occupied_connectors),
          esc(r.avg_outage_locations),
          esc(r.plug_ins),
          esc(r.unplugs),
        ].join(';')
      );

      return {
        filename: this.buildExportFilename('csv', 'uurlijks-log', periodSlug, filters),
        content: '\uFEFF' + [header, ...lines].join('\r\n'),
      };
    }

    if (filters.dataset === 'stations') {
      const filteredFeatures = this.filterStationsForExport(gm1708Features, filters);
      const analytics = this.computeAnalytics(filteredFeatures, nowMs);
      const header = [
        'id',
        'naam',
        'adres',
        'plaats',
        'postcode',
        'aanbieder',
        'type',
        'max_vermogen_kw',
        'laadpunten_totaal',
        'beschikbaar',
        'bezet',
        'storing_evses',
        'heeft_storing',
        'status',
        'tarief_eur_kwh',
        'starttarief_eur',
        'bezetting_pct',
        'gem_bezettingstijd_min',
        'sessies_gemeten',
        'lat',
        'lon',
      ].join(';');

      const pricedIds = new Set(analytics.tariffs.all_by_price.map((s) => s.id));
      const allStations = analytics.tariffs.all_by_price.concat(
        filteredFeatures
          .filter((f) => !pricedIds.has(f.properties.id))
          .map((f): ChargingStationSummary => ({
            id: f.properties.id,
            name: f.properties.name,
            address: f.properties.address,
            city: f.properties.city,
            postal_code: f.properties.postal_code,
            operator_name: f.properties.operator_name,
            is_fast_charger: f.properties.is_fast_charger,
            max_power_kw: f.properties.max_power_kw,
            total_connectors: f.properties.total_connectors,
            available_connectors: f.properties.available_connectors,
            occupied_connectors: computeOccupiedCount(f.properties),
            out_of_order_evses: f.properties.out_of_order_evses,
            has_outage: Boolean(f.properties.has_outage),
            status: f.properties.status,
            energy_eur_kwh: null,
            flat_eur: f.properties.flat_eur,
            parking_eur_h: f.properties.parking_eur_h,
            occupancy_pct: f.properties.occupancy_pct ?? 0,
            current_occupancy_pct: f.properties.occupancy_pct ?? 0,
            avg_session_min: f.properties.avg_session_min ?? null,
            active_session_min: f.properties.active_session_min ?? null,
            sessions_count: f.properties.sessions_count ?? 0,
            occupied_minutes_total: 0,
            last_updated: f.properties.last_updated,
            lat: f.geometry.coordinates[1],
            lon: f.geometry.coordinates[0],
          }))
      );

      const rows = allStations.map((s) =>
        [
          esc(s.id),
          esc(s.name),
          esc(s.address),
          esc(s.city),
          esc(s.postal_code),
          esc(s.operator_name),
          esc(s.is_fast_charger ? 'Snellader' : 'Regulier'),
          esc(s.max_power_kw ?? ''),
          esc(s.total_connectors),
          esc(s.available_connectors),
          esc(s.occupied_connectors),
          esc(s.out_of_order_evses),
          esc(s.has_outage ? 'Ja' : 'Nee'),
          esc(s.status),
          esc(s.energy_eur_kwh !== null ? s.energy_eur_kwh.toFixed(2).replace('.', ',') : ''),
          esc(s.flat_eur !== null ? s.flat_eur.toFixed(2).replace('.', ',') : ''),
          esc(s.occupancy_pct),
          esc(s.avg_session_min ?? ''),
          esc(s.sessions_count),
          esc(s.lat),
          esc(s.lon),
        ].join(';')
      );

      return {
        filename: this.buildExportFilename('csv', 'laadpalen', periodSlug, filters),
        content: '\uFEFF' + [header, ...rows].join('\r\n'),
      };
    }

    // Default ('logs' or 'complete'): complete filtered charging event log
    const events = this.getFilteredEventsForExport(gm1708Features, filters, startMs, endMs);
    const header = [
      'tijdstip_iso',
      'tijdstip_nl',
      'week',
      'dag',
      'event_id',
      'station_id',
      'adres',
      'plaats',
      'aanbieder',
      'type_laadpaal',
      'max_vermogen_kw',
      'actie',
      'delta',
      'bezet_voor',
      'bezet_na',
      'totaal_laadpunten',
      'bron',
      'lat',
      'lon',
    ].join(';');

    const rows = events.map((ev) =>
      [
        esc(ev.ts_iso),
        esc(formatNlDateTimeFull(ev.ts_ms)),
        esc(getAmsterdamIsoWeekKey(ev.ts_ms)),
        esc(getAmsterdamDayKey(ev.ts_ms)),
        esc(ev.id),
        esc(ev.station_id),
        esc(ev.address),
        esc(ev.city),
        esc(ev.operator_name),
        esc(ev.is_fast_charger ? 'Snellader' : 'Regulier'),
        esc(ev.max_power_kw ?? ''),
        esc(ev.type === 'plug_in' ? 'aansluiten' : 'loskoppelen'),
        esc(ev.delta),
        esc(ev.prev_occupied),
        esc(ev.new_occupied),
        esc(ev.total_connectors),
        esc(ev.source),
        esc(ev.lat),
        esc(ev.lon),
      ].join(';')
    );

    return {
      filename: this.buildExportFilename('csv', 'logging', periodSlug, filters),
      content: '\uFEFF' + [header, ...rows].join('\r\n'),
    };
  }

  public exportJson(
    gm1708Features: Array<NdwGeoJsonFeature<NdwChargingProperties>>,
    rawFilters?: Partial<ChargingExportFilters>,
    nowMs = Date.now()
  ): { filename: string; payload: Record<string, any> } {
    const filters: ChargingExportFilters = {
      dataset: rawFilters?.dataset || 'complete',
      period: rawFilters?.period || 'all',
      week: rawFilters?.week || null,
      day: rawFilters?.day || null,
      from: rawFilters?.from || null,
      to: rawFilters?.to || null,
      eventType: rawFilters?.eventType || 'all',
      power: rawFilters?.power || 'all',
      operator: rawFilters?.operator || null,
      city: rawFilters?.city || null,
      source: rawFilters?.source || 'live_poll',
    };

    const { startMs, endMs, periodSlug, periodLabel } = this.resolveExportWindow(filters, nowMs);
    const archive = this.getArchiveSummary(nowMs);
    const filteredFeatures = this.filterStationsForExport(gm1708Features, filters);

    if (filters.dataset === 'stations') {
      const analytics = this.computeAnalytics(filteredFeatures, nowMs);
      return {
        filename: this.buildExportFilename('json', 'laadpalen', periodSlug, filters),
        payload: {
          ...analytics,
          exported_at: new Date(nowMs).toISOString(),
          period_label: periodLabel,
          filters,
        },
      };
    }

    if (filters.dataset === 'hourly') {
      const hourlyLog = this.getFilteredHourlyLogForExport(startMs, endMs);
      return {
        filename: this.buildExportFilename('json', 'uurlijks-log', periodSlug, filters),
        payload: {
          municipality: 'GM1708',
          exported_at: new Date(nowMs).toISOString(),
          period_label: periodLabel,
          window_start_iso: startMs > 0 ? new Date(startMs).toISOString() : archive.tracking_since,
          window_end_iso: new Date(endMs).toISOString(),
          filters,
          total_hours: hourlyLog.length,
          archive,
          hourly_log: hourlyLog,
        },
      };
    }

    const events = this.getFilteredEventsForExport(gm1708Features, filters, startMs, endMs);
    let totalPlugIns = 0;
    let totalUnplugs = 0;
    for (const ev of events) {
      if (ev.type === 'plug_in') totalPlugIns += ev.delta;
      else totalUnplugs += ev.delta;
    }

    if (filters.dataset === 'logs') {
      return {
        filename: this.buildExportFilename('json', 'logging', periodSlug, filters),
        payload: {
          municipality: 'GM1708',
          exported_at: new Date(nowMs).toISOString(),
          period_label: periodLabel,
          window_start_iso: startMs > 0 ? new Date(startMs).toISOString() : archive.tracking_since,
          window_end_iso: new Date(endMs).toISOString(),
          filters,
          totals: {
            events_count: events.length,
            plug_ins: totalPlugIns,
            unplugs: totalUnplugs,
          },
          archive,
          events_log: events,
        },
      };
    }

    // 'complete': full filtered log bundle (events + hourly + filtered analytics snapshot + archive)
    const hourlyLog = this.getFilteredHourlyLogForExport(startMs, endMs);
    const analytics = this.computeAnalytics(filteredFeatures, nowMs);

    return {
      filename: this.buildExportFilename('json', 'logging-compleet', periodSlug, filters),
      payload: {
        municipality: 'GM1708',
        exported_at: new Date(nowMs).toISOString(),
        period_label: periodLabel,
        window_start_iso: startMs > 0 ? new Date(startMs).toISOString() : archive.tracking_since,
        window_end_iso: new Date(endMs).toISOString(),
        filters,
        totals: {
          events_count: events.length,
          plug_ins: totalPlugIns,
          unplugs: totalUnplugs,
          hourly_buckets_count: hourlyLog.length,
          stations_count: filteredFeatures.length,
        },
        archive,
        analytics_summary: {
          totals: analytics.totals,
          occupancy_duration: analytics.occupancy_duration,
          tariffs: {
            stations_with_tariff: analytics.tariffs.stations_with_tariff,
            avg_eur_kwh: analytics.tariffs.avg_eur_kwh,
            median_eur_kwh: analytics.tariffs.median_eur_kwh,
          },
          operators: analytics.operators,
        },
        hourly_log: hourlyLog,
        events_log: events,
      },
    };
  }
}
