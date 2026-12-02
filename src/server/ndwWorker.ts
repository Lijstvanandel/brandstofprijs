import fs from 'node:fs';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import booleanPointInPolygon from '@turf/boolean-point-in-polygon';
import { point } from '@turf/helpers';
import {
  AdjacentBoundariesCollection,
  MunicipalityBoundaryFeature,
} from '../types/radar';
import {
  ChargingAnalyticsResponse,
  ChargingExportFilters,
  ChargingHourlyArchiveResponse,
  ChargingLogArchiveSummary,
  ChargingTimelineRange,
  ChargingTimelineResponse,
  NdwChargingProperties,
  NdwChargingTariffSummary,
  NdwGeoJsonCollection,
  NdwGeoJsonFeature,
  NdwScope,
  NdwSourceStatus,
  NdwStatusResponse,
} from '../types/ndw';
import {
  BaseChargingLocation,
  OcpiLocationEnrichment,
  buildMergedChargingCollection,
  normalizeGm1708City,
  parseChargingLocationsGeoJsonStream,
  parseChargingLocationsOcpiStream,
  parseChargingTariffsOcpiStream,
} from './ndwChargingParser';
import {
  ChargingStatsStore,
  HourlyArchiveQueryOptions,
  TimelineQueryOptions,
} from './chargingStatsStore';

const PDOK_GM1708_URL =
  'https://api.pdok.nl/kadaster/brk-bestuurlijke-gebieden/ogc/v1/collections/gemeentegebied/items?identificatie=GM1708';

// Allowlisted NDW Open Data OCPI Laadpalen endpoints (enige actieve NDW-databronnen)
const NDW_FEED_URLS = {
  charging_locations: 'https://opendata.ndw.nu/charging_point_locations.geojson.gz',
  charging_ocpi: 'https://opendata.ndw.nu/charging_point_locations_ocpi.json.gz',
  charging_tariffs: 'https://opendata.ndw.nu/charging_point_tariffs_ocpi.json.gz',
} as const;

type FeedKey = keyof typeof NDW_FEED_URLS;

interface BBox {
  minLon: number;
  maxLon: number;
  minLat: number;
  maxLat: number;
}

interface FeedHttpCache {
  etag: string | null;
  lastModified: string | null;
  fetchedAt: string | null;
  httpStatus: number | null;
}

const REGION_BBOX: BBox = {
  minLon: 5.55,
  maxLon: 6.48,
  minLat: 52.48,
  maxLat: 53.02,
};

function computePolygonBBox(coords: number[][][][]): BBox {
  let minLon = 180;
  let maxLon = -180;
  let minLat = 90;
  let maxLat = -90;
  for (const poly of coords) {
    for (const ring of poly) {
      for (const pt of ring) {
        const lon = Number(pt[0]);
        const lat = Number(pt[1]);
        if (lon < minLon) minLon = lon;
        if (lon > maxLon) maxLon = lon;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
      }
    }
  }
  if (minLon > maxLon) {
    return { minLon: 5.79, maxLon: 6.21, minLat: 52.64, maxLat: 52.86 };
  }
  return { minLon, maxLon, minLat, maxLat };
}

interface CachedLayerStore {
  collection: NdwGeoJsonCollection<NdwChargingProperties>;
  gm1708Features: Array<NdwGeoJsonFeature<NdwChargingProperties>>;
  gzipAll: Buffer;
  gzipGm1708: Buffer;
  updated: string | null;
  count: number;
  countGm1708: number;
  meta: Record<string, any>;
}

const EMPTY_FC: NdwGeoJsonCollection<NdwChargingProperties> = {
  type: 'FeatureCollection',
  features: [],
};
const EMPTY_GZIP = zlib.gzipSync(Buffer.from(JSON.stringify(EMPTY_FC)));

export class NdwWorker {
  private boundary: MunicipalityBoundaryFeature;
  private adjacentBoundaries: AdjacentBoundariesCollection;
  private boundaryBBox: BBox;
  private readonly cacheDir: string;

  public readonly chargingStatsStore: ChargingStatsStore;

  private chargingLocationsMap = new Map<string, BaseChargingLocation>();
  private chargingOcpiMap = new Map<string, OcpiLocationEnrichment>();
  private chargingTariffsMap = new Map<string, NdwChargingTariffSummary>();
  private chargingReferencedTariffKeys = new Set<string>();

