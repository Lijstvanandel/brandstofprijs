import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import {
  NdwChargingConnectorGroup,
  NdwChargingEvseDetail,
  NdwChargingProperties,
  NdwChargingTariffSummary,
  NdwGeoJsonCollection,
  NdwGeoJsonFeature,
} from '../types/ndw';

export interface BaseChargingLocation {
  id: string;
  lon: number;
  lat: number;
  cpo_id: string;
  address: string;
  operator_name: string;
  owner_name: string;
  suboperator_name: string | null;
  last_updated: string | null;
  availabilities: NdwChargingConnectorGroup[];
  in_gm1708: boolean;
  in_region: boolean;
}

export interface OcpiLocationEnrichment {
  key: string;
  name: string;
  city: string;
  postal_code: string;
  parking_type: string | null;
  twentyfourseven: boolean | null;
  is_green_energy: boolean | null;
  capabilities: string[];
  evse_total: number;
  evse_available: number;
  evse_charging: number;
  evse_out_of_order: number;
  extra_tariff_ids: string[];
  evses?: NdwChargingEvseDetail[];
}

function round5(n: number): number {
  return Math.round(n * 1e5) / 1e5;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function normalizePowerKw(raw: unknown): number | null {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  // NDW/OCPI max_electric_power & power_max are in Watts (e.g. 11000, 17250, 150000)
  const kw = num >= 500 ? num / 1000 : num;
  return Math.round(kw * 10) / 10;
}

export function normalizePowerTypeLabel(raw: string): string {
  const up = (raw || '').toUpperCase();
  if (up.includes('DC')) return 'DC';
  if (up.includes('AC_3') || up === 'AC3') return 'AC 3-fase';
  if (up.includes('AC_1') || up === 'AC1') return 'AC 1-fase';
  if (up.includes('AC')) return 'AC';
  return up || 'Onbekend';
}

export function humanizeConnectorType(raw: string): string {
  const up = (raw || '').toUpperCase();
  const map: Record<string, string> = {
    IEC_62196_T2: 'Type 2',
    IEC_62196_T2_COMBO: 'CCS (Type 2 Combo)',
    CHADEMO: 'CHAdeMO',
    IEC_62196_T1: 'Type 1',
    IEC_62196_T1_COMBO: 'CCS1',
    DOMESTIC_F: 'Schuko (stopcontact)',
    TESLA_S: 'Tesla',
    TESLA_R: 'Tesla Roadster',
  };
  return map[up] || raw || 'Onbekend';
}

// 4-digit Dutch postcode -> canonical woonplaats in Gemeente Steenwijkerland (GM1708)
const GM1708_POSTCODE_TO_CITY: Record<string, string> = {
  '8066': 'Belt-Schutsloot',
  '8320': 'Vollenhove',
  '8325': 'Vollenhove',
  '8326': 'Sint Jansklooster',
  '8330': 'Steenwijk',
  '8331': 'Steenwijk',
  '8332': 'Steenwijk',
  '8333': 'Steenwijk',
  '8334': 'Tuk',
  '8335': 'De Pol',
  '8336': 'Basse',
  '8337': 'Witte Paarden',
  '8338': 'Willemsoord',
  '8339': 'Marijenkampen',
  '8340': 'Steenwijkerwold',
  '8341': 'Steenwijkerwold',
  '8342': 'De Pol',
  '8343': 'Zuidveen',
  '8344': 'Onna',
  '8345': 'Kallenkote',
  '8346': 'De Bult',
  '8347': 'Eesveen',
  '8350': 'Wanneperveen',
  '8351': 'Wanneperveen',
  '8355': 'Giethoorn',
  '8356': 'Blokzijl',
  '8361': 'IJsselham',
  '8362': 'Nederland',
  '8370': 'Oldemarkt',
  '8371': 'Scheerwolde',
  '8372': 'Baarlo',
  '8373': 'Blankenham',
  '8374': 'Kuinre',
  '8375': 'Oldemarkt',
  '8376': 'Ossenzijl',
  '8377': 'Kalenberg',
  '8378': 'Paasloo',
};

const CANONICAL_GM1708_CITY_ALIASES: Record<string, string> = {
  steenwijk: 'Steenwijk',
  giethoorn: 'Giethoorn',
  vollenhove: 'Vollenhove',
  ossenzijl: 'Ossenzijl',
  oldemarkt: 'Oldemarkt',
  blokzijl: 'Blokzijl',
  tuk: 'Tuk',
  wanneperveen: 'Wanneperveen',
  'sint jansklooster': 'Sint Jansklooster',
  'sint-jansklooster': 'Sint Jansklooster',
  'st jansklooster': 'Sint Jansklooster',
  'st. jansklooster': 'Sint Jansklooster',
  'st-jansklooster': 'Sint Jansklooster',
  steenwijkerwold: 'Steenwijkerwold',
  willemsoord: 'Willemsoord',
  paasloo: 'Paasloo',
  kuinre: 'Kuinre',
  kalenberg: 'Kalenberg',
  scheerwolde: 'Scheerwolde',
  'belt-schutsloot': 'Belt-Schutsloot',
  'belt schutsloot': 'Belt-Schutsloot',
  eesveen: 'Eesveen',
  kallenkote: 'Kallenkote',
  onna: 'Onna',
  zuidveen: 'Zuidveen',
  baarlo: 'Baarlo',
  blankenham: 'Blankenham',
  marijenkampen: 'Marijenkampen',
  'de bult': 'De Bult',
  'witte paarden': 'Witte Paarden',
  'de pol': 'De Pol',
  basse: 'Basse',
  ijsselham: 'IJsselham',
  nederland: 'Nederland',
  muggenbeet: 'Muggenbeet',
  zuideinde: 'Zuideinde',
  wetering: 'Wetering',
};

/**
 * Normalizes inconsistent NDW/OCPI city names (e.g. 'GIETHOORN', 'paasloo', 'st Jansklooster',
 * or generic municipality 'Steenwijkerland') into canonical Dutch place names using alias + postcode lookup.
 */
export function normalizeGm1708City(
  rawCity: string | null | undefined,
  postalCode?: string | null
): string {
  const cleaned = String(rawCity || '')
    .replace(/\s+/g, ' ')
    .trim();
  const lower = cleaned.toLowerCase();

  // Direct canonical alias match
  if (lower && CANONICAL_GM1708_CITY_ALIASES[lower]) {
    return CANONICAL_GM1708_CITY_ALIASES[lower];
  }

  // If missing or generic municipality name 'Steenwijkerland', resolve village via 4-digit postcode
  if (!cleaned || lower === 'steenwijkerland' || lower === 'gemeente steenwijkerland') {
    const pcDigits = String(postalCode || '').replace(/\s+/g, '').slice(0, 4);
    if (pcDigits && GM1708_POSTCODE_TO_CITY[pcDigits]) {
      return GM1708_POSTCODE_TO_CITY[pcDigits];
    }
    return cleaned ? 'Steenwijkerland' : '';
  }

  // If ALL-CAPS or all-lowercase outside Steenwijkerland, apply clean title case
  if (cleaned === cleaned.toUpperCase() || cleaned === cleaned.toLowerCase()) {
    return cleaned
      .toLowerCase()
      .replace(/(^|[\s-])([a-zà-öø-ÿ])/g, (_m, sep, ch) => `${sep}${ch.toUpperCase()}`);
  }

  return cleaned;
}

function toNodeReadable(input: Readable | Response): Readable | null {
  if (input instanceof Readable) return input;
  if (!input?.body) return null;
  return Readable.fromWeb(input.body as any);
}

/**
 * Memory-efficient streaming parser for top-level JSON arrays (e.g., 90MB–190MB OCPI .json.gz feeds).
 * Parses one top-level object `{...}` at a time directly from the gzip stream without buffering the entire file.
 */
export async function streamGzippedJsonArray(
  res: Readable | Response,
  onObject: (obj: any) => void
): Promise<number> {
  const nodeStream = toNodeReadable(res);
  if (!nodeStream) return 0;

  const gunzip = zlib.createGunzip();
  nodeStream.pipe(gunzip);

  let startedArray = false;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let objChunks: string[] = [];
  let count = 0;

  return new Promise<number>((resolve, reject) => {
    gunzip.on('data', (chunk: Buffer) => {
      const str = chunk.toString('utf8');
      let sliceStart = depth > 0 ? 0 : -1;

      for (let i = 0; i < str.length; i++) {
        const ch = str[i];

        if (!startedArray) {
          if (ch === '[') startedArray = true;
          continue;
        }

        if (depth === 0) {
          if (ch === '{') {
            depth = 1;
            sliceStart = i;
            objChunks = [];
          } else if (ch === ']') {
            startedArray = false;
            break;
          }
          continue;
        }

        if (escaped) {
          escaped = false;
          continue;
        }

        if (inString) {
          if (ch === '\\') escaped = true;
          else if (ch === '"') inString = false;
          continue;
        }

        if (ch === '"') {
          inString = true;
        } else if (ch === '{') {
          depth++;
        } else if (ch === '}') {
          depth--;
          if (depth === 0) {
            objChunks.push(str.slice(sliceStart, i + 1));
            const rawObj = objChunks.length === 1 ? objChunks[0] : objChunks.join('');
            objChunks = [];
            sliceStart = -1;
            try {
              const parsed = JSON.parse(rawObj);
              count++;
              onObject(parsed);
            } catch {
              // Skip malformed object
            }
          }
        }
      }

      if (depth > 0 && sliceStart !== -1) {
        objChunks.push(str.slice(sliceStart));
      }
    });

    gunzip.on('end', () => resolve(count));
    gunzip.on('error', reject);
    nodeStream.on('error', reject);
  });
}

/**
 * Streams Feature objects from a GeoJSON FeatureCollection (.geojson.gz) without buffering
 * the full 38MB unzipped string at once.
 */
export async function streamGzippedGeoJsonFeatures(
  res: Readable | Response,
  onFeature: (feat: any) => void
): Promise<number> {
  const nodeStream = toNodeReadable(res);
  if (!nodeStream) return 0;

  const gunzip = zlib.createGunzip();
  nodeStream.pipe(gunzip);

  let foundFeaturesKey = false;
  let inFeaturesArray = false;
  let headerTail = '';
  let depth = 0;
  let inString = false;
  let escaped = false;
  let objChunks: string[] = [];
  let count = 0;

  return new Promise<number>((resolve, reject) => {
    gunzip.on('data', (chunk: Buffer) => {
      const str = chunk.toString('utf8');
      let startIndex = 0;

      if (!inFeaturesArray) {
        const combined = headerTail + str;
        if (!foundFeaturesKey) {
          const keyIdx = combined.indexOf('"features"');
          if (keyIdx === -1) {
            headerTail = combined.slice(-32);
            return;
          }
          foundFeaturesKey = true;
          const arrIdx = combined.indexOf('[', keyIdx + 10);
          if (arrIdx === -1) {
            headerTail = combined.slice(keyIdx);
            return;
          }
          inFeaturesArray = true;
          const offsetInStr = arrIdx - headerTail.length + 1;
          headerTail = '';
          startIndex = Math.max(0, offsetInStr);
        } else {
          const arrIdx = combined.indexOf('[');
          if (arrIdx === -1) {
            headerTail = combined.slice(-32);
            return;
          }
          inFeaturesArray = true;
          const offsetInStr = arrIdx - headerTail.length + 1;
          headerTail = '';
          startIndex = Math.max(0, offsetInStr);
        }
      }

      let sliceStart = depth > 0 ? startIndex : -1;

      for (let i = startIndex; i < str.length; i++) {
        const ch = str[i];

        if (depth === 0) {
          if (ch === '{') {
            depth = 1;
            sliceStart = i;
            objChunks = [];
          } else if (ch === ']') {
            inFeaturesArray = false;
            break;
          }
          continue;
        }

        if (escaped) {
          escaped = false;
          continue;
        }

        if (inString) {
          if (ch === '\\') escaped = true;
          else if (ch === '"') inString = false;
          continue;
        }

        if (ch === '"') {
          inString = true;
        } else if (ch === '{') {
          depth++;
        } else if (ch === '}') {
          depth--;
          if (depth === 0) {
            objChunks.push(str.slice(sliceStart, i + 1));
            const rawObj = objChunks.length === 1 ? objChunks[0] : objChunks.join('');
            objChunks = [];
            sliceStart = -1;
            try {
              const parsed = JSON.parse(rawObj);
              count++;
              onFeature(parsed);
            } catch {
              // Skip malformed feature
            }
          }
        }
      }

      if (depth > 0 && sliceStart !== -1) {
        objChunks.push(str.slice(sliceStart));
      }
    });

    gunzip.on('end', () => resolve(count));
    gunzip.on('error', reject);
    nodeStream.on('error', reject);
  });
}

export async function parseChargingLocationsGeoJsonStream(
  res: Readable | Response,
  isPointInGm1708: (lon: number, lat: number) => boolean,
  isPointInRegion: (lon: number, lat: number) => boolean
): Promise<{
  locations: Map<string, BaseChargingLocation>;
  referencedTariffKeys: Set<string>;
}> {
  const locations = new Map<string, BaseChargingLocation>();
  const referencedTariffKeys = new Set<string>();

  await streamGzippedGeoJsonFeatures(res, (feat) => {
    const coords = feat?.geometry?.coordinates;
    if (!Array.isArray(coords) || coords.length < 2) return;
    const lon = Number(coords[0]);
    const lat = Number(coords[1]);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) return;
    if (lat < 49 || lat > 55 || lon < 2 || lon > 9) return;

    const p = feat?.properties || {};
    const id = String(feat?.id || p.id || `${round5(lon)}_${round5(lat)}`);
    const cpoId = String(p.cpo_id || '').trim();
    const rawAvails = Array.isArray(p.availabilities) ? p.availabilities : [];

    const availabilities: NdwChargingConnectorGroup[] = [];
    for (const av of rawAvails) {
      const tariffIds = Array.isArray(av?.tariff_ids)
        ? av.tariff_ids.map((t: any) => String(t).trim()).filter(Boolean)
        : [];
      for (const tid of tariffIds) {
        if (cpoId) referencedTariffKeys.add(`${cpoId}::${tid}`);
        referencedTariffKeys.add(tid);
      }

      availabilities.push({
        connector_type: String(av?.connector_type || 'UNKNOWN'),
        connector_format: String(av?.connector_format || 'SOCKET'),
        power_type: String(av?.power_type || 'AC'),
        power_kw: normalizePowerKw(av?.power_max),
        total: Math.max(0, Number(av?.total) || 0),
        available: Math.max(0, Number(av?.available) || 0),
        tariff_ids: tariffIds,
      });
    }

    const rLon = round5(lon);
    const rLat = round5(lat);
    const inGm1708 = isPointInGm1708(rLon, rLat);
    const inRegion = inGm1708 || isPointInRegion(rLon, rLat);

    locations.set(id, {
      id,
      lon: rLon,
      lat: rLat,
      cpo_id: cpoId,
      address: String(p.address || '').trim(),
      operator_name: String(p.operator_name || p.owner_name || cpoId || 'Onbekende aanbieder').trim(),
      owner_name: String(p.owner_name || '').trim(),
      suboperator_name: p.suboperator_name ? String(p.suboperator_name).trim() : null,
      last_updated: typeof p.last_updated === 'string' ? p.last_updated : null,
      availabilities,
      in_gm1708: inGm1708,
      in_region: inRegion,
    });
  });

  return { locations, referencedTariffKeys };
}

