import fs from 'node:fs';
import path from 'node:path';
import {
  ChargingAnalyticsResponse,
  ChargingHourlyTrendPoint,
  ChargingOperatorRanking,
  ChargingStationSummary,
  NdwChargingProperties,
  NdwGeoJsonFeature,
} from '../types/ndw';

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
  occupiedConnectorsSum: number;
  outageLocationsSum: number;
}

interface PersistedChargingStoreState {
  version: number;
  trackingSinceIso: string;
  lastPollAtMs: number;
  observedPolls: number;
  observedMinutes: number;
  stations: Record<string, PersistedStationStats>;
  hourly: Record<string, PersistedHourlyBucket>;
}

const STORE_VERSION = 1;
const MAX_GAP_MINUTES = 30;
const MAX_REASONABLE_SESSION_MIN = 18 * 60; // 18 hours cap for OCPI-seeded or completed sessions
const MIN_COMPLETED_SESSION_MIN = 2; // ignore sub-2m noise flips
const MAX_HOURLY_BUCKETS = 168; // 7 days of hourly trend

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

function formatNlHourLabel(iso: string): string {
  try {
    const dt = new Date(iso);
    return dt.toLocaleTimeString('nl-NL', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'Europe/Amsterdam',
    });
  } catch {
    return iso.slice(11, 16);
  }
}

function parseReasonableStartMs(iso: string | null | undefined, nowMs: number): number | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return null;
  const ageMin = (nowMs - ts) / 60_000;
  // Valid if timestamp is in the past and within the last 18 hours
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
  // Prefer derived live availability delta from the high-frequency GeoJSON feed, bounded by operational connectors
  const operational = Math.max(0, total - ooo);
  const derivedOccupied = Math.max(0, operational - avail);
  if (derivedOccupied > 0) return Math.min(operational, derivedOccupied);
  if (avail === 0 && ooo < total) return Math.max(1, operational);
  return 0;
}

export class ChargingStatsStore {
  private readonly filePath: string;
  private state: PersistedChargingStoreState;
  private dirty = false;
  private lastSavedAt = 0;