  private chargingLayer: CachedLayerStore = {
    collection: EMPTY_FC,
    gm1708Features: [],
    gzipAll: EMPTY_GZIP,
    gzipGm1708: EMPTY_GZIP,
    updated: null,
    count: 0,
    countGm1708: 0,
    meta: {},
  };

  private httpCache: Record<FeedKey, FeedHttpCache> = {
    charging_locations: { etag: null, lastModified: null, fetchedAt: null, httpStatus: null },
    charging_ocpi: { etag: null, lastModified: null, fetchedAt: null, httpStatus: null },
    charging_tariffs: { etag: null, lastModified: null, fetchedAt: null, httpStatus: null },
  };

  private errors: Record<string, string> = {};
  private inFlight = new Set<string>();
  private timers: ReturnType<typeof setInterval>[] = [];
  private isStarted = false;
  private lastManualRefreshAt = 0;

  constructor(fallbackPolygonPath: string, adjacentPolygonsPath: string, cacheDir?: string) {
    this.cacheDir = cacheDir || path.resolve(path.dirname(fallbackPolygonPath), 'ndw-cache');
    this.chargingStatsStore = new ChargingStatsStore(this.cacheDir);

    const fallbackRaw = JSON.parse(fs.readFileSync(fallbackPolygonPath, 'utf8'));
    if (fallbackRaw?.type === 'Feature' && fallbackRaw?.geometry?.type === 'MultiPolygon') {
      this.boundary = fallbackRaw as MunicipalityBoundaryFeature;
    } else if (
      fallbackRaw?.type === 'FeatureCollection' &&
      fallbackRaw?.features?.[0]?.geometry?.type === 'MultiPolygon'
    ) {
      this.boundary = fallbackRaw.features[0] as MunicipalityBoundaryFeature;
    } else if (fallbackRaw?.type === 'MultiPolygon' && Array.isArray(fallbackRaw.coordinates)) {
      this.boundary = {
        type: 'Feature',
        properties: {
          code: 'GM1708',
          cbs_code: 'GM1708',
          name: 'Steenwijkerland',
          centroid_lat: 52.76,
          centroid_lon: 6.03,
        },
        geometry: {
          type: 'MultiPolygon',
          coordinates: fallbackRaw.coordinates,
        },
      };
    } else {
      throw new Error('Ongeldig GM1708 polygoonbestand');
    }
    this.boundaryBBox = computePolygonBBox(this.boundary.geometry.coordinates);

    try {
      this.adjacentBoundaries = JSON.parse(
        fs.readFileSync(adjacentPolygonsPath, 'utf8')
      ) as AdjacentBoundariesCollection;
    } catch {
      this.adjacentBoundaries = { type: 'FeatureCollection', features: [] };
    }

    this.loadDiskCache();
  }

  private ensureCacheDir(): void {
    try {
      if (!fs.existsSync(this.cacheDir)) {
        fs.mkdirSync(this.cacheDir, { recursive: true });
      }
    } catch {
      // ignore disk errors
    }
  }