export async function parseChargingTariffsOcpiStream(
  res: Readable | Response,
  neededKeys: Set<string>
): Promise<{
  tariffs: Map<string, NdwChargingTariffSummary>;
  totalParsed: number;
}> {
  const tariffs = new Map<string, NdwChargingTariffSummary>();
  const filterByNeeded = neededKeys.size > 0;

  const totalParsed = await streamGzippedJsonArray(res, (t) => {
    const id = typeof t?.id === 'string' || typeof t?.id === 'number' ? String(t.id).trim() : '';
    if (!id) return;
    const partyId = typeof t?.party_id === 'string' ? t.party_id.trim() : '';
    const compoundKey = partyId ? `${partyId}::${id}` : id;

    if (filterByNeeded && !neededKeys.has(compoundKey) && !neededKeys.has(id)) {
      return;
    }

    let minEnergy: number | null = null;
    let maxEnergy: number | null = null;
    let flatEur: number | null = null;
    let timeEurH: number | null = null;
    let parkingEurH: number | null = null;
    let vatPct: number | null = null;

    const elements = Array.isArray(t.elements) ? t.elements : [];
    for (const el of elements) {
      const comps = Array.isArray(el?.price_components) ? el.price_components : [];
      for (const comp of comps) {
        const type = String(comp?.type || '').toUpperCase();
        const price = Number(comp?.price);
        if (!Number.isFinite(price) || price < 0) continue;

        if (vatPct === null && comp?.vat !== null && comp?.vat !== undefined && Number.isFinite(Number(comp.vat))) {
          vatPct = Number(comp.vat);
        }

        if (type === 'ENERGY') {
          if (minEnergy === null || price < minEnergy) minEnergy = price;
          if (maxEnergy === null || price > maxEnergy) maxEnergy = price;
        } else if (type === 'FLAT') {
          if (price > 0 && (flatEur === null || price < flatEur)) flatEur = price;
        } else if (type === 'TIME') {
          if (price > 0 && (timeEurH === null || price < timeEurH)) timeEurH = price;
        } else if (type === 'PARKING_TIME') {
          if (price > 0 && (parkingEurH === null || price < parkingEurH)) parkingEurH = price;
        }
      }
    }

    let altText: string | null = null;
    if (Array.isArray(t.tariff_alt_text) && t.tariff_alt_text.length > 0) {
      const nlItem =
        t.tariff_alt_text.find((a: any) => String(a?.language || '').toLowerCase() === 'nl') ||
        t.tariff_alt_text[0];
      if (nlItem && typeof nlItem.text === 'string' && nlItem.text.trim()) {
        altText = nlItem.text.trim().slice(0, 220);
      }
    }

    const isGreen =
      typeof t?.energy_mix?.is_green_energy === 'boolean'
        ? t.energy_mix.is_green_energy
        : null;

    const summary: NdwChargingTariffSummary = {
      id,
      currency: String(t.currency || 'EUR').trim(),
      energy_eur_kwh: minEnergy !== null ? round2(minEnergy) : null,
      energy_max_eur_kwh: maxEnergy !== null ? round2(maxEnergy) : null,
      flat_eur: flatEur !== null ? round2(flatEur) : null,
      time_eur_h: timeEurH !== null ? round2(timeEurH) : null,
      parking_eur_h: parkingEurH !== null ? round2(parkingEurH) : null,
      vat_pct: vatPct,
      is_green: isGreen,
      alt_text: altText,
      last_updated: typeof t.last_updated === 'string' ? t.last_updated : null,
    };

    tariffs.set(compoundKey, summary);
    if (!tariffs.has(id)) {
      tariffs.set(id, summary);
    }
  });

  return { tariffs, totalParsed };
}