  constructor(cacheDir: string) {
    this.filePath = path.join(cacheDir, 'gm1708-charging-occupancy.json');
    this.state = this.loadFromDisk();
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

  private loadFromDisk(): PersistedChargingStoreState {
    try {
      if (!fs.existsSync(this.filePath)) {
        return this.createEmptyState();
      }
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (!raw || raw.version !== STORE_VERSION || typeof raw.stations !== 'object') {
        return this.createEmptyState();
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
      };
    } catch {
      return this.createEmptyState();
    }
  }

  public saveToDisk(force = false): void {
    if (!this.dirty && !force) return;
    const now = Date.now();
    if (!force && now - this.lastSavedAt < 30_000) return;

    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state), 'utf8');
      fs.renameSync(tmp, this.filePath);
      this.dirty = false;
      this.lastSavedAt = now;
    } catch (err) {
      console.warn('Kon GM1708 laadpaal-bezettingsstatistieken niet opslaan:', err);
    }
  }

  /**
   * Ingests a fresh snapshot of GM1708 charging stations, tracking per-connector sessions,
   * elapsed occupancy durations, occupancy ratios, and hourly fleet trends.
   */
  public ingest(
    gm1708Features: Array<NdwGeoJsonFeature<NdwChargingProperties>>,
    nowMs = Date.now()
  ): void {
    if (gm1708Features.length === 0) return;

    const prevPollMs = this.state.lastPollAtMs;
    const rawDeltaMin = prevPollMs > 0 ? (nowMs - prevPollMs) / 60_000 : 0;
    const isGap = prevPollMs > 0 && rawDeltaMin > MAX_GAP_MINUTES;
    // Count a baseline observation slice of 2 min on first boot or valid delta between 0.25 and 30 min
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

    for (const feat of gm1708Features) {
      const p = feat.properties;
      const total = Math.max(0, Number(p.total_connectors) || 0);
      const ooo = Math.max(0, Number(p.out_of_order_evses) || 0);
      const operational = Math.max(0, total - ooo);
      const occupied = computeOccupiedCount(p);
      const hasOutage = ooo > 0 || p.status === 'out_of_order';

      fleetTotalOperational += operational;
      fleetOccupied += occupied;
      if (hasOutage) fleetOutageLocations += 1;

      let st = this.state.stations[p.id];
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
          lastOccupiedCount: 0,
          lastPolledAtMs: 0,
        };
        this.state.stations[p.id] = st;
      }

      st.isFast = Boolean(p.is_fast_charger);
      st.pollCount += 1;
      st.observedMinutes = round1(st.observedMinutes + stepMin);
      st.occupiedConnectorMinutes = round1(st.occupiedConnectorMinutes + occupied * stepMin);
      st.totalConnectorMinutes = round1(st.totalConnectorMinutes + operational * stepMin);
      if (hasOutage) {
        st.outageMinutes = round1(st.outageMinutes + stepMin);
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

      // Build currently occupied slot keys
      // Prefer explicit OCPI EVSE UIDs if they match the live occupied count; otherwise use deterministic slot indices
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
        // Preserve existing active slot keys first so running sessions continue uninterrupted
        const existingKeys = Object.keys(st.activeSlots).sort();
        for (let i = 0; i < occupied; i++) {
          const key = existingKeys[i] || `slot_${i + 1}`;
          currentSlotStarts.set(key, { startHintMs: locationHint, seeded: locationHint !== null });
        }
      }

      // Close sessions that are no longer occupied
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

      // Start or extend active sessions
      for (const [slotKey, info] of currentSlotStarts.entries()) {
        const existing = st.activeSlots[slotKey];
        if (existing) {
          existing.lastSeenMs = nowMs;
          existing.isFast = Boolean(p.is_fast_charger);
          // Cap runaway sessions (> 18h)
          if ((nowMs - existing.startedAtMs) / 60_000 > MAX_REASONABLE_SESSION_MIN) {
            existing.startedAtMs = nowMs - MAX_REASONABLE_SESSION_MIN * 60_000;
          }
        } else {
          // On initial observation (pollCount === 1 or after gap), seed from OCPI last_updated if available;
          // during live transitions (connector just flipped from free to occupied), start right now!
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

    // Record hourly trend bucket
    const { key: hourKey, iso: hourIso } = formatHourKey(new Date(nowMs));
    const currentOccPct =
      fleetTotalOperational > 0 ? (fleetOccupied / fleetTotalOperational) * 100 : 0;

    let bucket = this.state.hourly[hourKey];
    if (!bucket) {
      bucket = {
        hourKey,
        hourIso,
        samples: 0,
        occupancyPctSum: 0,
        occupiedConnectorsSum: 0,
        outageLocationsSum: 0,
      };
      this.state.hourly[hourKey] = bucket;
    }
    bucket.samples += 1;
    bucket.occupancyPctSum += currentOccPct;
    bucket.occupiedConnectorsSum += fleetOccupied;
    bucket.outageLocationsSum += fleetOutageLocations;

    // Trim old hourly buckets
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
    const clamped = round1(Math.max(MIN_COMPLETED_SESSION_MIN, Math.min(MAX_REASONABLE_SESSION_MIN, durationMin)));
    st.completedSessionsCount += 1;
    st.completedSessionMinutesSum = round1(st.completedSessionMinutesSum + clamped);
    st.recentSessionDurationsMin.push(clamped);
    if (st.recentSessionDurationsMin.length > 60) {
      st.recentSessionDurationsMin.shift();
    }
  }

  /**
   * Enriches GM1708 charging features in-place with live occupancy % and average session duration
   * so map popups and the detail drawer show per-station occupancy telemetry.
   */
  public enrichFeatures(
    features: Array<NdwGeoJsonFeature<NdwChargingProperties>>,
    nowMs = Date.now()
  ): void {
    for (const feat of features) {
      const p = feat.properties;
      if (!p.in_gm1708) continue;
      const st = this.state.stations[p.id];
      const occupied = computeOccupiedCount(p);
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

    // Session duration pools across GM1708
    const allSessionDurations: number[] = [];
    const regularSessionDurations: number[] = [];
    const fastSessionDurations: number[] = [];
    let totalCompletedSessions = 0;
    let totalActiveSessions = 0;
    let longestActiveSessionMin: number | null = null;

    // Operator aggregator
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
        city: p.city || 'Steenwijkerland',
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

      // Aggregate per operator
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

    // Tariff metrics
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

    // Popularity comparators:
    // Most popular = highest historical occupancy %, tie-break by occupied minutes, active occupied connectors, avg session duration, total connectors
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

    // Least popular = lowest historical occupancy % among operational chargers (exclude completely broken stations from "minst populair" unless no other option)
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
      // Among equally unused poles, list stations with more available connectors first (most unused capacity)
      return b.total_connectors - a.total_connectors;
    };

    const regularStations = summaries.filter((s) => !s.is_fast_charger);
    const fastStations = summaries.filter((s) => s.is_fast_charger);

    const top10PopularRegular = [...regularStations].sort(sortMostPopular).slice(0, 10);
    const top10LeastPopularRegular = [...regularStations].sort(sortLeastPopular).slice(0, 10);
    const top10PopularFast = [...fastStations].sort(sortMostPopular).slice(0, 10);
    const top10LeastPopularFast = [...fastStations].sort(sortLeastPopular).slice(0, 10);
    const top10PopularAll = [...summaries].sort(sortMostPopular).slice(0, 10);
    const top10LeastPopularAll = [...summaries].sort(sortLeastPopular).slice(0, 10);

    // Operator ranking (ranked by popularity: active/historical usage & occupancy combined with fleet usage)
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

      // Popularity score balances real usage volume (occupied connectors & sessions) and occupancy rate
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

    // Outages list (full outages first, then by broken EVSE count desc)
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

    // Hourly trend (last 24 hours)
    const hourlyTrend: ChargingHourlyTrendPoint[] = Object.values(this.state.hourly)
      .sort((a, b) => a.hourKey.localeCompare(b.hourKey))
      .slice(-24)
      .map((b) => ({
        hour_iso: b.hourIso,
        label: formatNlHourLabel(b.hourIso),
        samples: b.samples,
        avg_occupancy_pct: b.samples > 0 ? round1(b.occupancyPctSum / b.samples) : 0,
        avg_occupied_connectors: b.samples > 0 ? round1(b.occupiedConnectorsSum / b.samples) : 0,
        avg_outage_locations: b.samples > 0 ? round1(b.outageLocationsSum / b.samples) : 0,
      }));

    const operationalTotal = Math.max(0, totalConnectors - outOfOrderConnectors);
    const currentFleetOccupancyPct =
      operationalTotal > 0 ? round1((occupiedConnectors / operationalTotal) * 100) : 0;
    const avgFleetOccupancyPct =
      sumTotalConnMin > 0 ? round1((sumOccConnMin / sumTotalConnMin) * 100) : currentFleetOccupancyPct;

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
        ? `Gemeten uit ${totalCompletedSessions} afgeronde en ${totalActiveSessions} lopende laadsessies (NDW OCPI live-monitoring).`
        : `Gebaseerd op ${totalActiveSessions} lopende laadsessies (starttijd uit NDW OCPI-statusupdates + live 2-minuten monitoring).`;

    return {
      municipality: 'GM1708',
      generated_at: new Date(nowMs).toISOString(),
      tracking_since: this.state.trackingSinceIso,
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
        top10_popular_regular: top10PopularRegular,
        top10_least_popular_regular: top10LeastPopularRegular,
        top10_popular_fast: top10PopularFast,
        top10_least_popular_fast: top10LeastPopularFast,
        top10_popular_all: top10PopularAll,
        top10_least_popular_all: top10LeastPopularAll,
      },
      operators: operatorRows,
      outages,
      hourly_trend: hourlyTrend,
    };
  }

  public exportCsv(
    gm1708Features: Array<NdwGeoJsonFeature<NdwChargingProperties>>
  ): { filename: string; content: string } {
    const analytics = this.computeAnalytics(gm1708Features);
    const stamp = new Date().toISOString().slice(0, 10);
    const esc = (v: unknown) => {
      const s = v === null || v === undefined ? '' : String(v);
      return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };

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

    const rows = analytics.tariffs.all_by_price
      .concat(
        gm1708Features
          .filter((f) => typeof f.properties.energy_eur_kwh !== 'number')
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
      )
      .map((s) =>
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
      filename: `brandstof-steenwijkerland-laadpalen-gm1708-${stamp}.csv`,
      content: '\uFEFF' + [header, ...rows].join('\r\n'),
    };
  }

  public exportJson(
    gm1708Features: Array<NdwGeoJsonFeature<NdwChargingProperties>>
  ): { filename: string; payload: ChargingAnalyticsResponse } {
    const stamp = new Date().toISOString().slice(0, 10);
    return {
      filename: `brandstof-steenwijkerland-laadpalen-gm1708-${stamp}.json`,
      payload: this.computeAnalytics(gm1708Features),
    };
  }
}