  private loadDiskCache(): void {
    try {
      const layerPath = path.join(this.cacheDir, 'layer-charging.json.gz');
      if (fs.existsSync(layerPath)) {
        const raw = JSON.parse(
          zlib.gunzipSync(fs.readFileSync(layerPath)).toString('utf8')
        ) as NdwGeoJsonCollection<NdwChargingProperties>;

        if (raw && Array.isArray(raw.features)) {
          // Ensure has_outage and canonical GM1708 city names are set on cached features,
          // and pre-hydrate OCPI enrichment + tariff maps so the first live location poll
          // never loses out_of_order_evses or village names while OCPI refreshes.
          for (const f of raw.features) {
            const p = f.properties;
            p.has_outage = (p.out_of_order_evses || 0) > 0 || p.status === 'out_of_order';
            if (p.in_gm1708) {
              p.city = normalizeGm1708City(p.city, p.postal_code);
            }
            if (p.ocpi_enriched && p.id) {
              this.chargingOcpiMap.set(p.id, {
                key: p.id,
                name: p.name || '',
                city: p.city || '',
                postal_code: p.postal_code || '',
                parking_type: p.parking_type ?? null,
                twentyfourseven: p.twentyfourseven ?? null,
                is_green_energy: p.is_green_energy ?? null,
                capabilities: Array.isArray(p.capabilities) ? p.capabilities : [],
                evse_total: Number(p.total_connectors) || 0,
                evse_available: Number(p.available_connectors) || 0,
                evse_charging: Number(p.charging_evses) || 0,
                evse_out_of_order: Number(p.out_of_order_evses) || 0,
                extra_tariff_ids: Array.isArray(p.tariffs) ? p.tariffs.map((t) => t.id) : [],
                evses: Array.isArray(p.evses) ? p.evses : [],
              });
            }
            if (Array.isArray(p.tariffs)) {
              for (const tf of p.tariffs) {
                if (!tf?.id) continue;
                if (p.cpo_id) this.chargingTariffsMap.set(`${p.cpo_id}::${tf.id}`, tf);
                if (!this.chargingTariffsMap.has(tf.id)) this.chargingTariffsMap.set(tf.id, tf);
              }
            }
          }

          // Enrich cached features with persisted stats WITHOUT logging stale cache diffs as live transitions
          this.chargingStatsStore.enrichFeatures(raw.features);

          let savedMeta: Record<string, any> = {};
          let savedUpdated: string | null = null;
          const statusPath = path.join(this.cacheDir, 'status-snapshot.json');
          if (fs.existsSync(statusPath)) {
            try {
              const snap = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
              if (snap?.layers?.charging) {
                savedMeta = snap.layers.charging.meta || {};
                savedUpdated = snap.layers.charging.updated || null;
              }
              if (snap?.sources) {
                for (const key of Object.keys(this.httpCache) as FeedKey[]) {
                  if (snap.sources[key]) {
                    this.httpCache[key].lastModified = snap.sources[key].last_modified || null;
                    this.httpCache[key].fetchedAt = snap.sources[key].fetched_at || null;
                    this.httpCache[key].httpStatus = snap.sources[key].http_status ?? null;
                  }
                }
              }
            } catch {
              // ignore corrupt snapshot
            }
          }

          this.commitChargingLayer(raw, savedMeta, savedUpdated || new Date().toISOString(), false);
        }
      }
    } catch (err) {
      console.warn('Kon laadpalen schijfcache niet herstellen:', err);
    }
  }

  private saveDiskCache(collection: NdwGeoJsonCollection<NdwChargingProperties>): void {
    try {
      this.ensureCacheDir();
      const layerPath = path.join(this.cacheDir, 'layer-charging.json.gz');
      const tmp = `${layerPath}.tmp`;
      fs.writeFileSync(tmp, zlib.gzipSync(Buffer.from(JSON.stringify(collection))));
      fs.renameSync(tmp, layerPath);

      const statusPath = path.join(this.cacheDir, 'status-snapshot.json');
      const statusTmp = `${statusPath}.tmp`;
      fs.writeFileSync(statusTmp, JSON.stringify(this.getStatus()), 'utf8');
      fs.renameSync(statusTmp, statusPath);
    } catch {
      // ignore disk errors
    }
  }

  private commitChargingLayer(
    collection: NdwGeoJsonCollection<NdwChargingProperties>,
    meta: Record<string, any>,
    updatedIso: string,
    persistToDisk = true
  ): void {
    const gm1708Features = collection.features.filter((f) => f.properties.in_gm1708);
    const gm1708Collection: NdwGeoJsonCollection<NdwChargingProperties> = {
      type: 'FeatureCollection',
      features: gm1708Features,
    };

    const gzipAll = zlib.gzipSync(Buffer.from(JSON.stringify(collection)));
    const gzipGm1708 = zlib.gzipSync(Buffer.from(JSON.stringify(gm1708Collection)));

    this.chargingLayer = {
      collection,
      gm1708Features,
      gzipAll,
      gzipGm1708,
      updated: updatedIso,
      count: collection.features.length,
      countGm1708: gm1708Features.length,
      meta,
    };

    if (persistToDisk) {
      this.saveDiskCache(collection);
    }
  }

  public getBoundary(): MunicipalityBoundaryFeature {
    return this.boundary;
  }

  public getAdjacentBoundaries(): AdjacentBoundariesCollection {
    return this.adjacentBoundaries;
  }

  public getLayerBuffer(scope: NdwScope): { gzipped: Buffer; updated: string | null } {
    return {
      gzipped: scope === 'gm1708' ? this.chargingLayer.gzipGm1708 : this.chargingLayer.gzipAll,
      updated: this.chargingLayer.updated,
    };
  }

  public getChargingAnalytics(): ChargingAnalyticsResponse {
    return this.chargingStatsStore.computeAnalytics(this.chargingLayer.gm1708Features);
  }

  public getChargingArchive(): ChargingLogArchiveSummary {
    return this.chargingStatsStore.getArchiveSummary();
  }