export async function parseChargingLocationsOcpiStream(
  res: Readable | Response,
  gm1708LocationIds: Set<string>,
  isPointInGm1708: (lon: number, lat: number) => boolean
): Promise<{
  enrichment: Map<string, OcpiLocationEnrichment>;
  extraTariffKeys: Set<string>;
  totalParsed: number;
}> {
  const enrichment = new Map<string, OcpiLocationEnrichment>();
  const extraTariffKeys = new Set<string>();

  const totalParsed = await streamGzippedJsonArray(res, (loc) => {
    const id = typeof loc?.id === 'string' || typeof loc?.id === 'number' ? String(loc.id).trim() : '';
    const partyId = typeof loc?.party_id === 'string' ? loc.party_id.trim() : '';
    const countryCode = typeof loc?.country_code === 'string' ? loc.country_code.trim() : 'NL';
    if (!id || !partyId) return;

    const key = `${countryCode}-${partyId}-${id}`;
    const lat = Number(loc?.coordinates?.latitude);
    const lon = Number(loc?.coordinates?.longitude);
    const isGm =
      gm1708LocationIds.has(key) ||
      (Number.isFinite(lon) && Number.isFinite(lat) && isPointInGm1708(lon, lat));

    const evsesArr = Array.isArray(loc.evses) ? loc.evses : [];
    let evseTotal = 0;
    let evseAvailable = 0;
    let evseCharging = 0;
    let evseOutOfOrder = 0;
    const capSet = new Set<string>();
    const tariffIdSet = new Set<string>();
    const detailedEvses: NdwChargingEvseDetail[] = [];

    for (const ev of evsesArr) {
      evseTotal++;
      const status = String(ev?.status || 'UNKNOWN').toUpperCase();
      if (status === 'AVAILABLE') evseAvailable++;
      else if (status === 'CHARGING') evseCharging++;
      else if (status === 'OUTOFORDER' || status === 'INOPERATIVE' || status === 'BLOCKED') {
        evseOutOfOrder++;
      }

      if (Array.isArray(ev?.capabilities)) {
        for (const c of ev.capabilities) {
          if (typeof c === 'string' && c.trim()) capSet.add(c.trim());
        }
      }

      const connectors = Array.isArray(ev?.connectors) ? ev.connectors : [];
      const firstConn = connectors[0] || {};
      const evTariffs: string[] = [];
      for (const conn of connectors) {
        if (Array.isArray(conn?.tariff_ids)) {
          for (const tid of conn.tariff_ids) {
            const s = String(tid).trim();
            if (!s) continue;
            tariffIdSet.add(s);
            evTariffs.push(s);
            extraTariffKeys.add(`${partyId}::${s}`);
            extraTariffKeys.add(s);
          }
        }
      }

      if (isGm) {
        detailedEvses.push({
          uid: String(ev?.uid || ''),
          evse_id: String(ev?.evse_id || ev?.physical_reference || ev?.uid || ''),
          status,
          connector_standard: String(firstConn?.standard || 'IEC_62196_T2'),
          connector_format: String(firstConn?.format || 'SOCKET'),
          power_type: String(firstConn?.power_type || 'AC_3_PHASE'),
          power_kw: normalizePowerKw(firstConn?.max_electric_power),
          max_voltage: Number.isFinite(Number(firstConn?.max_voltage))
            ? Number(firstConn.max_voltage)
            : null,
          max_amperage: Number.isFinite(Number(firstConn?.max_amperage))
            ? Number(firstConn.max_amperage)
            : null,
          tariff_ids: Array.from(new Set(evTariffs)),
          last_updated: typeof ev?.last_updated === 'string' ? ev.last_updated : null,
        });
      }
    }

    const rawPostal = typeof loc.postal_code === 'string' ? loc.postal_code.trim() : '';
    const entry: OcpiLocationEnrichment = {
      key,
      name: typeof loc.name === 'string' ? loc.name.trim() : '',
      city: normalizeGm1708City(typeof loc.city === 'string' ? loc.city : '', rawPostal),
      postal_code: rawPostal,
      parking_type: typeof loc.parking_type === 'string' ? loc.parking_type.trim() : null,
      twentyfourseven:
        typeof loc?.opening_times?.twentyfourseven === 'boolean'
          ? loc.opening_times.twentyfourseven
          : null,
      is_green_energy:
        typeof loc?.energy_mix?.is_green_energy === 'boolean'
          ? loc.energy_mix.is_green_energy
          : null,
      capabilities: Array.from(capSet).slice(0, 8),
      evse_total: evseTotal,
      evse_available: evseAvailable,
      evse_charging: evseCharging,
      evse_out_of_order: evseOutOfOrder,
      extra_tariff_ids: Array.from(tariffIdSet),
      ...(isGm ? { evses: detailedEvses } : {}),
    };

    enrichment.set(key, entry);
  });

  return { enrichment, extraTariffKeys, totalParsed };
}

export function buildMergedChargingCollection(
  baseLocations: Map<string, BaseChargingLocation>,
  ocpiEnrichment: Map<string, OcpiLocationEnrichment>,
  tariffs: Map<string, NdwChargingTariffSummary>
): {
  collection: NdwGeoJsonCollection<NdwChargingProperties>;
  meta: Record<string, any>;
} {
  const features: Array<NdwGeoJsonFeature<NdwChargingProperties>> = [];

  let totalConnectorsAll = 0;
  let totalConnectorsGm = 0;
  let availableLocationsGm = 0;
  let availableConnectorsGm = 0;
  let outageLocationsGm = 0;
  let outageEvsesGm = 0;
  let fastChargersAll = 0;
  let fastChargersGm = 0;
  let ocpiMatchedGm = 0;
  let tariffsMatchedGm = 0;

  for (const base of baseLocations.values()) {
    const ocpi = ocpiEnrichment.get(base.id);

    let totalConn = 0;
    let availConn = 0;
    let maxPowerKw: number | null = null;
    const powerTypeSet = new Set<string>();
    const connTypeSet = new Set<string>();
    const tariffIdSet = new Set<string>();

    for (const av of base.availabilities) {
      totalConn += av.total;
      availConn += av.available;
      if (av.power_kw !== null && (maxPowerKw === null || av.power_kw > maxPowerKw)) {
        maxPowerKw = av.power_kw;
      }
      powerTypeSet.add(normalizePowerTypeLabel(av.power_type));
      connTypeSet.add(humanizeConnectorType(av.connector_type));
      for (const tid of av.tariff_ids) tariffIdSet.add(tid);
    }

    if (ocpi) {
      if (totalConn === 0 && ocpi.evse_total > 0) {
        totalConn = ocpi.evse_total;
        availConn = ocpi.evse_available;
      }
      for (const tid of ocpi.extra_tariff_ids) tariffIdSet.add(tid);
      if (ocpi.evses) {
        for (const ev of ocpi.evses) {
          if (ev.power_kw !== null && (maxPowerKw === null || ev.power_kw > maxPowerKw)) {
            maxPowerKw = ev.power_kw;
          }
        }
      }
    }

    const outOfOrderEvses = ocpi?.evse_out_of_order ?? 0;
    const chargingEvses =
      ocpi?.evse_charging ?? Math.max(0, totalConn - availConn - outOfOrderEvses);

    let status: 'available' | 'occupied' | 'out_of_order' | 'unknown' = 'unknown';
    if (availConn > 0) {
      status = 'available';
    } else if (totalConn > 0 && outOfOrderEvses >= totalConn) {
      status = 'out_of_order';
    } else if (totalConn > 0) {
      status = 'occupied';
    }

    const hasOutage = outOfOrderEvses > 0 || status === 'out_of_order';

    const isFastCharger =
      (maxPowerKw !== null && maxPowerKw >= 50) || powerTypeSet.has('DC');

    // Resolve OCPI tariffs for this charging point
    const matchedTariffs: NdwChargingTariffSummary[] = [];
    const seenTariffIds = new Set<string>();
    for (const tid of tariffIdSet) {
      const found =
        (base.cpo_id ? tariffs.get(`${base.cpo_id}::${tid}`) : undefined) || tariffs.get(tid);
      if (found && !seenTariffIds.has(found.id)) {
        seenTariffIds.add(found.id);
        matchedTariffs.push(found);
      }
    }

    let minEnergy: number | null = null;
    let flatEur: number | null = null;
    let parkingEurH: number | null = null;
    let tariffCurrency = 'EUR';
    let tariffGreen: boolean | null = null;

    for (const tf of matchedTariffs) {
      if (tf.currency) tariffCurrency = tf.currency;
      if (tf.energy_eur_kwh !== null && (minEnergy === null || tf.energy_eur_kwh < minEnergy)) {
        minEnergy = tf.energy_eur_kwh;
      }
      if (tf.flat_eur !== null && (flatEur === null || tf.flat_eur < flatEur)) {
        flatEur = tf.flat_eur;
      }
      if (tf.parking_eur_h !== null && (parkingEurH === null || tf.parking_eur_h < parkingEurH)) {
        parkingEurH = tf.parking_eur_h;
      }
      if (tariffGreen === null && tf.is_green !== null) {
        tariffGreen = tf.is_green;
      }
    }

    const displayName =
      (ocpi?.name && ocpi.name !== base.address ? ocpi.name : base.address) ||
      base.operator_name ||
      'Laadpunt';

    totalConnectorsAll += totalConn;
    if (isFastCharger) fastChargersAll++;
    if (base.in_gm1708) {
      totalConnectorsGm += totalConn;
      availableConnectorsGm += availConn;
      if (availConn > 0) availableLocationsGm++;
      if (hasOutage) outageLocationsGm++;
      outageEvsesGm += outOfOrderEvses;
      if (isFastCharger) fastChargersGm++;
      if (ocpi) ocpiMatchedGm++;
      if (matchedTariffs.length > 0) tariffsMatchedGm++;
    }

    features.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [base.lon, base.lat] },
      properties: {
        id: base.id,
        layer: 'charging',
        name: displayName,
        address: base.address || displayName,
        city: normalizeGm1708City(ocpi?.city, ocpi?.postal_code),
        postal_code: ocpi?.postal_code || '',
        cpo_id: base.cpo_id,
        operator_name: base.operator_name,
        owner_name: base.owner_name,
        suboperator_name: base.suboperator_name,
        total_connectors: totalConn,
        available_connectors: availConn,
        charging_evses: chargingEvses,
        out_of_order_evses: outOfOrderEvses,
        has_outage: hasOutage,
        status,
        max_power_kw: maxPowerKw,
        is_fast_charger: isFastCharger,
        power_types: Array.from(powerTypeSet),
        connector_types: Array.from(connTypeSet),
        parking_type: ocpi?.parking_type ?? null,
        twentyfourseven: ocpi?.twentyfourseven ?? null,
        is_green_energy: ocpi?.is_green_energy ?? tariffGreen,
        capabilities: ocpi?.capabilities || [],
        energy_eur_kwh: minEnergy,
        flat_eur: flatEur,
        parking_eur_h: parkingEurH,
        tariff_currency: tariffCurrency,
        // Keep full tariff & EVSE detail arrays for GM1708 (compact top tariff for nationwide to keep Heel NL GeoJSON light)
        tariffs: base.in_gm1708 ? matchedTariffs.slice(0, 6) : matchedTariffs.slice(0, 2),
        availabilities: base.availabilities,
        evses: base.in_gm1708 ? ocpi?.evses || [] : [],
        ocpi_enriched: Boolean(ocpi),
        last_updated: base.last_updated,
        in_gm1708: base.in_gm1708,
        in_region: base.in_region,
      },
    });
  }

  // Sort so fast chargers & outages render cleanly on top
  const rank = (p: NdwChargingProperties) =>
    (p.is_fast_charger ? 10 : 0) +
    (p.has_outage ? 5 : 0) +
    (p.status === 'available' ? 3 : p.status === 'occupied' ? 2 : 1);
  features.sort((a, b) => rank(a.properties) - rank(b.properties));

  return {
    collection: { type: 'FeatureCollection', features },
    meta: {
      total_connectors: totalConnectorsAll,
      total_connectors_gm1708: totalConnectorsGm,
      available_locations_gm1708: availableLocationsGm,
      available_connectors_gm1708: availableConnectorsGm,
      outage_locations_gm1708: outageLocationsGm,
      outage_evses_gm1708: outageEvsesGm,
      fast_chargers_total: fastChargersAll,
      fast_chargers_gm1708: fastChargersGm,
      ocpi_enriched_gm1708: ocpiMatchedGm,
      tariffs_matched_gm1708: tariffsMatchedGm,
    },
  };
}