  public getChargingHourlyArchive(
    options: HourlyArchiveQueryOptions
  ): ChargingHourlyArchiveResponse {
    return this.chargingStatsStore.getHourlyArchive(this.chargingLayer.gm1708Features, options);
  }

  public getChargingTimeline(
    options: TimelineQueryOptions | ChargingTimelineRange
  ): ChargingTimelineResponse {
    return this.chargingStatsStore.computeTimeline(this.chargingLayer.gm1708Features, options);
  }

  public exportChargingCsv(
    filters?: Partial<ChargingExportFilters>
  ): { filename: string; content: string } {
    return this.chargingStatsStore.exportCsv(this.chargingLayer.gm1708Features, filters);
  }

  public exportChargingJson(
    filters?: Partial<ChargingExportFilters>
  ): { filename: string; payload: Record<string, any> } {
    return this.chargingStatsStore.exportJson(this.chargingLayer.gm1708Features, filters);
  }

  public getStatus(): NdwStatusResponse {
    const mkSource = (key: FeedKey): NdwSourceStatus => ({
      url: NDW_FEED_URLS[key],
      last_modified: this.httpCache[key].lastModified,
      fetched_at: this.httpCache[key].fetchedAt,
      http_status: this.httpCache[key].httpStatus,
    });

    return {
      layers: {
        charging: {
          ready: this.chargingLayer.updated !== null && this.chargingLayer.count > 0,
          count: this.chargingLayer.count,
          count_gm1708: this.chargingLayer.countGm1708,
          updated: this.chargingLayer.updated,
          meta: this.chargingLayer.meta,
        },
      },
      sources: {
        charging_locations: mkSource('charging_locations'),
        charging_ocpi: mkSource('charging_ocpi'),
        charging_tariffs: mkSource('charging_tariffs'),
      },
      errors: { ...this.errors },
      server_time: new Date().toISOString(),
    };
  }

  private isPointInGm1708(lon: number, lat: number): boolean {
    if (
      lon < this.boundaryBBox.minLon ||
      lon > this.boundaryBBox.maxLon ||
      lat < this.boundaryBBox.minLat ||
      lat > this.boundaryBBox.maxLat
    ) {
      return false;
    }
    try {
      return booleanPointInPolygon(point([lon, lat]), this.boundary as any);
    } catch {
      return false;
    }
  }

  private isPointInRegion(lon: number, lat: number): boolean {
    return (
      lon >= REGION_BBOX.minLon &&
      lon <= REGION_BBOX.maxLon &&
      lat >= REGION_BBOX.minLat &&
      lat <= REGION_BBOX.maxLat
    );
  }

  private async fetchBoundaryFromPdok(): Promise<void> {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10_000);
      const res = await fetch(PDOK_GM1708_URL, {
        headers: {
          Accept: 'application/geo+json, application/json',
          'User-Agent': 'BrandstofInSteenwijkerland/1.0 (OSL)',
        },
        signal: controller.signal,
      }).finally(() => clearTimeout(timeout));

      if (!res.ok) return;
      const data = await res.json();
      const feat = data?.features?.[0];
      if (feat?.geometry?.type === 'MultiPolygon') {
        this.boundary = feat as MunicipalityBoundaryFeature;
        this.boundaryBBox = computePolygonBBox(this.boundary.geometry.coordinates);
      }
    } catch {
      // Keep bundled local GM1708 boundary fallback
    }
  }

  private requestHttpsStream(
    urlStr: string,
    headers: Record<string, string>,
    timeoutMs: number,
    redirectsLeft = 3
  ): Promise<{ res: IncomingMessage; cleanup: () => void }> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const req = https.get(
        urlStr,
        {
          headers,
          agent: false, // fresh TCP/TLS socket per large gzip download avoids stale keep-alive resets
        },
        (res) => {
          const status = res.statusCode ?? 0;
          const loc = res.headers.location;
          if (status >= 300 && status < 400 && loc && redirectsLeft > 0) {
            res.resume();
            clearTimeout(timer);
            settled = true;
            const nextUrl = new URL(loc, urlStr).toString();
            this.requestHttpsStream(nextUrl, headers, timeoutMs, redirectsLeft - 1).then(
              resolve,
              reject
            );
            return;
          }
          if (settled) {
            res.resume();
            return;
          }
          settled = true;
          resolve({
            res,
            cleanup: () => clearTimeout(timer),
          });
        }
      );

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          req.destroy(new Error(`Timeout na ${Math.round(timeoutMs / 1000)}s`));
        } else {
          req.destroy();
        }
      }, timeoutMs);

      req.on('error', (err) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
    });
  }

  private async fetchFeedStream(
    key: FeedKey,
    timeoutMs: number,
    force = false
  ): Promise<{ modified: boolean; stream?: IncomingMessage; cleanup: () => void }> {
    const url = NDW_FEED_URLS[key];
    const cache = this.httpCache[key];
    const headers: Record<string, string> = {
      'User-Agent': 'BrandstofInSteenwijkerland/1.0 (+https://onafhankelijksteenwijkerland.nl)',
      Accept: '*/*',
    };
    if (!force && cache.etag) headers['If-None-Match'] = cache.etag;
    if (!force && cache.lastModified) headers['If-Modified-Since'] = cache.lastModified;

    const maxAttempts = 3;
    let lastError: unknown = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const { res, cleanup } = await this.requestHttpsStream(url, headers, timeoutMs);
        const status = res.statusCode ?? 0;
        cache.fetchedAt = new Date().toISOString();
        cache.httpStatus = status;

        if (status === 304) {
          res.resume();
          cleanup();
          delete this.errors[key];
          return { modified: false, cleanup };
        }
        if (status < 200 || status >= 300) {
          res.resume();
          cleanup();
          throw new Error(`HTTP ${status}`);
        }

        const etag = typeof res.headers.etag === 'string' ? res.headers.etag : null;
        const lastMod =
          typeof res.headers['last-modified'] === 'string' ? res.headers['last-modified'] : null;
        cache.etag = etag || cache.etag;
        cache.lastModified = lastMod || cache.lastModified;
        delete this.errors[key];
        return { modified: true, stream: res, cleanup };
      } catch (err: any) {
        lastError = err;
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 800 * attempt));
          continue;
        }
      }
    }

    const msg =
      lastError instanceof Error
        ? lastError.message
        : String(lastError || 'Onbekende netwerkfout');
    this.errors[key] = msg;
    throw lastError instanceof Error ? lastError : new Error(msg);
  }

  private rebuildChargingCollection(shouldIngestStats = false): void {
    if (this.chargingLocationsMap.size === 0) return;
    const { collection, meta } = buildMergedChargingCollection(
      this.chargingLocationsMap,
      this.chargingOcpiMap,
      this.chargingTariffsMap
    );

    if (shouldIngestStats) {
      const gm1708Features = collection.features.filter((f) => f.properties.in_gm1708);
      this.chargingStatsStore.ingest(gm1708Features);
    }
    this.chargingStatsStore.enrichFeatures(collection.features);

    this.commitChargingLayer(collection, meta, new Date().toISOString(), true);
  }

  private async pollChargingLocations(force = false, skipStatsIngest = false): Promise<void> {
    if (this.inFlight.has('charging_locations')) return;
    this.inFlight.add('charging_locations');
    try {
      const res = await this.fetchFeedStream('charging_locations', 45_000, force);
      try {
        if (res.modified && res.stream) {
          const parsed = await parseChargingLocationsGeoJsonStream(
            res.stream,
            (lon, lat) => this.isPointInGm1708(lon, lat),
            (lon, lat) => this.isPointInRegion(lon, lat)
          );
          if (parsed.locations.size > 0) {
            this.chargingLocationsMap = parsed.locations;
            for (const k of parsed.referencedTariffKeys) {
              this.chargingReferencedTariffKeys.add(k);
            }
            this.rebuildChargingCollection(!skipStatsIngest);
          }
        } else if (!skipStatsIngest && this.chargingLayer.gm1708Features.length > 0) {
          // Even on HTTP 304, record another 2-minute occupancy observation tick so occupancy % & durations stay live
          this.chargingStatsStore.ingest(this.chargingLayer.gm1708Features);
          this.chargingStatsStore.enrichFeatures(this.chargingLayer.collection.features);
          this.commitChargingLayer(
            this.chargingLayer.collection,
            this.chargingLayer.meta,
            this.chargingLayer.updated || new Date().toISOString(),
            false
          );
        }
      } finally {
        res.cleanup();
      }
    } catch (err: any) {
      console.warn('NDW charging_locations poll fout:', err?.message || err);
    } finally {
      this.inFlight.delete('charging_locations');
    }
  }

  private async pollChargingTariffs(force = false): Promise<void> {
    if (this.inFlight.has('charging_tariffs')) return;
    this.inFlight.add('charging_tariffs');
    try {
      const res = await this.fetchFeedStream('charging_tariffs', 60_000, force);
      try {
        if (res.modified && res.stream) {
          const parsed = await parseChargingTariffsOcpiStream(
            res.stream,
            this.chargingReferencedTariffKeys
          );
          if (parsed.tariffs.size > 0) {
            this.chargingTariffsMap = parsed.tariffs;
            if (this.chargingLocationsMap.size > 0) {
              this.rebuildChargingCollection(false);
            }
          }
        }
      } finally {
        res.cleanup();
      }
    } catch (err: any) {
      console.warn('NDW charging_tariffs poll fout:', err?.message || err);
    } finally {
      this.inFlight.delete('charging_tariffs');
    }
  }

  private async pollChargingOcpi(force = false): Promise<void> {
    if (this.inFlight.has('charging_ocpi')) return;
    this.inFlight.add('charging_ocpi');
    try {
      const gmIds = new Set<string>();
      for (const loc of this.chargingLocationsMap.values()) {
        if (loc.in_gm1708) gmIds.add(loc.id);
      }
      const res = await this.fetchFeedStream('charging_ocpi', 90_000, force);
      try {
        if (res.modified && res.stream) {
          const parsed = await parseChargingLocationsOcpiStream(res.stream, gmIds, (lon, lat) =>
            this.isPointInGm1708(lon, lat)
          );
          if (parsed.enrichment.size > 0) {
            this.chargingOcpiMap = parsed.enrichment;
            for (const k of parsed.extraTariffKeys) {
              this.chargingReferencedTariffKeys.add(k);
            }
            if (this.chargingLocationsMap.size > 0) {
              this.rebuildChargingCollection(false);
            }
          }
        }
      } finally {
        res.cleanup();
      }
    } catch (err: any) {
      console.warn('NDW charging_ocpi poll fout:', err?.message || err);
    } finally {
      this.inFlight.delete('charging_ocpi');
    }
  }

  public async triggerManualRefresh(): Promise<{ ok: boolean; throttled?: boolean; message: string }> {
    const now = Date.now();
    if (now - this.lastManualRefreshAt < 15_000) {
      return {
        ok: true,
        throttled: true,
        message: 'Laadpalen zijn zojuist al ververst. Probeer over enkele seconden opnieuw.',
      };
    }
    this.lastManualRefreshAt = now;

    const runRefresh = async () => {
      await this.pollChargingLocations(true);
      await this.pollChargingOcpi(false);
      await this.pollChargingTariffs(false);
    };
    void runRefresh();

    return {
      ok: true,
      message: 'NDW laadpalen-feeds worden bijgewerkt.',
    };
  }

  public start(): void {
    if (this.isStarted) return;
    this.isStarted = true;

    void this.fetchBoundaryFromPdok();

    // Sequential initial warm-up: live availability GeoJSON -> OCPI EVSE details -> OCPI tariffs.
    // On a cold start without pre-hydrated OCPI cache, wait for OCPI enrichment before ingesting
    // transition diffs so out_of_order_evses and canonical village names are present from tick 1.
    const warmup = async () => {
      const isColdOcpiStart = this.chargingOcpiMap.size === 0;
      await this.pollChargingLocations(true, isColdOcpiStart);
      await this.pollChargingOcpi(true);
      await this.pollChargingTariffs(true);
      if (isColdOcpiStart && this.chargingLayer.gm1708Features.length > 0) {
        this.chargingStatsStore.ingest(this.chargingLayer.gm1708Features);
        this.chargingStatsStore.enrichFeatures(this.chargingLayer.collection.features);
        this.commitChargingLayer(
          this.chargingLayer.collection,
          this.chargingLayer.meta,
          this.chargingLayer.updated || new Date().toISOString(),
          true
        );
      }
    };
    void warmup();

    // High-frequency live occupancy polling every 2 minutes
    this.timers.push(setInterval(() => void this.pollChargingLocations(false), 120_000));
    // OCPI EVSE details & outage status every 10 minutes
    this.timers.push(setInterval(() => void this.pollChargingOcpi(false), 10 * 60_000));
    // OCPI tariffs every 30 minutes
    this.timers.push(setInterval(() => void this.pollChargingTariffs(false), 30 * 60_000));
  }

  public stop(): void {
    for (const t of this.timers) {
      clearInterval(t);
    }
    this.timers = [];
    this.isStarted = false;
    this.chargingStatsStore.saveToDisk(true);
  }
}
